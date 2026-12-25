//! Which connectors an unattended turn may use.
//!
//! The caller passes the connectors listed in `.crumb/discord.json`
//! (`"connectors": ["github", "linear"]`), read by crumb-cli's single
//! `discord.json` loader; nothing here reads files. An empty list means no
//! connectors. The file is the user's: agent tools cannot write under
//! `.crumb`, and unattended turns get no write tools at all.

use std::collections::BTreeSet;

use crate::tools::McpServer;

/// The allowed connectors that are usable now. An MCP server counts when it
/// is configured, enabled and signed in (`signed_in` returns `Some(true)`;
/// `None`, an unreadable token store, counts as not signed in). `github`
/// also covers the native GitHub readers, which use the GitHub CLI login or
/// `GH_TOKEN` rather than an MCP sign-in, so it stays when no `github` MCP
/// server is configured.
#[must_use]
pub fn usable_connectors(
    allowed: &BTreeSet<String>,
    servers: &[McpServer],
    mut signed_in: impl FnMut(&McpServer) -> Option<bool>,
) -> BTreeSet<String> {
    allowed
        .iter()
        .filter(|id| match servers.iter().find(|server| &server.id == *id) {
            Some(server) => server.enabled && signed_in(server) == Some(true),
            None => id.as_str() == "github",
        })
        .cloned()
        .collect()
}

/// Whether `id` can name a connector: 1 to 64 ASCII letters, digits, `_`
/// or `-`.
#[must_use]
pub fn valid_connector_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
}
