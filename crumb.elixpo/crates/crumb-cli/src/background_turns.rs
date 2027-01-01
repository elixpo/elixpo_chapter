//! Agent turns moved to the background with Ctrl+B or `/background`, and
//! the notices that reach the prompt while nothing runs.
//!
//! A backgrounded turn keeps running on its own thread. This registry
//! remembers each one for the rest of the process: the prompt says when it
//! ends, with its reply, and the agent's context and `check_background`
//! list it by id. Background shell jobs that end while the prompt is idle
//! get their status line the same way, instead of waiting for the next
//! turn. Replies stay in memory; nothing here is written to disk.

use std::fmt::Write as _;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::thread;
use std::time::{Duration, Instant};

use crumb_core::redact_sensitive_text;

use crate::running::SessionJobsSlot;

/// Reply lines shown in the notice when a background turn ends.
const REPLY_PREVIEW_LINES: usize = 6;
/// Longest request shown next to a turn's id, in characters.
const REQUEST_CHARS: usize = 60;
/// Lines of a reply `check_background` returns.
const REPLY_TAIL_LINES: usize = 60;
/// How often the idle watcher looks for background jobs that ended.
const WATCH_INTERVAL: Duration = Duration::from_secs(1);

#[derive(Clone, Debug, PartialEq, Eq)]
enum TurnState {
    Running,
    Finished {
        ok: bool,
        /// The reply, or the error when the turn failed.
        text: String,
        after: Duration,
    },
}

struct Turn {
    id: String,
    request: String,
    started: Instant,
    state: TurnState,
}

struct Registry {
    turns: Vec<Turn>,
    /// Notices not shown yet, oldest first.
    pending: Vec<String>,
}

static REGISTRY: Mutex<Registry> = Mutex::new(Registry {
    turns: Vec::new(),
    pending: Vec::new(),
});

/// Set while a foreground turn runs; it shows job endings itself.
static TURN_ACTIVE: AtomicBool = AtomicBool::new(false);
/// Set by the interactive shell, the only place that shows idle notices;
/// elsewhere (the editor server, `crumb exec`) job endings stay for the
/// next turn.
static IDLE_PROMPT: AtomicBool = AtomicBool::new(false);

/// The interactive shell shows idle notices from now on.
pub(crate) fn enable_idle_notices() {
    IDLE_PROMPT.store(true, Ordering::Release);
}

fn registry() -> MutexGuard<'static, Registry> {
    REGISTRY.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Records a turn that just moved to the background as job `id`.
pub(crate) fn started(id: &str, request: &str) {
    registry().turns.push(Turn {
        id: id.to_owned(),
        request: request_preview(request),
        started: Instant::now(),
        state: TurnState::Running,
    });
}

/// Records how background turn `id` ended and queues its notice: the reply
/// when it succeeded, the error when it failed.
pub(crate) fn finished(id: &str, outcome: Result<String, String>) {
    let mut registry = registry();
    let Some(turn) = registry.turns.iter_mut().find(|turn| turn.id == id) else {
        return;
    };
    let (ok, text) = match outcome {
        Ok(reply) => (true, reply.trim().to_owned()),
        Err(error) => (false, redact_sensitive_text(&error).0),
    };
    turn.state = TurnState::Finished {
        ok,
        text,
        after: turn.started.elapsed(),
    };
    let notice = finished_notice(turn);
    registry.pending.push(notice);
    drop(registry);
    crate::delegation::break_signal().store(true, Ordering::Release);
}

/// Whether a turn the user moved to the background is still running.
pub(crate) fn any_running() -> bool {
    registry()
        .turns
        .iter()
        .any(|turn| turn.state == TurnState::Running)
}

/// Queues a one-line notice for the prompt and wakes it.
pub(crate) fn push(notice: String) {
    registry().pending.push(notice);
    crate::delegation::break_signal().store(true, Ordering::Release);
}

/// The notices not shown yet, oldest first.
pub(crate) fn take_notices() -> Vec<String> {
    std::mem::take(&mut registry().pending)
}

/// Marks a foreground turn as running for the life of the guard.
pub(crate) struct ForegroundTurn;

impl ForegroundTurn {
    pub(crate) fn start() -> Self {
        TURN_ACTIVE.store(true, Ordering::Release);
        Self
    }
}

impl Drop for ForegroundTurn {
    fn drop(&mut self) {
        TURN_ACTIVE.store(false, Ordering::Release);
    }
}

fn finished_notice(turn: &Turn) -> String {
    let TurnState::Finished { ok, text, after } = &turn.state else {
        return String::new();
    };
    let outcome = if *ok { "finished" } else { "failed" };
    let mut notice = format!(
        "Background turn {} {outcome} after {} · \"{}\"",
        turn.id,
        duration_label(*after),
        turn.request
    );
    let lines = text.lines().collect::<Vec<_>>();
    for line in lines.iter().take(REPLY_PREVIEW_LINES) {
        notice.push_str("\n  ");
        notice.push_str(line);
    }
    if lines.len() > REPLY_PREVIEW_LINES {
        let _ = write!(
            notice,
            "\n  … {} more lines · /jobs reattach {} continues its session",
            lines.len() - REPLY_PREVIEW_LINES,
            turn.id
        );
    }
    notice
}

/// `1m 05s` or `40s`.
fn duration_label(duration: Duration) -> String {
    let seconds = duration.as_secs();
    if seconds >= 60 {
        format!("{}m {:02}s", seconds / 60, seconds % 60)
    } else {
        format!("{seconds}s")
    }
}

fn request_preview(request: &str) -> String {
    let flat = redact_sensitive_text(request)
        .0
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if flat.chars().count() > REQUEST_CHARS {
        let mut cut = flat.chars().take(REQUEST_CHARS - 1).collect::<String>();
        cut.push('…');
        cut
    } else {
        flat
    }
}

fn turn_line(turn: &Turn) -> String {
    let state = match &turn.state {
        TurnState::Running => format!("running for {}", duration_label(turn.started.elapsed())),
        TurnState::Finished {
            ok: true, after, ..
        } => {
            format!("finished after {}", duration_label(*after))
        }
        TurnState::Finished {
            ok: false, after, ..
        } => format!("failed after {}", duration_label(*after)),
    };
    format!("- turn {}: {state} · \"{}\"", turn.id, turn.request)
}

fn describe_turn(turn: &Turn) -> String {
    let mut text = turn_line(turn);
    match &turn.state {
        TurnState::Running => text.push_str("\n(no reply yet; it is still working)"),
        TurnState::Finished {
            ok, text: reply, ..
        } => {
            let lines = reply.lines().collect::<Vec<_>>();
            let skip = lines.len().saturating_sub(REPLY_TAIL_LINES);
            text.push_str(if *ok { "\nreply:" } else { "\nerror:" });
            if skip > 0 {
                let _ = write!(text, "\n(first {skip} lines left out)");
            }
            for line in &lines[skip..] {
                text.push('\n');
                text.push_str(line);
            }
        }
    }
    text
}

/// The registry as `check_background` and the agent's context see it.
pub(crate) struct TurnSource;

impl crumb_tools::BackgroundTurns for TurnSource {
    fn lines(&self) -> Vec<String> {
        registry().turns.iter().map(turn_line).collect()
    }

    fn describe(&self, id: &str) -> Option<String> {
        registry()
            .turns
            .iter()
            .find(|turn| turn.id == id)
            .map(describe_turn)
    }

    fn ids(&self) -> Vec<String> {
        registry()
            .turns
            .iter()
            .map(|turn| turn.id.clone())
            .collect()
    }
}

/// A session's job registry, as the idle watcher holds it.
type WatchedSlot = Weak<Mutex<Option<(String, crumb_tools::BackgroundJobs)>>>;

/// The background job registries the idle watcher reads.
static WATCHED: Mutex<Vec<WatchedSlot>> = Mutex::new(Vec::new());
static WATCHER: OnceLock<()> = OnceLock::new();

/// Shows a status line for each of this runtime's background jobs that ends
/// while no turn runs, without waiting for the next turn.
pub(crate) fn watch(slot: &SessionJobsSlot) {
    {
        let mut watched = WATCHED.lock().unwrap_or_else(PoisonError::into_inner);
        watched.retain(|weak| weak.strong_count() > 0);
        if !watched
            .iter()
            .any(|weak| weak.upgrade().is_some_and(|live| Arc::ptr_eq(&live, slot)))
        {
            watched.push(Arc::downgrade(slot));
        }
    }
    WATCHER.get_or_init(|| {
        // Without the watcher, job endings still show at the next turn.
        let _ = thread::Builder::new()
            .name("crumb-job-notices".to_owned())
            .spawn(watch_loop);
    });
}

fn watch_loop() {
    loop {
        thread::sleep(WATCH_INTERVAL);
        if TURN_ACTIVE.load(Ordering::Acquire) || !IDLE_PROMPT.load(Ordering::Acquire) {
            continue;
        }
        let slots = WATCHED
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .filter_map(Weak::upgrade)
            .collect::<Vec<_>>();
        for slot in slots {
            let jobs = slot
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .as_ref()
                .map(|(_, jobs)| jobs.clone());
            for line in jobs
                .map(|jobs| jobs.take_status_notes())
                .unwrap_or_default()
            {
                push(format!("Background {line}"));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Turn, TurnState, describe_turn, finished_notice, request_preview};
    use std::time::{Duration, Instant};

    fn turn(state: TurnState) -> Turn {
        Turn {
            id: "job-1".to_owned(),
            request: request_preview("run   sleep 40 && echo done"),
            started: Instant::now(),
            state,
        }
    }

    #[test]
    fn a_finished_turn_announces_its_reply() {
        let notice = finished_notice(&turn(TurnState::Finished {
            ok: true,
            text: "done".to_owned(),
            after: Duration::from_secs(41),
        }));
        assert_eq!(
            notice,
            "Background turn job-1 finished after 41s · \"run sleep 40 && echo done\"\n  done"
        );
    }

    #[test]
    fn a_long_reply_is_cut_with_a_way_to_continue() {
        let text = (1_u8..=10)
            .map(|n| ToString::to_string(&n))
            .collect::<Vec<_>>()
            .join("\n");
        let notice = finished_notice(&turn(TurnState::Finished {
            ok: true,
            text,
            after: Duration::from_secs(90),
        }));
        assert!(notice.contains("after 1m 30s"), "{notice}");
        assert!(notice.contains("\n  6\n"), "{notice}");
        assert!(!notice.contains("\n  7\n"), "{notice}");
        assert!(
            notice.ends_with("… 4 more lines · /jobs reattach job-1 continues its session"),
            "{notice}"
        );
    }

    #[test]
    fn the_agent_reads_a_turns_state_and_reply() {
        let running = describe_turn(&turn(TurnState::Running));
        assert!(
            running.starts_with("- turn job-1: running for "),
            "{running}"
        );
        assert!(running.contains("still working"), "{running}");
        let failed = describe_turn(&turn(TurnState::Finished {
            ok: false,
            text: "provider timed out".to_owned(),
            after: Duration::from_secs(3),
        }));
        assert!(failed.contains("failed after 3s"), "{failed}");
        assert!(failed.ends_with("error:\nprovider timed out"), "{failed}");
    }
}
