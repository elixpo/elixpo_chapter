//! The small surfaces inbound turns need from the rest of the Discord work.
//!
//! The Gateway client feeds [`InboundSource`]; the REST client
//! (`discord::bridge::RestBridge`) implements [`DraftChannel`],
//! [`ContextReader`] and [`CommandRegistry`]; the Discord tools' audit log
//! backs [`PostAudit`]; the single `.crumb/discord.json` loader backs
//! [`InboundConfigSource`]. [`RouteDecision`] is the hook for people the
//! owner's Crumb does not serve itself. Tests use fakes, so nothing here
//! touches the network.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::events::{Author, InboundEvent, Interaction, InteractionHandle};
use crate::discord::config::DiscordConfig;

/// What [`InboundSource::next_event`] found.
#[derive(Debug)]
pub enum Next {
    /// Boxed: an event is far larger than the other variants.
    Event(Box<InboundEvent>),
    /// Nothing arrived in time; the service uses the pause for digests.
    Idle,
    /// The connection is closed for good.
    Closed,
}

/// Yields decoded Gateway events until the connection is closed for good.
pub trait InboundSource {
    /// Waits up to `timeout` for the next event.
    fn next_event(&mut self, timeout: Duration) -> Next;
}

/// The Gateway task can hand events over a channel; this is the whole adapter.
impl InboundSource for Receiver<InboundEvent> {
    fn next_event(&mut self, timeout: Duration) -> Next {
        match self.recv_timeout(timeout) {
            Ok(event) => Next::Event(Box::new(event)),
            Err(RecvTimeoutError::Timeout) => Next::Idle,
            Err(RecvTimeoutError::Disconnected) => Next::Closed,
        }
    }
}

/// Reads `.crumb/discord.json`, fresh for every event, so edits apply
/// without a restart.
pub trait InboundConfigSource: Send + Sync {
    /// `Ok(None)` when there is no file: then the bot does nothing.
    ///
    /// # Errors
    ///
    /// Returns an error when the file exists but is invalid; the bot then
    /// does nothing either.
    fn load(&self) -> Result<Option<DiscordConfig>>;
}

/// The project's `.crumb/discord.json`, through the one strict loader.
pub struct ProjectConfig {
    start: PathBuf,
}

impl ProjectConfig {
    #[must_use]
    pub fn new(start: &Path) -> Self {
        Self {
            start: start.to_path_buf(),
        }
    }
}

impl InboundConfigSource for ProjectConfig {
    fn load(&self) -> Result<Option<DiscordConfig>> {
        Ok(DiscordConfig::find(&self.start)?.map(|(config, _)| config))
    }
}

/// Someone the owner's Crumb does not serve: not the owner and not in the
/// server's `allowed_users`.
#[derive(Clone, Debug)]
#[allow(
    dead_code,
    reason = "read by RouteDecision implementations, such as the #572 Part II relay"
)]
pub struct RouteRequest {
    /// `None` for a DM.
    pub guild_id: Option<String>,
    pub channel_id: String,
    /// The allowed channel the event belongs to: `channel_id`, or the
    /// parent channel of a thread. The same as `channel_id` for a DM or a
    /// command.
    pub home_channel: String,
    pub author: Author,
    pub kind: RouteKind,
}

/// How they reached the bot.
#[derive(Clone, Debug)]
#[allow(
    dead_code,
    reason = "read by RouteDecision implementations, such as the #572 Part II relay"
)]
pub enum RouteKind {
    /// A mention in a server channel, or a DM. The text is untrusted.
    Message { message_id: String, content: String },
    /// `/ask` or `/summarize`.
    Command { name: String },
}

/// What happens to a [`RouteRequest`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RouteOutcome {
    /// Handled elsewhere (for example forwarded to that person's own
    /// Crumb); the bot says nothing.
    Handled,
    /// Tell them this, privately for a command and as a reply otherwise.
    Reply(String),
    /// Say nothing.
    Ignore,
}

/// Decides what happens when someone other than the owner, who is not in
/// `allowed_users`, mentions the bot, DMs it or uses its commands.
///
/// The per-user relay (#572 Part II) implements this to forward the event to
/// that person's own Crumb, so their turn runs on their connectors, memory
/// and balance. [`OwnerOnly`] is the default.
pub trait RouteDecision: Send + Sync {
    fn route(&self, request: &RouteRequest) -> RouteOutcome;

    /// A button press or modal submit on a message this hook sent (the
    /// relay's approval DMs, `crumb-relay:` custom ids). `true` when it is
    /// one of its own and was handled; the inbound service then leaves it
    /// alone. Presses on the owner's draft DMs (`crumb:draft:`) never get
    /// here as handled, so both kinds share one interaction path.
    fn component(&self, _interaction: &Interaction) -> bool {
        false
    }
}

/// The default: tell them only the owner can use this bot for now.
pub struct OwnerOnly;

/// What [`OwnerOnly`] answers.
pub const OWNER_ONLY_REPLY: &str = "Only the bot owner can use this bot for now.";

impl RouteDecision for OwnerOnly {
    fn route(&self, _request: &RouteRequest) -> RouteOutcome {
        RouteOutcome::Reply(OWNER_ONLY_REPLY.to_owned())
    }
}

/// Where a message was sent.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct SentMessage {
    pub channel_id: String,
    pub message_id: String,
}

/// Discord REST calls that post or answer, with the bot token held by the
/// implementation. Payloads are complete Discord JSON bodies built here, so
/// rules such as `allowed_mentions` are tested in this module.
pub trait DraftChannel: Send + Sync {
    /// Opens (or reuses) the DM channel with `user_id` and posts `message`.
    ///
    /// # Errors
    ///
    /// Returns an error when Discord refuses or cannot be reached.
    fn send_direct_message(&self, user_id: &str, message: &Value) -> Result<SentMessage>;

    /// `POST /channels/{channel_id}/messages`.
    ///
    /// # Errors
    ///
    /// Returns an error when Discord refuses or cannot be reached.
    fn post_message(&self, channel_id: &str, message: &Value) -> Result<SentMessage>;

    /// `PATCH /channels/{channel_id}/messages/{message_id}`.
    ///
    /// # Errors
    ///
    /// Returns an error when Discord refuses or cannot be reached.
    fn edit_message(&self, message: &SentMessage, body: &Value) -> Result<()>;

    /// `POST /interactions/{id}/{token}/callback`: the acknowledgement, which
    /// Discord needs within 3 seconds.
    ///
    /// # Errors
    ///
    /// Returns an error when Discord refuses or cannot be reached.
    fn respond_to_interaction(
        &self,
        interaction: &InteractionHandle,
        response: &Value,
    ) -> Result<()>;

    /// `PATCH /webhooks/{application_id}/{token}/messages/@original`: the
    /// follow-up after a deferred acknowledgement.
    ///
    /// # Errors
    ///
    /// Returns an error when Discord refuses or cannot be reached.
    fn edit_original_response(
        &self,
        interaction: &InteractionHandle,
        message: &Value,
    ) -> Result<()>;
}

/// One message of recent channel context. Everything but the id is untrusted.
#[derive(Clone, Debug, Default)]
pub struct ContextMessage {
    #[allow(dead_code, reason = "kept with the message for fakes and later use")]
    pub id: String,
    pub author_name: String,
    pub author_is_bot: bool,
    pub content: String,
    /// RFC 3339, as Discord sends it.
    pub timestamp: String,
}

/// Reads recent channel or thread messages over REST.
pub trait ContextReader: Send + Sync {
    /// Up to `limit` messages before `before` (or the newest), newest first,
    /// as `GET /channels/{id}/messages` returns them.
    ///
    /// # Errors
    ///
    /// Returns an error when Discord refuses or cannot be reached.
    fn recent_messages(
        &self,
        channel_id: &str,
        before: Option<&str>,
        limit: usize,
    ) -> Result<Vec<ContextMessage>>;

    /// The channel's name, for session labels. `None` when unknown.
    fn channel_name(&self, _channel_id: &str) -> Option<String> {
        None
    }

    /// The parent channel of a thread, so a thread follows its channel's
    /// allowlist, rules and auto-post setting. `None` for a channel that is
    /// not a thread, or when unknown.
    fn parent_of(&self, _channel_id: &str) -> Option<String> {
        None
    }
}

/// One post the bot made. Ids and a content hash only, never content.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PostRecord {
    pub guild_id: Option<String>,
    pub channel_id: String,
    pub message_id: Option<String>,
    /// What allowed the post: `draft-approved`, `draft-edited`,
    /// `terminal-approved`, `auto-post`, `rule-auto-post`, `route-reply`,
    /// `owner-dm`, `terminal-post`, or
    /// `relay-approved` (a reply the asker approved on their own Crumb,
    /// posted through the relay).
    pub rule: &'static str,
    /// Lowercase hex SHA-256 of the posted text.
    pub content_sha256: String,
    pub at_unix: u64,
}

/// The local audit log, `.crumb/discord-audit.jsonl`, shared with the
/// `discord_post` tool.
pub trait PostAudit: Send + Sync {
    /// Appends one record. Failures are the log's own to report; a post that
    /// already happened is never undone.
    fn record_post(&self, record: &PostRecord);
}

/// Global application commands and the application owner, over REST.
pub trait CommandRegistry {
    /// `PUT /applications/{application_id}/commands` (bulk overwrite).
    ///
    /// # Errors
    ///
    /// Returns an error when Discord refuses or cannot be reached.
    fn put_global_commands(&self, application_id: &str, commands: &Value) -> Result<()>;

    /// The owner's user id from `GET /applications/@me` (`owner.id`, or the
    /// team's `owner_user_id`).
    ///
    /// # Errors
    ///
    /// Returns an error when Discord refuses or cannot be reached.
    fn application_owner_id(&self) -> Result<String>;
}

/// Seconds since the Unix epoch; a trait so tests control expiry and caps.
pub trait Clock: Send + Sync {
    fn now_unix(&self) -> u64;
}

/// The system clock.
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_unix(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_secs())
    }
}
