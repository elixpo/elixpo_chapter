//! The digest ledger: when each digest rule was first seen and last ran.
//!
//! It lives in the project at `.crumb/discord/digests.json`, next to the
//! other per-project state under `.crumb/` (which is git-ignored). Times are
//! RFC 3339 strings. A missing or unreadable file starts a fresh ledger,
//! which never runs a digest early: a rule seen for the first time waits for
//! its next scheduled time.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};

use super::timing::Schedule;

const VERSION: u32 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Entry {
    /// When the rule was first seen. Only runs scheduled after this count.
    armed_at: DateTime<Utc>,
    last_run: Option<DateTime<Utc>>,
}

/// Last-run times of digest rules, keyed by rule name.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct DigestLedger {
    entries: BTreeMap<String, Entry>,
    changed: bool,
}

#[derive(Serialize, Deserialize)]
struct LedgerFile {
    version: u32,
    #[serde(default)]
    digests: BTreeMap<String, EntryFile>,
}

#[derive(Serialize, Deserialize)]
struct EntryFile {
    armed_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_run: Option<String>,
}

/// Where the ledger lives for a workspace.
pub(crate) fn ledger_path(workspace: &Path) -> PathBuf {
    workspace
        .join(".crumb")
        .join("discord")
        .join("digests.json")
}

fn parse_time(text: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|time| time.with_timezone(&Utc))
}

impl DigestLedger {
    /// Loads the ledger at `path`. A missing, unreadable or malformed file
    /// gives an empty ledger.
    pub(crate) fn load(path: &Path) -> Self {
        let Ok(text) = fs::read_to_string(path) else {
            return Self::default();
        };
        let Ok(file) = serde_json::from_str::<LedgerFile>(&text) else {
            return Self::default();
        };
        if file.version != VERSION {
            return Self::default();
        }
        let entries = file
            .digests
            .into_iter()
            .filter_map(|(name, entry)| {
                let armed_at = parse_time(&entry.armed_at)?;
                let last_run = entry.last_run.as_deref().and_then(parse_time);
                Some((name, Entry { armed_at, last_run }))
            })
            .collect();
        Self {
            entries,
            changed: false,
        }
    }

    /// Writes the ledger to `path` if it changed, through a temporary file
    /// and a rename so a crash never leaves half a file.
    ///
    /// # Errors
    ///
    /// Returns an error when the directory or file cannot be written.
    pub(crate) fn save_if_changed(&mut self, path: &Path) -> io::Result<()> {
        if !self.changed {
            return Ok(());
        }
        let file = LedgerFile {
            version: VERSION,
            digests: self
                .entries
                .iter()
                .map(|(name, entry)| {
                    let record = EntryFile {
                        armed_at: entry.armed_at.to_rfc3339(),
                        last_run: entry.last_run.map(|time| time.to_rfc3339()),
                    };
                    (name.clone(), record)
                })
                .collect(),
        };
        let text = serde_json::to_string_pretty(&file).map_err(io::Error::other)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let temporary = path.with_extension("json.tmp");
        fs::write(&temporary, text)?;
        fs::rename(&temporary, path)?;
        self.changed = false;
        Ok(())
    }

    /// The last run of a digest rule, if it has run.
    pub(crate) fn last_run(&self, rule: &str) -> Option<DateTime<Utc>> {
        self.entries.get(rule).and_then(|entry| entry.last_run)
    }

    /// Decides whether the digest `rule` is due at `now`, and if so marks it
    /// as run and returns the start of the window it should cover.
    ///
    /// - A rule seen for the first time is armed and waits for its next
    ///   scheduled time.
    /// - It is due when its most recent scheduled time is later than its
    ///   last run (or than when it was armed). However many runs were
    ///   missed, that is one catch-up run.
    /// - The window starts at the last run, but never more than `since`
    ///   before `now`.
    pub(crate) fn take_due(
        &mut self,
        rule: &str,
        schedule: &Schedule,
        since: TimeDelta,
        now: DateTime<Utc>,
    ) -> Option<DateTime<Utc>> {
        let Some(entry) = self.entries.get_mut(rule) else {
            self.entries.insert(
                rule.to_owned(),
                Entry {
                    armed_at: now,
                    last_run: None,
                },
            );
            self.changed = true;
            return None;
        };
        let reference = entry.last_run.unwrap_or(entry.armed_at);
        if reference >= schedule.last_due(now) {
            return None;
        }
        let floor = now - since;
        let start = entry.last_run.map_or(floor, |last| last.max(floor));
        entry.last_run = Some(now);
        self.changed = true;
        Some(start)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn at(text: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(text)
            .expect("valid timestamp")
            .with_timezone(&Utc)
    }

    fn daily_nine_ist() -> Schedule {
        // 09:00 at +05:30 is 03:30 UTC.
        Schedule::parse(&json!({"daily": "09:00", "tz": "+05:30"})).expect("valid schedule")
    }

    #[test]
    fn first_sight_arms_and_waits_for_the_next_time() {
        let mut ledger = DigestLedger::default();
        let schedule = daily_nine_ist();
        let day = TimeDelta::hours(24);
        assert_eq!(
            ledger.take_due("d", &schedule, day, at("2026-12-22T02:00:00Z")),
            None
        );
        assert_eq!(
            ledger.take_due("d", &schedule, day, at("2026-12-22T03:00:00Z")),
            None
        );
        // First run covers the full look-back.
        assert_eq!(
            ledger.take_due("d", &schedule, day, at("2026-12-22T03:31:00Z")),
            Some(at("2026-12-21T03:31:00Z"))
        );
        assert_eq!(
            ledger.take_due("d", &schedule, day, at("2026-12-22T03:32:00Z")),
            None
        );
        // The next day covers exactly the time since the last run.
        assert_eq!(
            ledger.take_due("d", &schedule, day, at("2026-12-23T03:30:00Z")),
            Some(at("2026-12-22T03:31:00Z"))
        );
    }

    #[test]
    fn missed_runs_catch_up_once() {
        let mut ledger = DigestLedger::default();
        let schedule = daily_nine_ist();
        let day = TimeDelta::hours(24);
        ledger.take_due("d", &schedule, day, at("2026-12-20T00:00:00Z"));
        assert!(
            ledger
                .take_due("d", &schedule, day, at("2026-12-20T04:00:00Z"))
                .is_some()
        );
        // Offline for three scheduled times; one catch-up, capped to `since`.
        let back = at("2026-12-23T12:00:00Z");
        assert_eq!(ledger.take_due("d", &schedule, day, back), Some(back - day));
        assert_eq!(
            ledger.take_due("d", &schedule, day, back + TimeDelta::minutes(1)),
            None
        );
        assert_eq!(
            ledger.take_due("d", &schedule, day, at("2026-12-24T03:29:00Z")),
            None
        );
        assert!(
            ledger
                .take_due("d", &schedule, day, at("2026-12-24T03:30:00Z"))
                .is_some()
        );
    }

    #[test]
    fn saves_and_loads() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let path = ledger_path(directory.path());
        let mut ledger = DigestLedger::default();
        let schedule = daily_nine_ist();
        let day = TimeDelta::hours(24);
        ledger.take_due("d", &schedule, day, at("2026-12-20T00:00:00Z"));
        ledger.take_due("d", &schedule, day, at("2026-12-20T04:00:00Z"));
        ledger.save_if_changed(&path).expect("ledger saves");
        let mut loaded = DigestLedger::load(&path);
        assert_eq!(loaded.last_run("d"), Some(at("2026-12-20T04:00:00Z")));
        assert_eq!(loaded.entries, ledger.entries);
        // A restart right after the run does not run it again.
        assert_eq!(
            loaded.take_due("d", &schedule, day, at("2026-12-20T05:00:00Z")),
            None
        );
    }

    #[test]
    fn malformed_files_start_fresh() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let path = ledger_path(directory.path());
        fs::create_dir_all(path.parent().expect("parent")).expect("directory");
        fs::write(&path, "{not json").expect("write");
        assert_eq!(DigestLedger::load(&path), DigestLedger::default());
        assert_eq!(
            DigestLedger::load(&directory.path().join("missing.json")),
            DigestLedger::default()
        );
    }
}
