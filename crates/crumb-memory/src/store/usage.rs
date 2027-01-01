//! `usage.json`: when each entry was last recalled, and how often.
//!
//! The file sits next to `index.json` and holds only entry ids, Unix
//! seconds and counts, never entry text, so it can hold no secret. It is
//! written atomically like every other store file. A missing, oversized or
//! malformed file reads as empty usage: older stores keep working, and a
//! broken file never fails a recall.
//!
//! Usage drives two things: the "stale?" hint for active entries that have
//! not been recalled for [`MemorySettings::stale_after_days`] days, and the
//! "recently used first" order of `/memory list` and the editor map.
//!
//! [`MemorySettings::stale_after_days`]: super::MemorySettings::stale_after_days

use std::collections::BTreeMap;
use std::fs;

use anyhow::Result;
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};

use super::{Entry, EntryStatus, EntryStore, is_valid_entry_id, write_private_file};

/// Days without a recall after which an active entry is hinted as stale,
/// unless the user's settings say otherwise.
pub const DEFAULT_STALE_AFTER_DAYS: u32 = 30;
/// The longest stale threshold the settings accept, about ten years.
pub const MAX_STALE_AFTER_DAYS: u32 = 3650;

const USAGE_FILE: &str = "usage.json";
const USAGE_VERSION: u32 = 1;
const MAX_USAGE_BYTES: u64 = 1024 * 1024;
/// Most ids `usage.json` keeps; the least recently recalled go first.
const MAX_USAGE_ENTRIES: usize = 4096;

/// How one entry has been used.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct EntryUsage {
    /// When its body was last recalled, in Unix seconds.
    pub last_recalled_unix: i64,
    /// How many times its body was recalled.
    pub recalls: u64,
}

impl EntryUsage {
    /// When the entry was last recalled.
    #[must_use]
    pub fn last_recalled(&self) -> Option<DateTime<Utc>> {
        DateTime::from_timestamp(self.last_recalled_unix, 0)
    }
}

/// The contents of `usage.json`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct MemoryUsage {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub entries: BTreeMap<String, EntryUsage>,
}

impl MemoryUsage {
    /// The usage of `id`, if it was ever recalled.
    #[must_use]
    pub fn get(&self, id: &str) -> Option<EntryUsage> {
        self.entries.get(id).copied()
    }

    /// When `entry` was last useful: its last recall, or its last change
    /// when it is newer. A new entry is never stale on its first day.
    #[must_use]
    pub fn last_used(&self, entry: &Entry) -> DateTime<Utc> {
        self.get(&entry.id)
            .and_then(|usage| usage.last_recalled())
            .map_or(entry.updated, |recalled| recalled.max(entry.updated))
    }

    /// Whether `entry` is an active, unpinned entry that has not been
    /// recalled or changed in the last `after_days` days.
    #[must_use]
    pub fn is_stale(&self, entry: &Entry, now: DateTime<Utc>, after_days: u32) -> bool {
        entry.status == EntryStatus::Active
            && !entry.pinned
            && now.signed_duration_since(self.last_used(entry))
                > Duration::days(i64::from(after_days))
    }

    /// Records one recall of each id at `now`.
    fn record(&mut self, ids: &[String], now: DateTime<Utc>) {
        for id in ids {
            let usage = self.entries.entry(id.clone()).or_default();
            usage.last_recalled_unix = usage.last_recalled_unix.max(now.timestamp());
            usage.recalls = usage.recalls.saturating_add(1);
        }
        if self.entries.len() > MAX_USAGE_ENTRIES {
            let mut by_age = self
                .entries
                .iter()
                .map(|(id, usage)| (usage.last_recalled_unix, id.clone()))
                .collect::<Vec<_>>();
            by_age.sort();
            let extra = self.entries.len() - MAX_USAGE_ENTRIES;
            for (_, id) in by_age.into_iter().take(extra) {
                self.entries.remove(&id);
            }
        }
    }
}

impl EntryStore {
    /// Reads `usage.json`. A missing or unreadable file gives empty usage.
    #[must_use]
    pub fn usage(&self) -> MemoryUsage {
        let path = self.root.join(USAGE_FILE);
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            return MemoryUsage::default();
        };
        if !metadata.file_type().is_file() || metadata.len() > MAX_USAGE_BYTES {
            return MemoryUsage::default();
        }
        let mut usage: MemoryUsage = fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        usage.entries.retain(|id, _| is_valid_entry_id(id));
        usage
    }

    /// Records that the bodies of `ids` were recalled now. Invalid ids are
    /// skipped.
    ///
    /// # Errors
    ///
    /// Returns an error when `usage.json` cannot be written. Callers ignore
    /// it: usage is a hint, never a reason to fail a recall.
    pub fn record_recall(&self, ids: &[String]) -> Result<()> {
        self.record_recall_at(ids, Utc::now())
    }

    /// Like [`Self::record_recall`], at a given time.
    ///
    /// # Errors
    ///
    /// Returns an error when `usage.json` cannot be written.
    pub fn record_recall_at(&self, ids: &[String], now: DateTime<Utc>) -> Result<()> {
        let ids = ids
            .iter()
            .filter(|id| is_valid_entry_id(id))
            .cloned()
            .collect::<Vec<_>>();
        if ids.is_empty() || !self.root.is_dir() {
            return Ok(());
        }
        let mut usage = self.usage();
        usage.record(&ids, now);
        self.save_usage(&mut usage)
    }

    /// Moves the usage of a superseded entry to the entry that replaced it,
    /// so a correction keeps its history. Best effort.
    pub(crate) fn carry_usage(&self, old_id: &str, new_id: &str) {
        let mut usage = self.usage();
        if let Some(old) = usage.entries.remove(old_id) {
            usage.entries.insert(new_id.to_owned(), old);
            let _ = self.save_usage(&mut usage);
        }
    }

    fn save_usage(&self, usage: &mut MemoryUsage) -> Result<()> {
        usage.version = USAGE_VERSION;
        let json = serde_json::to_vec_pretty(usage)?;
        write_private_file(&self.root.join(USAGE_FILE), &json, true)
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use chrono::{Duration, Utc};
    use tempfile::tempdir;

    use super::{DEFAULT_STALE_AFTER_DAYS, MAX_USAGE_ENTRIES, MemoryUsage};
    use crate::store::{
        EntryDraft, EntryScope, EntryStore, EntryType, Provenance, Surface, TurnMemory,
    };

    fn store_with_entry() -> (tempfile::TempDir, EntryStore, String) {
        let directory = tempdir().expect("tempdir");
        let store = EntryStore::new(directory.path().join("memory"));
        let id = store
            .create(EntryDraft::new(
                EntryType::Fact,
                EntryScope::Global,
                "CI runs on Linux",
                "",
                Provenance::user(Surface::Terminal),
            ))
            .expect("create")
            .id;
        (directory, store, id)
    }

    #[test]
    fn recalls_are_counted_and_dated() {
        let (_directory, store, id) = store_with_entry();
        assert_eq!(store.usage(), MemoryUsage::default());
        let earlier = Utc::now() - Duration::days(3);
        store
            .record_recall_at(std::slice::from_ref(&id), earlier)
            .expect("first");
        store
            .record_recall_at(&[id.clone(), "not an id".to_owned()], Utc::now())
            .expect("second");
        let usage = store.usage().get(&id).expect("usage");
        assert_eq!(usage.recalls, 2);
        assert!(usage.last_recalled_unix > earlier.timestamp());
        assert_eq!(store.usage().entries.len(), 1);
        let text = fs::read_to_string(store.root().join("usage.json")).expect("file");
        assert!(!text.contains("CI runs on Linux"));
    }

    #[test]
    fn a_broken_usage_file_reads_as_empty() {
        let (_directory, store, id) = store_with_entry();
        fs::write(store.root().join("usage.json"), "{not json").expect("write");
        assert_eq!(store.usage(), MemoryUsage::default());
        store
            .record_recall(std::slice::from_ref(&id))
            .expect("recover");
        assert_eq!(store.usage().get(&id).map(|usage| usage.recalls), Some(1));
    }

    #[test]
    fn stale_means_not_recalled_or_changed_for_the_threshold() {
        let (_directory, store, id) = store_with_entry();
        let entry = store.read(&id).expect("read").expect("entry");
        let usage = store.usage();
        let now = Utc::now();
        assert!(!usage.is_stale(&entry, now, DEFAULT_STALE_AFTER_DAYS));
        let later = now + Duration::days(i64::from(DEFAULT_STALE_AFTER_DAYS) + 1);
        assert!(usage.is_stale(&entry, later, DEFAULT_STALE_AFTER_DAYS));
        store
            .record_recall_at(std::slice::from_ref(&id), later - Duration::days(1))
            .expect("recall");
        assert!(
            !store
                .usage()
                .is_stale(&entry, later, DEFAULT_STALE_AFTER_DAYS)
        );
        let mut pinned = entry;
        pinned.pinned = true;
        assert!(!usage.is_stale(&pinned, later, DEFAULT_STALE_AFTER_DAYS));
    }

    #[test]
    fn a_correction_keeps_the_usage() {
        let (_directory, store, id) = store_with_entry();
        store
            .record_recall(std::slice::from_ref(&id))
            .expect("recall");
        let new = store
            .update(
                &id,
                EntryDraft::new(
                    EntryType::Fact,
                    EntryScope::Global,
                    "CI runs on Linux and macOS",
                    "",
                    Provenance::user(Surface::Vscode),
                ),
            )
            .expect("update");
        let usage = store.usage();
        assert_eq!(usage.get(&new.id).map(|usage| usage.recalls), Some(1));
        assert_eq!(usage.get(&id), None);
    }

    #[test]
    fn the_stale_threshold_is_a_bounded_setting() {
        let (_directory, store, _) = store_with_entry();
        let mut settings = store.settings().expect("defaults");
        assert_eq!(settings.stale_after_days, DEFAULT_STALE_AFTER_DAYS);
        assert!(settings.set_stale_after_days(0).is_err());
        settings.set_stale_after_days(7).expect("seven");
        store.save_settings(&settings).expect("save");
        assert_eq!(store.settings().expect("load").stale_after_days, 7);
        fs::write(
            store.root().join("settings.json"),
            r#"{"distill_on_exit": false}"#,
        )
        .expect("old settings");
        let old = store.settings().expect("old file");
        assert_eq!(old.stale_after_days, DEFAULT_STALE_AFTER_DAYS);
        assert!(!old.distill_on_exit);
    }

    #[test]
    fn usage_is_bounded() {
        let mut usage = MemoryUsage::default();
        let ids = (0..=MAX_USAGE_ENTRIES)
            .map(|number| format!("m_{number:012x}"))
            .collect::<Vec<_>>();
        let start = Utc::now();
        for (offset, id) in ids.iter().enumerate() {
            let seconds = i64::try_from(offset).expect("small");
            usage.record(std::slice::from_ref(id), start + Duration::seconds(seconds));
        }
        assert_eq!(usage.entries.len(), MAX_USAGE_ENTRIES);
        assert_eq!(usage.get(&ids[0]), None);
    }

    #[test]
    fn recalling_a_body_in_a_turn_records_usage() {
        let (directory, store, id) = store_with_entry();
        let workspace = directory.path().join("workspace");
        fs::create_dir_all(&workspace).expect("workspace");
        let memory = TurnMemory::snapshot(store.clone(), &workspace, "linux").expect("snapshot");
        let result = memory.recall_ids(std::slice::from_ref(&id));
        assert!(!result.is_error);
        assert_eq!(store.usage().get(&id).map(|usage| usage.recalls), Some(1));
    }
}
