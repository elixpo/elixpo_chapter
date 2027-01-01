//! The unified memory store (issue #647, phase 1).
//!
//! One local store per user under `~/.crumb/memory/`:
//!
//! ```text
//! ~/.crumb/memory/
//!   index.json                 derived cache, rebuildable from the files
//!   migrations.json            record of one-time legacy imports
//!   global/<id>.md             the user's global entries
//!   projects/<project-id>/<id>.md
//!   proposals/<global|project-id>/<id>.md
//!   trash/<unix-seconds>-<id>.md   forgotten entries, purged after 7 days
//! ```
//!
//! Each entry is one Markdown file with front matter (see [`Entry`]). The
//! files are the source of truth: `index.json` can always be rebuilt from
//! them. Writes are atomic (temporary file plus rename), files are created
//! `0600` and directories `0700` on Unix.
//!
//! Every write runs [`validate_entry`], which includes the full secret
//! scanner; an entry with a secret is refused, never masked.
//!
//! Memory is guidance, never permission: nothing in this module grants
//! tools, modes or approvals. Only the user makes entries active: direct
//! writes require [`Writer::User`], and agent text enters through
//! [`EntryStore::propose`] and becomes active only through
//! [`EntryStore::accept`].
//!
//! Turns read the store through [`TurnMemory`]: a small index of summaries
//! in each turn and bodies on demand, under fixed byte budgets.
//! `usage.json` records when each entry was last recalled (see
//! [`MemoryUsage`]); it drives the stale hint and the recently-used order.
//! [`EntryStore::plan_export`] renders a project's active rules, decisions
//! and facts as a fenced section of `AGENTS.md` or `CLAUDE.md`.
//!
//! The pre-v2.5 stores (`MemorySet`) are not changed by this module; see
//! [`EntryStore::migrate_memory_set`].

mod distill;
mod entry;
mod export;
mod import;
mod index;
mod migrate;
mod project;
mod reading;
mod review;
mod usage;

#[cfg(test)]
mod export_tests;
#[cfg(test)]
mod reading_tests;
#[cfg(test)]
mod tests;

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use chrono::{DateTime, Duration, Utc};
use directories::BaseDirs;
use sha2::{Digest, Sha256};
use tempfile::Builder;

pub use distill::{
    COMPACTION_MEMORY_INSTRUCTION, Candidate, DISTILL_SYSTEM_PROMPT, DistillInput,
    MAX_COMPACTION_CANDIDATES, MAX_DISTILLED, compaction_memory_prompt, distill_prompt,
    parse_candidates, split_compaction_answer, summary_key,
};
pub use entry::{
    Entry, EntryDraft, EntryScope, EntryStatus, EntryType, MAX_BODY_BYTES, MAX_SOURCE_BYTES,
    MAX_SUMMARY_CHARS, Provenance, Surface, Writer, ensure_no_secrets, is_valid_entry_id,
    validate_entry,
};
pub use export::{
    EXPORT_BEGIN_MARKER, EXPORT_END_MARKER, EXPORTED_TYPES, ExportDigest, ExportPlan, ExportTarget,
    MAX_EXPORT_BYTES, export_root, has_export_block, render_digest, splice_block, unified_diff,
};
pub use import::{
    IMPORT_TAG, ImportCandidate, ImportFormat, ImportRefusal, MAX_IMPORT_CANDIDATES,
    MAX_IMPORT_FILE_BYTES, infer_entry_type, screen_candidate, split_import_file,
};
pub use index::{IndexEntry, MemoryIndex};
pub use migrate::{LegacySource, MigrationReport, split_content};
pub use project::{ProjectId, git_checkout_root, git_main_root, normalize_remote_url};
pub use reading::{
    MAX_RECALL_IDS, MAX_RECALL_MATCHES, MEMORY_GUIDANCE, RECALL_BYTES_PER_TURN, RecallResult,
    TURN_INDEX_BYTES, TurnMemory,
};
pub use review::{
    AUTO_ACCEPT_TYPES, AUTO_APPROVER, MemorySettings, ProposalOutcome, auto_accepts,
    needs_second_confirmation,
};
pub use usage::{DEFAULT_STALE_AFTER_DAYS, EntryUsage, MAX_STALE_AFTER_DAYS, MemoryUsage};

use entry::{MAX_ENTRY_FILE_BYTES, now_utc};

/// Forgotten entries stay in `trash/` this long before [`EntryStore::purge_expired`]
/// deletes them.
pub const TRASH_RETENTION_DAYS: i64 = 7;
/// Most pending proposals one area may hold.
pub const MAX_PENDING_PROPOSALS: usize = 50;

const GLOBAL_DIR: &str = "global";
const PROJECTS_DIR: &str = "projects";
const PROPOSALS_DIR: &str = "proposals";
const TRASH_DIR: &str = "trash";

/// Entries read from one area, plus the files that failed to load.
///
/// A broken file never fails the whole listing, so a caller can show a
/// notice and carry on.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct EntryListing {
    pub entries: Vec<Entry>,
    /// File names (not contents) that could not be parsed or validated.
    pub broken: Vec<String>,
}

/// Handle to the on-disk store rooted at one directory.
#[derive(Clone, Debug)]
pub struct EntryStore {
    root: PathBuf,
}

impl EntryStore {
    /// Opens a store rooted at `root`. Nothing is created until a write.
    #[must_use]
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    /// Opens the user's store at `~/.crumb/memory`.
    ///
    /// # Errors
    ///
    /// Returns an error when the home directory cannot be resolved.
    pub fn discover() -> Result<Self> {
        let home = BaseDirs::new()
            .context("home directory is unavailable")?
            .home_dir()
            .to_path_buf();
        Ok(Self::new(home.join(".crumb/memory")))
    }

    /// The store's root directory.
    #[must_use]
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Writes a new active entry written directly by the user.
    ///
    /// # Errors
    ///
    /// Returns an error when the draft is not user-written, fails validation
    /// (including the secret scan) or cannot be saved.
    pub fn create(&self, mut draft: EntryDraft) -> Result<Entry> {
        require_user(&mut draft)?;
        if draft.supersedes.is_some() {
            bail!("use `update` to supersede a memory entry");
        }
        let entry = self.new_entry(draft, EntryStatus::Active, "m_")?;
        self.write_new(&self.entry_path(&entry), &entry)?;
        self.refresh_index();
        Ok(entry)
    }

    /// Finds an entry by id in the global area or any project area.
    /// Proposals and trash are not searched.
    ///
    /// # Errors
    ///
    /// Returns an error when the id is invalid or the file is broken.
    pub fn read(&self, id: &str) -> Result<Option<Entry>> {
        Ok(self.locate(id)?.map(|(_, entry)| entry))
    }

    /// Like [`Self::read`], but only sees the global area and `project`.
    /// This is the isolation rule for agents: a session never reads another
    /// project's entries.
    ///
    /// # Errors
    ///
    /// Returns an error when the id is invalid or the file is broken.
    pub fn read_visible(&self, project: Option<&ProjectId>, id: &str) -> Result<Option<Entry>> {
        let mut scopes = vec![EntryScope::Global];
        scopes.extend(project.cloned().map(EntryScope::Project));
        for scope in scopes {
            let path = self.area_dir(&scope).join(entry_file_name(id)?);
            if path.exists() {
                return read_entry_file(&path, &scope, false).map(Some);
            }
        }
        Ok(None)
    }

    /// Lists every entry in one area, including superseded and retired
    /// history, sorted by id.
    ///
    /// # Errors
    ///
    /// Returns an error only when the area directory cannot be read.
    pub fn list(&self, scope: &EntryScope) -> Result<EntryListing> {
        list_dir(&self.area_dir(scope), scope, false)
    }

    /// Lists the pending proposals for one area, sorted by id.
    ///
    /// # Errors
    ///
    /// Returns an error only when the proposals directory cannot be read.
    pub fn proposals(&self, scope: &EntryScope) -> Result<EntryListing> {
        list_dir(&self.proposal_dir(scope), scope, true)
    }

    /// Corrects an active entry by superseding it.
    ///
    /// A new active entry is written with `supersedes: <id>`, and the old
    /// one is kept with `status: superseded` and `superseded_by`, so history
    /// is preserved. The draft must be user-written and in the same scope.
    ///
    /// # Errors
    ///
    /// Returns an error when the old entry is missing or not active, the
    /// draft is invalid, or saving fails (the new file is removed again).
    pub fn update(&self, id: &str, mut draft: EntryDraft) -> Result<Entry> {
        require_user(&mut draft)?;
        draft.supersedes = Some(id.to_owned());
        let entry = self.new_entry(draft, EntryStatus::Active, "m_")?;
        self.apply_supersession(&entry)?;
        self.refresh_index();
        Ok(entry)
    }

    /// Moves an entry to `trash/`. It is deleted for good by
    /// [`Self::purge_expired`] after [`TRASH_RETENTION_DAYS`].
    ///
    /// # Errors
    ///
    /// Returns an error when the entry does not exist or cannot be moved.
    pub fn forget(&self, id: &str) -> Result<Entry> {
        let (path, entry) = self
            .locate(id)?
            .with_context(|| format!("memory entry `{id}` was not found"))?;
        let trash = self.root.join(TRASH_DIR);
        ensure_private_dir(&trash)?;
        let target = trash.join(format!("{}-{id}.md", Utc::now().timestamp()));
        fs::rename(&path, &target).context("failed to move memory entry to the trash")?;
        self.refresh_index();
        Ok(entry)
    }

    /// Deletes trashed entries older than [`TRASH_RETENTION_DAYS`].
    ///
    /// # Errors
    ///
    /// Returns an error when the trash cannot be read.
    pub fn purge_expired(&self) -> Result<usize> {
        self.purge_trash(Utc::now() - Duration::days(TRASH_RETENTION_DAYS))
    }

    /// Deletes trashed entries forgotten before `cutoff`. Pass
    /// `Utc::now()` (or later) to empty the trash at once.
    ///
    /// # Errors
    ///
    /// Returns an error when the trash cannot be read.
    pub fn purge_trash(&self, cutoff: DateTime<Utc>) -> Result<usize> {
        let trash = self.root.join(TRASH_DIR);
        if !trash.is_dir() {
            return Ok(0);
        }
        let mut purged = 0;
        for item in fs::read_dir(&trash)? {
            let path = item?.path();
            let forgotten_at = path
                .file_name()
                .and_then(|name| name.to_str())
                .and_then(|name| name.split_once('-'))
                .and_then(|(seconds, _)| seconds.parse::<i64>().ok());
            if forgotten_at.is_some_and(|seconds| seconds <= cutoff.timestamp()) {
                fs::remove_file(&path)?;
                purged += 1;
            }
        }
        Ok(purged)
    }

    /// Adds an agent (or any other) proposal to `proposals/`. It never
    /// becomes active by itself.
    ///
    /// # Errors
    ///
    /// Returns an error when the draft fails validation, the area already
    /// holds [`MAX_PENDING_PROPOSALS`], or `supersedes` names an entry that
    /// is not active in the same scope.
    pub fn propose(&self, mut draft: EntryDraft) -> Result<Entry> {
        draft.provenance.approved_by = None;
        if let Some(old) = &draft.supersedes {
            self.require_active_in(old, &draft.scope)?;
        }
        if self.proposals(&draft.scope)?.entries.len() >= MAX_PENDING_PROPOSALS {
            bail!(
                "memory already has {MAX_PENDING_PROPOSALS} pending proposals; review them first"
            );
        }
        let entry = self.new_entry(draft, EntryStatus::Proposed, "p_")?;
        self.write_new(&self.proposal_path(&entry), &entry)?;
        self.refresh_index();
        Ok(entry)
    }

    /// Accepts a proposal on the user's behalf. It becomes an active entry
    /// with a new `m_` id and `approved_by: user`; a proposal that names
    /// `supersedes` supersedes that entry.
    ///
    /// # Errors
    ///
    /// Returns an error when the proposal is missing, no longer valid, or
    /// cannot be saved.
    pub fn accept(&self, proposal_id: &str) -> Result<Entry> {
        self.accept_as(proposal_id, "user")
    }

    /// Accepts a proposal, recording `approver` (`user`, or
    /// [`AUTO_APPROVER`] for the opt-in auto-accept rule).
    pub(crate) fn accept_as(&self, proposal_id: &str, approver: &str) -> Result<Entry> {
        let (path, proposal) = self
            .locate_proposal(proposal_id)?
            .with_context(|| format!("memory proposal `{proposal_id}` was not found"))?;
        let mut provenance = proposal.provenance;
        provenance.approved_by = Some(approver.to_owned());
        let draft = EntryDraft {
            entry_type: proposal.entry_type,
            scope: proposal.scope,
            summary: proposal.summary,
            body: proposal.body,
            tags: proposal.tags,
            links: proposal.links,
            pinned: proposal.pinned,
            supersedes: proposal.supersedes,
            provenance,
        };
        let mut entry = self.new_entry(draft, EntryStatus::Active, "m_")?;
        entry.created = proposal.created;
        if entry.supersedes.is_some() {
            self.apply_supersession(&entry)?;
        } else {
            self.write_new(&self.entry_path(&entry), &entry)?;
        }
        fs::remove_file(&path).context("failed to remove the accepted proposal")?;
        self.refresh_index();
        Ok(entry)
    }

    /// Rejects a proposal by deleting it. Nothing else changes.
    ///
    /// # Errors
    ///
    /// Returns an error when the proposal is missing or cannot be removed.
    pub fn reject(&self, proposal_id: &str) -> Result<Entry> {
        let (path, proposal) = self
            .locate_proposal(proposal_id)?
            .with_context(|| format!("memory proposal `{proposal_id}` was not found"))?;
        fs::remove_file(&path).context("failed to remove the rejected proposal")?;
        self.refresh_index();
        Ok(proposal)
    }

    fn new_entry(&self, draft: EntryDraft, status: EntryStatus, prefix: &str) -> Result<Entry> {
        let now = now_utc();
        let mut entry = Entry::from_draft(String::new(), draft, status, now);
        validate_entry(&Entry {
            id: format!("{prefix}000000000000"),
            ..entry.clone()
        })?;
        entry.id = self.fresh_id(prefix, &entry)?;
        Ok(entry)
    }

    fn fresh_id(&self, prefix: &str, entry: &Entry) -> Result<String> {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        for _ in 0..16 {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let count = COUNTER.fetch_add(1, Ordering::Relaxed);
            let seed = format!("{nanos}\0{}\0{count}\0{}", process::id(), entry.summary);
            let digest = format!("{:x}", Sha256::digest(seed.as_bytes()));
            let id = format!("{prefix}{}", &digest[..12]);
            if self.locate(&id)?.is_none() && self.locate_proposal(&id)?.is_none() {
                return Ok(id);
            }
        }
        bail!("could not allocate a unique memory entry id")
    }

    /// Writes `entry` as a new entry that supersedes `entry.supersedes`, and
    /// marks the old entry superseded. Rolls the new file back on failure.
    fn apply_supersession(&self, entry: &Entry) -> Result<()> {
        let old_id = entry
            .supersedes
            .as_deref()
            .context("supersession needs an old entry")?;
        let (old_path, mut old) = self.require_active_in(old_id, &entry.scope)?;
        let new_path = self.entry_path(entry);
        self.write_new(&new_path, entry)?;
        old.status = EntryStatus::Superseded;
        old.superseded_by = Some(entry.id.clone());
        old.updated = now_utc().max(old.created);
        if let Err(error) = validate_entry(&old).and_then(|()| write_atomic(&old_path, &old, true))
        {
            let _ = fs::remove_file(&new_path);
            return Err(error).context("failed to mark the old memory entry superseded");
        }
        self.carry_usage(old_id, &entry.id);
        Ok(())
    }

    fn require_active_in(&self, id: &str, scope: &EntryScope) -> Result<(PathBuf, Entry)> {
        let path = self.area_dir(scope).join(entry_file_name(id)?);
        if !path.exists() {
            bail!("memory entry `{id}` is not in {scope}");
        }
        let entry = read_entry_file(&path, scope, false)?;
        if entry.status != EntryStatus::Active {
            bail!(
                "memory entry `{id}` is {} and cannot be superseded",
                entry.status.as_str()
            );
        }
        Ok((path, entry))
    }

    fn locate(&self, id: &str) -> Result<Option<(PathBuf, Entry)>> {
        let name = entry_file_name(id)?;
        for scope in self.scopes()? {
            let path = self.area_dir(&scope).join(&name);
            if path.exists() {
                return read_entry_file(&path, &scope, false).map(|entry| Some((path, entry)));
            }
        }
        Ok(None)
    }

    fn locate_proposal(&self, id: &str) -> Result<Option<(PathBuf, Entry)>> {
        let name = entry_file_name(id)?;
        for scope in self.scopes()? {
            let path = self.proposal_dir(&scope).join(&name);
            if path.exists() {
                return read_entry_file(&path, &scope, true).map(|entry| Some((path, entry)));
            }
        }
        Ok(None)
    }

    /// The global scope plus every project area that exists on disk, from
    /// either `projects/` or `proposals/`.
    ///
    /// # Errors
    ///
    /// Returns an error when a store folder cannot be read.
    pub fn scopes(&self) -> Result<Vec<EntryScope>> {
        let mut scopes = vec![EntryScope::Global];
        for parent in [self.root.join(PROJECTS_DIR), self.root.join(PROPOSALS_DIR)] {
            if !parent.is_dir() {
                continue;
            }
            for item in fs::read_dir(&parent)? {
                let name = item?.file_name();
                if let Some(id) = name.to_str().and_then(ProjectId::parse) {
                    scopes.push(EntryScope::Project(id));
                }
            }
        }
        scopes.sort();
        scopes.dedup();
        Ok(scopes)
    }

    fn area_dir(&self, scope: &EntryScope) -> PathBuf {
        match scope {
            EntryScope::Global => self.root.join(GLOBAL_DIR),
            EntryScope::Project(id) => self.root.join(PROJECTS_DIR).join(id.as_str()),
        }
    }

    fn proposal_dir(&self, scope: &EntryScope) -> PathBuf {
        let area = match scope {
            EntryScope::Global => GLOBAL_DIR,
            EntryScope::Project(id) => id.as_str(),
        };
        self.root.join(PROPOSALS_DIR).join(area)
    }

    fn entry_path(&self, entry: &Entry) -> PathBuf {
        self.area_dir(&entry.scope).join(format!("{}.md", entry.id))
    }

    fn proposal_path(&self, entry: &Entry) -> PathBuf {
        self.proposal_dir(&entry.scope)
            .join(format!("{}.md", entry.id))
    }

    fn write_new(&self, path: &Path, entry: &Entry) -> Result<()> {
        validate_entry(entry)?;
        ensure_private_dir(&self.root)?;
        write_atomic(path, entry, false)
    }

    /// Rebuilds the index after a write. A failure here never fails the
    /// write: the files are the source of truth and the next read rebuilds.
    fn refresh_index(&self) {
        let _ = self.rebuild_index();
    }
}

/// Direct writes are the user's own; they are approved by the user.
fn require_user(draft: &mut EntryDraft) -> Result<()> {
    if draft.provenance.writer != Writer::User {
        bail!("only the user writes active memory; agents use `propose`");
    }
    draft.provenance.approved_by = Some("user".to_owned());
    Ok(())
}

fn entry_file_name(id: &str) -> Result<String> {
    if !is_valid_entry_id(id) {
        bail!("memory entry id `{id}` is invalid");
    }
    Ok(format!("{id}.md"))
}

/// Reads one entry file, refusing symlinks and oversized files, and checks
/// that it sits in the right place for its id, scope and status.
fn read_entry_file(path: &Path, scope: &EntryScope, proposal: bool) -> Result<Entry> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.file_type().is_file() || metadata.len() > MAX_ENTRY_FILE_BYTES {
        bail!("memory entry is not a bounded regular file");
    }
    let entry = Entry::from_markdown(&fs::read_to_string(path)?)?;
    let expected_name = format!("{}.md", entry.id);
    if path.file_name().and_then(|name| name.to_str()) != Some(expected_name.as_str()) {
        bail!("memory entry id does not match its file name");
    }
    if &entry.scope != scope {
        bail!("memory entry scope does not match its folder");
    }
    if proposal != (entry.status == EntryStatus::Proposed) {
        bail!("memory entry status does not match its folder");
    }
    Ok(entry)
}

/// Entry files are visible `*.md` files; temporary files start with a dot.
pub(crate) fn is_entry_file_name(name: &str) -> bool {
    !name.starts_with('.') && Path::new(name).extension().is_some_and(|ext| ext == "md")
}

fn list_dir(dir: &Path, scope: &EntryScope, proposal: bool) -> Result<EntryListing> {
    let mut listing = EntryListing::default();
    if !dir.is_dir() {
        return Ok(listing);
    }
    for item in fs::read_dir(dir)? {
        let path = item?.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if !is_entry_file_name(name) {
            continue;
        }
        match read_entry_file(&path, scope, proposal) {
            Ok(entry) => listing.entries.push(entry),
            Err(_) => listing.broken.push(name.to_owned()),
        }
    }
    listing.entries.sort_by_key(|entry| entry.id.clone());
    listing.broken.sort();
    Ok(listing)
}

/// Atomically writes `entry` to `path` as a `0600` file. With
/// `overwrite == false` an existing file is never replaced.
fn write_atomic(path: &Path, entry: &Entry, overwrite: bool) -> Result<()> {
    write_private_file(path, entry.to_markdown().as_bytes(), overwrite)
}

pub(crate) fn write_private_file(path: &Path, contents: &[u8], overwrite: bool) -> Result<()> {
    let parent = path.parent().context("memory path has no parent")?;
    ensure_private_dir(parent)?;
    let mut temporary = Builder::new().prefix(".entry-").tempfile_in(parent)?;
    set_private_mode(temporary.path(), 0o600)?;
    temporary.write_all(contents)?;
    temporary.as_file_mut().sync_all()?;
    if overwrite {
        temporary.persist(path).map_err(|error| error.error)?;
    } else {
        temporary
            .persist_noclobber(path)
            .map_err(|error| error.error)
            .with_context(|| format!("memory file {} already exists", path.display()))?;
    }
    Ok(())
}

/// Creates `dir` and any missing parents, each one `0700` on Unix.
pub(crate) fn ensure_private_dir(dir: &Path) -> Result<()> {
    if dir.is_dir() {
        return Ok(());
    }
    if let Some(parent) = dir.parent()
        && !parent.as_os_str().is_empty()
    {
        ensure_private_dir(parent)?;
    }
    match fs::create_dir(dir) {
        Ok(()) => set_private_mode(dir, 0o700),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists && dir.is_dir() => Ok(()),
        Err(error) => {
            Err(error).with_context(|| format!("failed to create memory folder {}", dir.display()))
        }
    }
}

#[cfg(unix)]
fn set_private_mode(path: &Path, mode: u32) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
    Ok(())
}

#[cfg(not(unix))]
#[allow(clippy::unnecessary_wraps)]
fn set_private_mode(_path: &Path, _mode: u32) -> Result<()> {
    Ok(())
}
