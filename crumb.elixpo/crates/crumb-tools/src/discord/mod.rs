//! Discord agent tools for the user's self-hosted bot.
//!
//! Four read-only tools (`discord_read_channel`, `discord_thread`,
//! `discord_search`, `discord_list_channels`) carry the same risk as the
//! other network reads. `discord_post` posts where other people see it, so,
//! like `github_write`, it carries [`RiskClass::OutwardWrite`]: no approval
//! mode or grant allows it, and the user approves each call after seeing
//! [`discord_post_preview`].
//!
//! The tools reach Discord only through [`DiscordApi`], touch only the
//! servers and channels in `.crumb/discord.json` (handed over through
//! [`DiscordAllowlistSource`]), and are registered only when
//! [`DiscordApi::is_configured`] is true. Discord content is untrusted: it is
//! sanitised and wrapped with [`crumb_agent::fence_untrusted_output`], the
//! one fence Crumb uses for outside content, before the model sees it.
//!
//! [`RiskClass::OutwardWrite`]: crumb_agent::RiskClass::OutwardWrite

mod allowlist;
mod inspect;
mod outward;
mod remote;
mod render;
#[cfg(test)]
mod tests;

use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{Result, bail};
use crumb_agent::{CancellationToken, ToolHost, ToolOutput};
use serde_json::Value;

pub use allowlist::{Allowlist, Verdict};
pub use inspect::{DISCORD_LIST_CHANNELS, DISCORD_READ_CHANNEL, DISCORD_SEARCH, DISCORD_THREAD};
pub use outward::{AUDIT_FILE, DISCORD_POST, append_audit_line, audit_line, discord_post_preview};
pub use remote::{
    DiscordApi, DiscordChannel, DiscordGuild, DiscordMessage, MessageQuery, PostRequest,
    SearchOutcome, SearchQuery, UnconfiguredDiscord, is_snowflake,
};

/// Where the Discord tools get the user's allowlist and the `.crumb`
/// directory its audit log goes in. crumb-cli implements it with its single
/// `.crumb/discord.json` loader, read on every call.
pub trait DiscordAllowlistSource: Send + Sync {
    /// The allowlist and its `.crumb` directory; `Ok(None)` when there is no
    /// `.crumb/discord.json`.
    ///
    /// # Errors
    ///
    /// Returns an error (shown to the model) when the file exists but is
    /// invalid.
    fn load(&self) -> Result<Option<(Allowlist, PathBuf)>>;
}

/// Registers the Discord tools when `api` has a bot token, and does nothing
/// otherwise. `scope` supplies the allowlist from `.crumb/discord.json` on
/// every call. Returns whether the tools were registered.
///
/// # Errors
///
/// Returns an error when the output limit is zero or a tool cannot be
/// registered.
pub fn register_discord_tools(
    host: &mut ToolHost,
    api: Arc<dyn DiscordApi>,
    scope: Arc<dyn DiscordAllowlistSource>,
    max_output_bytes: usize,
) -> Result<bool> {
    if max_output_bytes == 0 {
        bail!("Discord output limit must be positive");
    }
    if !api.is_configured() {
        return Ok(false);
    }
    let shared = Arc::new(Shared {
        api,
        scope,
        max_output_bytes,
    });
    inspect::register(host, &shared)?;
    outward::register(host, shared)?;
    Ok(true)
}

/// What every Discord tool needs.
struct Shared {
    api: Arc<dyn DiscordApi>,
    scope: Arc<dyn DiscordAllowlistSource>,
    max_output_bytes: usize,
}

/// A refusal or failure the model sees as a tool error.
type Step<T> = std::result::Result<T, String>;

impl Shared {
    /// The allowlist and its `.crumb` directory, read fresh on every call so
    /// the user's edits apply at once.
    fn allowlist(&self) -> Step<(Allowlist, PathBuf)> {
        match self.scope.load() {
            Ok(Some(found)) => Ok(found),
            Ok(None) => Err(
                "No Discord server is allowed: .crumb/discord.json does not exist. Only the \
                 user can create it (`crumb discord init`), for example {\"servers\": \
                 {\"<server id>\": {\"channels\": {\"<channel id>\": {}}}}}. A server \
                 with an empty channels object allows no channel."
                    .to_owned(),
            ),
            Err(error) => Err(format!("{error:#}")),
        }
    }
}

/// Runs one tool step and turns a refusal into a tool error.
fn finish(step: Step<String>, cancellation: &CancellationToken) -> Result<ToolOutput> {
    if cancellation.is_cancelled() {
        bail!("Discord request cancelled");
    }
    Ok(match step {
        Ok(text) => ToolOutput::text(text),
        Err(message) => ToolOutput::error(message),
    })
}

fn api_error(error: &anyhow::Error) -> String {
    format!("Discord request failed: {error:#}")
}

fn verdict(verdict: allowlist::Verdict) -> Step<()> {
    match verdict {
        allowlist::Verdict::Allowed => Ok(()),
        allowlist::Verdict::Refused(message) => Err(message),
    }
}

/// An optional Discord id argument, given as a string or a number.
fn snowflake(arguments: &Value, key: &str) -> Step<Option<String>> {
    let id = match arguments.get(key) {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::String(id)) => id.trim().to_owned(),
        Some(Value::Number(number)) if number.is_u64() => number.to_string(),
        Some(_) => return Err(format!("{key} must be a Discord id")),
    };
    if remote::is_snowflake(&id) {
        Ok(Some(id))
    } else {
        Err(format!("{key} must be a Discord id (17 to 20 digits)"))
    }
}

fn required_snowflake(arguments: &Value, key: &str) -> Step<String> {
    snowflake(arguments, key)?.ok_or_else(|| format!("{key} is required"))
}

/// A count argument between 1 and `max`, or `default` when absent.
fn count(arguments: &Value, key: &str, max: u8, default: u8) -> Step<u8> {
    match arguments.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(value) => value
            .as_u64()
            .filter(|count| (1..=u64::from(max)).contains(count))
            .and_then(|count| u8::try_from(count).ok())
            .ok_or_else(|| format!("{key} must be between 1 and {max}")),
    }
}

/// Orders Discord ids oldest first (ids grow with time).
fn by_id(left: &str, right: &str) -> std::cmp::Ordering {
    left.len().cmp(&right.len()).then_with(|| left.cmp(right))
}
