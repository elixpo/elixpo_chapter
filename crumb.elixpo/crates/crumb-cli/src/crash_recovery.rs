//! Crash recovery for the interactive terminal.
//!
//! Once the terminal has run an agent turn it keeps a marker per process in
//! `~/.crumb/live/`, as two files: `<name>.json` with the workspace, the
//! session, and whether a turn is running, and an empty `<name>.lock` that
//! the process holds an exclusive lock on for as long as it lives. The data
//! is never locked, so any platform can read it; liveness is only probed on
//! the `.lock`. Both go on a clean exit. The operating system drops the lock
//! however the process dies, so at the next start a marker whose `.lock` can
//! be locked belongs to a run that ended without cleaning up (a crash, a
//! killed terminal, running out of memory, a power cut). One whose `.lock`
//! is held belongs to another window that is still open, and is left alone.
//! Half a marker (a `.json` without its `.lock`, or an old `.lock` alone) is
//! what an interrupted clean-up leaves, and is removed.
//!
//! Nothing is resumed on its own. The start screen names what was left
//! unfinished; `/continue` resumes that session and, when a turn was cut
//! off, runs it again with a note to check the workspace first, so finished
//! edits are not made twice. A bare `continue` or `resume` typed as a
//! message does the same, and also picks up the folder's latest session when
//! it was stopped during a turn. `/dismiss` forgets it. Detection only reads
//! a few local files and never touches the network. The interrupted request
//! itself is not copied here: it stays in the session's `interrupted.json`.

use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use crumb_agent::{InputRoute, RouteDecision, RouteReason};
use crumb_core::{BuiltInCommand, InputEvent};
use crumb_history::HistoryMode;
use serde::{Deserialize, Serialize};

use crate::agent_runtime::AgentRuntime;

/// Under `~/.crumb`.
const MARKER_FOLDER: &str = "live";
/// Older markers are deleted instead of offered.
const MAX_MARKER_AGE_SECS: u64 = 7 * 24 * 60 * 60;
/// A `.lock` without data, or a temporary file, younger than this may be
/// one another window is creating right now, so it is kept.
const UNREADABLE_GRACE_SECS: u64 = 60 * 60;

/// The request for the turn `/continue` runs. The interrupted request
/// itself reaches the agent through the resume notes. It must not contain
/// `@`, which would be read as an inline context reference.
const CONTINUE_PROMPT: &str = "\
Crumb stopped unexpectedly (a crash, a closed terminal or a power cut) while \
it was working on the request quoted in the resume notes, so that turn never \
finished. Continue it now. Before changing anything, check the current state \
of the workspace: the files involved, `git status` and `git diff`, and the \
output of anything that was running, because some steps were probably done \
already. Do not redo or duplicate edits that are already in place. Then \
finish the remaining work and end with a short summary of what had already \
been done and what you completed now.";

/// What one running terminal records about itself.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct LiveMarker {
    pid: u32,
    workspace: PathBuf,
    session_id: String,
    /// When the running turn started; `None` between turns.
    #[serde(default)]
    turn_started_unix: Option<u64>,
    updated_unix: u64,
}

/// A session an earlier run left behind when it ended unexpectedly.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Unfinished {
    pub session_id: String,
    /// A turn was running when the run ended.
    pub in_turn: bool,
    /// When the run last recorded anything.
    pub since_unix: u64,
}

/// This process's marker.
struct Tracker {
    /// The data, `<name>.json`.
    path: PathBuf,
    /// The empty file whose lock says this process is alive, `<name>.lock`.
    lock_path: PathBuf,
    pid: u32,
    /// The `.lock`, open and locked from the first turn until a clean exit.
    file: Option<File>,
    marker: Option<LiveMarker>,
    /// Set when the marker cannot be written or locked; tracking then stops
    /// rather than leave a marker a later start would misread.
    disabled: bool,
}

impl Tracker {
    fn new(directory: &Path, pid: u32, stamp: u128) -> Self {
        // The stamp keeps a reused process id from overwriting the marker of
        // an earlier run with the same id.
        let name = format!("{pid}-{stamp}");
        Self {
            path: directory.join(format!("{name}.json")),
            lock_path: directory.join(format!("{name}.lock")),
            pid,
            file: None,
            marker: None,
            disabled: false,
        }
    }

    fn turn_started(&mut self, workspace: &Path, session_id: &str, now: u64) {
        self.record(LiveMarker {
            pid: self.pid,
            workspace: workspace.to_path_buf(),
            session_id: session_id.to_owned(),
            turn_started_unix: Some(now),
            updated_unix: now,
        });
    }

    fn turn_finished(&mut self, session_id: &str, now: u64) {
        let Some(mut marker) = self.marker.clone() else {
            return;
        };
        if marker.session_id != session_id {
            return;
        }
        marker.turn_started_unix = None;
        marker.updated_unix = now;
        self.record(marker);
    }

    /// Writes `marker`, taking the lock first. Failing only stops tracking:
    /// the terminal never fails because of it.
    fn record(&mut self, marker: LiveMarker) {
        if self.disabled {
            return;
        }
        if self.file.is_none() {
            self.file = open_locked(&self.lock_path);
        }
        if self.file.is_none() {
            self.disabled = true;
            return;
        }
        let written = serde_json::to_vec(&marker)
            .is_ok_and(|bytes| write_atomically(&self.path, &bytes).is_ok());
        if written {
            self.marker = Some(marker);
        }
    }

    /// A clean exit: both files go, the data first, so a reader never finds
    /// data whose owner looks dead.
    fn finish(&mut self) {
        if let Some(file) = self.file.take() {
            let _ = fs::remove_file(&self.path);
            drop(file);
            let _ = fs::remove_file(&self.lock_path);
        }
        self.marker = None;
    }
}

fn private_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

/// Opens and locks the `.lock`. Without the lock a later start could not
/// tell this window from a crashed one, so nothing is tracked.
fn open_locked(lock_path: &Path) -> Option<File> {
    if let Some(folder) = lock_path.parent() {
        fs::create_dir_all(folder).ok()?;
    }
    let file = private_options().open(lock_path).ok()?;
    file.try_lock().ok()?;
    Some(file)
}

/// Replaces `path` with `bytes` through a temporary file and a rename, so a
/// reader sees the old data or the new, never half of it.
fn write_atomically(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let temporary = path.with_extension("tmp");
    let mut file = private_options().open(&temporary)?;
    file.write_all(bytes)?;
    // A power cut must still leave the marker behind.
    file.sync_all()?;
    drop(file);
    fs::rename(&temporary, path)
}

/// Whether a live process holds the lock at `lock_path`. A missing or
/// unlockable file counts as not held. Getting the lock means no process
/// holds it; dropping the file lets go at once.
fn lock_held(lock_path: &Path) -> bool {
    File::open(lock_path)
        .is_ok_and(|file| matches!(file.try_lock_shared(), Err(TryLockError::WouldBlock)))
}

fn age_secs(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .ok()
        .and_then(|modified| SystemTime::now().duration_since(modified).ok())
        .map_or(u64::MAX, |age| age.as_secs())
}

/// Removes leftovers no live window owns: a `.lock` without data or a
/// temporary file, once older than the grace period. A `.lock` some window
/// holds is never touched.
fn sweep_leftover(path: &Path) {
    let extension = path.extension().and_then(|extension| extension.to_str());
    let leftover = match extension {
        Some("lock") => !path.with_extension("json").exists() && !lock_held(path),
        Some("tmp") => true,
        _ => false,
    };
    if leftover && age_secs(path) > UNREADABLE_GRACE_SECS {
        let _ = fs::remove_file(path);
    }
}

/// The newest marker in `directory` that a run in `workspace` left behind
/// when it ended without cleaning up. Every such marker is removed, so only
/// one start offers it; so are half markers and week-old ones. Markers of
/// windows that are still open, and of other workspaces, stay.
fn scan(directory: &Path, workspace: &Path, now: u64) -> Option<Unfinished> {
    let mut newest: Option<LiveMarker> = None;
    for entry in fs::read_dir(directory).ok()?.flatten() {
        let path = entry.path();
        if path.extension().is_none_or(|extension| extension != "json") {
            sweep_leftover(&path);
            continue;
        }
        let Some(marker) = claim_if_left_behind(&path, workspace, now) else {
            continue;
        };
        if newest
            .as_ref()
            .is_none_or(|kept| marker.updated_unix > kept.updated_unix)
        {
            newest = Some(marker);
        }
    }
    newest.map(|marker| Unfinished {
        session_id: marker.session_id,
        in_turn: marker.turn_started_unix.is_some(),
        since_unix: marker.updated_unix,
    })
}

/// Removes both files of a marker. The `.lock` handle, if any, is held
/// until the data is gone, so no other start claims it meanwhile.
fn remove_marker(path: &Path, lock: Option<File>) {
    let _ = fs::remove_file(path);
    drop(lock);
    let _ = fs::remove_file(path.with_extension("lock"));
}

fn claim_if_left_behind(path: &Path, workspace: &Path, now: u64) -> Option<LiveMarker> {
    let lock_path = path.with_extension("lock");
    let lock = match File::open(&lock_path) {
        // Data without its lock: a clean-up that was cut short.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            remove_marker(path, None);
            return None;
        }
        Err(_) => return None,
        Ok(lock) => lock,
    };
    // Held by a window that is still open, or locks are unavailable and
    // nothing can be told apart.
    lock.try_lock().ok()?;
    let Some(marker) = fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<LiveMarker>(&bytes).ok())
    else {
        // Writes are atomic, so unreadable data with a free lock is debris.
        remove_marker(path, Some(lock));
        return None;
    };
    if now.saturating_sub(marker.updated_unix) > MAX_MARKER_AGE_SECS {
        remove_marker(path, Some(lock));
        return None;
    }
    if marker.workspace != workspace {
        return None;
    }
    remove_marker(path, Some(lock));
    Some(marker)
}

static TRACKER: Mutex<Option<Tracker>> = Mutex::new(None);
static PENDING: Mutex<Option<Unfinished>> = Mutex::new(None);
static CONTINUE_ON_START: AtomicBool = AtomicBool::new(false);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

/// Whether the command line is `crumb --continue`.
pub(crate) fn continue_requested(arguments: &[String]) -> bool {
    matches!(arguments, [flag] if flag == "--continue")
}

/// Makes the terminal run `/continue` as soon as it starts.
pub(crate) fn continue_on_start() {
    CONTINUE_ON_START.store(true, Ordering::Relaxed);
}

/// Clears this run's marker on a clean exit. A panic keeps it, so the next
/// start offers to continue.
pub(crate) struct LiveGuard(());

impl Drop for LiveGuard {
    fn drop(&mut self) {
        if std::thread::panicking() {
            return;
        }
        if let Some(tracker) = lock(&TRACKER).as_mut() {
            tracker.finish();
        }
    }
}

/// Starts tracking this terminal and looks for a session an earlier run in
/// `workspace` left unfinished, unless a session is being resumed by id.
/// Returns the guard for a clean exit and, after `crumb --continue`, the
/// `/continue` to run first.
pub(crate) fn startup(
    workspace: &Path,
    resuming: bool,
) -> (LiveGuard, Option<crate::ReplSubmission>) {
    let workspace = fs::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
    if let Ok(directory) = crate::hosted::user_crumb_path(MARKER_FOLDER) {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_nanos());
        *lock(&TRACKER) = Some(Tracker::new(&directory, std::process::id(), stamp));
        if !resuming {
            *lock(&PENDING) = scan(&directory, &workspace, now_unix());
        }
    }
    let continuing = CONTINUE_ON_START.load(Ordering::Relaxed);
    if continuing {
        let mut pending = lock(&PENDING);
        if pending.is_none() {
            *pending = latest_session(&workspace);
        }
    }
    let queued = continuing.then(|| {
        crate::ReplSubmission::Input(
            InputEvent::BuiltIn(BuiltInCommand::Reserved("/continue".to_owned())),
            Some("/continue".to_owned()),
        )
    });
    (LiveGuard(()), queued)
}

/// For `crumb --continue` without a crash: the workspace's latest session.
fn latest_session(workspace: &Path) -> Option<Unfinished> {
    let root = crate::agent_runtime::session_root(workspace);
    let latest = crumb_agent::list_sessions(&root)
        .ok()?
        .into_iter()
        .find(|summary| !summary.archived)?;
    Some(Unfinished {
        session_id: latest.id.as_str().to_owned(),
        in_turn: false,
        since_unix: latest.last_event_at_ms / 1_000,
    })
}

/// Records that the terminal started a turn in `session_id`. Does nothing
/// outside the interactive terminal. A new turn also ends any offer to
/// continue: after it, `continue` is a request for the model again.
pub(crate) fn turn_started(workspace: &Path, session_id: &str) {
    *lock(&PENDING) = None;
    if let Some(tracker) = lock(&TRACKER).as_mut() {
        tracker.turn_started(workspace, session_id, now_unix());
    }
}

/// Records that the turn in `session_id` ended, however it ended.
pub(crate) fn turn_finished(session_id: &str) {
    if let Some(tracker) = lock(&TRACKER).as_mut() {
        tracker.turn_finished(session_id, now_unix());
    }
}

/// The start-screen line about an unfinished session, if there is one.
pub(crate) fn startup_notice() -> Option<String> {
    if CONTINUE_ON_START.load(Ordering::Relaxed) {
        return None;
    }
    let pending = lock(&PENDING).clone()?;
    Some(notice_text(&pending, now_unix()))
}

fn notice_text(pending: &Unfinished, now: u64) -> String {
    let ago = ago(now.saturating_sub(pending.since_unix));
    if pending.in_turn {
        format!(
            "◆ Last session ended unexpectedly during a turn ({ago}) · type continue or /continue to pick it up · /dismiss"
        )
    } else {
        format!(
            "◆ Last session ended unexpectedly ({ago}) · type continue or /continue to resume it · /dismiss"
        )
    }
}

fn ago(seconds: u64) -> String {
    match seconds {
        0..60 => "just now".to_owned(),
        60..3_600 => format!("{} min ago", seconds / 60),
        3_600..86_400 => format!("{} h ago", seconds / 3_600),
        _ => {
            let days = seconds / 86_400;
            format!("{days} day{} ago", if days == 1 { "" } else { "s" })
        }
    }
}

/// The session `/continue` would pick up now, if any.
pub(crate) fn pending_session() -> Option<Unfinished> {
    lock(&PENDING).clone()
}

/// Offers `session_id`, just resumed with a turn that never finished, to
/// `/continue` and a bare `continue`.
pub(crate) fn offer_interrupted(session_id: &str, since_unix: u64) {
    *lock(&PENDING) = Some(Unfinished {
        session_id: session_id.to_owned(),
        in_turn: true,
        since_unix,
    });
}

/// Sessions open in another terminal window that is still running, by id.
pub(crate) fn sessions_open_elsewhere() -> BTreeSet<String> {
    crate::hosted::user_crumb_path(MARKER_FOLDER)
        .map(|directory| open_elsewhere(&directory, std::process::id()))
        .unwrap_or_default()
}

fn open_elsewhere(directory: &Path, own_pid: u32) -> BTreeSet<String> {
    let Ok(entries) = fs::read_dir(directory) else {
        return BTreeSet::new();
    };
    entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "json")
        })
        .filter(|path| lock_held(&path.with_extension("lock")))
        .filter_map(|path| serde_json::from_slice::<LiveMarker>(&fs::read(path).ok()?).ok())
        .filter(|marker| marker.pid != own_pid)
        .map(|marker| marker.session_id)
        .collect()
}

/// Whether `input` is a bare `continue` or `resume`, in any case, with
/// optional trailing punctuation. `continue with the refactor` is a request
/// for the model, not this.
pub(crate) fn is_continue_message(input: &str) -> bool {
    let word = input
        .trim()
        .trim_end_matches(['.', '!', '?', '…'])
        .trim_end();
    ["continue", "resume"]
        .iter()
        .any(|bare| word.eq_ignore_ascii_case(bare))
}

/// A bare `continue` typed as a message runs `/continue` when there is
/// something to pick up: the pending offer, or else the folder's latest
/// session when it stopped during a turn and is not open in another window.
/// Returns `false`, leaving the message for the model, when there is none.
pub(crate) fn continue_message(input: &str, context: &mut crate::InputContext<'_>) -> Result<bool> {
    if !is_continue_message(input) {
        return Ok(false);
    }
    let pending = lock(&PENDING)
        .take()
        .or_else(|| latest_interrupted(context.cwd));
    let Some(pending) = pending else {
        return Ok(false);
    };
    let title = crate::session_list::title_of(context.cwd, &pending.session_id);
    writeln!(
        context.writer,
        "{}",
        picked_line(&pending, title.as_deref(), now_unix())
    )?;
    continue_session(&pending, context)?;
    Ok(true)
}

/// The folder's latest session not open elsewhere, when a turn in it never
/// finished.
fn latest_interrupted(cwd: &Path) -> Option<Unfinished> {
    let workspace = fs::canonicalize(cwd).ok()?;
    let root = crate::agent_runtime::session_root(&workspace);
    let elsewhere = sessions_open_elsewhere();
    let latest = crumb_agent::list_sessions(&root)
        .ok()?
        .into_iter()
        .find(|summary| !summary.archived && !elsewhere.contains(summary.id.as_str()))?;
    let turn = crate::session_resume::interrupted_turn(&root.join(latest.id.as_str()))?;
    Some(Unfinished {
        session_id: latest.id.as_str().to_owned(),
        in_turn: true,
        since_unix: turn.started_unix,
    })
}

/// Which session a bare `continue` picked.
fn picked_line(pending: &Unfinished, title: Option<&str>, now: u64) -> String {
    let title = title.map_or(String::new(), |title| format!(" · {title}"));
    let ago = ago(now.saturating_sub(pending.since_unix));
    format!(
        "◆ continue → session {}{title} (stopped {ago})",
        pending.session_id
    )
}

/// `/continue` or `/dismiss`.
pub(crate) fn handles(command: &str) -> bool {
    matches!(command.trim(), "/continue" | "/dismiss")
}

/// Runs `/continue` or `/dismiss`. Either one uses up the offer.
pub(crate) fn run_command(command: &str, context: &mut crate::InputContext<'_>) -> Result<()> {
    let pending = lock(&PENDING).take();
    if command.trim() == "/dismiss" {
        writeln!(context.writer, "{}", dismiss_line(pending.as_ref()))?;
        return Ok(());
    }
    let Some(pending) = pending else {
        writeln!(
            context.writer,
            "◇ Nothing to continue · /sessions lists saved sessions"
        )?;
        return Ok(());
    };
    continue_session(&pending, context)
}

fn dismiss_line(pending: Option<&Unfinished>) -> String {
    pending.map_or_else(
        || "◇ Nothing to dismiss".to_owned(),
        |pending| {
            format!(
                "◆ Dismissed · session {} stays in /sessions",
                pending.session_id
            )
        },
    )
}

fn continue_session(pending: &Unfinished, context: &mut crate::InputContext<'_>) -> Result<()> {
    if context.agent_runtime.is_none() {
        *context.agent_runtime = Some(AgentRuntime::new()?);
    }
    let runtime = context
        .agent_runtime
        .as_mut()
        .context("agent runtime is unavailable")?;
    let continuity = runtime.resume(context.cwd, &pending.session_id)?;
    writeln!(
        context.writer,
        "◆ Resumed session {}{}",
        pending.session_id,
        crate::resume_continuity_suffix(continuity)
    )?;
    crate::write_resume_recap(runtime, context.cwd, context.writer)?;
    let interrupted = runtime.interrupted_request(context.cwd).is_some();
    writeln!(
        context.writer,
        "  {}",
        continue_status(pending.in_turn, interrupted)
    )?;
    if interrupted {
        run_continue_turn(context)?;
    }
    Ok(())
}

/// What `/continue` does next, once the session is resumed.
fn continue_status(in_turn: bool, interrupted: bool) -> &'static str {
    match (in_turn, interrupted) {
        (_, true) => "Picking up the interrupted turn · checking the workspace first",
        (true, false) => "The interrupted request was not saved · say what to do next",
        (false, false) => "Nothing was running when it stopped · say what to do next",
    }
}

fn run_continue_turn(context: &mut crate::InputContext<'_>) -> Result<()> {
    let config = crate::load_effective_agent_config(context.cwd, context.writer)?;
    let mut decision = RouteDecision {
        route: InputRoute::Agent,
        reason: RouteReason::ExplicitAgentPrefix,
        payload: CONTINUE_PROMPT.to_owned(),
        suggestion: None,
    };
    crate::prepare_agent_context(&mut decision, "", context, &config)?;
    let decision = context.command_context.attach_to(decision, &config);
    let terminal = crate::AgentTerminal::from_input(context);
    crate::handle_agent_boundary(
        &decision,
        &config,
        context.cwd,
        context.agent_runtime,
        context.renderer,
        context.writer,
        &terminal,
    )?;
    crate::record_history(
        context.history,
        "/continue",
        context.cwd,
        context.platform,
        HistoryMode::Agent,
        None,
        context.writer,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_marker(path: &Path) -> LiveMarker {
        serde_json::from_slice(&fs::read(path).expect("marker")).expect("marker json")
    }

    /// Closes the marker the way a crash does: the lock goes, the file stays.
    /// It unlocks before closing because a child process another test is
    /// starting holds a copy of every open file until it runs its command,
    /// and that copy would keep the lock for a moment after a plain close.
    fn crash(tracker: &mut Tracker) {
        if let Some(file) = tracker.file.take() {
            let _ = file.unlock();
        }
    }

    #[test]
    fn marker_follows_turns_and_goes_on_a_clean_exit() {
        let directory = tempfile::tempdir().expect("directory");
        let mut tracker = Tracker::new(directory.path(), 41, 1);
        assert!(!tracker.path.exists());

        tracker.turn_started(Path::new("/work"), "crumb-1", 100);
        let marker = read_marker(&tracker.path);
        assert_eq!(marker.session_id, "crumb-1");
        assert_eq!(marker.turn_started_unix, Some(100));

        tracker.turn_finished("crumb-other", 150);
        assert_eq!(read_marker(&tracker.path).turn_started_unix, Some(100));

        tracker.turn_finished("crumb-1", 200);
        let marker = read_marker(&tracker.path);
        assert_eq!(marker.turn_started_unix, None);
        assert_eq!(marker.updated_unix, 200);

        tracker.finish();
        assert!(!tracker.path.exists());
    }

    #[test]
    fn an_open_sibling_window_is_not_a_crash() {
        let directory = tempfile::tempdir().expect("directory");
        let workspace = Path::new("/work");
        let mut sibling = Tracker::new(directory.path(), 42, 1);
        sibling.turn_started(workspace, "crumb-2", 100);

        assert_eq!(scan(directory.path(), workspace, 160), None);
        assert!(sibling.path.exists());
    }

    #[test]
    fn a_crash_during_a_turn_is_offered_once() {
        let directory = tempfile::tempdir().expect("directory");
        let workspace = Path::new("/work");
        let mut tracker = Tracker::new(directory.path(), 43, 1);
        tracker.turn_started(workspace, "crumb-3", 100);
        crash(&mut tracker);

        let found = scan(directory.path(), workspace, 820).expect("left behind");
        assert_eq!(
            found,
            Unfinished {
                session_id: "crumb-3".to_owned(),
                in_turn: true,
                since_unix: 100,
            }
        );
        assert!(!tracker.path.exists());
        assert_eq!(scan(directory.path(), workspace, 820), None);
    }

    #[test]
    fn a_crash_between_turns_offers_only_the_session() {
        let directory = tempfile::tempdir().expect("directory");
        let workspace = Path::new("/work");
        let mut tracker = Tracker::new(directory.path(), 44, 1);
        tracker.turn_started(workspace, "crumb-4", 100);
        tracker.turn_finished("crumb-4", 130);
        crash(&mut tracker);

        let found = scan(directory.path(), workspace, 200).expect("left behind");
        assert!(!found.in_turn);
        assert_eq!(found.since_unix, 130);
    }

    #[test]
    fn other_workspaces_keep_their_markers_and_old_ones_go() {
        let directory = tempfile::tempdir().expect("directory");
        let mut elsewhere = Tracker::new(directory.path(), 45, 1);
        elsewhere.turn_started(Path::new("/other"), "crumb-5", 100);
        crash(&mut elsewhere);
        assert_eq!(scan(directory.path(), Path::new("/work"), 200), None);
        assert!(elsewhere.path.exists());

        let mut old = Tracker::new(directory.path(), 46, 1);
        old.turn_started(Path::new("/work"), "crumb-6", 100);
        crash(&mut old);
        let week_later = 100 + MAX_MARKER_AGE_SECS + 1;
        assert_eq!(scan(directory.path(), Path::new("/work"), week_later), None);
        assert!(!old.path.exists());
    }

    #[test]
    fn the_newest_left_behind_session_wins() {
        let directory = tempfile::tempdir().expect("directory");
        let workspace = Path::new("/work");
        for (pid, session, at) in [(47, "crumb-old", 100), (48, "crumb-new", 300)] {
            let mut tracker = Tracker::new(directory.path(), pid, 1);
            tracker.turn_started(workspace, session, at);
            crash(&mut tracker);
        }
        let found = scan(directory.path(), workspace, 400).expect("left behind");
        assert_eq!(found.session_id, "crumb-new");
        assert_eq!(fs::read_dir(directory.path()).expect("dir").count(), 0);
    }

    #[test]
    fn notice_names_the_interrupted_turn_and_the_commands() {
        let mut pending = Unfinished {
            session_id: "crumb-7".to_owned(),
            in_turn: true,
            since_unix: 1_000,
        };
        assert_eq!(
            notice_text(&pending, 1_000 + 12 * 60),
            "◆ Last session ended unexpectedly during a turn (12 min ago) · type continue or /continue to pick it up · /dismiss"
        );
        pending.in_turn = false;
        assert_eq!(
            notice_text(&pending, 1_000 + 3 * 3_600),
            "◆ Last session ended unexpectedly (3 h ago) · type continue or /continue to resume it · /dismiss"
        );
        assert_eq!(ago(5), "just now");
        assert_eq!(ago(86_400), "1 day ago");
        assert_eq!(ago(3 * 86_400), "3 days ago");
    }

    #[test]
    fn continue_prompt_asks_to_check_the_workspace_before_redoing_work() {
        assert!(!CONTINUE_PROMPT.contains('@'));
        assert!(CONTINUE_PROMPT.contains("check the current state"));
        assert!(CONTINUE_PROMPT.contains("Do not redo or duplicate edits"));
        assert_eq!(
            continue_status(true, true),
            "Picking up the interrupted turn · checking the workspace first"
        );
        assert_eq!(
            continue_status(false, false),
            "Nothing was running when it stopped · say what to do next"
        );
        assert_eq!(
            continue_status(true, false),
            "The interrupted request was not saved · say what to do next"
        );
    }

    #[test]
    fn dismiss_and_commands_are_recognised() {
        assert!(handles("/continue"));
        assert!(handles("/dismiss"));
        assert!(!handles("/continued"));
        assert_eq!(dismiss_line(None), "◇ Nothing to dismiss");
        let pending = Unfinished {
            session_id: "crumb-8".to_owned(),
            in_turn: true,
            since_unix: 0,
        };
        assert_eq!(
            dismiss_line(Some(&pending)),
            "◆ Dismissed · session crumb-8 stays in /sessions"
        );
    }

    #[test]
    fn a_bare_continue_message_is_recognised_and_requests_are_not() {
        for input in [
            "continue",
            "Continue",
            "  CONTINUE  ",
            "continue.",
            "continue!",
            "continue?",
            "continue…",
            "resume",
            "Resume.",
        ] {
            assert!(is_continue_message(input), "{input:?}");
        }
        for input in [
            "continue with the refactor",
            "please continue",
            "continue please",
            "continued",
            "resume the build",
            "/continue",
            "keep going",
            "",
        ] {
            assert!(!is_continue_message(input), "{input:?}");
        }
    }

    #[test]
    fn the_picked_session_is_named() {
        let pending = Unfinished {
            session_id: "crumb-9".to_owned(),
            in_turn: true,
            since_unix: 1_000,
        };
        assert_eq!(
            picked_line(&pending, Some("Fix the login test"), 1_000 + 5 * 60),
            "◆ continue → session crumb-9 · Fix the login test (stopped 5 min ago)"
        );
        assert_eq!(
            picked_line(&pending, None, 1_030),
            "◆ continue → session crumb-9 (stopped just now)"
        );
    }

    #[test]
    fn windows_still_open_elsewhere_are_found_but_not_this_one_or_crashed_ones() {
        let directory = tempfile::tempdir().expect("directory");
        let workspace = Path::new("/work");
        let mut open = Tracker::new(directory.path(), 50, 1);
        open.turn_started(workspace, "crumb-open", 100);
        let mut crashed = Tracker::new(directory.path(), 51, 1);
        crashed.turn_started(workspace, "crumb-crashed", 100);
        crash(&mut crashed);

        let found = open_elsewhere(directory.path(), 99);
        assert_eq!(found, BTreeSet::from(["crumb-open".to_owned()]));
        assert_eq!(open_elsewhere(directory.path(), 50), BTreeSet::new());
        // Looking never claims a marker.
        assert!(crashed.path.exists());
        assert!(open.path.exists());
    }

    #[test]
    fn half_markers_are_debris_and_new_lock_files_are_kept() {
        let directory = tempfile::tempdir().expect("directory");
        let workspace = Path::new("/work");
        let mut orphan = Tracker::new(directory.path(), 52, 1);
        orphan.turn_started(workspace, "crumb-orphan", 100);
        crash(&mut orphan);
        fs::remove_file(&orphan.lock_path).expect("lock removed");

        let starting = directory.path().join("53-1.lock");
        fs::write(&starting, b"").expect("lock only");

        assert_eq!(scan(directory.path(), workspace, 200), None);
        assert!(!orphan.path.exists());
        assert!(starting.exists());
    }

    #[test]
    fn data_is_written_whole_and_readable_while_locked() {
        let directory = tempfile::tempdir().expect("directory");
        let mut tracker = Tracker::new(directory.path(), 54, 1);
        tracker.turn_started(Path::new("/work"), "crumb-10", 100);
        assert!(lock_held(&tracker.lock_path));
        assert_eq!(read_marker(&tracker.path).session_id, "crumb-10");
        assert!(!tracker.path.with_extension("tmp").exists());
        crash(&mut tracker);
        assert!(!lock_held(&tracker.lock_path));
    }

    #[test]
    fn only_a_bare_continue_flag_continues() {
        assert!(continue_requested(&["--continue".to_owned()]));
        assert!(!continue_requested(&[]));
        assert!(!continue_requested(&[
            "--continue".to_owned(),
            "extra".to_owned()
        ]));
        assert!(!continue_requested(&["--resume".to_owned()]));
    }
}
