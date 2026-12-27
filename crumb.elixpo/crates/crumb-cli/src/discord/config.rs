//! `.crumb/discord.json`: the one schema for the Discord bot, and its one
//! strict loader.
//!
//! ```json
//! {
//!   "owner_id": "…",
//!   "draft_ttl_hours": 24,
//!   "include_personal_memory": false,
//!   "connectors": [],
//!   "servers": {
//!     "<server id>": {
//!       "allowed_users": [],
//!       "rules": [],
//!       "channels": {
//!         "<channel id>": {"auto_post": false, "rules": []}
//!       }
//!     }
//!   }
//! }
//! ```
//!
//! - Nothing happens in a server that is not listed, for the owner too.
//! - The channel ids under `channels` are the allowlist. An empty `channels`
//!   object allows no channel. A thread follows its parent channel.
//! - Only the owner and the server's `allowed_users` trigger anything.
//! - Unknown keys, ids that are not Discord ids (17 to 20 digits), template
//!   placeholders and invalid rules are errors: the file is refused as a
//!   whole and the bot does nothing until it is fixed.
//!
//! The file is read through [`crate::config_guard`], so a change an agent
//! turn makes is held back until the user applies it. Every reader in Crumb
//! (the agent tools, inbound turns, rules, connectors) uses this module.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::Deserialize;
use serde_json::Value;

use crate::discord_rules::parse::{RuleSet, parse_rules};

/// The file name, inside `.crumb`.
pub(crate) const CONFIG_FILE: &str = "discord.json";
/// Larger files are refused.
const MAX_CONFIG_BYTES: usize = 256 * 1024;
/// Drafts expire after this many hours unless the file says otherwise.
pub(crate) const DEFAULT_DRAFT_TTL_HOURS: u64 = 24;
/// The longest a draft may wait: one week.
const MAX_DRAFT_TTL_HOURS: u64 = 24 * 7;
/// Auto-posts per channel per UTC day unless the file says otherwise.
pub(crate) const DEFAULT_DAILY_CAP: u32 = 10;
/// Minimum seconds between auto-posts in one channel by default.
pub(crate) const DEFAULT_MIN_INTERVAL_SECONDS: u64 = 60;
/// Upper bound for a configured auto-post daily cap.
const MAX_DAILY_CAP: u32 = 200;

/// The validated contents of `.crumb/discord.json`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct DiscordConfig {
    /// Overrides the owner found through `GET /applications/@me`.
    pub(crate) owner_id: Option<String>,
    pub(crate) draft_ttl_hours: u64,
    /// Whether Discord-triggered turns see the owner's memory, persona and
    /// skills, and the project memory. Off by default.
    pub(crate) include_personal_memory: bool,
    /// Connector ids unattended turns may read with.
    pub(crate) connectors: BTreeSet<String>,
    pub(crate) servers: BTreeMap<String, ServerConfig>,
    /// Every rule of every server and channel, validated.
    pub(crate) rules: RuleSet,
}

/// One listed server.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct ServerConfig {
    /// Members other than the owner who may trigger turns here (and by DM).
    pub(crate) allowed_users: Vec<String>,
    /// The allowed channels.
    pub(crate) channels: BTreeMap<String, ChannelConfig>,
}

/// One allowed channel.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct ChannelConfig {
    /// `None` keeps the channel on drafts.
    pub(crate) auto_post: Option<AutoPostLimits>,
}

/// Effective auto-post limits for one channel.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct AutoPostLimits {
    pub(crate) daily_cap: u32,
    pub(crate) min_interval_seconds: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawConfig {
    #[serde(default)]
    owner_id: Option<String>,
    #[serde(default)]
    draft_ttl_hours: Option<u64>,
    #[serde(default)]
    include_personal_memory: bool,
    #[serde(default)]
    connectors: Vec<String>,
    #[serde(default)]
    servers: BTreeMap<String, RawServer>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawServer {
    #[serde(default)]
    allowed_users: Vec<String>,
    /// Validated by [`parse_rules`].
    #[serde(default)]
    #[allow(dead_code, reason = "read by parse_rules from the document")]
    rules: Option<Value>,
    #[serde(default)]
    channels: BTreeMap<String, RawChannel>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawChannel {
    #[serde(default)]
    auto_post: Option<RawAutoPost>,
    /// Validated by [`parse_rules`].
    #[serde(default)]
    #[allow(dead_code, reason = "read by parse_rules from the document")]
    rules: Option<Value>,
}

/// `true`, `false`, or limits (which switch it on).
#[derive(Deserialize)]
#[serde(untagged)]
enum RawAutoPost {
    Enabled(bool),
    Limits(RawLimits),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawLimits {
    #[serde(default)]
    daily_cap: Option<u32>,
    #[serde(default)]
    min_interval_seconds: Option<u64>,
}

impl RawAutoPost {
    fn limits(&self) -> Option<AutoPostLimits> {
        let (daily_cap, min_interval_seconds) = match self {
            Self::Enabled(false) => return None,
            Self::Enabled(true) => (None, None),
            Self::Limits(limits) => (limits.daily_cap, limits.min_interval_seconds),
        };
        let daily_cap = daily_cap.unwrap_or(DEFAULT_DAILY_CAP).min(MAX_DAILY_CAP);
        (daily_cap > 0).then_some(AutoPostLimits {
            daily_cap,
            min_interval_seconds: min_interval_seconds.unwrap_or(DEFAULT_MIN_INTERVAL_SECONDS),
        })
    }
}

/// Whether `id` is a Discord id: 17 to 20 digits.
pub(crate) fn is_snowflake(id: &str) -> bool {
    crumb_tools::is_discord_snowflake(id)
}

fn require_id(id: &str, what: &str) -> Result<()> {
    if is_snowflake(id) {
        Ok(())
    } else {
        bail!(
            ".crumb/{CONFIG_FILE}: {what} \"{}\" is not a Discord id (17 to 20 digits). In \
             Discord, turn on Developer Mode (Settings > Advanced), right-click and choose Copy ID.",
            crate::discord::one_line(id, 40)
        )
    }
}

impl DiscordConfig {
    /// Parses and validates the file's text.
    ///
    /// # Errors
    ///
    /// Returns an error for a template placeholder, invalid JSON, an unknown
    /// key, an id that is not a Discord id, a bad connector id, or an invalid
    /// rule. The message says what to fix.
    pub(crate) fn parse(text: &str) -> Result<Self> {
        if text.len() > MAX_CONFIG_BYTES {
            bail!(".crumb/{CONFIG_FILE} is larger than {MAX_CONFIG_BYTES} bytes");
        }
        crate::discord_init::check_placeholders(text)?;
        let document: Value = serde_json::from_str(text)
            .with_context(|| format!(".crumb/{CONFIG_FILE} is not valid JSON"))?;
        let raw: RawConfig = serde_json::from_value(document.clone())
            .with_context(|| format!(".crumb/{CONFIG_FILE} has an unknown key or a bad value"))?;
        let mut config = Self {
            owner_id: None,
            draft_ttl_hours: raw
                .draft_ttl_hours
                .unwrap_or(DEFAULT_DRAFT_TTL_HOURS)
                .clamp(1, MAX_DRAFT_TTL_HOURS),
            include_personal_memory: raw.include_personal_memory,
            connectors: BTreeSet::new(),
            servers: BTreeMap::new(),
            rules: RuleSet::default(),
        };
        if let Some(owner) = raw.owner_id.map(|owner| owner.trim().to_owned()) {
            require_id(&owner, "owner_id")?;
            config.owner_id = Some(owner);
        }
        for connector in raw.connectors {
            let connector = connector.trim().to_owned();
            if !crumb_agent::valid_connector_id(&connector) {
                bail!(
                    ".crumb/{CONFIG_FILE}: connectors lists an id that is not a valid connector id"
                );
            }
            config.connectors.insert(connector);
        }
        for (id, server) in raw.servers {
            config
                .servers
                .insert(id.clone(), validate_server(&id, server)?);
        }
        config.rules = validate_rules(&document)?;
        Ok(config)
    }

    /// Finds `.crumb/discord.json` in `start` or its nearest ancestor that
    /// has one, the way `.crumb/agent.json` is found, and loads it. Returns
    /// the config and its `.crumb` directory, or `None` when there is none.
    ///
    /// # Errors
    ///
    /// Returns an error when the file exists but cannot be read or is
    /// invalid.
    pub(crate) fn find(start: &Path) -> Result<Option<(Self, PathBuf)>> {
        for directory in start.ancestors() {
            let crumb = directory.join(".crumb");
            let path = crumb.join(CONFIG_FILE);
            let bytes = crate::config_guard::read(&path)
                .with_context(|| format!("could not read .crumb/{CONFIG_FILE}"))?;
            let Some(bytes) = bytes else { continue };
            let text = String::from_utf8(bytes)
                .with_context(|| format!(".crumb/{CONFIG_FILE} is not UTF-8 text"))?;
            return Ok(Some((Self::parse(&text)?, crumb)));
        }
        Ok(None)
    }

    /// The effective owner: `owner_id` when set, else `discovered`.
    pub(crate) fn owner(&self, discovered: &str) -> String {
        self.owner_id
            .clone()
            .unwrap_or_else(|| discovered.to_owned())
    }

    /// Whether the server is listed.
    pub(crate) fn server_listed(&self, guild_id: &str) -> bool {
        self.servers.contains_key(guild_id)
    }

    /// Whether `channel_id` is an allowed channel of `guild_id`. For a
    /// thread, pass its parent channel.
    pub(crate) fn channel_allowed(&self, guild_id: &str, channel_id: &str) -> bool {
        self.servers
            .get(guild_id)
            .is_some_and(|server| server.channels.contains_key(channel_id))
    }

    /// Whether `user_id` is in `allowed_users` of `guild_id`, or of any
    /// server when `guild_id` is `None` (a DM).
    pub(crate) fn allows_member(&self, guild_id: Option<&str>, user_id: &str) -> bool {
        let listed = |server: &ServerConfig| server.allowed_users.iter().any(|id| id == user_id);
        match guild_id {
            Some(guild) => self.servers.get(guild).is_some_and(listed),
            None => self.servers.values().any(listed),
        }
    }

    /// Auto-post limits for a channel (a thread passes its parent), or
    /// `None` when it stays on drafts. DMs never auto-post.
    pub(crate) fn auto_post(
        &self,
        guild_id: Option<&str>,
        channel_id: &str,
    ) -> Option<AutoPostLimits> {
        self.servers
            .get(guild_id?)?
            .channels
            .get(channel_id)?
            .auto_post
    }

    /// How long a draft waits for the owner, in seconds.
    pub(crate) fn draft_ttl_seconds(&self) -> u64 {
        self.draft_ttl_hours * 3600
    }

    /// The servers and channels the Discord agent tools may touch.
    pub(crate) fn allowlist(&self) -> crumb_tools::DiscordAllowlist {
        crumb_tools::DiscordAllowlist::new(
            self.servers
                .iter()
                .map(|(id, server)| (id.clone(), server.channels.keys().cloned().collect()))
                .collect(),
        )
    }
}

fn validate_server(id: &str, server: RawServer) -> Result<ServerConfig> {
    require_id(id, "the server key")?;
    for user in &server.allowed_users {
        require_id(user, &format!("servers.{id}.allowed_users entry"))?;
    }
    let mut channels = BTreeMap::new();
    for (channel_id, channel) in server.channels {
        require_id(&channel_id, &format!("servers.{id}.channels key"))?;
        let auto_post = channel.auto_post.as_ref().and_then(RawAutoPost::limits);
        channels.insert(channel_id, ChannelConfig { auto_post });
    }
    Ok(ServerConfig {
        allowed_users: server.allowed_users,
        channels,
    })
}

fn validate_rules(document: &Value) -> Result<RuleSet> {
    let rules = parse_rules(document);
    if rules.errors.is_empty() {
        return Ok(rules);
    }
    let problems = rules
        .errors
        .iter()
        .map(|error| format!("  {}: {}", error.location, error.message))
        .collect::<Vec<_>>()
        .join("\n");
    bail!(".crumb/{CONFIG_FILE} has invalid rules:\n{problems}")
}

/// The Discord agent tools' view: the allowlist and the `.crumb` directory
/// of the audit log, read fresh on every call so edits apply at once.
pub(crate) struct ProjectAllowlist {
    start: PathBuf,
}

impl ProjectAllowlist {
    pub(crate) fn new(start: &Path) -> Self {
        Self {
            start: start.to_path_buf(),
        }
    }
}

impl crumb_tools::DiscordAllowlistSource for ProjectAllowlist {
    fn load(&self) -> Result<Option<(crumb_tools::DiscordAllowlist, PathBuf)>> {
        Ok(DiscordConfig::find(&self.start)?.map(|(config, crumb)| (config.allowlist(), crumb)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWNER: &str = "100000000000000001";
    const SERVER: &str = "200000000000000002";
    const CHANNEL: &str = "300000000000000003";
    const MEMBER: &str = "400000000000000004";

    fn full() -> String {
        format!(
            r#"{{
              "owner_id": "{OWNER}",
              "draft_ttl_hours": 48,
              "include_personal_memory": true,
              "connectors": ["github"],
              "servers": {{
                "{SERVER}": {{
                  "allowed_users": ["{MEMBER}"],
                  "rules": [{{"name": "m", "trigger": "mention", "action": "draft_reply"}}],
                  "channels": {{
                    "{CHANNEL}": {{
                      "auto_post": {{"daily_cap": 3, "min_interval_seconds": 5}},
                      "rules": [{{"name": "k", "trigger": {{"keyword": ["deploy"]}}, "action": "reply"}}]
                    }}
                  }}
                }}
              }}
            }}"#
        )
    }

    #[test]
    fn parses_the_whole_schema() {
        let config = DiscordConfig::parse(&full()).expect("valid");
        assert_eq!(config.owner_id.as_deref(), Some(OWNER));
        assert_eq!(config.draft_ttl_seconds(), 48 * 3600);
        assert!(config.include_personal_memory);
        assert!(config.connectors.contains("github"));
        assert!(config.server_listed(SERVER));
        assert!(config.channel_allowed(SERVER, CHANNEL));
        assert!(!config.channel_allowed(SERVER, MEMBER));
        assert!(config.allows_member(Some(SERVER), MEMBER));
        assert!(config.allows_member(None, MEMBER));
        assert!(!config.allows_member(Some(SERVER), OWNER));
        assert_eq!(
            config.auto_post(Some(SERVER), CHANNEL),
            Some(AutoPostLimits {
                daily_cap: 3,
                min_interval_seconds: 5
            })
        );
        assert_eq!(config.auto_post(None, CHANNEL), None);
        assert_eq!(config.rules.rules.len(), 2);
        assert_eq!(
            config.allowlist().channels(SERVER),
            Some([CHANNEL.to_owned()].as_slice())
        );
    }

    #[test]
    fn defaults_are_safe() {
        let config = DiscordConfig::parse("{}").expect("valid");
        assert_eq!(config.draft_ttl_seconds(), 24 * 3600);
        assert!(!config.include_personal_memory);
        assert!(config.connectors.is_empty());
        assert!(!config.server_listed(SERVER));
        let config =
            DiscordConfig::parse(&format!(r#"{{"servers": {{"{SERVER}": {{}}}}}}"#)).expect("ok");
        // A listed server with no channels allows no channel.
        assert!(config.server_listed(SERVER));
        assert!(!config.channel_allowed(SERVER, CHANNEL));
        let ttl = DiscordConfig::parse(r#"{"draft_ttl_hours": 100000}"#).expect("ok");
        assert_eq!(ttl.draft_ttl_seconds(), 7 * 24 * 3600);
        let off = DiscordConfig::parse(&format!(
            r#"{{"servers": {{"{SERVER}": {{"channels": {{"{CHANNEL}": {{"auto_post": false}}}}}}}}}}"#
        ))
        .expect("ok");
        assert_eq!(off.auto_post(Some(SERVER), CHANNEL), None);
        let on = DiscordConfig::parse(&format!(
            r#"{{"servers": {{"{SERVER}": {{"channels": {{"{CHANNEL}": {{"auto_post": true}}}}}}}}}}"#
        ))
        .expect("ok");
        assert_eq!(
            on.auto_post(Some(SERVER), CHANNEL),
            Some(AutoPostLimits {
                daily_cap: DEFAULT_DAILY_CAP,
                min_interval_seconds: DEFAULT_MIN_INTERVAL_SECONDS
            })
        );
    }

    #[test]
    fn unknown_keys_are_errors_at_every_level() {
        for text in [
            r#"{"owner": "1"}"#.to_owned(),
            format!(r#"{{"servers": {{"{SERVER}": {{"auto_post": {{}}}}}}}}"#),
            format!(
                r#"{{"servers": {{"{SERVER}": {{"channels": {{"{CHANNEL}": {{"pinned": true}}}}}}}}}}"#
            ),
            format!(
                r#"{{"servers": {{"{SERVER}": {{"channels": {{"{CHANNEL}": {{"auto_post": {{"cap": 1}}}}}}}}}}}}"#
            ),
        ] {
            assert!(DiscordConfig::parse(&text).is_err(), "accepted {text}");
        }
    }

    #[test]
    fn ids_must_be_snowflakes() {
        for text in [
            r#"{"owner_id": "123"}"#.to_owned(),
            r#"{"servers": {"main": {}}}"#.to_owned(),
            format!(r#"{{"servers": {{"{SERVER}": {{"allowed_users": ["bob"]}}}}}}"#),
            format!(r#"{{"servers": {{"{SERVER}": {{"channels": {{"general": {{}}}}}}}}}}"#),
            r#"{"connectors": ["no spaces"]}"#.to_owned(),
        ] {
            let error = DiscordConfig::parse(&text).expect_err("refused");
            assert!(!error.to_string().is_empty(), "{text}");
        }
        let error = DiscordConfig::parse(r#"{"owner_id": "123"}"#).expect_err("refused");
        assert!(error.to_string().contains("Copy ID"));
    }

    #[test]
    fn placeholders_and_bad_rules_are_refused() {
        let error =
            DiscordConfig::parse(crate::discord_init::template()).expect_err("placeholders");
        assert!(error.to_string().contains("REPLACE_WITH_"));
        let anyone = format!(
            r#"{{"servers": {{"{SERVER}": {{"rules": [{{"trigger": "mention", "action": "reply", "from": "anyone"}}]}}}}}}"#
        );
        let error = DiscordConfig::parse(&anyone).expect_err("from is gone");
        assert!(error.to_string().contains("rules[0]"), "{error}");
    }

    #[test]
    fn found_from_a_subfolder_and_missing_is_none() {
        let workspace = tempfile::tempdir().expect("workspace");
        assert_eq!(DiscordConfig::find(workspace.path()).expect("ok"), None);
        std::fs::create_dir_all(workspace.path().join(".crumb")).expect("dir");
        std::fs::write(workspace.path().join(".crumb/discord.json"), full()).expect("write");
        let nested = workspace.path().join("a/b");
        std::fs::create_dir_all(&nested).expect("dir");
        let (config, crumb) = DiscordConfig::find(&nested).expect("ok").expect("found");
        assert_eq!(crumb, workspace.path().join(".crumb"));
        assert!(config.server_listed(SERVER));
    }
}
