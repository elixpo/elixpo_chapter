//! Live status of the helper agents a session has started, for the agent map.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use crumb_agent::CancellationToken;

/// Helpers remembered per session; the oldest finished ones are dropped.
const MAX_HELPERS: usize = 32;
/// Activity lines kept per helper for its transcript view.
const MAX_HISTORY: usize = 64;
/// Bytes of a helper's final report kept for its transcript view.
const MAX_REPORT_BYTES: usize = 8 * 1024;

/// Where a helper agent stands.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HelperState {
    Working,
    Done,
    Failed,
}

/// One helper agent as the agent map shows it.
#[derive(Clone, Debug)]
pub struct HelperStatus {
    /// Unique within its registry.
    pub id: u64,
    /// The helper's own session id (`agent-<team>-<n>`), unique across
    /// processes; `None` until the helper's worker starts.
    pub session: Option<String>,
    pub name: String,
    pub logo: String,
    pub task: String,
    pub write: bool,
    pub state: HelperState,
    pub tokens: u64,
    /// The latest thing it did, such as `Searching · search_code`.
    pub activity: String,
    /// Its recent activity lines, oldest first.
    pub history: VecDeque<String>,
    /// The start of its final report, once it has one.
    pub report: Option<String>,
    /// The tool it is waiting on the user to approve.
    pub awaiting_approval: Option<String>,
    /// The user asked it to stop.
    pub stop_requested: bool,
    /// The model it runs on, when known.
    pub model: Option<String>,
    /// Its `delegate` id (`d1`), for a background sub-agent.
    pub delegate: Option<String>,
    cancel: Option<CancellationToken>,
    started: Instant,
    finished: Option<Instant>,
}

impl HelperStatus {
    /// When the helper was registered.
    #[must_use]
    pub const fn started(&self) -> Instant {
        self.started
    }

    #[must_use]
    pub fn elapsed(&self) -> Duration {
        self.finished
            .unwrap_or_else(Instant::now)
            .saturating_duration_since(self.started)
    }
}

/// Shared, cheap-to-clone registry of a session's helper agents.
#[derive(Clone, Default)]
pub struct TeamRegistry {
    helpers: Arc<Mutex<Vec<(u64, HelperStatus)>>>,
    next: Arc<Mutex<u64>>,
}

impl TeamRegistry {
    #[must_use]
    pub fn snapshot(&self) -> Vec<HelperStatus> {
        self.lock()
            .iter()
            .map(|(_, helper)| helper.clone())
            .collect()
    }

    #[must_use]
    pub fn working(&self) -> usize {
        self.lock()
            .iter()
            .filter(|(_, helper)| helper.state == HelperState::Working)
            .count()
    }

    pub(crate) fn begin(&self, name: &str, logo: &str, task: &str, write: bool) -> u64 {
        let id = {
            let mut next = self
                .next
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            *next += 1;
            *next
        };
        let mut helpers = self.lock();
        helpers.push((
            id,
            HelperStatus {
                id,
                session: None,
                name: name.to_owned(),
                logo: logo.to_owned(),
                task: task.to_owned(),
                write,
                state: HelperState::Working,
                tokens: 0,
                activity: "Starting".to_owned(),
                history: VecDeque::new(),
                report: None,
                awaiting_approval: None,
                stop_requested: false,
                model: None,
                delegate: None,
                cancel: None,
                started: Instant::now(),
                finished: None,
            },
        ));
        while helpers.len() > MAX_HELPERS {
            let Some(index) = helpers
                .iter()
                .position(|(_, helper)| helper.state != HelperState::Working)
            else {
                break;
            };
            helpers.remove(index);
        }
        id
    }

    /// Asks helper `id` to stop. Returns `false` when there is no such
    /// helper or it has already finished.
    #[must_use]
    pub fn stop(&self, id: u64) -> bool {
        let mut helpers = self.lock();
        let Some((_, helper)) = helpers.iter_mut().find(|(entry, _)| *entry == id) else {
            return false;
        };
        if helper.state != HelperState::Working {
            return false;
        }
        helper.stop_requested = true;
        if let Some(cancel) = &helper.cancel {
            cancel.cancel();
        }
        true
    }

    /// Records helper `id`'s session and the token that stops it alone.
    pub(crate) fn attach(&self, id: u64, session: String, cancel: CancellationToken) {
        self.update(id, |helper| {
            helper.session = Some(session);
            helper.cancel = Some(cancel);
        });
    }

    /// Sets the latest activity line and keeps it in the helper's history.
    pub(crate) fn record_activity(&self, id: u64, label: &str) {
        self.update(id, |helper| {
            label.clone_into(&mut helper.activity);
            helper.history.push_back(label.to_owned());
            while helper.history.len() > MAX_HISTORY {
                helper.history.pop_front();
            }
        });
    }

    /// Keeps the start of helper `id`'s final report.
    pub(crate) fn record_report(&self, id: u64, text: &str) {
        let end = text.floor_char_boundary(MAX_REPORT_BYTES);
        self.update(id, |helper| helper.report = Some(text[..end].to_owned()));
    }

    pub(crate) fn update(&self, id: u64, change: impl FnOnce(&mut HelperStatus)) {
        if let Some((_, helper)) = self.lock().iter_mut().find(|(entry, _)| *entry == id) {
            change(helper);
        }
    }

    pub(crate) fn finish(&self, id: u64, failed: bool) {
        self.update(id, |helper| {
            helper.state = if failed {
                HelperState::Failed
            } else {
                HelperState::Done
            };
            helper.finished = Some(Instant::now());
            helper.awaiting_approval = None;
            helper.cancel = None;
        });
    }

    fn lock(&self) -> MutexGuard<'_, Vec<(u64, HelperStatus)>> {
        self.helpers
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use super::{HelperState, TeamRegistry};

    #[test]
    fn helpers_are_tracked_from_start_to_finish() {
        let team = TeamRegistry::default();
        let first = team.begin("Koi", "◆", "review PR 530", false);
        let second = team.begin("Nyx", "●", "fix the parser", true);
        team.update(first, |helper| {
            helper.tokens += 1_200;
            helper.activity = "Reading · read_file".to_owned();
        });
        team.finish(second, true);
        let helpers = team.snapshot();
        assert_eq!(team.working(), 1);
        assert_eq!(helpers[0].tokens, 1_200);
        assert_eq!(helpers[0].activity, "Reading · read_file");
        assert_eq!(helpers[1].state, HelperState::Failed);
        assert!(helpers[1].write);
    }

    #[test]
    fn a_helper_can_be_stopped_alone_until_it_finishes() {
        let team = TeamRegistry::default();
        let first = team.begin("Koi", "◆", "a", false);
        let second = team.begin("Nyx", "●", "b", false);
        let token = crumb_agent::CancellationToken::default();
        team.attach(first, "agent-t-1".to_owned(), token.clone());
        team.record_activity(first, "Reading · read_file");
        assert!(team.stop(first));
        assert!(token.is_cancelled());
        let helpers = team.snapshot();
        assert!(helpers[0].stop_requested);
        assert_eq!(helpers[0].session.as_deref(), Some("agent-t-1"));
        assert_eq!(helpers[0].history, ["Reading · read_file"]);
        assert!(!helpers[1].stop_requested);
        team.finish(second, false);
        assert!(!team.stop(second), "a finished helper cannot be stopped");
        assert!(!team.stop(99));
    }
}
