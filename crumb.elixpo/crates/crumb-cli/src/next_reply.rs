//! Predicts the user's likely next reply from local signals only.
//!
//! The prediction appears as ghost text in the empty composer; Tab fills it
//! in and Enter sends it. It never calls a model, reads the network, or
//! blocks the prompt: every rule is a few string checks or one bounded scan
//! of the already-loaded history. `CRUMB_SUGGESTIONS=off` disables it. Agent
//! turns the rules cannot predict fall back to one small router-model call
//! unless `suggestions.next_prompt` is off (see `next_reply_model`).

use std::path::Path;
use std::sync::RwLock;

use crate::next_prompt::TurnFacts;

/// How many recent history entries the successor rule scans.
const SUCCESSOR_SCAN: usize = 500;
/// Longest command quoted back in a failure suggestion.
const MAX_QUOTED_COMMAND: usize = 48;

#[derive(Clone, Debug, PartialEq, Eq)]
enum Prediction {
    /// A suggestion ready to show.
    Ready(String),
    /// Resolve lazily from history: the line most often typed after this one.
    SuccessorOf(String),
}

static NEXT_REPLY: RwLock<Option<Prediction>> = RwLock::new(None);
static LAST_TURN: RwLock<Option<TurnFacts>> = RwLock::new(None);

fn enabled() -> bool {
    crumb_ui::env_flag_enabled(std::env::var("CRUMB_SUGGESTIONS").ok().as_deref(), true)
}

fn store(prediction: Option<Prediction>) {
    // Whatever happened supersedes a model suggestion still on its way.
    crate::next_reply_model::invalidate();
    if let Ok(mut slot) = NEXT_REPLY.write() {
        *slot = prediction.filter(|_| enabled());
    }
}

/// Forgets the prediction, for example once the user submits a line.
pub(crate) fn clear() {
    store(None);
}

/// Whether a suggestion is pending.
pub(crate) fn has_prediction() -> bool {
    NEXT_REPLY.read().is_ok_and(|slot| slot.is_some())
}

/// Shows a model-made suggestion. The caller has checked it is still current.
pub(crate) fn offer(text: String) {
    if let Ok(mut slot) = NEXT_REPLY.write() {
        *slot = enabled().then_some(Prediction::Ready(text));
    }
}

/// Records a finished native shell command.
pub(crate) fn after_shell_command(command: &str, exit_code: i32) {
    store(predict_after_shell(command, exit_code));
}

/// Records a finished agent turn.
pub(crate) fn after_agent_turn(answer: Option<&str>, facts: &TurnFacts, workspace: &Path) {
    store(answer.and_then(|answer| predict_after_agent(answer, facts, workspace)));
    if let Ok(mut last) = LAST_TURN.write() {
        *last = answer.map(|_| facts.clone());
    }
}

/// What the last finished agent turn did, for the model suggestion.
pub(crate) fn last_turn_facts() -> TurnFacts {
    LAST_TURN
        .read()
        .ok()
        .and_then(|last| last.clone())
        .unwrap_or_default()
}

/// The current suggestion, resolving history-based rules with `successor`.
pub(crate) fn current(successor: impl FnOnce(&str) -> Option<String>) -> Option<String> {
    let pending = NEXT_REPLY.read().ok()?.clone()?;
    match pending {
        Prediction::Ready(text) => Some(text),
        Prediction::SuccessorOf(command) => {
            // Resolve once and cache, so repaints stay a lock and a clone.
            let resolved = successor(&command);
            if let Ok(mut slot) = NEXT_REPLY.write()
                && slot.as_ref() == Some(&Prediction::SuccessorOf(command))
            {
                *slot = resolved.clone().map(Prediction::Ready);
            }
            resolved
        }
    }
}

fn predict_after_shell(command: &str, exit_code: i32) -> Option<Prediction> {
    let command = command.trim();
    if command.is_empty() || command.contains('\n') {
        return None;
    }
    match exit_code {
        0 => Some(Prediction::SuccessorOf(command.to_owned())),
        // 130 is an interrupt the user chose; nothing to explain.
        130 => None,
        _ => Some(Prediction::Ready(format!(
            "why did `{}` fail?",
            quote_command(command)
        ))),
    }
}

fn quote_command(command: &str) -> String {
    if command.chars().count() <= MAX_QUOTED_COMMAND {
        return command.to_owned();
    }
    let kept: String = command.chars().take(MAX_QUOTED_COMMAND - 1).collect();
    format!("{}…", kept.trim_end())
}

fn predict_after_agent(answer: &str, facts: &TurnFacts, workspace: &Path) -> Option<Prediction> {
    if facts.checks_failed {
        return Some(Prediction::Ready("fix the failing checks".to_owned()));
    }
    if asks_for_go_ahead(answer) {
        return Some(Prediction::Ready("yes, go ahead".to_owned()));
    }
    if !facts.changed_files.is_empty() {
        return project_test_command(workspace)
            .map(|command| Prediction::Ready(command.to_owned()));
    }
    None
}

/// Whether the answer ends by asking permission to continue with something
/// a suggestion may approve: never a push, publish, merge or permission.
pub(crate) fn asks_for_go_ahead(answer: &str) -> bool {
    let Some(last) = answer
        .trim_end()
        .rsplit(['\n', '.', '!'])
        .map(str::trim)
        .find(|sentence| !sentence.is_empty())
    else {
        return false;
    };
    if !last.ends_with('?') || !crate::next_prompt::allowed(last) {
        return false;
    }
    // Markdown emphasis would hide the opening words.
    let last = last.replace(['*', '_', '`'], "");
    let last = last
        .trim_start_matches(|character: char| !character.is_alphanumeric())
        .to_ascii_lowercase();
    [
        "should i ",
        "shall i ",
        "want me to ",
        "do you want me to ",
        "would you like me to ",
        "can i ",
        "may i ",
        "should we ",
        "shall we ",
        "proceed",
        "ready to ",
        "go ahead",
    ]
    .iter()
    .any(|opening| last.starts_with(opening))
}

/// The conventional test command for the workspace, if one is obvious.
pub(crate) fn project_test_command(workspace: &Path) -> Option<&'static str> {
    if workspace.join("Cargo.toml").is_file() {
        return Some("cargo test");
    }
    if workspace.join("go.mod").is_file() {
        return Some("go test ./...");
    }
    if let Ok(manifest) = std::fs::read_to_string(workspace.join("package.json"))
        && serde_json::from_str::<serde_json::Value>(&manifest)
            .ok()
            .and_then(|manifest| manifest.pointer("/scripts/test").cloned())
            .is_some()
    {
        return Some("npm test");
    }
    if ["pyproject.toml", "pytest.ini", "setup.cfg"]
        .iter()
        .any(|file| workspace.join(file).is_file())
    {
        return Some("pytest");
    }
    if let Ok(makefile) = std::fs::read_to_string(workspace.join("Makefile"))
        && makefile.lines().any(|line| line.starts_with("test:"))
    {
        return Some("make test");
    }
    None
}

/// The line most often entered right after `command` in `entries`, oldest
/// first. Needs two sightings; the most recent wins ties.
pub(crate) fn successor_in<'a>(
    entries: impl IntoIterator<Item = &'a str>,
    command: &str,
) -> Option<String> {
    let entries: Vec<&str> = entries.into_iter().collect();
    let start = entries.len().saturating_sub(SUCCESSOR_SCAN);
    let window = &entries[start..];
    let mut counts: Vec<(&str, usize, usize)> = Vec::new();
    for (index, pair) in window.windows(2).enumerate() {
        let (previous, next) = (pair[0].trim(), pair[1].trim());
        if previous != command || next.is_empty() || next == command || next.contains('\n') {
            continue;
        }
        match counts.iter_mut().find(|(text, _, _)| *text == next) {
            Some(entry) => {
                entry.1 += 1;
                entry.2 = index;
            }
            None => counts.push((next, 1, index)),
        }
    }
    counts
        .into_iter()
        .filter(|(_, count, _)| *count >= 2)
        .max_by_key(|(_, count, last_seen)| (*count, *last_seen))
        .map(|(text, _, _)| text.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ready(text: &str) -> Option<Prediction> {
        (!text.is_empty()).then(|| Prediction::Ready(text.to_owned()))
    }

    #[test]
    fn failed_command_suggests_asking_why() {
        assert_eq!(
            predict_after_shell("cargo build", 101),
            ready("why did `cargo build` fail?")
        );
        assert_eq!(predict_after_shell("sleep 10", 130), None);
        assert_eq!(predict_after_shell("  ", 1), None);
    }

    #[test]
    fn long_failed_command_is_shortened() {
        let command = "x".repeat(80);
        let Some(Prediction::Ready(text)) = predict_after_shell(&command, 2) else {
            panic!("expected a suggestion");
        };
        assert!(text.contains('…'));
        assert!(text.chars().count() < 70);
    }

    #[test]
    fn successful_command_defers_to_history() {
        assert_eq!(
            predict_after_shell("git add -A", 0),
            Some(Prediction::SuccessorOf("git add -A".to_owned()))
        );
    }

    #[test]
    fn successor_needs_two_sightings_and_prefers_recent() {
        let history = [
            "git add -A",
            "git commit",
            "ls",
            "git add -A",
            "git status",
            "git add -A",
            "git commit",
        ];
        assert_eq!(
            successor_in(history, "git add -A"),
            Some("git commit".to_owned())
        );
        assert_eq!(successor_in(["make", "ls"], "make"), None);
        let tie = ["a", "b", "a", "c", "a", "b", "a", "c"];
        assert_eq!(successor_in(tie, "a"), Some("c".to_owned()));
    }

    #[test]
    fn go_ahead_question_suggests_yes() {
        let workspace = Path::new("/nonexistent");
        for answer in [
            "I found the bug.\n\nShould I apply the fix?",
            "Done reading. Want me to open a PR?",
            "**Would you like me to** run the tests?",
        ] {
            assert_eq!(
                predict_after_agent(answer, &TurnFacts::default(), workspace),
                ready("yes, go ahead"),
                "{answer}"
            );
        }
        for answer in [
            "What does this function do?",
            "Fixed it.",
            "",
            "Committed. Should I push it?",
        ] {
            assert_eq!(
                predict_after_agent(answer, &TurnFacts::default(), workspace),
                None,
                "{answer}"
            );
        }
    }

    #[test]
    fn failed_checks_suggest_fixing_them() {
        let failed = TurnFacts {
            changed_files: vec!["src/lib.rs".to_owned()],
            checks_failed: true,
        };
        assert_eq!(
            predict_after_agent("Should I go on?", &failed, Path::new("/nonexistent")),
            ready("fix the failing checks")
        );
    }

    #[test]
    fn edits_suggest_the_project_test_command() {
        let dir = tempfile::tempdir().expect("tempdir");
        let edited = TurnFacts {
            changed_files: vec!["src/lib.rs".to_owned()],
            checks_failed: false,
        };
        assert_eq!(predict_after_agent("Done.", &edited, dir.path()), None);
        std::fs::write(dir.path().join("package.json"), r#"{"name":"x"}"#).expect("write");
        assert_eq!(predict_after_agent("Done.", &edited, dir.path()), None);
        std::fs::write(
            dir.path().join("package.json"),
            r#"{"scripts":{"test":"vitest"}}"#,
        )
        .expect("write");
        assert_eq!(
            predict_after_agent("Done.", &edited, dir.path()),
            ready("npm test")
        );
        std::fs::write(dir.path().join("Cargo.toml"), "[package]").expect("write");
        assert_eq!(
            predict_after_agent("Done.", &edited, dir.path()),
            ready("cargo test")
        );
        assert_eq!(
            predict_after_agent("Done.", &TurnFacts::default(), dir.path()),
            None
        );
    }
}
