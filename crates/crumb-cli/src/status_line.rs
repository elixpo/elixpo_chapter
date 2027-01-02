//! The user-configured status line in the fullscreen footer.
//!
//! `status_line.command` in `.crumb/agent.json` names a command that Crumb
//! runs through the platform shell (`sh -c`, or `cmd /S /C` on Windows, with
//! its quotes kept) with a
//! JSON description of the session on stdin. The first line of its stdout
//! replaces the footer's context meter.
//!
//! The command never blocks startup or rendering: it runs on a background
//! thread, is killed after [`TIMEOUT`], and its last output is cached. It is
//! refreshed when a turn ends, when the folder changes, and otherwise at most
//! every [`MIN_INTERVAL`]. Any failure (it cannot start, exits non-zero,
//! times out, or prints nothing) silently brings back the default footer.
//!
//! The command is the user's own configuration and runs in their interactive
//! context, like a shell prompt hook: it is not an agent tool, so it is
//! neither sandboxed nor gated by approval.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use crumb_ui::FooterItem;
use serde::Serialize;

use crate::shell_command::shell_command;
use crate::unsandboxed_scripts::{Launch, changed_files};

/// How long the command may run before it is killed.
pub(crate) const TIMEOUT: Duration = Duration::from_millis(500);
/// Unforced refreshes happen at most this often.
pub(crate) const MIN_INTERVAL: Duration = Duration::from_secs(3);
/// Only this much of the command's stdout is read.
const MAX_OUTPUT: u64 = 16 * 1024;

pub(crate) type FooterItems = Vec<(FooterItem, String)>;
type Redraw = Box<dyn Fn(FooterItems) + Send + Sync>;

/// What the status-line command receives on stdin.
#[derive(Clone, Debug, Default, Serialize)]
pub(crate) struct Payload {
    pub cwd: PathBuf,
    pub workspace: PathBuf,
    pub model: ModelInfo,
    pub mode: String,
    pub effort: String,
    pub session_id: Option<String>,
    pub context_tokens: u64,
    pub context_budget_tokens: u64,
    pub git_branch: Option<String>,
    pub version: String,
}

/// The selected text model.
#[derive(Clone, Debug, Default, Serialize)]
pub(crate) struct ModelInfo {
    /// Provider model identifier, when a route is selected.
    pub id: Option<String>,
    /// The model pack label shown in the footer.
    pub display_name: Option<String>,
}

struct State {
    /// The last default footer, so a finished run can redraw it.
    base: FooterItems,
    width: u16,
    command: Option<String>,
    cwd: Option<PathBuf>,
    output: Option<String>,
    last_run: Option<Instant>,
    running: bool,
    /// A refresh was asked for (turn end) and has not started yet.
    forced: bool,
    session_id: Option<String>,
}

static STATE: Mutex<State> = Mutex::new(State {
    base: Vec::new(),
    width: 0,
    command: None,
    cwd: None,
    output: None,
    last_run: None,
    running: false,
    forced: false,
    session_id: None,
});
static REDRAW: Mutex<Option<Redraw>> = Mutex::new(None);
/// Only the fullscreen footer shows a status line.
static ENABLED: AtomicBool = AtomicBool::new(false);

fn state() -> std::sync::MutexGuard<'static, State> {
    STATE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Turns the status line on; call before the first fullscreen footer.
pub(crate) fn enable() {
    ENABLED.store(true, Ordering::Relaxed);
}

/// Whether the session runs in the full-screen view, which enables the
/// status line.
pub(crate) fn full_screen() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

/// Sets how a finished run redraws the footer, and draws any output that
/// arrived before it was set.
pub(crate) fn attach(redraw: Redraw) {
    let mut slot = REDRAW
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let early = {
        let state = state();
        state
            .output
            .as_deref()
            .map(|output| compose(state.base.clone(), Some(output)))
    };
    if let Some(items) = early {
        redraw(items);
    }
    *slot = Some(redraw);
}

/// Asks for a refresh on the next footer update, bypassing the interval.
pub(crate) fn refresh_soon(session_id: Option<&str>) {
    let mut state = state();
    state.forced = true;
    state.session_id = session_id.map(str::to_owned);
}

/// The session id last noted by [`refresh_soon`].
pub(crate) fn session_id() -> Option<String> {
    state().session_id.clone()
}

/// Applies the cached status line to the default footer `base`, starting a
/// background refresh when one is due. Never waits for the command.
pub(crate) fn footer_items(
    base: FooterItems,
    command: Option<&str>,
    payload: impl FnOnce() -> Payload,
    width: u16,
) -> FooterItems {
    let command = command
        .map(str::trim)
        .filter(|command| !command.is_empty() && ENABLED.load(Ordering::Relaxed));
    let mut state = state();
    let Some(command) = command else {
        state.command = None;
        state.output = None;
        return base;
    };
    let payload = payload();
    let changed =
        state.command.as_deref() != Some(command) || state.cwd.as_deref() != Some(&payload.cwd);
    if changed {
        // Output for another folder or command would be stale.
        state.output = None;
    }
    let due = changed
        || state.forced
        || state
            .last_run
            .is_none_or(|last| last.elapsed() >= MIN_INTERVAL);
    state.base.clone_from(&base);
    state.width = width;
    state.command = Some(command.to_owned());
    state.cwd = Some(payload.cwd.clone());
    if due && !state.running {
        state.running = true;
        state.forced = false;
        state.last_run = Some(Instant::now());
        state.running = spawn_refresh(command.to_owned(), payload);
    }
    compose(base, state.output.as_deref())
}

fn compose(mut items: FooterItems, output: Option<&str>) -> FooterItems {
    crumb_ui::apply_status_line(&mut items, output);
    items
}

/// Starts a background run; `false` when no thread could be started.
fn spawn_refresh(command: String, payload: Payload) -> bool {
    std::thread::Builder::new()
        .name("crumb-status-line".to_owned())
        .spawn(move || finish_refresh(&command, &payload))
        .is_ok()
}

fn finish_refresh(command: &str, payload: &Payload) {
    let width = usize::from(state().width.saturating_sub(2));
    let output = run_command(command, payload, TIMEOUT)
        .and_then(|output| crumb_ui::sanitize_status_line(&output, width));
    let redraw = {
        let mut state = state();
        state.running = false;
        let current =
            state.command.as_deref() == Some(command) && state.cwd.as_ref() == Some(&payload.cwd);
        if !current || state.output == output {
            None
        } else {
            state.output.clone_from(&output);
            Some(compose(state.base.clone(), output.as_deref()))
        }
    };
    if let Some(items) = redraw
        && let Some(redraw) = REDRAW
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
    {
        redraw(items);
    }
}

/// Runs `command` with `payload` on stdin and returns its stdout, or `None`
/// if it cannot start, exits unsuccessfully, outlives `timeout` (it is
/// then killed), or runs a script that changed during an agent turn.
pub(crate) fn run_command(command: &str, payload: &Payload, timeout: Duration) -> Option<String> {
    // Not run while a script it runs changed during an agent turn and waits
    // for the user; the default footer shows instead.
    if !changed_files(Launch::Shell(command), &payload.cwd).is_empty() {
        return None;
    }
    let mut child = shell_command(command)
        .current_dir(&payload.cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    if let Some(mut stdin) = child.stdin.take() {
        let json = serde_json::to_vec(payload).unwrap_or_default();
        // A command that ignores stdin may close it early; that is fine.
        let _ = stdin.write_all(&json);
    }
    let (sender, receiver) = mpsc::channel();
    if let Some(stdout) = child.stdout.take() {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = stdout.take(MAX_OUTPUT).read_to_end(&mut bytes);
            let _ = sender.send(bytes);
        });
    }
    let started = Instant::now();
    let status = loop {
        if let Ok(Some(status)) = child.try_wait() {
            break status;
        }
        if started.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    if !status.success() {
        return None;
    }
    // A background process may keep stdout open; do not wait on it long.
    let remaining = timeout
        .saturating_sub(started.elapsed())
        .max(Duration::from_millis(50));
    let bytes = receiver.recv_timeout(remaining).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;

    fn payload(cwd: &Path) -> Payload {
        Payload {
            cwd: cwd.to_path_buf(),
            workspace: cwd.to_path_buf(),
            model: ModelInfo {
                id: Some("openai-fast".to_owned()),
                display_name: Some("Quick Crumb".to_owned()),
            },
            mode: "auto".to_owned(),
            effort: "default".to_owned(),
            session_id: Some("s-1".to_owned()),
            context_tokens: 1_234,
            context_budget_tokens: 64_000,
            git_branch: Some("main".to_owned()),
            version: "1.2.3".to_owned(),
        }
    }

    #[test]
    fn payload_has_the_documented_fields() {
        let value = serde_json::to_value(payload(Path::new("/work/app"))).expect("json");

        assert_eq!(value["cwd"], "/work/app");
        assert_eq!(value["workspace"], "/work/app");
        assert_eq!(value["model"]["id"], "openai-fast");
        assert_eq!(value["model"]["display_name"], "Quick Crumb");
        assert_eq!(value["mode"], "auto");
        assert_eq!(value["effort"], "default");
        assert_eq!(value["session_id"], "s-1");
        assert_eq!(value["context_tokens"], 1_234);
        assert_eq!(value["context_budget_tokens"], 64_000);
        assert_eq!(value["git_branch"], "main");
        assert_eq!(value["version"], "1.2.3");

        let unknown = serde_json::to_value(Payload::default()).expect("json");
        assert!(unknown["git_branch"].is_null());
        assert!(unknown["session_id"].is_null());
    }

    #[cfg(unix)]
    #[test]
    fn the_command_reads_the_payload_on_stdin() {
        let root = tempfile::tempdir().expect("tempdir");
        let output = run_command(
            "cat > payload.json; echo ok",
            &payload(root.path()),
            Duration::from_secs(5),
        );

        assert_eq!(output.as_deref(), Some("ok\n"));
        let event: serde_json::Value = serde_json::from_slice(
            &std::fs::read(root.path().join("payload.json")).expect("payload written"),
        )
        .expect("json");
        assert_eq!(event["model"]["display_name"], "Quick Crumb");
    }

    #[cfg(unix)]
    #[test]
    fn slow_or_failing_commands_give_nothing() {
        let root = tempfile::tempdir().expect("tempdir");
        let started = Instant::now();

        assert_eq!(
            run_command("sleep 5; echo late", &payload(root.path()), TIMEOUT),
            None
        );
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(
            run_command("echo nope; exit 1", &payload(root.path()), TIMEOUT),
            None
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_commands_keep_their_quotes() {
        let root = tempfile::tempdir().expect("tempdir");
        let output = run_command(
            r#"echo "main | 3 files""#,
            &payload(root.path()),
            Duration::from_secs(5),
        );

        assert_eq!(
            output.as_deref().map(str::trim_end),
            Some(r#""main | 3 files""#)
        );
    }
}
