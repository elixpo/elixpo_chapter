//! `crumb discord init`: writes a starter `.crumb/discord.json`.
//!
//! Every user runs their own Discord application with the bot built into
//! Crumb. This file says where that bot may act and how; `init` copies the
//! template from `docs/examples/discord.json` into the workspace so the user
//! starts from a safe file: drafts only, no auto-posting, no other users and
//! no connectors. The ids in the template are obvious placeholders.
//! `--owner`, `--server` and `--channel` fill them in, and
//! [`check_placeholders`] lets the config loaders refuse a file that still
//! has one: the loader (`discord::config`) calls it before parsing. Every
//! key is explained in `docs/guides/discord-config.md`.

use std::fmt;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, anyhow, bail};

const TEMPLATE: &str = include_str!("../../../docs/examples/discord.json");

const CONFIG_FILE: &str = "discord.json";
const BACKUP_FILE: &str = "discord.json.bak";
const GUIDE: &str = "docs/guides/discord-config.md";

/// The template's placeholder for the owner's Discord user id.
pub(crate) const OWNER_PLACEHOLDER: &str = "REPLACE_WITH_YOUR_USER_ID";
/// The template's placeholder for the server id.
pub(crate) const SERVER_PLACEHOLDER: &str = "REPLACE_WITH_SERVER_ID";
/// The template's placeholder for the channel id.
pub(crate) const CHANNEL_PLACEHOLDER: &str = "REPLACE_WITH_CHANNEL_ID";
/// Every placeholder starts with this, so a loader can catch any of them.
const PLACEHOLDER_PREFIX: &str = "REPLACE_WITH_";

/// What `crumb discord init` was asked to do.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct InitOptions {
    /// Replace an existing file, keeping it as `discord.json.bak`.
    pub(crate) force: bool,
    /// The owner's Discord user id, put in place of the placeholder.
    pub(crate) owner_id: Option<String>,
    /// The server id, put in place of the placeholder.
    pub(crate) server_id: Option<String>,
    /// The channel id, put in place of the placeholder.
    pub(crate) channel_id: Option<String>,
}

/// What `crumb discord init` did, and what the user does next.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct InitReport {
    /// The file that was written.
    pub(crate) path: PathBuf,
    /// Where the old file went, when `force` replaced one.
    pub(crate) backup: Option<PathBuf>,
    /// Placeholders still in the file.
    pub(crate) placeholders: Vec<&'static str>,
    /// The steps left before the bot runs.
    pub(crate) next_steps: Vec<String>,
}

impl fmt::Display for InitReport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(f, "Wrote {}", self.path.display())?;
        if let Some(backup) = &self.backup {
            writeln!(f, "Kept the old file as {}", backup.display())?;
        }
        writeln!(f, "Next:")?;
        for (index, step) in self.next_steps.iter().enumerate() {
            writeln!(f, "  {}. {step}", index + 1)?;
        }
        Ok(())
    }
}

/// The starter config, as shipped in `docs/examples/discord.json`.
#[cfg(test)]
pub(crate) fn template() -> &'static str {
    TEMPLATE
}

/// Whether `id` looks like a Discord id (a snowflake): 17 to 20 digits.
pub(crate) fn is_snowflake(id: &str) -> bool {
    crate::discord::config::is_snowflake(id)
}

/// Writes `<workspace>/.crumb/discord.json` from the template.
///
/// # Errors
///
/// Returns an error when an id is not a Discord id, when the file exists and
/// `force` is not set, when the existing path is not a regular file, or when
/// the directory, backup or file cannot be written. Ids are checked before
/// anything is written.
pub(crate) fn run_init(workspace: &Path, opts: InitOptions) -> Result<InitReport> {
    let InitOptions {
        force,
        owner_id,
        server_id,
        channel_id,
    } = opts;
    let mut text = TEMPLATE.to_owned();
    for (value, placeholder, flag) in [
        (owner_id, OWNER_PLACEHOLDER, "--owner"),
        (server_id, SERVER_PLACEHOLDER, "--server"),
        (channel_id, CHANNEL_PLACEHOLDER, "--channel"),
    ] {
        let Some(value) = value else { continue };
        let id = value.trim();
        if !is_snowflake(id) {
            bail!(
                "{flag} must be a Discord id (17 to 20 digits), not \"{id}\". In Discord, turn on \
                 Developer Mode (Settings > Advanced), then right-click and choose Copy ID."
            );
        }
        text = text.replace(placeholder, id);
    }

    let directory = workspace.join(".crumb");
    fs::create_dir_all(&directory)
        .with_context(|| format!("could not create {}", directory.display()))?;
    let path = directory.join(CONFIG_FILE);
    let backup = match fs::symlink_metadata(&path) {
        Ok(metadata) => {
            if !force {
                bail!(
                    "{} already exists. Run `crumb discord init --force` to replace it; the old \
                     file is kept as {BACKUP_FILE}.",
                    path.display()
                );
            }
            if !metadata.is_file() {
                bail!(
                    "{} is not a regular file; move it away first",
                    path.display()
                );
            }
            let backup = directory.join(BACKUP_FILE);
            fs::rename(&path, &backup)
                .with_context(|| format!("could not back up {}", path.display()))?;
            Some(backup)
        }
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => {
            return Err(error).with_context(|| format!("could not inspect {}", path.display()));
        }
    };
    write_private(&path, text.as_bytes())?;

    let placeholders = placeholders_in(&text);
    let next_steps = next_steps(&path, &placeholders);
    Ok(InitReport {
        path,
        backup,
        placeholders,
        next_steps,
    })
}

/// The template placeholders that are still in `text`.
pub(crate) fn placeholders_in(text: &str) -> Vec<&'static str> {
    [OWNER_PLACEHOLDER, SERVER_PLACEHOLDER, CHANNEL_PLACEHOLDER]
        .into_iter()
        .filter(|placeholder| text.contains(placeholder))
        .collect()
}

/// Refuses a config that still has a template placeholder, with a message
/// that says how to find the real id. The config loaders call this before
/// parsing.
///
/// # Errors
///
/// Returns an error naming the first placeholder in `text`.
pub(crate) fn check_placeholders(text: &str) -> Result<()> {
    let Some(start) = text.find(PLACEHOLDER_PREFIX) else {
        return Ok(());
    };
    let name: String = text[start..]
        .chars()
        .take_while(|c| c.is_ascii_uppercase() || *c == '_')
        .collect();
    Err(anyhow!(
        ".crumb/{CONFIG_FILE} still has the placeholder {name}. Replace it with the real id: in \
         Discord, turn on Developer Mode (Settings > Advanced), right-click the user, server or \
         channel, and choose Copy ID. See {GUIDE}."
    ))
}

fn next_steps(path: &Path, placeholders: &[&str]) -> Vec<String> {
    let mut steps = Vec::new();
    if !placeholders.is_empty() {
        steps.push(format!(
            "Edit {} and replace {} with real ids (Discord: Settings > Advanced > Developer \
             Mode, then right-click > Copy ID).",
            path.display(),
            placeholders.join(", ")
        ));
    }
    steps.push("Store your bot's token: crumb discord login".to_owned());
    steps.push(
        "Invite the bot to your server; crumb discord setup prints the invite link.".to_owned(),
    );
    steps.push("Start the bot: crumb discord serve".to_owned());
    steps.push(format!("Every key is explained in {GUIDE}."));
    steps
}

/// Creates `path` with mode 0600 on Unix. The file must not exist yet.
fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .with_context(|| format!("could not create {}", path.display()))?;
    file.write_all(bytes)
        .with_context(|| format!("could not write {}", path.display()))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use serde_json::Value;

    use super::*;

    /// Every key `.crumb/discord.json` may hold, as a path. `*` stands for an
    /// id and `[]` for an array item. Keep it in step with
    /// `discord::config`, which refuses any other key.
    const DOCUMENTED_KEYS: &[&str] = &[
        "owner_id",
        "draft_ttl_hours",
        "include_personal_memory",
        "connectors",
        "servers",
        "servers.*",
        "servers.*.allowed_users",
        "servers.*.channels",
        "servers.*.channels.*",
        "servers.*.channels.*.auto_post",
        "servers.*.channels.*.auto_post.daily_cap",
        "servers.*.channels.*.auto_post.min_interval_seconds",
        "servers.*.channels.*.rules",
        "servers.*.rules",
        "servers.*.rules[].name",
        "servers.*.rules[].trigger",
        "servers.*.rules[].trigger.mention",
        "servers.*.rules[].trigger.mention.from",
        "servers.*.rules[].trigger.keyword",
        "servers.*.rules[].trigger.schedule",
        "servers.*.rules[].trigger.schedule.daily",
        "servers.*.rules[].trigger.schedule.weekly",
        "servers.*.rules[].trigger.schedule.tz",
        "servers.*.rules[].action",
        "servers.*.rules[].action.summarize_to",
        "servers.*.rules[].action.summarize_to.channel",
        "servers.*.rules[].action.digest",
        "servers.*.rules[].action.digest.channels",
        "servers.*.rules[].action.digest.to",
        "servers.*.rules[].action.digest.since",
        "servers.*.rules[].continue",
        "servers.*.rules[].cooldown",
        "servers.*.rules[].daily_cap",
    ];

    const OWNER: &str = "111111111111111111";
    const SERVER: &str = "222222222222222222";
    const CHANNEL: &str = "333333333333333333";

    fn key_paths(value: &Value, prefix: &str, paths: &mut BTreeSet<String>) {
        match value {
            Value::Object(object) => {
                for (key, child) in object {
                    let is_id = key.starts_with(PLACEHOLDER_PREFIX) || is_snowflake(key);
                    let segment = if is_id { "*" } else { key.as_str() };
                    let path = if prefix.is_empty() {
                        segment.to_owned()
                    } else {
                        format!("{prefix}.{segment}")
                    };
                    key_paths(child, &path, paths);
                    paths.insert(path);
                }
            }
            Value::Array(items) => {
                for item in items {
                    key_paths(item, &format!("{prefix}[]"), paths);
                }
            }
            _ => {}
        }
    }

    fn read(path: &Path) -> Value {
        serde_json::from_str(&fs::read_to_string(path).expect("read config")).expect("valid JSON")
    }

    #[test]
    fn template_is_json_with_only_documented_keys() {
        let value: Value = serde_json::from_str(template()).expect("template is JSON");
        let mut paths = BTreeSet::new();
        key_paths(&value, "", &mut paths);
        for path in &paths {
            assert!(
                DOCUMENTED_KEYS.contains(&path.as_str()),
                "undocumented key {path}"
            );
        }
        assert!(paths.contains("servers.*.rules[].action.digest.to"));
    }

    #[test]
    fn guide_explains_every_documented_key() {
        let guide = include_str!("../../../docs/guides/discord-config.md");
        for &path in DOCUMENTED_KEYS {
            let name = path.rsplit(['.', ']']).next().unwrap_or(path);
            if name != "*" && !name.is_empty() {
                assert!(guide.contains(&format!("`{name}`")), "guide misses {name}");
            }
        }
    }

    #[test]
    fn template_starts_safe() {
        let value: Value = serde_json::from_str(template()).expect("template is JSON");
        let server = &value["servers"][SERVER_PLACEHOLDER];
        assert_eq!(value["connectors"], serde_json::json!([]));
        assert_eq!(server["allowed_users"], serde_json::json!([]));
        assert_eq!(value["include_personal_memory"], Value::Bool(false));
        assert_eq!(
            server["channels"][CHANNEL_PLACEHOLDER]["auto_post"],
            Value::Bool(false)
        );
        assert_eq!(server["rules"][0]["action"], "draft_reply");
        assert_eq!(server["rules"][1]["action"]["digest"]["to"], "owner_dm");
        assert_eq!(placeholders_in(template()).len(), 3);
    }

    #[test]
    fn init_writes_the_template() {
        let workspace = tempfile::tempdir().expect("workspace");
        let report = run_init(workspace.path(), InitOptions::default()).expect("init");
        assert_eq!(report.path, workspace.path().join(".crumb/discord.json"));
        assert_eq!(fs::read_to_string(&report.path).expect("read"), template());
        assert_eq!(report.backup, None);
        assert_eq!(report.placeholders.len(), 3);
        assert!(report.next_steps[0].contains(SERVER_PLACEHOLDER));
        assert!(report.to_string().contains("crumb discord serve"));
    }

    #[test]
    fn init_refuses_to_overwrite_without_force() {
        let workspace = tempfile::tempdir().expect("workspace");
        let path = workspace.path().join(".crumb/discord.json");
        fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        fs::write(&path, "{\"mine\": true}").expect("write");
        let error = run_init(workspace.path(), InitOptions::default()).expect_err("refused");
        assert!(error.to_string().contains("--force"));
        assert_eq!(fs::read_to_string(&path).expect("read"), "{\"mine\": true}");
        assert!(!workspace.path().join(".crumb/discord.json.bak").exists());
    }

    #[test]
    fn force_keeps_a_backup() {
        let workspace = tempfile::tempdir().expect("workspace");
        let path = workspace.path().join(".crumb/discord.json");
        fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        fs::write(&path, "{\"mine\": true}").expect("write");
        let options = InitOptions {
            force: true,
            ..InitOptions::default()
        };
        let report = run_init(workspace.path(), options).expect("forced");
        let backup = workspace.path().join(".crumb/discord.json.bak");
        assert_eq!(report.backup.as_deref(), Some(backup.as_path()));
        assert_eq!(
            fs::read_to_string(&backup).expect("backup"),
            "{\"mine\": true}"
        );
        assert_eq!(fs::read_to_string(&path).expect("read"), template());
    }

    #[test]
    fn snowflakes_are_17_to_20_digits() {
        assert!(is_snowflake("12345678901234567"));
        assert!(is_snowflake("12345678901234567890"));
        assert!(!is_snowflake("1234567890123456"));
        assert!(!is_snowflake("123456789012345678901"));
        assert!(!is_snowflake("12345678901234567a"));
        assert!(!is_snowflake(""));
        assert!(!is_snowflake(SERVER_PLACEHOLDER));
    }

    #[test]
    fn bad_ids_are_refused_before_writing() {
        let workspace = tempfile::tempdir().expect("workspace");
        let options = InitOptions {
            server_id: Some("my-server".to_owned()),
            ..InitOptions::default()
        };
        let error = run_init(workspace.path(), options).expect_err("refused");
        assert!(error.to_string().contains("--server"));
        assert!(!workspace.path().join(".crumb").exists());
    }

    #[test]
    fn overrides_replace_every_placeholder() {
        let workspace = tempfile::tempdir().expect("workspace");
        let options = InitOptions {
            force: false,
            owner_id: Some(OWNER.to_owned()),
            server_id: Some(format!(" {SERVER} ")),
            channel_id: Some(CHANNEL.to_owned()),
        };
        let report = run_init(workspace.path(), options).expect("init");
        assert_eq!(report.placeholders, [] as [&str; 0]);
        assert!(!report.next_steps[0].contains("Edit"));
        let value = read(&report.path);
        let server = &value["servers"][SERVER];
        assert_eq!(value["owner_id"], OWNER);
        assert_eq!(server["channels"][CHANNEL]["auto_post"], Value::Bool(false));
        let digest = &server["rules"][1]["action"]["digest"];
        assert_eq!(digest["channels"], serde_json::json!([CHANNEL]));
        let text = fs::read_to_string(&report.path).expect("read");
        check_placeholders(&text).expect("no placeholders left");
        // The filled-in template passes the one strict loader.
        let config = crate::discord::config::DiscordConfig::parse(&text).expect("loads");
        assert!(config.channel_allowed(SERVER, CHANNEL));
        assert_eq!(config.rules.rules.len(), 2);
    }

    #[test]
    fn placeholders_are_refused_with_help() {
        let error = check_placeholders(template()).expect_err("placeholder");
        let message = error.to_string();
        assert!(message.contains(OWNER_PLACEHOLDER), "{message}");
        assert!(message.contains("Copy ID"), "{message}");
        check_placeholders("{\"servers\": {}}").expect("clean file");
    }

    #[cfg(unix)]
    #[test]
    fn config_is_private_on_unix() {
        use std::os::unix::fs::PermissionsExt;

        let workspace = tempfile::tempdir().expect("workspace");
        let report = run_init(workspace.path(), InitOptions::default()).expect("init");
        let mode = fs::metadata(&report.path)
            .expect("metadata")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}
