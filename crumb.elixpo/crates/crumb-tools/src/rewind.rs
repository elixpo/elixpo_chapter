//! Per-turn rewind checkpoints kept in a session's folder.
//!
//! Before Crumb's own write tools change a file during an agent turn, the
//! file's previous content (or the fact that it did not exist) is saved in
//! `<session>/rewind/t-<seq>/`. Rewinding restores those files newest turn
//! first, and only when a file still holds exactly what the agent wrote: a
//! later change by the user is never overwritten. A file the agent created is
//! moved into the checkpoint folder instead of being deleted.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Largest file whose previous content is kept; bigger files are recorded as
/// not restorable.
pub const REWIND_MAX_FILE_BYTES: usize = 1024 * 1024;
/// Turn folders kept per session; older ones are pruned.
const MAX_TURNS: usize = 200;
const MAX_MANIFEST_BYTES: u64 = 512 * 1024;
const REWIND_DIR: &str = "rewind";
const MANIFEST: &str = "manifest.json";
static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);

/// What a file held before the turn first changed it.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum BeforeState {
    /// The file existed; its content is saved in `blob`.
    Existed { blob: String },
    /// The file did not exist.
    Absent,
    /// The file existed but its content was not kept.
    NotRestorable { reason: String },
}

/// One file changed during a turn.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct FileCheckpoint {
    pub path: PathBuf,
    pub before: BeforeState,
    /// Digest of the file after the turn's last successful write to it.
    pub after_digest: Option<String>,
    #[serde(default)]
    pub restored: bool,
}

/// The record of one agent turn.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct TurnManifest {
    pub seq: u64,
    pub started_ms: u64,
    #[serde(default)]
    pub finished: bool,
    /// Whether this turn's exchange is part of the conversation history.
    #[serde(default)]
    pub in_conversation: bool,
    /// Action facts the turn added to the conversation (already redacted).
    #[serde(default)]
    pub added_facts: Vec<String>,
    #[serde(default)]
    pub files: Vec<FileCheckpoint>,
}

/// What a code rewind did.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct RestoreReport {
    pub restored: Vec<PathBuf>,
    /// Files the agent created, moved into the session's rewind folder.
    pub moved_aside: Vec<PathBuf>,
    /// Files left alone, with the reason.
    pub skipped: Vec<(PathBuf, String)>,
}

struct ActiveTurn {
    workspace: PathBuf,
    directory: PathBuf,
    manifest: TurnManifest,
}

/// Shared handle the write tools report to while a turn is running.
#[derive(Clone, Default)]
pub struct TurnCheckpoints {
    active: Arc<Mutex<Option<ActiveTurn>>>,
}

impl TurnCheckpoints {
    /// Starts recording a turn into `session_folder/rewind`.
    ///
    /// # Errors
    ///
    /// Returns an error when the rewind folder cannot be created.
    pub fn begin(&self, workspace: &Path, session_folder: &Path) -> Result<()> {
        let workspace = fs::canonicalize(workspace)
            .with_context(|| format!("failed to resolve workspace `{}`", workspace.display()))?;
        let root = ensure_private_dir(&session_folder.join(REWIND_DIR))?;
        let existing = turn_directories(&root)?;
        prune(&existing);
        let seq = existing.last().map_or(1, |(seq, _)| seq.saturating_add(1));
        let directory = ensure_private_dir(&root.join(format!("t-{seq:08}")))?;
        let manifest = TurnManifest {
            seq,
            started_ms: now_ms(),
            ..TurnManifest::default()
        };
        write_manifest(&directory, &manifest)?;
        *self.lock() = Some(ActiveTurn {
            workspace,
            directory,
            manifest,
        });
        Ok(())
    }

    /// Stops recording. `in_conversation` says whether the turn's exchange
    /// was added to the conversation history.
    ///
    /// # Errors
    ///
    /// Returns an error when the manifest cannot be saved.
    pub fn finish(&self, in_conversation: bool, added_facts: Vec<String>) -> Result<()> {
        let Some(mut turn) = self.lock().take() else {
            return Ok(());
        };
        turn.manifest.finished = true;
        turn.manifest.in_conversation = in_conversation;
        turn.manifest.added_facts = added_facts;
        write_manifest(&turn.directory, &turn.manifest)
    }

    /// Saves a file's content before its first change in this turn. A no-op
    /// when no turn is recording or the write is in another workspace.
    ///
    /// # Errors
    ///
    /// Returns an error when the previous content cannot be saved; the write
    /// should then not happen.
    pub(crate) fn before_write(
        &self,
        workspace: &Path,
        relative: &Path,
        before: Option<&[u8]>,
    ) -> Result<()> {
        let mut guard = self.lock();
        let Some(turn) = guard.as_mut() else {
            return Ok(());
        };
        if turn.workspace != workspace || turn.manifest.files.iter().any(|f| f.path == relative) {
            return Ok(());
        }
        let index = turn.manifest.files.len();
        let state = match before {
            None => BeforeState::Absent,
            Some(content) => {
                if let Some(reason) = not_restorable_reason(relative, content) {
                    BeforeState::NotRestorable {
                        reason: reason.to_owned(),
                    }
                } else {
                    let blob = format!("f{index:05}.bin");
                    write_private_new(&turn.directory.join(&blob), content)?;
                    BeforeState::Existed { blob }
                }
            }
        };
        turn.manifest.files.push(FileCheckpoint {
            path: relative.to_path_buf(),
            before: state,
            after_digest: None,
            restored: false,
        });
        write_manifest(&turn.directory, &turn.manifest)
    }

    /// Records what a successful write left in the file.
    pub(crate) fn after_write(&self, workspace: &Path, relative: &Path, after: &[u8]) {
        let mut guard = self.lock();
        let Some(turn) = guard.as_mut() else {
            return;
        };
        if turn.workspace != workspace {
            return;
        }
        if let Some(file) = turn
            .manifest
            .files
            .iter_mut()
            .find(|file| file.path == relative)
        {
            file.after_digest = Some(digest(after));
            // A manifest that failed to save only loses this file's rewind.
            let _ = write_manifest(&turn.directory, &turn.manifest);
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<ActiveTurn>> {
        self.active.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Why a file's previous content is not kept, if it is not.
fn not_restorable_reason(path: &Path, content: &[u8]) -> Option<&'static str> {
    if crate::checkpoint::credential_sensitive(path, content) {
        Some("secret file, never copied")
    } else if content.len() > REWIND_MAX_FILE_BYTES {
        Some("larger than 1 MB")
    } else if content.contains(&0) || std::str::from_utf8(content).is_err() {
        Some("binary file")
    } else {
        None
    }
}

/// The session's recorded turns, oldest first.
///
/// # Errors
///
/// Returns an error when the rewind folder exists but cannot be read.
pub fn list_turns(session_folder: &Path) -> Result<Vec<TurnManifest>> {
    let root = session_folder.join(REWIND_DIR);
    if !root.is_dir() {
        return Ok(Vec::new());
    }
    Ok(turn_directories(&root)?
        .into_iter()
        .filter_map(|(_, directory)| read_manifest(&directory).ok())
        .collect())
}

/// Index of the first turn at or after the conversation message `back`
/// places from the end (1 is the newest message). Turns from before rewind
/// checkpoints existed, or pruned ones, simply are not in `turns`.
#[must_use]
pub fn first_affected_turn(turns: &[TurnManifest], back: usize) -> usize {
    let mut seen = 0;
    for (index, turn) in turns.iter().enumerate().rev() {
        if turn.in_conversation {
            seen += 1;
            if seen == back {
                return index;
            }
        }
    }
    0
}

/// Files that a code rewind to message `back` would try to restore.
#[must_use]
pub fn files_to_restore(turns: &[TurnManifest], back: usize) -> Vec<PathBuf> {
    let mut paths = turns[first_affected_turn(turns, back)..]
        .iter()
        .flat_map(|turn| &turn.files)
        .filter(|file| !file.restored && file.after_digest.is_some())
        .map(|file| file.path.clone())
        .collect::<Vec<_>>();
    paths.sort();
    paths.dedup();
    paths
}

/// Marks the turns at or after message `back` as no longer part of the
/// conversation, returning the action facts they had added.
///
/// # Errors
///
/// Returns an error when a manifest cannot be saved.
pub fn detach_conversation(session_folder: &Path, back: usize) -> Result<Vec<String>> {
    let root = session_folder.join(REWIND_DIR);
    if !root.is_dir() {
        return Ok(Vec::new());
    }
    let directories = turn_directories(&root)?;
    let turns = directories
        .iter()
        .map(|(_, directory)| read_manifest(directory).unwrap_or_default())
        .collect::<Vec<_>>();
    let mut facts = Vec::new();
    for index in first_affected_turn(&turns, back)..turns.len() {
        let mut turn = turns[index].clone();
        if !turn.in_conversation {
            continue;
        }
        turn.in_conversation = false;
        facts.append(&mut turn.added_facts);
        write_manifest(&directories[index].1, &turn)?;
    }
    Ok(facts)
}

/// Restores the files changed by turns at or after message `back`, newest
/// turn first. Never overwrites a file the user changed after the agent.
///
/// # Errors
///
/// Returns an error when the session's checkpoints cannot be read.
pub fn restore_code(workspace: &Path, session_folder: &Path, back: usize) -> Result<RestoreReport> {
    let workspace = fs::canonicalize(workspace)
        .with_context(|| format!("failed to resolve workspace `{}`", workspace.display()))?;
    let mut report = RestoreReport::default();
    let root = session_folder.join(REWIND_DIR);
    if !root.is_dir() {
        return Ok(report);
    }
    let directories = turn_directories(&root)?;
    let turns = directories
        .iter()
        .map(|(_, directory)| read_manifest(directory).unwrap_or_default())
        .collect::<Vec<_>>();
    let first = first_affected_turn(&turns, back);
    for index in (first..turns.len()).rev() {
        let directory = &directories[index].1;
        let mut turn = turns[index].clone();
        let mut changed = false;
        for file in turn.files.iter_mut().rev() {
            if file.restored || file.after_digest.is_none() {
                continue;
            }
            match restore_file(&workspace, directory, file) {
                Ok(Restored::Written) => report.restored.push(file.path.clone()),
                Ok(Restored::MovedAside) => report.moved_aside.push(file.path.clone()),
                Err(error) => {
                    report
                        .skipped
                        .push((file.path.clone(), format!("{error:#}")));
                    continue;
                }
            }
            file.restored = true;
            changed = true;
        }
        if changed {
            write_manifest(directory, &turn)?;
        }
    }
    report
        .skipped
        .retain(|(path, _)| !report.restored.contains(path) && !report.moved_aside.contains(path));
    report.skipped.sort_by(|left, right| left.0.cmp(&right.0));
    report.skipped.dedup_by(|left, right| left.0 == right.0);
    Ok(report)
}

enum Restored {
    Written,
    MovedAside,
}

fn restore_file(workspace: &Path, directory: &Path, file: &FileCheckpoint) -> Result<Restored> {
    let blob = match &file.before {
        BeforeState::NotRestorable { reason } => bail!("not restorable: {reason}"),
        BeforeState::Existed { blob } => Some(blob),
        BeforeState::Absent => None,
    };
    let target = resolve_target(workspace, &file.path)?;
    let current = match fs::symlink_metadata(&target) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            bail!("no longer a regular file")
        }
        Ok(_) => read_bounded(&target, REWIND_MAX_FILE_BYTES.saturating_mul(16))
            .context("changed since the agent edited it")?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            bail!("deleted since the agent edited it")
        }
        Err(error) => return Err(error).context("cannot be inspected"),
    };
    if Some(digest(&current)) != file.after_digest {
        bail!("changed since the agent edited it");
    }
    if let Some(blob) = blob {
        validate_blob_name(blob)?;
        let content = read_bounded(&directory.join(blob), REWIND_MAX_FILE_BYTES)?;
        replace_file(&target, &content)?;
        return Ok(Restored::Written);
    }
    // The agent created this file: keep it in the session folder, not delete it.
    let removed = ensure_private_dir(&directory.join("removed"))?;
    let aside = removed.join(format!("{}.bin", NEXT_TEMP.fetch_add(1, Ordering::Relaxed)));
    if fs::rename(&target, &aside).is_err() {
        write_private_new(&aside, &current)?;
        if read_bounded(&aside, current.len())? != current {
            bail!("could not keep a copy before moving it aside");
        }
        fs::remove_file(&target).context("could not be moved aside")?;
    }
    Ok(Restored::MovedAside)
}

/// Resolves a workspace-relative path to a location inside the workspace.
fn resolve_target(workspace: &Path, relative: &Path) -> Result<PathBuf> {
    if relative.as_os_str().is_empty()
        || relative.is_absolute()
        || relative.components().any(|component| {
            !matches!(component, Component::Normal(_))
                || matches!(
                    component.as_os_str().to_str(),
                    Some(".git" | ".crumb" | ".ssh")
                )
        })
    {
        bail!("unsafe checkpoint path");
    }
    let parent = relative.parent().unwrap_or_else(|| Path::new(""));
    let resolved = fs::canonicalize(workspace.join(parent)).context("its folder is gone")?;
    if !resolved.starts_with(workspace) {
        bail!("path escapes the workspace");
    }
    Ok(resolved.join(relative.file_name().context("path has no file name")?))
}

/// Replaces `target` with `content` through a temporary file in the same
/// folder, keeping the file's permissions.
fn replace_file(target: &Path, content: &[u8]) -> Result<()> {
    let parent = target.parent().context("file has no folder")?;
    let temporary = parent.join(format!(
        ".crumb-rewind-{}-{}.tmp",
        std::process::id(),
        NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
    ));
    let result = write_and_install(&temporary, target, content);
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result.context("could not be written")
}

fn write_and_install(temporary: &Path, target: &Path, content: &[u8]) -> std::io::Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(temporary)?;
    fs::set_permissions(temporary, fs::metadata(target)?.permissions())?;
    file.write_all(content)?;
    file.sync_all()?;
    fs::rename(temporary, target)
}

fn validate_blob_name(blob: &str) -> Result<()> {
    if blob.is_empty()
        || blob.len() > 32
        || !blob
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '.')
        || blob.starts_with('.')
    {
        bail!("checkpoint data name is invalid");
    }
    Ok(())
}

/// Turn folders (`t-<seq>`) under `root`, oldest first.
fn turn_directories(root: &Path) -> Result<Vec<(u64, PathBuf)>> {
    let mut turns = fs::read_dir(root)
        .with_context(|| format!("failed to read {}", root.display()))?
        .filter_map(std::result::Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter_map(|entry| {
            let name = entry.file_name();
            let seq = name.to_str()?.strip_prefix("t-")?.parse::<u64>().ok()?;
            Some((seq, entry.path()))
        })
        .collect::<Vec<_>>();
    turns.sort_by_key(|(seq, _)| *seq);
    Ok(turns)
}

/// Removes the oldest turn folders so at most `MAX_TURNS - 1` remain before a
/// new one is added. Only Crumb's own checkpoint data is removed.
fn prune(turns: &[(u64, PathBuf)]) {
    let excess = turns.len().saturating_sub(MAX_TURNS.saturating_sub(1));
    for (_, directory) in &turns[..excess] {
        let _ = fs::remove_dir_all(directory);
    }
}

fn read_manifest(directory: &Path) -> Result<TurnManifest> {
    let path = directory.join(MANIFEST);
    let metadata = fs::symlink_metadata(&path).context("missing rewind manifest")?;
    if !metadata.is_file() || metadata.len() > MAX_MANIFEST_BYTES {
        bail!("rewind manifest is not a bounded regular file");
    }
    serde_json::from_slice(&fs::read(&path)?).context("invalid rewind manifest")
}

fn write_manifest(directory: &Path, manifest: &TurnManifest) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(manifest).context("failed to encode rewind manifest")?;
    if bytes.len() > usize::try_from(MAX_MANIFEST_BYTES).unwrap_or(usize::MAX) {
        bail!("rewind manifest exceeds its size limit");
    }
    let temporary = directory.join(format!(
        "{MANIFEST}.{}.tmp",
        NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
    ));
    write_private_new(&temporary, &bytes)?;
    fs::rename(&temporary, directory.join(MANIFEST)).context("failed to save rewind manifest")
}

/// Creates a new file readable only by its owner.
fn write_private_new(path: &Path, content: &[u8]) -> Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .with_context(|| format!("failed to create {}", path.display()))?;
    file.write_all(content)
        .with_context(|| format!("failed to write {}", path.display()))
}

/// Creates `path` (owner-only) if needed; refuses symlinks.
fn ensure_private_dir(path: &Path) -> Result<PathBuf> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            bail!("{} must be a real folder", path.display())
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(path)
                .with_context(|| format!("failed to create {}", path.display()))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
            }
        }
        Err(error) => return Err(error).context("failed to inspect the rewind folder"),
    }
    Ok(path.to_path_buf())
}

fn read_bounded(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let mut content = Vec::new();
    File::open(path)
        .with_context(|| format!("failed to open {}", path.display()))?
        .take(u64::try_from(limit).unwrap_or(u64::MAX).saturating_add(1))
        .read_to_end(&mut content)?;
    if content.len() > limit {
        bail!("larger than expected");
    }
    Ok(content)
}

fn digest(content: &[u8]) -> String {
    format!("{:x}", Sha256::digest(content))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| {
            u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
        })
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use super::{
        BeforeState, TurnCheckpoints, detach_conversation, files_to_restore, list_turns,
        restore_code,
    };

    struct Fixture {
        _dir: tempfile::TempDir,
        workspace: std::path::PathBuf,
        session: std::path::PathBuf,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().expect("temp dir");
        let workspace = fs::canonicalize(dir.path()).expect("canonical");
        let session = workspace.join(".crumb/sessions/crumb/s1");
        fs::create_dir_all(&session).expect("session folder");
        Fixture {
            _dir: dir,
            workspace,
            session,
        }
    }

    /// Simulates a write tool changing `path` to `after` during a turn.
    fn agent_write(turns: &TurnCheckpoints, workspace: &Path, path: &str, after: &str) {
        let target = workspace.join(path);
        let before = fs::read(&target).ok();
        turns
            .before_write(workspace, Path::new(path), before.as_deref())
            .expect("checkpointed");
        fs::write(&target, after).expect("written");
        turns.after_write(workspace, Path::new(path), after.as_bytes());
    }

    fn run_turn(fixture: &Fixture, writes: &[(&str, &str)]) {
        let turns = TurnCheckpoints::default();
        turns
            .begin(&fixture.workspace, &fixture.session)
            .expect("begin");
        for (path, content) in writes {
            agent_write(&turns, &fixture.workspace, path, content);
        }
        turns
            .finish(true, vec![format!("turn wrote {}", writes.len())])
            .expect("finish");
    }

    fn read(fixture: &Fixture, path: &str) -> String {
        fs::read_to_string(fixture.workspace.join(path)).expect("readable")
    }

    #[test]
    fn checkpoint_and_restore_round_trip_newest_first() {
        let fixture = fixture();
        fs::write(fixture.workspace.join("a.txt"), "original").expect("fixture");
        run_turn(
            &fixture,
            &[("a.txt", "turn one"), ("a.txt", "turn one again")],
        );
        run_turn(&fixture, &[("a.txt", "turn two"), ("new.txt", "created")]);
        run_turn(&fixture, &[("a.txt", "turn three")]);

        let turns = list_turns(&fixture.session).expect("listed");
        assert_eq!(turns.len(), 3);
        assert_eq!(
            files_to_restore(&turns, 2),
            vec![
                Path::new("a.txt").to_path_buf(),
                Path::new("new.txt").to_path_buf()
            ]
        );

        // Back to before the second message: turns two and three undone.
        let report = restore_code(&fixture.workspace, &fixture.session, 2).expect("restored");
        assert_eq!(read(&fixture, "a.txt"), "turn one again");
        assert!(!fixture.workspace.join("new.txt").exists());
        assert_eq!(report.moved_aside, vec![Path::new("new.txt").to_path_buf()]);
        assert!(report.skipped.is_empty(), "{:?}", report.skipped);

        // The created file was kept in the session folder, not deleted.
        let kept = fs::read_dir(fixture.session.join("rewind/t-00000002/removed"))
            .expect("removed folder")
            .count();
        assert_eq!(kept, 1);

        // Then all the way back.
        restore_code(&fixture.workspace, &fixture.session, 3).expect("restored");
        assert_eq!(read(&fixture, "a.txt"), "original");
    }

    #[test]
    fn a_later_user_change_is_never_overwritten() {
        let fixture = fixture();
        fs::write(fixture.workspace.join("a.txt"), "original").expect("fixture");
        run_turn(&fixture, &[("a.txt", "agent")]);
        fs::write(fixture.workspace.join("a.txt"), "user edit").expect("user edit");
        let report = restore_code(&fixture.workspace, &fixture.session, 1).expect("ran");
        assert_eq!(read(&fixture, "a.txt"), "user edit");
        assert_eq!(report.skipped.len(), 1);
        assert!(report.skipped[0].1.contains("changed since"));
    }

    #[test]
    fn secrets_binaries_and_large_files_are_not_copied() {
        let fixture = fixture();
        fs::write(fixture.workspace.join(".env"), "TOKEN=abc").expect("fixture");
        fs::write(fixture.workspace.join("blob.bin"), [0_u8, 1, 2]).expect("fixture");
        fs::write(
            fixture.workspace.join("big.txt"),
            "a".repeat(super::REWIND_MAX_FILE_BYTES + 1),
        )
        .expect("fixture");
        run_turn(
            &fixture,
            &[
                (".env", "TOKEN=new"),
                ("blob.bin", "text"),
                ("big.txt", "small"),
            ],
        );
        let turn = &list_turns(&fixture.session).expect("listed")[0];
        assert!(
            turn.files
                .iter()
                .all(|file| matches!(file.before, BeforeState::NotRestorable { .. }))
        );
        let copies = fs::read_dir(fixture.session.join("rewind/t-00000001"))
            .expect("turn folder")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".bin"))
            .count();
        assert_eq!(copies, 0, "no content was copied");
        let report = restore_code(&fixture.workspace, &fixture.session, 1).expect("ran");
        assert_eq!(report.skipped.len(), 3);
        assert_eq!(read(&fixture, ".env"), "TOKEN=new");
    }

    #[cfg(unix)]
    #[test]
    fn checkpoint_files_are_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = fixture();
        fs::write(fixture.workspace.join("a.txt"), "original").expect("fixture");
        run_turn(&fixture, &[("a.txt", "agent")]);
        let folder = fixture.session.join("rewind/t-00000001");
        for name in ["manifest.json", "f00000.bin"] {
            let mode = fs::metadata(folder.join(name))
                .expect("file")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600, "{name}");
        }
    }

    #[test]
    fn writes_outside_a_turn_or_workspace_are_not_recorded() {
        let fixture = fixture();
        let turns = TurnCheckpoints::default();
        turns
            .before_write(&fixture.workspace, Path::new("a.txt"), None)
            .expect("no-op");
        turns
            .begin(&fixture.workspace, &fixture.session)
            .expect("begin");
        turns
            .before_write(Path::new("/elsewhere"), Path::new("a.txt"), None)
            .expect("no-op");
        turns.finish(false, Vec::new()).expect("finish");
        assert_eq!(
            list_turns(&fixture.session).expect("listed")[0].files,
            Vec::new()
        );
    }

    #[test]
    fn conversation_rewind_detaches_turns_and_returns_their_facts() {
        let fixture = fixture();
        fs::write(fixture.workspace.join("a.txt"), "original").expect("fixture");
        run_turn(&fixture, &[("a.txt", "one")]);
        run_turn(&fixture, &[("a.txt", "two")]);
        let facts = detach_conversation(&fixture.session, 1).expect("detached");
        assert_eq!(facts, vec!["turn wrote 1".to_owned()]);
        // A new turn after a conversation-only rewind.
        run_turn(&fixture, &[("a.txt", "three")]);
        // Message 2 from the end is now the first turn: everything is undone.
        restore_code(&fixture.workspace, &fixture.session, 2).expect("restored");
        assert_eq!(read(&fixture, "a.txt"), "original");
    }

    #[test]
    fn code_only_rewind_is_not_applied_twice() {
        let fixture = fixture();
        fs::write(fixture.workspace.join("a.txt"), "original").expect("fixture");
        run_turn(&fixture, &[("a.txt", "one")]);
        restore_code(&fixture.workspace, &fixture.session, 1).expect("restored");
        fs::write(fixture.workspace.join("a.txt"), "one").expect("user retypes it");
        let report = restore_code(&fixture.workspace, &fixture.session, 1).expect("ran");
        assert_eq!(report.restored, Vec::<std::path::PathBuf>::new());
        assert_eq!(read(&fixture, "a.txt"), "one");
    }
}
