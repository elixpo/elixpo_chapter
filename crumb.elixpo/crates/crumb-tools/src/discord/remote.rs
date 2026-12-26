//! The Discord calls the agent tools need, behind a trait.
//!
//! The REST client that holds the user's bot token implements
//! [`DiscordApi`]; the tools never see the token. Each method documents the
//! exact Discord REST endpoint it maps to (API v10, `Authorization: Bot
//! <token>`), and the `from_json` helpers turn Discord's JSON into these
//! types, so an implementation is one request plus one conversion per method.
//!
//! Errors returned by an implementation reach the model as text, so they must
//! never contain the token or request headers.

use anyhow::{Context, Result};
use crumb_agent::CancellationToken;
use serde_json::{Value, json};

/// Discord channel types the tools treat as threads.
pub const THREAD_TYPES: [u8; 3] = [10, 11, 12];
/// Discord channel types whose messages the tools read: text, announcement,
/// and the three thread types.
pub const MESSAGE_CHANNEL_TYPES: [u8; 5] = [0, 5, 10, 11, 12];

/// Discord calls used by the agent tools.
///
/// Every method runs synchronously; an implementation that is async inside
/// blocks on its own runtime, as the GitHub tools do, and stops early when
/// `cancellation` fires.
pub trait DiscordApi: Send + Sync {
    /// Whether a bot token is configured. The tools are offered to the model
    /// only when this is true; it must not touch the network.
    fn is_configured(&self) -> bool;

    /// The servers the bot is in.
    ///
    /// `GET /users/@me/guilds`, each entry through [`DiscordGuild::from_json`].
    ///
    /// # Errors
    ///
    /// Returns an error when the request fails.
    fn guilds(&self, cancellation: &CancellationToken) -> Result<Vec<DiscordGuild>>;

    /// One server.
    ///
    /// `GET /guilds/{guild.id}`, through [`DiscordGuild::from_json`].
    ///
    /// # Errors
    ///
    /// Returns an error when the request fails.
    fn guild(&self, guild_id: &str, cancellation: &CancellationToken) -> Result<DiscordGuild>;

    /// The channels of one server that the bot can see (threads excluded).
    ///
    /// `GET /guilds/{guild.id}/channels`, each entry through
    /// [`DiscordChannel::from_json`].
    ///
    /// # Errors
    ///
    /// Returns an error when the request fails.
    fn channels(
        &self,
        guild_id: &str,
        cancellation: &CancellationToken,
    ) -> Result<Vec<DiscordChannel>>;

    /// One channel or thread (a thread is a channel in Discord's API).
    ///
    /// `GET /channels/{channel.id}`, through [`DiscordChannel::from_json`].
    ///
    /// # Errors
    ///
    /// Returns an error when the request fails.
    fn channel(&self, channel_id: &str, cancellation: &CancellationToken)
    -> Result<DiscordChannel>;

    /// Recent messages of a channel or thread, newest first as Discord
    /// returns them.
    ///
    /// `GET /channels/{channel.id}/messages` with [`MessageQuery::pairs`] as
    /// the query string, each entry through [`DiscordMessage::from_json`].
    /// Needs the `VIEW_CHANNEL` and `READ_MESSAGE_HISTORY` permissions, and
    /// the Message Content intent for `content` to be filled.
    ///
    /// # Errors
    ///
    /// Returns an error when the request fails.
    fn messages(
        &self,
        channel_id: &str,
        query: &MessageQuery,
        cancellation: &CancellationToken,
    ) -> Result<Vec<DiscordMessage>>;

    /// Server-wide message search.
    ///
    /// `GET /guilds/{guild.id}/messages/search` with [`SearchQuery::pairs`]
    /// as the query string, through [`SearchOutcome::from_json`]. Map an HTTP
    /// 202 (index not built yet) and a 403 to [`SearchOutcome::Unavailable`];
    /// the tool then falls back to scanning recent messages.
    ///
    /// # Errors
    ///
    /// Returns an error when the request fails for another reason.
    fn search(
        &self,
        guild_id: &str,
        query: &SearchQuery,
        cancellation: &CancellationToken,
    ) -> Result<SearchOutcome>;

    /// Posts one message.
    ///
    /// `POST /channels/{channel.id}/messages` with [`PostRequest::body`] as
    /// the JSON body; the response through [`DiscordMessage::from_json`].
    ///
    /// # Errors
    ///
    /// Returns an error when the request fails.
    fn post(
        &self,
        request: &PostRequest,
        cancellation: &CancellationToken,
    ) -> Result<DiscordMessage>;
}

/// Stand-in until a bot token is configured: offers no tools and calls
/// nothing.
#[derive(Clone, Copy, Debug, Default)]
pub struct UnconfiguredDiscord;

impl DiscordApi for UnconfiguredDiscord {
    fn is_configured(&self) -> bool {
        false
    }

    fn guilds(&self, _: &CancellationToken) -> Result<Vec<DiscordGuild>> {
        anyhow::bail!(NOT_CONFIGURED)
    }

    fn guild(&self, _: &str, _: &CancellationToken) -> Result<DiscordGuild> {
        anyhow::bail!(NOT_CONFIGURED)
    }

    fn channels(&self, _: &str, _: &CancellationToken) -> Result<Vec<DiscordChannel>> {
        anyhow::bail!(NOT_CONFIGURED)
    }

    fn channel(&self, _: &str, _: &CancellationToken) -> Result<DiscordChannel> {
        anyhow::bail!(NOT_CONFIGURED)
    }

    fn messages(
        &self,
        _: &str,
        _: &MessageQuery,
        _: &CancellationToken,
    ) -> Result<Vec<DiscordMessage>> {
        anyhow::bail!(NOT_CONFIGURED)
    }

    fn search(&self, _: &str, _: &SearchQuery, _: &CancellationToken) -> Result<SearchOutcome> {
        anyhow::bail!(NOT_CONFIGURED)
    }

    fn post(&self, _: &PostRequest, _: &CancellationToken) -> Result<DiscordMessage> {
        anyhow::bail!(NOT_CONFIGURED)
    }
}

const NOT_CONFIGURED: &str = "Discord is not set up. Run `crumb discord login` first.";

/// A server (Discord calls it a guild).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DiscordGuild {
    pub id: String,
    pub name: String,
}

impl DiscordGuild {
    /// Reads a Discord guild or partial guild object.
    ///
    /// # Errors
    ///
    /// Returns an error when `id` is missing.
    pub fn from_json(value: &Value) -> Result<Self> {
        Ok(Self {
            id: id(value, "id").context("Discord guild without an id")?,
            name: string(value, "name"),
        })
    }
}

/// A channel or thread.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DiscordChannel {
    pub id: String,
    /// `None` for direct messages, which the tools never touch.
    pub guild_id: Option<String>,
    pub name: String,
    /// Discord's channel type number (0 text, 5 announcement, 10–12 thread,
    /// 15 forum, …).
    pub kind: u8,
    /// The category of a channel, or the channel a thread belongs to.
    pub parent_id: Option<String>,
}

impl DiscordChannel {
    /// Reads a Discord channel object.
    ///
    /// # Errors
    ///
    /// Returns an error when `id` or `type` is missing.
    pub fn from_json(value: &Value) -> Result<Self> {
        Ok(Self {
            id: id(value, "id").context("Discord channel without an id")?,
            guild_id: id(value, "guild_id"),
            name: string(value, "name"),
            kind: value
                .get("type")
                .and_then(Value::as_u64)
                .and_then(|kind| u8::try_from(kind).ok())
                .context("Discord channel without a type")?,
            parent_id: id(value, "parent_id"),
        })
    }

    #[must_use]
    pub fn is_thread(&self) -> bool {
        THREAD_TYPES.contains(&self.kind)
    }
}

/// One message, reduced to what the tools show.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct DiscordMessage {
    pub id: String,
    pub channel_id: String,
    /// The author's display name (global name, else username).
    pub author: String,
    pub author_is_bot: bool,
    /// ISO 8601, as Discord sends it.
    pub timestamp: String,
    pub content: String,
    /// `(filename, size in bytes)` of each attachment.
    pub attachments: Vec<(String, u64)>,
    /// The title of each embed, empty when it has none.
    pub embeds: Vec<String>,
    /// The message this one replies to.
    pub reply_to: Option<String>,
}

impl DiscordMessage {
    /// Reads a Discord message object.
    ///
    /// # Errors
    ///
    /// Returns an error when `id` or `channel_id` is missing.
    pub fn from_json(value: &Value) -> Result<Self> {
        let author = value.get("author").unwrap_or(&Value::Null);
        let global = string(author, "global_name");
        Ok(Self {
            id: id(value, "id").context("Discord message without an id")?,
            channel_id: id(value, "channel_id").context("Discord message without a channel")?,
            author: if global.is_empty() {
                string(author, "username")
            } else {
                global
            },
            author_is_bot: author.get("bot").and_then(Value::as_bool) == Some(true),
            timestamp: string(value, "timestamp"),
            content: string(value, "content"),
            attachments: list(value, "attachments")
                .map(|item| {
                    (
                        string(item, "filename"),
                        item.get("size").and_then(Value::as_u64).unwrap_or(0),
                    )
                })
                .collect(),
            embeds: list(value, "embeds")
                .map(|item| string(item, "title"))
                .collect(),
            reply_to: value
                .get("message_reference")
                .and_then(|reference| id(reference, "message_id")),
        })
    }
}

/// Which page of a channel to read.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MessageQuery {
    /// 1 to 100.
    pub limit: u8,
    /// Only messages older than this message id.
    pub before: Option<String>,
    /// Only messages newer than this message id.
    pub after: Option<String>,
}

impl MessageQuery {
    /// The query string pairs: `limit`, and at most one of `before` or
    /// `after`.
    #[must_use]
    pub fn pairs(&self) -> Vec<(&'static str, String)> {
        let mut pairs = vec![("limit", self.limit.to_string())];
        if let Some(before) = &self.before {
            pairs.push(("before", before.clone()));
        } else if let Some(after) = &self.after {
            pairs.push(("after", after.clone()));
        }
        pairs
    }
}

/// A server-wide search.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SearchQuery {
    pub content: String,
    /// Channels to search; empty searches the whole server.
    pub channel_ids: Vec<String>,
    /// 1 to 25.
    pub limit: u8,
}

impl SearchQuery {
    /// The query string pairs: `content`, `limit`, one `channel_id` per
    /// channel, and `sort_by=timestamp`.
    #[must_use]
    pub fn pairs(&self) -> Vec<(&'static str, String)> {
        let mut pairs = vec![
            ("content", self.content.clone()),
            ("limit", self.limit.to_string()),
            ("sort_by", "timestamp".to_owned()),
        ];
        pairs.extend(
            self.channel_ids
                .iter()
                .map(|channel| ("channel_id", channel.clone())),
        );
        pairs
    }
}

/// The answer of a server-wide search.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SearchOutcome {
    Found {
        messages: Vec<DiscordMessage>,
        /// Threads that hold some of the messages, so their parent channel
        /// can be checked against the allowlist.
        threads: Vec<DiscordChannel>,
        total: u64,
    },
    /// The server is not indexed yet (HTTP 202) or search is refused (403).
    Unavailable,
}

impl SearchOutcome {
    /// Reads a successful search response. Discord documents `messages` as
    /// an array of arrays; both that and a flat array are accepted.
    ///
    /// # Errors
    ///
    /// Returns an error when a message or thread cannot be read.
    pub fn from_json(value: &Value) -> Result<Self> {
        let mut messages = Vec::new();
        for entry in list(value, "messages") {
            match entry {
                Value::Array(group) => {
                    for message in group {
                        messages.push(DiscordMessage::from_json(message)?);
                    }
                }
                message => messages.push(DiscordMessage::from_json(message)?),
            }
        }
        Ok(Self::Found {
            threads: list(value, "threads")
                .map(DiscordChannel::from_json)
                .collect::<Result<_>>()?,
            total: value
                .get("total_results")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            messages,
        })
    }
}

/// One message to post.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PostRequest {
    pub channel_id: String,
    pub content: String,
    pub reply_to: Option<String>,
}

impl PostRequest {
    /// The JSON body. `allowed_mentions` is always empty, so the message
    /// pings nobody (no `@everyone`, roles or users); a reply does not ping
    /// its author either, and still posts if the original was deleted.
    #[must_use]
    pub fn body(&self) -> Value {
        let mut body = json!({
            "content": self.content,
            "allowed_mentions": {"parse": []},
        });
        if let Some(message) = &self.reply_to {
            body["message_reference"] = json!({
                "message_id": message,
                "channel_id": self.channel_id,
                "fail_if_not_exists": false,
            });
        }
        body
    }
}

fn id(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|id| is_snowflake(id))
        .map(str::to_owned)
}

fn string(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn list<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value
        .get(key)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

/// A Discord id (a snowflake): 17 to 20 ASCII digits, as every real
/// user, server, channel and message id is today.
#[must_use]
pub fn is_snowflake(id: &str) -> bool {
    (17..=20).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit())
}
