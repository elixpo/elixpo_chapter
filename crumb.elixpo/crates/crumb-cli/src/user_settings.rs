//! `~/.crumb/settings.json`: small per-user preferences shared by every
//! workspace, such as the composer's editing mode and the output style.
//!
//! Each preference owns one top-level key. Saving a key keeps every other key
//! as it was. A missing or unreadable file reads as "no preference", so
//! startup never fails because of it.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde_json::Value;

/// `~/.crumb/settings.json`, or `None` without a home directory.
pub(crate) fn path() -> Option<PathBuf> {
    Some(
        directories::BaseDirs::new()?
            .home_dir()
            .join(".crumb")
            .join("settings.json"),
    )
}

/// The string stored under `key` in a settings document, if any.
pub(crate) fn string_value(bytes: &[u8], key: &str) -> Option<String> {
    serde_json::from_slice::<Value>(bytes)
        .ok()?
        .get(key)?
        .as_str()
        .map(str::to_owned)
}

/// Reads the string stored under `key` in the user's settings file.
pub(crate) fn read_string(key: &str) -> Option<String> {
    let bytes = fs::read(path()?).ok()?;
    string_value(&bytes, key)
}

/// Returns the settings document with `key` set to `value`, keeping every
/// other key. A document that is not a JSON object starts over empty.
pub(crate) fn with_string(existing: Option<&[u8]>, key: &str, value: &str) -> Value {
    let mut map = existing
        .and_then(|bytes| serde_json::from_slice::<Value>(bytes).ok())
        .and_then(|value| match value {
            Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_default();
    map.insert(key.to_owned(), Value::String(value.to_owned()));
    Value::Object(map)
}

/// Sets `key` to `value` in the settings file at `path`.
pub(crate) fn save_string(path: &Path, key: &str, value: &str) -> Result<()> {
    let existing = fs::read(path).ok();
    let mut encoded = serde_json::to_vec_pretty(&with_string(existing.as_deref(), key, value))
        .context("failed to encode settings")?;
    encoded.push(b'\n');
    let parent = path.parent().context("settings path has no parent")?;
    fs::create_dir_all(parent).with_context(|| format!("failed to create {}", parent.display()))?;
    // Write beside the file and rename, so a crash never leaves it half written.
    let temporary = path.with_extension(format!("json.{}.tmp", std::process::id()));
    fs::write(&temporary, &encoded)
        .with_context(|| format!("failed to write {}", temporary.display()))?;
    fs::rename(&temporary, path).with_context(|| {
        let _ = fs::remove_file(&temporary);
        format!("failed to save {}", path.display())
    })
}

#[cfg(test)]
mod tests {
    use super::{save_string, string_value, with_string};

    #[test]
    fn saving_one_key_keeps_the_others() {
        let root = tempfile::tempdir().expect("temporary directory");
        let path = root.path().join("nested").join("settings.json");
        save_string(&path, "output_style", "concise").expect("first save");
        save_string(&path, "editing_mode", "vi").expect("second save");
        let bytes = std::fs::read(&path).expect("read back");
        assert_eq!(
            string_value(&bytes, "output_style").as_deref(),
            Some("concise")
        );
        assert_eq!(string_value(&bytes, "editing_mode").as_deref(), Some("vi"));
    }

    #[test]
    fn unreadable_documents_have_no_values() {
        assert_eq!(string_value(b"not json", "key"), None);
        assert_eq!(string_value(br#"{"key":1}"#, "key"), None);
        let fresh = with_string(Some(b"[]"), "key", "value");
        assert_eq!(fresh["key"], "value");
    }
}
