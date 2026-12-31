//! Where the bot token and the Discord preferences live.
//!
//! `~/.crumb/settings.json` holds a `"discord"` object with `"autostart"`
//! and `"credential"`, a [`CredentialReference`]: the token itself goes to
//! the system keyring (`crumb.elixpo` / `discord-bot-token`), or, where
//! there is none, to `~/.crumb/discord/bot-token` with mode 0600 inside a
//! 0700 folder. The settings file never holds the token, and agent commands
//! cannot read the fallback file (it is on the sandbox's hidden list).

use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use crumb_agent::CredentialReference;
use crumb_auth::{CredentialStore, OsCredentialStore, SecretString};
use serde_json::{Map, Value};

use super::BotToken;

const SETTINGS_KEY: &str = "discord";
const KEYRING_SERVICE: &str = "crumb.elixpo";
const KEYRING_ACCOUNT: &str = "discord-bot-token";

fn crumb_home() -> Option<PathBuf> {
    Some(directories::BaseDirs::new()?.home_dir().join(".crumb"))
}

fn settings_path() -> Option<PathBuf> {
    Some(crumb_home()?.join("settings.json"))
}

/// `~/.crumb/discord`: the token file and the bot's instance lock.
pub(crate) fn discord_dir() -> Option<PathBuf> {
    Some(crumb_home()?.join("discord"))
}

fn token_file() -> Option<PathBuf> {
    Some(discord_dir()?.join("bot-token"))
}

/// The `"discord"` settings object; empty when missing or unreadable.
fn read_section(path: &Path) -> Map<String, Value> {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|value| value.get(SETTINGS_KEY).cloned())
        .and_then(|value| match value {
            Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_default()
}

/// Rewrites one key of the `"discord"` object, keeping everything else.
fn write_key(path: &Path, key: &str, value: Option<Value>) -> Result<()> {
    let mut root = fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|value| match value {
            Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_default();
    let mut section = match root.remove(SETTINGS_KEY) {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    };
    match value {
        Some(value) => section.insert(key.to_owned(), value),
        None => section.remove(key),
    };
    root.insert(SETTINGS_KEY.to_owned(), Value::Object(section));
    let mut encoded = serde_json::to_vec_pretty(&Value::Object(root))?;
    encoded.push(b'\n');
    let parent = path.parent().context("settings path has no parent")?;
    fs::create_dir_all(parent).with_context(|| format!("failed to create {}", parent.display()))?;
    let temporary = path.with_extension(format!("json.{}.tmp", std::process::id()));
    fs::write(&temporary, &encoded)
        .with_context(|| format!("failed to write {}", temporary.display()))?;
    fs::rename(&temporary, path).with_context(|| {
        let _ = fs::remove_file(&temporary);
        format!("failed to save {}", path.display())
    })
}

/// The `"discord"` object of `~/.crumb/settings.json`, for the relay
/// settings (`discord_relay`); empty when missing or unreadable.
pub(crate) fn settings_section() -> Map<String, Value> {
    settings_path()
        .map(|path| read_section(&path))
        .unwrap_or_default()
}

/// Saves one key of the `"discord"` settings object (`None` removes it).
///
/// # Errors
///
/// Fails when the settings file cannot be written.
pub(crate) fn set_setting(key: &str, value: Option<Value>) -> Result<()> {
    let path = settings_path().context("no home directory")?;
    write_key(&path, key, value)
}

/// Whether the shell starts the bot by itself (`discord.autostart`).
pub(crate) fn autostart() -> bool {
    settings_path().is_some_and(|path| {
        read_section(&path)
            .get("autostart")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    })
}

/// Saves `discord.autostart`.
///
/// # Errors
///
/// Fails when the settings file cannot be written.
pub(crate) fn set_autostart(enabled: bool) -> Result<()> {
    let path = settings_path().context("no home directory")?;
    write_key(&path, "autostart", Some(Value::Bool(enabled)))
}

/// The stored credential reference, if any.
pub(crate) fn credential_reference() -> Option<CredentialReference> {
    let section = read_section(&settings_path()?);
    serde_json::from_value(section.get("credential")?.clone()).ok()
}

/// Loads the bot token. `Ok(None)` when none is stored.
///
/// # Errors
///
/// Fails when the reference points at a store that cannot be read.
pub(crate) fn load_token() -> Result<Option<BotToken>> {
    let Some(reference) = credential_reference() else {
        return Ok(None);
    };
    let secret = match &reference {
        // Read the named variable directly: the shared resolver would fall
        // back to the Pollinations key, which must never reach Discord.
        CredentialReference::Environment { name } => match std::env::var(name) {
            Ok(value) => SecretString::new(value),
            Err(_) => return Ok(None),
        },
        CredentialReference::Keyring { .. } | CredentialReference::File { .. } => {
            crate::provider_projection::resolve_credential_secret(&reference)?
        }
    };
    BotToken::parse(secret.expose())
        .map(Some)
        .context("the stored Discord bot token is malformed; run `crumb discord login` again")
}

/// Where [`save_token`] put the token.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Saved {
    Keyring,
    File,
}

/// Stores the token in the keyring, or in the owner-only file where the
/// keyring is unavailable, and records the reference in the settings.
///
/// # Errors
///
/// Fails when neither store can be written.
pub(crate) fn save_token(token: &BotToken) -> Result<Saved> {
    let settings = settings_path().context("no home directory")?;
    let secret = SecretString::new(token.expose());
    let keyring = OsCredentialStore::named(KEYRING_SERVICE, KEYRING_ACCOUNT)
        .and_then(|store| store.set(&secret));
    let (reference, saved) = if keyring.is_ok() {
        if let Some(file) = token_file() {
            let _ = remove_file(&file);
        }
        (
            CredentialReference::Keyring {
                service: KEYRING_SERVICE.to_owned(),
                account: KEYRING_ACCOUNT.to_owned(),
            },
            Saved::Keyring,
        )
    } else {
        let path = token_file().context("no home directory")?;
        write_secret_file(&path, token.expose())?;
        (CredentialReference::File { path }, Saved::File)
    };
    write_key(
        &settings,
        "credential",
        Some(serde_json::to_value(&reference)?),
    )?;
    Ok(saved)
}

/// Deletes the token from both stores and forgets the reference. `true`
/// when something was removed.
///
/// # Errors
///
/// Fails when the settings file cannot be written.
pub(crate) fn delete_token() -> Result<bool> {
    let keyring = OsCredentialStore::named(KEYRING_SERVICE, KEYRING_ACCOUNT)
        .and_then(|store| CredentialStore::delete(&store))
        .unwrap_or(false);
    let file = match token_file() {
        Some(path) => remove_file(&path)?,
        None => false,
    };
    let had_reference = credential_reference().is_some();
    if let Some(settings) = settings_path() {
        write_key(&settings, "credential", None)?;
    }
    Ok(keyring || file || had_reference)
}

fn remove_file(path: &Path) -> Result<bool> {
    match fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error).with_context(|| format!("failed to remove {}", path.display())),
    }
}

/// Writes `secret` to `path`, readable by its owner only.
fn write_secret_file(path: &Path, secret: &str) -> Result<()> {
    if secret.is_empty() {
        bail!("refusing to store an empty token");
    }
    let directory = path.parent().context("token path has no parent")?;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        builder.mode(0o700);
        builder
            .create(directory)
            .with_context(|| format!("failed to create {}", directory.display()))?;
        fs::set_permissions(directory, fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    builder
        .create(directory)
        .with_context(|| format!("failed to create {}", directory.display()))?;
    // A leftover file could carry wider permissions; the mode below only
    // applies to a file this call creates.
    remove_file(path)?;
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .with_context(|| format!("failed to create {}", path.display()))?;
    file.write_all(secret.as_bytes())
        .and_then(|()| file.sync_all())
        .with_context(|| format!("failed to write {}", path.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{read_section, write_key};

    #[test]
    fn settings_keep_other_keys() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let path = directory.path().join("settings.json");
        std::fs::write(
            &path,
            r#"{"editing_mode":"vi","discord":{"autostart":false}}"#,
        )
        .expect("seed settings");
        write_key(&path, "autostart", Some(Value::Bool(true))).expect("write");
        write_key(
            &path,
            "credential",
            Some(json!({"source": "keyring", "service": "s", "account": "a"})),
        )
        .expect("write");
        let saved: Value =
            serde_json::from_slice(&std::fs::read(&path).expect("read")).expect("json");
        assert_eq!(saved["editing_mode"], "vi");
        assert_eq!(saved["discord"]["autostart"], true);
        write_key(&path, "credential", None).expect("remove");
        assert!(!read_section(&path).contains_key("credential"));
    }

    #[cfg(unix)]
    #[test]
    fn token_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;

        use super::write_secret_file;
        let directory = tempfile::tempdir().expect("temporary directory");
        let path = directory.path().join("discord").join("bot-token");
        write_secret_file(&path, "abc").expect("write");
        write_secret_file(&path, "def").expect("overwrite");
        let mode = |path: &std::path::Path| {
            std::fs::metadata(path)
                .expect("metadata")
                .permissions()
                .mode()
                & 0o777
        };
        assert_eq!(mode(&path), 0o600);
        assert_eq!(mode(path.parent().expect("parent")), 0o700);
        assert_eq!(std::fs::read_to_string(&path).expect("read"), "def");
    }
}
