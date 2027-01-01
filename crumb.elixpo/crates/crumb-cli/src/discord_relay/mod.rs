//! Per-user routing for the Discord bot through the Crumb relay (#572,
//! "Update 2026-12-22"; protocol 2 from #574's `PROTOCOL.md`).
//!
//! When someone other than the owner mentions or DMs the owner's bot, the
//! bot hands the message to the relay ([`bot`]), which delivers it to that
//! person's own Crumb ([`user`]). Their Crumb runs the turn with their own
//! account and Pollinations balance, asks them to approve the reply, and the
//! owner's bot posts it under its own rules and caps. Both sides sign in to
//! the relay with their own crumb.elixpo account; neither ever holds the
//! other's credentials.
//!
//! - [`protocol`]: the messages, limits and request ids.
//! - [`client`]: the WebSocket client (sign-in, keepalive, backoff, close
//!   codes), shared by both roles.
//! - [`bot`]: the bot role inside `crumb discord serve` and the shell job.
//!   [`bot::RelayRouter`] is the inbound service's route hook
//!   (`discord_inbound::ports::RouteDecision`) while `discord.relay` is on.
//! - [`user`]: the user role (consent, turns, drafts, approval).
//! - [`consent`]: the bots a user allows, in `~/.crumb/settings.json`.
//! - [`turns`]: the real turn runner (the unattended, read-only policy)
//!   and the routed prompt, fenced as untrusted.
//! - [`shell`]: wiring into the shell, `crumb discord serve` and `crumb acp`.
//!
//! Everything is off unless the user switches it on (`discord.relay` for an
//! owner's bot, `discord.receive` for a user's Crumb). Connecting never
//! blocks the terminal, and failures stay quiet.

pub(crate) mod bot;
pub(crate) mod client;
pub(crate) mod consent;
pub(crate) mod protocol;
pub(crate) mod shell;
pub(crate) mod turns;
pub(crate) mod user;

#[cfg(test)]
mod tests;

use serde_json::{Map, Value};
use url::Url;

/// Where the relay Worker runs. A placeholder until #574 is deployed: the
/// final host may differ, and `discord.relay_url` or
/// `CRUMB_DISCORD_RELAY_URL` overrides it.
pub(crate) const DEFAULT_RELAY_URL: &str = "https://crumb-discord.elixpo.workers.dev";

/// Where a Discord user links their account, when the relay sends no
/// usable `link_url`.
pub(crate) const DEFAULT_LINK_URL: &str = "https://crumb.elixpo.com/connect/discord";

/// The environment variable that overrides the relay URL.
const RELAY_URL_VARIABLE: &str = "CRUMB_DISCORD_RELAY_URL";

/// The relay settings from the `"discord"` object of
/// `~/.crumb/settings.json`. All default to off.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
#[allow(
    clippy::struct_excessive_bools,
    reason = "each bool mirrors an independent on/off key in settings.json"
)]
pub(crate) struct RelaySettings {
    /// `discord.relay`: the owner's bot routes other people's messages to
    /// their own Crumb.
    pub relay: bool,
    /// `discord.receive`: this Crumb receives the user's routed mentions.
    pub receive: bool,
    /// `discord.approve_in_discord`: approve drafts with buttons the bot
    /// DMs, instead of in the terminal. The owner's bot sees the draft text
    /// then.
    pub approve_in_discord: bool,
    /// `discord.relay_url`, when set.
    pub relay_url: Option<String>,
    /// `discord.include_personal_memory`: routed turns on this Crumb see the
    /// user's memory, persona and skills, and the project memory. Off by
    /// default, since a routed turn's content comes from someone else's
    /// server. (The owner's own bot reads `include_personal_memory` from
    /// `.crumb/discord.json` instead.)
    pub include_personal_memory: bool,
}

impl RelaySettings {
    /// Reads the settings from a `"discord"` settings object.
    pub(crate) fn from_section(section: &Map<String, Value>) -> Self {
        let flag = |key: &str| section.get(key).and_then(Value::as_bool).unwrap_or(false);
        Self {
            relay: flag("relay"),
            receive: flag("receive"),
            approve_in_discord: flag("approve_in_discord"),
            include_personal_memory: flag("include_personal_memory"),
            relay_url: section
                .get("relay_url")
                .and_then(Value::as_str)
                .map(str::to_owned),
        }
    }

    /// The settings saved in `~/.crumb/settings.json`.
    pub(crate) fn load() -> Self {
        Self::from_section(&crate::discord::store::settings_section())
    }

    /// The WebSocket URL to connect to, from `CRUMB_DISCORD_RELAY_URL`,
    /// else `discord.relay_url`, else [`DEFAULT_RELAY_URL`].
    ///
    /// # Errors
    ///
    /// Fails when the configured URL is not usable.
    pub(crate) fn socket_url(&self) -> Result<Url, String> {
        let environment = std::env::var(RELAY_URL_VARIABLE)
            .ok()
            .filter(|value| !value.trim().is_empty());
        let configured = environment
            .as_deref()
            .or(self.relay_url.as_deref())
            .unwrap_or(DEFAULT_RELAY_URL);
        socket_url(configured)
    }
}

/// `https://host` becomes `wss://host/relay`. Plain `http`/`ws` is accepted
/// only for a relay on this computer (local development).
///
/// # Errors
///
/// Fails for anything but an http(s) or ws(s) URL with a host, or plain
/// text to another computer.
pub(crate) fn socket_url(configured: &str) -> Result<Url, String> {
    let mut url = Url::parse(configured.trim())
        .map_err(|_| "the Discord relay URL is not a valid URL".to_owned())?;
    let local = matches!(
        url.host_str(),
        Some("localhost" | "127.0.0.1" | "[::1]" | "::1")
    );
    let scheme = match url.scheme() {
        "https" | "wss" => "wss",
        "http" | "ws" if local => "ws",
        _ => return Err("the Discord relay URL must use https".to_owned()),
    };
    if url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() {
        return Err("the Discord relay URL must name a host and no user".to_owned());
    }
    url.set_scheme(scheme)
        .map_err(|()| "the Discord relay URL cannot be used".to_owned())?;
    url.set_path("/relay");
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

/// A device label for `hello`: printable ASCII, at most 64 characters.
pub(crate) fn device_label(place: &str) -> String {
    format!("crumb {} ({place})", std::env::consts::OS)
        .chars()
        .filter(|character| character.is_ascii_graphic() || *character == ' ')
        .take(64)
        .collect()
}

/// A name from Discord for one terminal line: controls stripped, one line,
/// shortened.
pub(crate) fn shown(text: &str, limit: usize) -> String {
    crate::discord::one_line(text, limit)
}

/// Where a routed message came from, as `Server/#channel`, `#channel` or
/// `DM`, for prompts and session labels.
pub(crate) fn origin(guild_name: Option<&str>, channel_name: Option<&str>, dm: bool) -> String {
    if dm {
        return "DM".to_owned();
    }
    let channel = channel_name.map_or_else(
        || "#channel".to_owned(),
        |name| format!("#{}", shown(name, 40)),
    );
    match guild_name {
        Some(guild) => format!("{}/{channel}", shown(guild, 40)),
        None => channel,
    }
}
