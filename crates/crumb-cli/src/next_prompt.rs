//! The user's likely next prompt after an agent turn, for `crumb acp`.
//!
//! Cheap local rules come first (failed checks, a go-ahead question, edited
//! files with an obvious test command), so many turns need no model call.
//! Otherwise one small background request goes to the router model (see
//! [`crate::next_reply_model`]) with the redacted request, the end of the
//! answer, the changed files and the check verdict. Nothing here blocks a
//! turn: the model answer arrives on a channel, and a late or failed answer
//! is simply no suggestion. A suggestion never grants permissions or pushes,
//! publishes, merges or releases anything.
//!
//! `suggestions.next_prompt = false` in the agent config or
//! `CRUMB_SUGGESTIONS=off` turns it off.

use std::fmt::Write as _;
use std::sync::mpsc::{Receiver, TryRecvError, channel};
use std::time::{Duration, Instant};

use crumb_agent::AgentConfig;
use crumb_harness_dsh::HarnessActivity;
use serde_json::{Value, json};

/// The `_meta` key the editor reads the suggestion from.
pub(crate) const META_KEY: &str = "com.elixpo.crumb/nextPrompt";
/// Changed files listed in the model request.
const MAX_LISTED_FILES: usize = 20;
/// How long a late model answer is still worth sending.
const LATE_WINDOW: Duration = Duration::from_secs(5);

/// Suggested when the automatic check failed at the end of the turn.
const FIX_CHECKS: &str = "Fix the failing checks";
/// Suggested when the answer asks whether to continue.
const GO_AHEAD: &str = "Yes, go ahead";

/// What a turn did that matters for the next step.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct TurnFacts {
    /// Workspace files the turn changed, in first-change order.
    pub(crate) changed_files: Vec<String>,
    /// The last automatic check of the turn failed.
    pub(crate) checks_failed: bool,
}

impl TurnFacts {
    /// Records one activity of the running turn.
    pub(crate) fn observe(&mut self, activity: &HarnessActivity) {
        match activity {
            HarnessActivity::FileChanged { path, .. } => {
                if !self.changed_files.iter().any(|known| known == path) {
                    self.changed_files.push(path.clone());
                }
            }
            HarnessActivity::ToolFinished { name, success, .. }
                if name == crumb_harness::VERIFY_TOOL_NAME =>
            {
                // Only the latest verdict counts: a fix may follow a failure.
                self.checks_failed = !success;
            }
            _ => {}
        }
    }

    /// The facts as lines for the model request.
    pub(crate) fn describe(&self) -> String {
        let mut files = self
            .changed_files
            .iter()
            .take(MAX_LISTED_FILES)
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join(", ");
        let more = self.changed_files.len().saturating_sub(MAX_LISTED_FILES);
        if files.is_empty() {
            files.push_str("none");
        } else if more > 0 {
            let _ = write!(files, " and {more} more");
        }
        let checks = if self.checks_failed {
            "failed"
        } else {
            "passed or not run"
        };
        format!("Changed files: {files}\nAutomatic checks: {checks}")
    }
}

/// What an editor turn asked, answered and did, gathered while it streams.
#[derive(Debug, Default)]
pub(crate) struct TurnRecord {
    request: String,
    answer: AnswerText,
    pub(crate) facts: TurnFacts,
}

impl TurnRecord {
    pub(crate) fn new(request: String) -> Self {
        Self {
            request,
            ..Self::default()
        }
    }

    pub(crate) fn observe(&mut self, activity: &HarnessActivity) {
        self.answer.observe(activity);
        self.facts.observe(activity);
    }

    pub(crate) fn request(&self) -> &str {
        &self.request
    }

    pub(crate) fn answer(&self) -> &str {
        self.answer.as_str()
    }
}

/// The answer text a turn streamed, following drafts and corrections.
#[derive(Debug, Default)]
struct AnswerText(String);

impl AnswerText {
    fn observe(&mut self, activity: &HarnessActivity) {
        match activity {
            HarnessActivity::ResponseDelta { text } => self.0.push_str(text),
            HarnessActivity::ResponseRevised => self.0.clear(),
            HarnessActivity::ResponseCorrected { text } => self.0.clone_from(text),
            _ => {}
        }
    }

    fn as_str(&self) -> &str {
        &self.0
    }
}

/// Whether next-prompt suggestions are on for this config and environment.
pub(crate) fn enabled(config: &AgentConfig) -> bool {
    env_allows(std::env::var("CRUMB_SUGGESTIONS").ok().as_deref()) && config.suggestions.next_prompt
}

fn env_allows(value: Option<&str>) -> bool {
    crumb_ui::env_flag_enabled(value, true)
}

/// A suggestion: ready now, or still being made by the model.
#[derive(Debug)]
pub(crate) enum Suggestion {
    Ready(String),
    Later(Pending),
}

/// A model suggestion on its way; dropped once it is too late to matter.
#[derive(Debug)]
pub(crate) struct Pending {
    answer: Receiver<Option<String>>,
    deadline: Instant,
}

/// Where a pending suggestion stands.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Poll {
    Waiting,
    Ready(String),
    /// Failed, declined, refused or too late: show nothing.
    Gone,
}

impl Pending {
    /// Runs `ask` on its own thread; its answer counts until `window` ends.
    pub(crate) fn spawn(
        window: Duration,
        ask: impl FnOnce() -> Option<String> + Send + 'static,
    ) -> Option<Self> {
        let (sender, answer) = channel();
        std::thread::Builder::new()
            .name("crumb-next-prompt".to_owned())
            .spawn(move || {
                let _ = sender.send(ask());
            })
            .ok()?;
        Some(Self {
            answer,
            deadline: Instant::now() + window,
        })
    }

    /// Checks for the answer without waiting.
    pub(crate) fn poll(&self) -> Poll {
        if Instant::now() > self.deadline {
            return Poll::Gone;
        }
        match self.answer.try_recv() {
            Ok(Some(text)) => usable(&text).map_or(Poll::Gone, Poll::Ready),
            Ok(None) | Err(TryRecvError::Disconnected) => Poll::Gone,
            Err(TryRecvError::Empty) => Poll::Waiting,
        }
    }
}

/// The next prompt after a finished turn, or `None` when suggestions are
/// off, the turn gave nothing to go on, or no model is configured.
pub(crate) fn suggest(
    config: &AgentConfig,
    request: &str,
    answer: &str,
    facts: &TurnFacts,
    workspace: &std::path::Path,
) -> Option<Suggestion> {
    if !enabled(config) || answer.trim().is_empty() {
        return None;
    }
    if let Some(text) = shortcut(answer, facts, workspace) {
        return Some(Suggestion::Ready(text));
    }
    let route = crate::selected_text_route(config)?;
    let provider_config = config.providers.get(&route.provider)?.clone();
    let provider = route.provider.clone();
    let chat = crate::next_reply_model::build_request(&route.model, request, answer, facts);
    Pending::spawn(LATE_WINDOW, move || {
        let provider =
            crate::agent_runtime::native_chat_provider(&provider, &provider_config).ok()?;
        crate::next_reply_model::ask(
            provider.as_ref(),
            chat,
            crate::next_reply_model::REQUEST_TIMEOUT,
        )
    })
    .map(Suggestion::Later)
}

/// A suggestion from local rules alone, when one clearly fits.
pub(crate) fn shortcut(
    answer: &str,
    facts: &TurnFacts,
    workspace: &std::path::Path,
) -> Option<String> {
    if facts.checks_failed {
        return Some(FIX_CHECKS.to_owned());
    }
    if crate::next_reply::asks_for_go_ahead(answer) {
        return Some(GO_AHEAD.to_owned());
    }
    if !facts.changed_files.is_empty() {
        return crate::next_reply::project_test_command(workspace)
            .map(|command| format!("Run {command}"));
    }
    None
}

/// `text` as a one-line suggestion, if it is short and safe to offer.
pub(crate) fn usable(text: &str) -> Option<String> {
    let line = text.lines().next()?.trim();
    (!line.is_empty() && line.chars().count() <= 200 && allowed(line)).then(|| line.to_owned())
}

/// Words that would have a suggestion grant permissions or ship something.
const REFUSED_WORDS: &[&str] = &[
    "push",
    "publish",
    "release",
    "deploy",
    "merge",
    "force",
    "sudo",
    "chmod",
    "chown",
    "permission",
    "permissions",
    "approve",
    "allow",
    "bypass",
    "yolo",
    "trust",
    "sandbox",
    "unsandboxed",
    "dangerously",
];

/// Whether `text` stays clear of granting permissions, loosening safety, or
/// pushing, publishing, merging or releasing anything.
pub(crate) fn allowed(text: &str) -> bool {
    let lower = text.to_lowercase();
    if lower.contains("rm -rf") || lower.contains("auto mode") {
        return false;
    }
    !lower
        .split(|character: char| !character.is_alphanumeric())
        .any(|word| REFUSED_WORDS.contains(&word))
}

/// The suggestion as the `_meta` object of a response or update.
pub(crate) fn meta(text: &str) -> Value {
    json!({ META_KEY: text })
}

/// A late suggestion: an empty `agent_message_chunk` that carries it.
pub(crate) fn late_update(text: &str) -> Value {
    json!({
        "sessionUpdate": "agent_message_chunk",
        "content": {"type": "text", "text": ""},
        "_meta": meta(text),
    })
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;

    fn facts(changed: &[&str], checks_failed: bool) -> TurnFacts {
        TurnFacts {
            changed_files: changed.iter().map(|path| (*path).to_owned()).collect(),
            checks_failed,
        }
    }

    fn wait(pending: &Pending) -> Poll {
        let started = Instant::now();
        loop {
            match pending.poll() {
                Poll::Waiting if started.elapsed() < Duration::from_secs(5) => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                other => return other,
            }
        }
    }

    #[test]
    fn failing_checks_come_first() {
        let workspace = Path::new("/nonexistent");
        assert_eq!(
            shortcut("Should I continue?", &facts(&["a.rs"], true), workspace),
            Some(FIX_CHECKS.to_owned())
        );
        assert_eq!(
            shortcut("Should I continue?", &facts(&[], false), workspace),
            Some(GO_AHEAD.to_owned())
        );
        assert_eq!(shortcut("Done.", &facts(&[], false), workspace), None);
    }

    #[test]
    fn edits_suggest_running_the_tests() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert_eq!(
            shortcut("Done.", &facts(&["a.rs"], false), dir.path()),
            None
        );
        std::fs::write(dir.path().join("Cargo.toml"), "[package]").expect("write");
        assert_eq!(
            shortcut("Done.", &facts(&["a.rs"], false), dir.path()),
            Some("Run cargo test".to_owned())
        );
        assert_eq!(shortcut("Done.", &facts(&[], false), dir.path()), None);
    }

    #[test]
    fn a_question_about_pushing_gets_no_go_ahead() {
        let workspace = Path::new("/nonexistent");
        for answer in [
            "Committed. Should I push the branch?",
            "Want me to merge it?",
            "Shall I allow network access for this?",
        ] {
            assert_eq!(
                shortcut(answer, &facts(&[], false), workspace),
                None,
                "{answer}"
            );
        }
    }

    #[test]
    fn facts_follow_changes_and_the_latest_check() {
        let mut seen = TurnFacts::default();
        let changed = |path: &str| HarnessActivity::FileChanged {
            path: path.to_owned(),
            additions: 1,
            deletions: 0,
        };
        let check = |success| HarnessActivity::ToolFinished {
            name: crumb_harness::VERIFY_TOOL_NAME.to_owned(),
            success,
            id: None,
            detail: None,
            sources: Vec::new(),
        };
        seen.observe(&changed("src/a.rs"));
        seen.observe(&changed("src/a.rs"));
        seen.observe(&check(false));
        assert_eq!(seen, facts(&["src/a.rs"], true));
        seen.observe(&changed("src/b.rs"));
        seen.observe(&check(true));
        assert_eq!(seen, facts(&["src/a.rs", "src/b.rs"], false));
        assert!(seen.describe().contains("src/a.rs, src/b.rs"));
        assert!(
            TurnFacts::default()
                .describe()
                .contains("Changed files: none")
        );
    }

    #[test]
    fn the_record_follows_revisions() {
        let mut record = TurnRecord::new("fix it".to_owned());
        record.observe(&HarnessActivity::ResponseDelta {
            text: "draft".to_owned(),
        });
        record.observe(&HarnessActivity::ResponseRevised);
        record.observe(&HarnessActivity::ResponseDelta {
            text: "final".to_owned(),
        });
        assert_eq!(record.answer(), "final");
        record.observe(&HarnessActivity::ResponseCorrected {
            text: "fixed".to_owned(),
        });
        assert_eq!((record.request(), record.answer()), ("fix it", "fixed"));
    }

    #[test]
    fn permission_and_shipping_suggestions_are_refused() {
        for refused in [
            "Push the branch",
            "git push --force",
            "Publish the crate",
            "Merge the PR",
            "Allow network access",
            "Approve the pending edit",
            "Turn on auto mode",
            "Run it unsandboxed",
            "sudo make install",
            "rm -rf target",
        ] {
            assert!(!allowed(refused), "{refused}");
            assert_eq!(usable(refused), None, "{refused}");
        }
        for fine in [
            "Run the tests",
            "Commit these changes",
            "Fix the remaining clippy warning",
        ] {
            assert!(allowed(fine), "{fine}");
        }
        assert_eq!(
            usable("  Run the tests \nmore"),
            Some("Run the tests".to_owned())
        );
        assert_eq!(usable("   "), None);
        assert_eq!(usable(&"x".repeat(201)), None);
    }

    #[test]
    fn env_off_disables() {
        assert!(env_allows(None));
        assert!(env_allows(Some("model")));
        for off in ["off", "0", "false", "no"] {
            assert!(!env_allows(Some(off)), "{off}");
        }
    }

    #[test]
    fn config_off_disables() {
        let mut config = AgentConfig::default();
        if env_allows(std::env::var("CRUMB_SUGGESTIONS").ok().as_deref()) {
            assert!(enabled(&config));
        }
        config.suggestions.next_prompt = false;
        assert!(!enabled(&config));
        let workspace = Path::new("/nonexistent");
        assert!(
            suggest(
                &config,
                "go",
                "Should I continue?",
                &TurnFacts::default(),
                workspace
            )
            .is_none()
        );
    }

    #[test]
    fn empty_answers_and_missing_routes_suggest_nothing() {
        let config = AgentConfig::default();
        let workspace = Path::new("/nonexistent");
        assert!(suggest(&config, "go", "  ", &TurnFacts::default(), workspace).is_none());
        // No route is configured, so the model is never asked.
        assert!(suggest(&config, "go", "Done.", &TurnFacts::default(), workspace).is_none());
    }

    #[test]
    fn a_model_answer_arrives_cleaned_and_filtered() {
        let pending = Pending::spawn(Duration::from_secs(5), || Some("Run the tests".to_owned()))
            .expect("thread");
        assert_eq!(wait(&pending), Poll::Ready("Run the tests".to_owned()));
        let pending =
            Pending::spawn(Duration::from_secs(5), || Some("Push it".to_owned())).expect("thread");
        assert_eq!(wait(&pending), Poll::Gone);
        let pending = Pending::spawn(Duration::from_secs(5), || None).expect("thread");
        assert_eq!(wait(&pending), Poll::Gone);
    }

    #[test]
    fn a_late_answer_is_dropped() {
        let pending = Pending::spawn(Duration::from_millis(20), || {
            std::thread::sleep(Duration::from_millis(200));
            Some("Run the tests".to_owned())
        })
        .expect("thread");
        assert_eq!(pending.poll(), Poll::Waiting);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(pending.poll(), Poll::Gone);
    }

    #[test]
    fn meta_uses_the_editor_key() {
        assert_eq!(meta("Run the tests")[META_KEY], "Run the tests");
        let update = late_update("Run the tests");
        assert_eq!(update["sessionUpdate"], "agent_message_chunk");
        assert_eq!(update["content"]["text"], "");
        assert_eq!(update["_meta"][META_KEY], "Run the tests");
    }
}
