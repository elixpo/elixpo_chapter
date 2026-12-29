//! `index.json`: a cache of one-line summaries that can always be rebuilt
//! from the entry files.

use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

use anyhow::Result;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{
    Entry, EntryScope, EntryStatus, EntryStore, EntryType, is_entry_file_name, write_private_file,
};

const INDEX_FILE: &str = "index.json";
const INDEX_VERSION: u32 = 1;
const MAX_INDEX_BYTES: u64 = 4 * 1024 * 1024;

/// The derived index of every entry and proposal in the store.
///
/// It holds no bodies, only what a turn index or a picker needs. Losing or
/// corrupting it loses nothing: [`EntryStore::index`] rebuilds it whenever
/// the entry files change.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct MemoryIndex {
    pub version: u32,
    /// Digest of the entry files' names, sizes and modification times.
    pub fingerprint: String,
    pub entries: Vec<IndexEntry>,
    /// How many entry files failed to load. Callers show a notice.
    pub broken: usize,
}

/// One line of the index.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct IndexEntry {
    pub id: String,
    #[serde(rename = "type")]
    pub entry_type: EntryType,
    pub scope: EntryScope,
    pub status: EntryStatus,
    pub summary: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub tainted: bool,
    /// Last update, in Unix seconds.
    pub updated_unix: i64,
}

impl IndexEntry {
    fn from_entry(entry: &Entry) -> Self {
        Self {
            id: entry.id.clone(),
            entry_type: entry.entry_type,
            scope: entry.scope.clone(),
            status: entry.status,
            summary: entry.summary.clone(),
            tags: entry.tags.clone(),
            pinned: entry.pinned,
            tainted: entry.provenance.tainted,
            updated_unix: entry.updated.timestamp(),
        }
    }
}

impl EntryStore {
    /// Returns the index, rebuilding it when `index.json` is missing,
    /// corrupt, from another version, or older than the entry files.
    ///
    /// # Errors
    ///
    /// Returns an error when the store folders cannot be read.
    pub fn index(&self) -> Result<MemoryIndex> {
        let fingerprint = self.fingerprint()?;
        if let Some(cached) = self.load_index()
            && cached.version == INDEX_VERSION
            && cached.fingerprint == fingerprint
        {
            return Ok(cached);
        }
        self.rebuild_index()
    }

    /// Rebuilds the index from the entry files and saves it as
    /// `index.json`. Broken files are counted, not fatal.
    ///
    /// # Errors
    ///
    /// Returns an error when the store folders cannot be read or the index
    /// cannot be saved.
    pub fn rebuild_index(&self) -> Result<MemoryIndex> {
        let mut index = MemoryIndex {
            version: INDEX_VERSION,
            fingerprint: self.fingerprint()?,
            ..MemoryIndex::default()
        };
        for scope in self.scopes()? {
            for listing in [self.list(&scope)?, self.proposals(&scope)?] {
                index.broken += listing.broken.len();
                index
                    .entries
                    .extend(listing.entries.iter().map(IndexEntry::from_entry));
            }
        }
        index
            .entries
            .sort_by_key(|entry| (entry.scope.clone(), entry.id.clone()));
        if self.root.is_dir() {
            let json = serde_json::to_vec_pretty(&index)?;
            write_private_file(&self.root.join(INDEX_FILE), &json, true)?;
        }
        Ok(index)
    }

    fn load_index(&self) -> Option<MemoryIndex> {
        let path = self.root.join(INDEX_FILE);
        let metadata = fs::symlink_metadata(&path).ok()?;
        if !metadata.file_type().is_file() || metadata.len() > MAX_INDEX_BYTES {
            return None;
        }
        serde_json::from_slice(&fs::read(&path).ok()?).ok()
    }

    /// Digest of every entry and proposal file's name, size and mtime.
    fn fingerprint(&self) -> Result<String> {
        let mut files = Vec::new();
        for scope in self.scopes()? {
            for dir in [self.area_dir(&scope), self.proposal_dir(&scope)] {
                collect_file_stamps(&self.root, &dir, &mut files)?;
            }
        }
        files.sort();
        let mut hasher = Sha256::new();
        for line in files {
            hasher.update(line.as_bytes());
            hasher.update(b"\n");
        }
        Ok(format!("{:x}", hasher.finalize()))
    }
}

fn collect_file_stamps(root: &Path, dir: &Path, files: &mut Vec<String>) -> Result<()> {
    if !dir.is_dir() {
        return Ok(());
    }
    for item in fs::read_dir(dir)? {
        let item = item?;
        let name = item.file_name();
        let Some(name) = name.to_str() else { continue };
        if !is_entry_file_name(name) {
            continue;
        }
        let metadata = item.metadata()?;
        let modified = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .unwrap_or_default()
            .as_nanos();
        let relative = item.path();
        let relative = relative.strip_prefix(root).unwrap_or(&relative);
        files.push(format!(
            "{}\0{}\0{modified}",
            relative.display(),
            metadata.len()
        ));
    }
    Ok(())
}
