//! One-time import of the pre-v2.5 `MEMORY.md` stores.
//!
//! The old files are read without modification and left in place. Each
//! source is imported once; the run is recorded in `migrations.json` so it
//! does not repeat. Imported entries keep their `mem_` ids, tags and
//! `supersedes` links, so a repeated import can never duplicate them.
//!
//! The record of a source in `migrations.json` is the marker that its scope
//! was migrated: [`EntryStore::legacy_migrated`] reads it, so callers can
//! stop reading the old file inline once the store holds its entries.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::entry::{
    Entry, EntryScope, EntryStatus, EntryType, Provenance, Surface, is_valid_tag, normalize_body,
    now_utc, validate_entry,
};
use super::{EntryStore, MAX_SUMMARY_CHARS, ProjectId, write_private_file};
use crate::{MemoryRecord, MemoryScope, MemorySet, read_records_read_only};

const MIGRATIONS_FILE: &str = "migrations.json";
const MIGRATIONS_VERSION: u32 = 1;
const MAX_MIGRATIONS_BYTES: u64 = 256 * 1024;

/// One legacy file to import, and where its entries go.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LegacySource {
    /// The old `MEMORY.md` path.
    pub path: PathBuf,
    /// The scope the old file was written with.
    pub legacy_scope: MemoryScope,
    /// The new area its entries are imported into.
    pub target: EntryScope,
}

/// What one migration run did. Counts only; no entry text.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct MigrationReport {
    /// Sources imported in this run.
    pub sources_imported: usize,
    /// Sources skipped because an earlier run already imported them.
    pub sources_already_done: usize,
    /// Sources with no file on disk (not recorded, so a later run retries).
    pub sources_missing: usize,
    /// Sources that could not be read, or whose entries could not all be
    /// written; not recorded, so a later run retries.
    pub sources_failed: usize,
    /// Entries written to the new store.
    pub imported: usize,
    /// Entries already present with the same id.
    pub already_present: usize,
    /// Entries refused by validation, for example by the secret scanner.
    pub refused: usize,
    /// Valid entries that could not be written (a disk error, say). Their
    /// source is not recorded, so a later run retries them.
    pub write_failures: usize,
}

impl MigrationReport {
    /// Whether this run found nothing to import, refuse or retry.
    #[must_use]
    pub const fn is_quiet(&self) -> bool {
        self.imported == 0
            && self.refused == 0
            && self.write_failures == 0
            && self.sources_failed == 0
    }
}

#[derive(Debug, Default, Deserialize, Serialize)]
struct MigrationLog {
    version: u32,
    sources: BTreeMap<String, MigrationRecord>,
}

#[derive(Debug, Deserialize, Serialize)]
struct MigrationRecord {
    target: String,
    imported: usize,
    refused: usize,
    at: String,
}

impl EntryStore {
    /// Imports the user and project files of a pre-v2.5 [`MemorySet`]:
    /// user memory into the global area, project memory into `project`.
    ///
    /// # Errors
    ///
    /// Returns an error only when the migration record cannot be saved.
    /// Unreadable sources and refused entries are counted in the report.
    pub fn migrate_memory_set(
        &self,
        set: &MemorySet,
        project: &ProjectId,
    ) -> Result<MigrationReport> {
        self.migrate_legacy(&LegacySource::for_memory_set(set, project))
    }

    /// Whether `source` was imported by an earlier run. This is the
    /// per-scope marker: once it is set, the store holds that file's
    /// entries and the old file is no longer read inline.
    #[must_use]
    pub fn legacy_migrated(&self, source: &LegacySource) -> bool {
        self.load_migration_log()
            .sources
            .contains_key(&source_key(source))
    }

    /// What [`Self::migrate_legacy`] would do, without writing anything.
    /// Counts only, like the real run.
    #[must_use]
    pub fn plan_legacy_migration(&self, sources: &[LegacySource]) -> MigrationReport {
        let log = self.load_migration_log();
        let mut report = MigrationReport::default();
        for source in sources {
            if log.sources.contains_key(&source_key(source)) {
                report.sources_already_done += 1;
                continue;
            }
            let records = match read_records_read_only(&source.path, source.legacy_scope) {
                Ok(Some(records)) => records,
                Ok(None) => {
                    report.sources_missing += 1;
                    continue;
                }
                Err(_) => {
                    report.sources_failed += 1;
                    continue;
                }
            };
            report.sources_imported += 1;
            let superseded_by = superseded_by(&records);
            for record in &records {
                let entry = convert_record(record, &source.target, superseded_by.get(&record.id));
                if self.entry_path(&entry).exists() {
                    report.already_present += 1;
                } else if validate_entry(&entry).is_err() {
                    report.refused += 1;
                } else {
                    report.imported += 1;
                }
            }
        }
        report
    }

    /// Imports each legacy source once. Old files are never modified.
    ///
    /// User-scope records become `preference` entries and project-scope
    /// records become `fact` entries, with `writer: user`,
    /// `surface: legacy`. Records longer than a summary keep their full text
    /// as the body.
    ///
    /// # Errors
    ///
    /// Returns an error only when the migration record cannot be saved.
    pub fn migrate_legacy(&self, sources: &[LegacySource]) -> Result<MigrationReport> {
        let mut log = self.load_migration_log();
        let mut report = MigrationReport::default();
        let mut changed = false;
        for source in sources {
            let key = source_key(source);
            if log.sources.contains_key(&key) {
                report.sources_already_done += 1;
                continue;
            }
            let records = match read_records_read_only(&source.path, source.legacy_scope) {
                Ok(Some(records)) => records,
                Ok(None) => {
                    report.sources_missing += 1;
                    continue;
                }
                Err(_) => {
                    report.sources_failed += 1;
                    continue;
                }
            };
            let (imported, refused, write_failures) =
                self.import_records(&records, &source.target, &mut report);
            if write_failures > 0 {
                // Entries already written are skipped by the retry.
                report.sources_failed += 1;
                changed |= imported > 0;
                continue;
            }
            log.sources.insert(
                key,
                MigrationRecord {
                    target: source.target.to_string(),
                    imported,
                    refused,
                    at: super::entry::format_time(now_utc()),
                },
            );
            report.sources_imported += 1;
            changed = true;
        }
        if changed {
            log.version = MIGRATIONS_VERSION;
            let json = serde_json::to_vec_pretty(&log)?;
            write_private_file(&self.root.join(MIGRATIONS_FILE), &json, true)
                .context("failed to record the memory migration")?;
            self.refresh_index();
        }
        Ok(report)
    }

    /// Writes each record as an entry. Returns `(imported, refused,
    /// write_failures)` for this source and adds to the running report.
    /// A record that fails validation is refused for good; a valid record
    /// that cannot be written is a failure the next run retries.
    fn import_records(
        &self,
        records: &[MemoryRecord],
        target: &EntryScope,
        report: &mut MigrationReport,
    ) -> (usize, usize, usize) {
        let superseded_by = superseded_by(records);
        let (mut imported, mut refused, mut failures) = (0, 0, 0);
        for record in records {
            let entry = convert_record(record, target, superseded_by.get(&record.id));
            let path = self.entry_path(&entry);
            if path.exists() {
                report.already_present += 1;
                continue;
            }
            if validate_entry(&entry).is_err() {
                refused += 1;
                continue;
            }
            match self.write_new(&path, &entry) {
                Ok(()) => imported += 1,
                Err(_) => failures += 1,
            }
        }
        report.imported += imported;
        report.refused += refused;
        report.write_failures += failures;
        (imported, refused, failures)
    }

    fn load_migration_log(&self) -> MigrationLog {
        let path = self.root.join(MIGRATIONS_FILE);
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            return MigrationLog::default();
        };
        if !metadata.file_type().is_file() || metadata.len() > MAX_MIGRATIONS_BYTES {
            return MigrationLog::default();
        }
        fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }
}

impl LegacySource {
    /// The two files of a pre-v2.5 [`MemorySet`]: user memory goes to the
    /// global area, project memory to `project`.
    #[must_use]
    pub fn for_memory_set(set: &MemorySet, project: &ProjectId) -> [Self; 2] {
        [
            Self {
                path: set.user.path().to_path_buf(),
                legacy_scope: MemoryScope::User,
                target: EntryScope::Global,
            },
            Self {
                path: set.project.path().to_path_buf(),
                legacy_scope: MemoryScope::Project,
                target: EntryScope::Project(project.clone()),
            },
        ]
    }
}

/// Maps each superseded record id to the record that replaced it.
fn superseded_by(records: &[MemoryRecord]) -> BTreeMap<String, String> {
    records
        .iter()
        .filter_map(|record| Some((record.supersedes.clone()?, record.id.clone())))
        .collect()
}

/// Identifies a source by a digest of its path and target, so the record
/// does not depend on the path text staying printable.
fn source_key(source: &LegacySource) -> String {
    let path = fs::canonicalize(&source.path).unwrap_or_else(|_| source.path.clone());
    let digest = Sha256::digest(
        format!(
            "legacy-memory-v1\0{}\0{}",
            path.to_string_lossy(),
            source.target
        )
        .as_bytes(),
    );
    format!("legacy-v1:{}", &format!("{digest:x}")[..24])
}

fn convert_record(
    record: &MemoryRecord,
    target: &EntryScope,
    superseded_by: Option<&String>,
) -> Entry {
    let (summary, body) = split_content(&record.content);
    let status = if record.retirement.is_some() {
        EntryStatus::Retired
    } else if superseded_by.is_some() {
        EntryStatus::Superseded
    } else {
        EntryStatus::Active
    };
    let mut tags = record
        .tags
        .iter()
        .filter(|tag| is_valid_tag(tag))
        .cloned()
        .collect::<Vec<_>>();
    let mut seen = BTreeSet::new();
    tags.retain(|tag| seen.insert(tag.to_ascii_lowercase()));
    let created = time_from_ms(record.created_at_unix_ms);
    Entry {
        id: record.id.clone(),
        entry_type: match record.scope {
            MemoryScope::User => EntryType::Preference,
            MemoryScope::Project => EntryType::Fact,
        },
        scope: target.clone(),
        status,
        summary,
        body,
        tags,
        links: Vec::new(),
        pinned: false,
        supersedes: record.supersedes.clone(),
        superseded_by: if status == EntryStatus::Superseded {
            superseded_by.cloned()
        } else {
            None
        },
        provenance: Provenance::user(Surface::Legacy),
        created,
        updated: time_from_ms(record.updated_at_unix_ms).max(created),
    }
}

/// Short text becomes the summary alone; longer text gets a truncated
/// summary and keeps the full text as the body. Used for legacy records and
/// for `/memory remember`.
#[must_use]
pub fn split_content(content: &str) -> (String, String) {
    let content = content.trim();
    if content.chars().count() <= MAX_SUMMARY_CHARS {
        return (content.to_owned(), String::new());
    }
    let cut = content
        .char_indices()
        .nth(MAX_SUMMARY_CHARS - 1)
        .map_or(content.len(), |(index, _)| index);
    let summary = format!("{}…", content[..cut].trim_end());
    (summary, normalize_body(content))
}

fn time_from_ms(ms: u64) -> DateTime<Utc> {
    i64::try_from(ms / 1000)
        .ok()
        .and_then(|seconds| DateTime::from_timestamp(seconds, 0))
        .unwrap_or_default()
}
