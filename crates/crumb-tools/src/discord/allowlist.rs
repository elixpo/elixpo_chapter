//! The servers and channels the Discord tools may touch.
//!
//! crumb-cli builds an [`Allowlist`] from `.crumb/discord.json` with its
//! single loader and hands it over through
//! [`DiscordAllowlistSource`](super::DiscordAllowlistSource); nothing here
//! reads files. The file is the user's: the Discord tools only read it, and
//! the workspace write tool refuses paths under `.crumb`.
//!
//! ```json
//! {"servers": {"<server id>": {"channels": {"<channel id>": {}}}}}
//! ```
//!
//! Only the listed channels of a listed server are allowed. A server with no
//! channels allows none (fail closed), a server that is not listed is
//! refused, and direct messages are never touched. A thread is allowed when
//! its own id or its parent channel is listed.

use std::collections::BTreeMap;

use super::remote::DiscordChannel;

/// The file the allowlist comes from, inside `.crumb`.
const ALLOWLIST_FILE: &str = "discord.json";

/// Allowed servers and, for each, its allowed channels.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Allowlist {
    servers: BTreeMap<String, Vec<String>>,
}

/// Whether a target is allowed, or the refusal the model sees.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Verdict {
    Allowed,
    Refused(String),
}

impl Allowlist {
    /// An allowlist from server ids to their allowed channel ids. The caller
    /// has already checked that every id is a Discord id.
    #[must_use]
    pub fn new(servers: BTreeMap<String, Vec<String>>) -> Self {
        Self { servers }
    }

    /// The listed server ids.
    pub fn servers(&self) -> impl Iterator<Item = &str> {
        self.servers.keys().map(String::as_str)
    }

    /// The allowed channels of a server: `None` when the server is not
    /// listed. An empty slice allows no channel.
    #[must_use]
    pub fn channels(&self, server: &str) -> Option<&[String]> {
        self.servers.get(server).map(Vec::as_slice)
    }

    #[must_use]
    pub fn server(&self, server: &str) -> Verdict {
        if self.servers.contains_key(server) {
            Verdict::Allowed
        } else {
            Verdict::Refused(format!(
                "Server {server} is not allowed in .crumb/{ALLOWLIST_FILE}. Only the user can \
                 add it there."
            ))
        }
    }

    /// Whether a channel or thread may be read or posted to.
    #[must_use]
    pub fn channel(&self, channel: &DiscordChannel) -> Verdict {
        let Some(server) = &channel.guild_id else {
            return Verdict::Refused(
                "Direct messages are not available to the Discord tools.".to_owned(),
            );
        };
        let Some(allowed) = self.channels(server) else {
            return self.server(server);
        };
        let parent = channel.parent_id.as_ref().filter(|_| channel.is_thread());
        if allowed.contains(&channel.id) || parent.is_some_and(|parent| allowed.contains(parent)) {
            Verdict::Allowed
        } else {
            Verdict::Refused(format!(
                "Channel {} is not allowed for server {server} in .crumb/{ALLOWLIST_FILE}. Only \
                 the user can add it there.",
                channel.id
            ))
        }
    }
}
