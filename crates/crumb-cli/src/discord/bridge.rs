//! [`Rest`] behind the synchronous traits the rest of Crumb uses: the agent
//! tools' [`DiscordApi`] and the inbound service's [`DraftChannel`],
//! [`ContextReader`] and [`CommandRegistry`]. [`AuditLog`] is the inbound
//! service's [`PostAudit`], writing to the same `.crumb/discord-audit.jsonl`
//! as the `discord_post` tool.
//!
//! Every call runs on one process-wide runtime that is never dropped, on a
//! short-lived thread, so it works from plain threads and from inside an
//! agent turn's own runtime alike, and reqwest's pooled connections always
//! belong to the runtime that opened them.

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock, PoisonError};

use anyhow::{Context, Result, anyhow, bail};
use chrono::{SecondsFormat, Utc};
use crumb_agent::CancellationToken;
use crumb_tools::{
    DiscordApi, DiscordChannel, DiscordGuild, DiscordMessage, MessageQuery, PostRequest,
    SearchOutcome, SearchQuery,
};
use reqwest::Method;
use serde_json::{Value, json};

use super::BotToken;
use super::rest::Rest;
use crate::discord_inbound::events::InteractionHandle;
use crate::discord_inbound::ports::{
    CommandRegistry, ContextMessage, ContextReader, DraftChannel, PostAudit, PostRecord,
    SentMessage,
};

/// Channels whose parent and name are remembered; the oldest go first.
const MAX_CACHED_CHANNELS: usize = 1024;

fn runtime() -> Result<&'static tokio::runtime::Runtime> {
    static RUNTIME: OnceLock<Option<tokio::runtime::Runtime>> = OnceLock::new();
    RUNTIME
        .get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(1)
                .thread_name("crumb-discord-rest")
                .enable_all()
                .build()
                .ok()
        })
        .as_ref()
        .context("could not start the Discord runtime")
}

/// Runs `future` to completion on the Discord runtime.
fn block<T: Send>(future: impl Future<Output = T> + Send) -> Result<T> {
    let runtime = runtime()?;
    std::thread::scope(|scope| {
        scope
            .spawn(move || runtime.block_on(future))
            .join()
            .map_err(|_| anyhow!("the Discord request thread failed"))
    })
}

/// What Crumb remembers about a channel.
#[derive(Clone, Debug)]
struct Known {
    name: String,
    /// The parent channel, for a thread only.
    parent: Option<String>,
}

/// The bot's REST client as the traits Crumb's Discord code uses.
pub(crate) struct RestBridge {
    rest: Rest,
    channels: Mutex<HashMap<String, Known>>,
}

impl RestBridge {
    /// A bridge for `token`.
    ///
    /// # Errors
    ///
    /// Fails when the HTTP client cannot be built.
    pub(crate) fn new(token: BotToken) -> Result<Self> {
        Ok(Self::from_rest(Rest::new(token)?))
    }

    pub(crate) fn from_rest(rest: Rest) -> Self {
        Self {
            rest,
            channels: Mutex::new(HashMap::new()),
        }
    }

    fn send(&self, method: Method, path: &str, body: Option<&Value>) -> Result<Value> {
        self.send_query(method, path, &[], body)
    }

    fn send_query(
        &self,
        method: Method,
        path: &str,
        query: &[(&'static str, String)],
        body: Option<&Value>,
    ) -> Result<Value> {
        Ok(block(self.rest.send(method, path, query, body))??)
    }

    fn get(&self, path: &str, cancellation: &CancellationToken) -> Result<Value> {
        if cancellation.is_cancelled() {
            bail!("Discord request cancelled");
        }
        self.send(Method::GET, path, None)
    }

    /// A channel, from the cache or `GET /channels/{id}`.
    fn known(&self, channel_id: &str) -> Option<Known> {
        let cached = self
            .channels
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(channel_id)
            .cloned();
        if cached.is_some() {
            return cached;
        }
        let channel = self
            .channel(channel_id, &CancellationToken::default())
            .ok()?;
        Some(self.remember(&channel))
    }

    fn remember(&self, channel: &DiscordChannel) -> Known {
        let known = Known {
            name: channel.name.clone(),
            parent: channel.parent_id.clone().filter(|_| channel.is_thread()),
        };
        let mut channels = self.channels.lock().unwrap_or_else(PoisonError::into_inner);
        if channels.len() >= MAX_CACHED_CHANNELS {
            channels.clear();
        }
        channels.insert(channel.id.clone(), known.clone());
        known
    }

    fn list<T>(value: &Value, read: impl Fn(&Value) -> Result<T>) -> Result<Vec<T>> {
        value
            .as_array()
            .context("Discord sent something other than a list")?
            .iter()
            .map(read)
            .collect()
    }
}

impl DiscordApi for RestBridge {
    fn is_configured(&self) -> bool {
        true
    }

    fn guilds(&self, cancellation: &CancellationToken) -> Result<Vec<DiscordGuild>> {
        let value = self.get("/users/@me/guilds", cancellation)?;
        Self::list(&value, DiscordGuild::from_json)
    }

    fn guild(&self, guild_id: &str, cancellation: &CancellationToken) -> Result<DiscordGuild> {
        DiscordGuild::from_json(&self.get(&format!("/guilds/{guild_id}"), cancellation)?)
    }

    fn channels(
        &self,
        guild_id: &str,
        cancellation: &CancellationToken,
    ) -> Result<Vec<DiscordChannel>> {
        let value = self.get(&format!("/guilds/{guild_id}/channels"), cancellation)?;
        Self::list(&value, DiscordChannel::from_json)
    }

    fn channel(
        &self,
        channel_id: &str,
        cancellation: &CancellationToken,
    ) -> Result<DiscordChannel> {
        let channel = DiscordChannel::from_json(
            &self.get(&format!("/channels/{channel_id}"), cancellation)?,
        )?;
        self.remember(&channel);
        Ok(channel)
    }

    fn messages(
        &self,
        channel_id: &str,
        query: &MessageQuery,
        cancellation: &CancellationToken,
    ) -> Result<Vec<DiscordMessage>> {
        if cancellation.is_cancelled() {
            bail!("Discord request cancelled");
        }
        let value = self.send_query(
            Method::GET,
            &format!("/channels/{channel_id}/messages"),
            &query.pairs(),
            None,
        )?;
        Self::list(&value, DiscordMessage::from_json)
    }

    fn search(
        &self,
        guild_id: &str,
        query: &SearchQuery,
        cancellation: &CancellationToken,
    ) -> Result<SearchOutcome> {
        if cancellation.is_cancelled() {
            bail!("Discord request cancelled");
        }
        let path = format!("/guilds/{guild_id}/messages/search");
        let (status, value) = block(self.rest.call(Method::GET, &path, &query.pairs(), None))??;
        match status {
            202 | 403 => Ok(SearchOutcome::Unavailable),
            200..=299 => SearchOutcome::from_json(&value),
            other => bail!("Discord answered HTTP {other}"),
        }
    }

    fn post(
        &self,
        request: &PostRequest,
        cancellation: &CancellationToken,
    ) -> Result<DiscordMessage> {
        if cancellation.is_cancelled() {
            bail!("Discord request cancelled");
        }
        let path = format!("/channels/{}/messages", request.channel_id);
        DiscordMessage::from_json(&self.send(Method::POST, &path, Some(&request.body()))?)
    }
}

fn sent(value: &Value, channel_id: &str) -> Result<SentMessage> {
    Ok(SentMessage {
        channel_id: channel_id.to_owned(),
        message_id: value
            .get("id")
            .and_then(Value::as_str)
            .context("Discord did not say which message it created")?
            .to_owned(),
    })
}

impl DraftChannel for RestBridge {
    fn send_direct_message(&self, user_id: &str, message: &Value) -> Result<SentMessage> {
        let dm = self.send(
            Method::POST,
            "/users/@me/channels",
            Some(&json!({"recipient_id": user_id})),
        )?;
        let channel_id = dm
            .get("id")
            .and_then(Value::as_str)
            .context("Discord did not open a DM channel")?;
        self.post_message(channel_id, message)
    }

    fn post_message(&self, channel_id: &str, message: &Value) -> Result<SentMessage> {
        let path = format!("/channels/{channel_id}/messages");
        sent(&self.send(Method::POST, &path, Some(message))?, channel_id)
    }

    fn edit_message(&self, message: &SentMessage, body: &Value) -> Result<()> {
        let path = format!(
            "/channels/{}/messages/{}",
            message.channel_id, message.message_id
        );
        self.send(Method::PATCH, &path, Some(body)).map(drop)
    }

    fn respond_to_interaction(
        &self,
        interaction: &InteractionHandle,
        response: &Value,
    ) -> Result<()> {
        let path = format!(
            "/interactions/{}/{}/callback",
            interaction.id, interaction.token
        );
        self.send(Method::POST, &path, Some(response)).map(drop)
    }

    fn edit_original_response(
        &self,
        interaction: &InteractionHandle,
        message: &Value,
    ) -> Result<()> {
        let path = format!(
            "/webhooks/{}/{}/messages/@original",
            interaction.application_id, interaction.token
        );
        self.send(Method::PATCH, &path, Some(message)).map(drop)
    }
}

impl ContextReader for RestBridge {
    fn recent_messages(
        &self,
        channel_id: &str,
        before: Option<&str>,
        limit: usize,
    ) -> Result<Vec<ContextMessage>> {
        let query = MessageQuery {
            limit: u8::try_from(limit.clamp(1, 100)).unwrap_or(100),
            before: before.map(str::to_owned),
            after: None,
        };
        let messages = self.messages(channel_id, &query, &CancellationToken::default())?;
        Ok(messages
            .into_iter()
            .map(|message| ContextMessage {
                id: message.id,
                author_name: message.author,
                author_is_bot: message.author_is_bot,
                content: message.content,
                timestamp: message.timestamp,
            })
            .collect())
    }

    fn channel_name(&self, channel_id: &str) -> Option<String> {
        self.known(channel_id)
            .map(|known| known.name)
            .filter(|name| !name.is_empty())
    }

    fn parent_of(&self, channel_id: &str) -> Option<String> {
        self.known(channel_id).and_then(|known| known.parent)
    }
}

impl CommandRegistry for RestBridge {
    fn put_global_commands(&self, application_id: &str, commands: &Value) -> Result<()> {
        let path = format!("/applications/{application_id}/commands");
        self.send(Method::PUT, &path, Some(commands)).map(drop)
    }

    fn application_owner_id(&self) -> Result<String> {
        let application = self.send(Method::GET, "/applications/@me", None)?;
        application
            .pointer("/owner/id")
            .or_else(|| application.pointer("/team/owner_user_id"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .context("Discord did not say who owns the application")
    }
}

/// The inbound service's posts in `.crumb/discord-audit.jsonl`: ids, the
/// rule that allowed the post and a SHA-256 of the text, never the text.
pub(crate) struct AuditLog {
    crumb_dir: PathBuf,
}

impl AuditLog {
    pub(crate) fn new(crumb_dir: PathBuf) -> Self {
        Self { crumb_dir }
    }
}

impl PostAudit for AuditLog {
    fn record_post(&self, record: &PostRecord) {
        let time =
            chrono::DateTime::from_timestamp(i64::try_from(record.at_unix).unwrap_or(i64::MAX), 0)
                .unwrap_or_else(Utc::now)
                .to_rfc3339_opts(SecondsFormat::Secs, true);
        let line = json!({
            "time": time,
            "tool": "discord_inbound",
            "rule": record.rule,
            "server_id": record.guild_id,
            "channel_id": record.channel_id,
            "message_id": record.message_id,
            "content_sha256": record.content_sha256,
        })
        .to_string();
        // A post that happened is never undone; a failed line is lost.
        let _ = std::fs::create_dir_all(&self.crumb_dir);
        let _ = crumb_tools::append_discord_audit_line(&self.crumb_dir, &line);
    }
}
