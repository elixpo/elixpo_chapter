//! `/rewind` (also Esc twice on an empty composer): go back to before an
//! earlier message, restoring the conversation, the files Crumb's own write
//! tools changed since then, or both. File history comes from the per-turn
//! checkpoints in `crumb_tools::rewind`; this module adds the picker, the
//! conversation truncation, and the composer prefill.

pub(crate) mod api;

use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use crumb_agent::ToolHost;
use crumb_core::redact_sensitive_text;
use crumb_harness::{Conversation, ConversationSnapshot};
use crumb_tools::{RestoreReport, TurnCheckpoints, WorkspaceWriteLimits};

use crate::InputContext;
use crate::choice_dialog::{ChoiceDialog, DialogOutcome, DialogRow, run_choice_dialog};

/// Two Esc presses this close together open the rewind picker.
const DOUBLE_ESCAPE_WINDOW: Duration = Duration::from_millis(500);
/// The host command the Esc key binding sends.
pub(crate) const ESCAPE_HOST_COMMAND: &str = "crumb:escape";
const SHELL_NOTE: &str =
    "Changes made by shell commands (builds, git, scripts) are not tracked and are not undone.";

static LAST_ESCAPE: Mutex<Option<Instant>> = Mutex::new(None);
static COMPOSER_PREFILL: Mutex<Option<String>> = Mutex::new(None);

/// Records an Esc on the composer. True when it is the second one within
/// the double-press window on an empty composer.
pub(crate) fn register_escape(buffer_is_empty: bool) -> bool {
    register_escape_at(&LAST_ESCAPE, Instant::now(), buffer_is_empty)
}

fn register_escape_at(last: &Mutex<Option<Instant>>, now: Instant, empty: bool) -> bool {
    let mut last = last
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if !empty {
        *last = None;
        return false;
    }
    let double = last.is_some_and(|previous| now.duration_since(previous) <= DOUBLE_ESCAPE_WINDOW);
    *last = if double { None } else { Some(now) };
    double
}

/// Text to place in the composer before it next reads a line.
pub(crate) fn take_composer_prefill() -> Option<String> {
    COMPOSER_PREFILL
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .take()
}

fn set_composer_prefill(text: String) {
    *COMPOSER_PREFILL
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(text);
}

/// Swaps a turn's write, edit and notebook edit tools for ones that also
/// save each file's previous content into `turns` while a turn is recording.
///
/// Directories added with `/add-dir` keep their place in the new tools;
/// rewind itself covers workspace files only.
pub(crate) fn attach_turn_checkpoints(
    tools: &mut ToolHost,
    workspace: &Path,
    additional: &[std::path::PathBuf],
    max_file_bytes: u64,
    turns: &TurnCheckpoints,
) -> Result<()> {
    if tools.descriptor("write_file").is_none() || tools.descriptor("edit_file").is_none() {
        return Ok(());
    }
    let had_notebook_edit = tools.descriptor("notebook_edit").is_some();
    let mut replaced = tools.without(&["write_file", "edit_file", "notebook_edit"]);
    crumb_tools::register_workspace_write_tool_with_dirs(
        &mut replaced,
        workspace,
        additional,
        WorkspaceWriteLimits {
            max_file_bytes: usize::try_from(max_file_bytes).unwrap_or(usize::MAX),
        },
        turns.clone(),
    )?;
    // A tool list that left notebook_edit out keeps it out.
    if !had_notebook_edit {
        replaced = replaced.without(&["notebook_edit"]);
    }
    *tools = replaced;
    Ok(())
}

/// A native turn being recorded for rewind.
pub(crate) struct RecordingTurn {
    turns: TurnCheckpoints,
    facts_before: Vec<String>,
}

/// Starts recording a native turn. A failure only means this turn cannot be
/// rewound; it never stops the turn.
pub(crate) fn begin_turn(
    turns: &TurnCheckpoints,
    workspace: &Path,
    session_folder: &Path,
    conversation: &Conversation,
) -> RecordingTurn {
    let _ = turns.begin(workspace, session_folder);
    RecordingTurn {
        turns: turns.clone(),
        facts_before: conversation.snapshot().action_facts,
    }
}

impl RecordingTurn {
    /// Stops recording and notes which action facts the turn added.
    pub(crate) fn finish(self, in_conversation: bool, conversation: &Conversation) {
        let added = conversation
            .snapshot()
            .action_facts
            .iter()
            .filter(|fact| !self.facts_before.contains(fact))
            .map(|fact| redact(fact))
            .collect();
        let _ = self.turns.finish(in_conversation, added);
    }
}

fn redact(text: &str) -> String {
    let mut redacted = redact_sensitive_text(text).0;
    if !text.ends_with('\n') && redacted.ends_with('\n') {
        redacted.pop();
    }
    redacted
}

/// How many saved turns to drop so none of the `sent` messages (oldest first)
/// remains; `None` when the oldest of them is not among the saved turns.
pub(crate) fn turns_since(saved: &[String], sent: &[String]) -> Option<usize> {
    let saved: Vec<String> = saved.iter().map(|turn| redact(turn)).collect();
    let mut keep = saved.len();
    let mut oldest_found = false;
    for message in sent.iter().rev() {
        let message = redact(message);
        // A saved turn may carry attached context after the typed text.
        let found = saved[..keep].iter().rposition(|turn| {
            turn.strip_prefix(&message)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('\n'))
        });
        oldest_found = found.is_some();
        keep = found.unwrap_or(keep);
    }
    oldest_found.then(|| saved.len() - keep)
}

/// Drops the newest `back` turns (all of them when there are fewer), and the
/// action facts they added, returning the user message of the oldest dropped
/// turn when there were enough.
pub(crate) fn truncate_snapshot(
    snapshot: &mut ConversationSnapshot,
    back: usize,
    removed_facts: &[String],
) -> Option<String> {
    let keep = snapshot.turns.len().saturating_sub(back);
    let message = (back <= snapshot.turns.len())
        .then(|| snapshot.turns.get(keep).map(|turn| turn.user.clone()))
        .flatten();
    if back > snapshot.turns.len() {
        // Going back past compacted turns undoes what their summary describes.
        snapshot.summary = None;
    }
    snapshot.turns.truncate(keep);
    snapshot
        .action_facts
        .retain(|fact| !removed_facts.contains(&redact(fact)));
    message
}

/// Restores the files Crumb's write tools changed in the newest `back`
/// messages, as `/rewind` does, and reports them as `{restored, removed,
/// skipped: [{path, reason}]}` for the ACP `_crumb/conversation/rewind`.
/// Call it before the conversation is cut: the cut changes which turns
/// count as the newest messages.
///
/// # Errors
///
/// Returns an error when the session's checkpoints cannot be read.
pub(crate) fn restore_files(
    workspace: &Path,
    session_folder: &Path,
    back: usize,
) -> Result<serde_json::Value> {
    let report = crumb_tools::restore_code(workspace, session_folder, back)?;
    let paths = |paths: &[std::path::PathBuf]| {
        paths
            .iter()
            .map(|path| path.display().to_string())
            .collect::<Vec<_>>()
    };
    Ok(serde_json::json!({
        "restored": paths(&report.restored),
        "removed": paths(&report.moved_aside),
        "skipped": report
            .skipped
            .iter()
            .map(|(path, reason)| serde_json::json!({"path": path.display().to_string(), "reason": reason}))
            .collect::<Vec<_>>(),
    }))
}

/// What the user chose to restore.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RewindChoice {
    Both,
    Conversation,
    Code,
}

const CHOICES: [(&str, Option<RewindChoice>); 4] = [
    ("Restore conversation and code", Some(RewindChoice::Both)),
    ("Conversation only", Some(RewindChoice::Conversation)),
    ("Code only", Some(RewindChoice::Code)),
    ("Cancel", None),
];

/// Runs `/rewind`: pick an earlier message, then what to restore.
pub(crate) fn handle_rewind_command(context: &mut InputContext<'_>) -> Result<()> {
    let Some(runtime) = context.agent_runtime.as_mut() else {
        writeln!(
            context.writer,
            "Nothing to rewind yet: no agent session is active."
        )?;
        return Ok(());
    };
    let messages = runtime.rewind_messages(context.cwd);
    if messages.is_empty() {
        writeln!(
            context.writer,
            "Nothing to rewind yet: this session has no messages."
        )?;
        return Ok(());
    }
    if !context.interactive {
        writeln!(context.writer, "/rewind needs an interactive terminal.")?;
        return Ok(());
    }
    let folder = runtime
        .rewind_session_folder(context.cwd)
        .context("no active agent session")?;
    let turns = crumb_tools::list_turns(&folder).unwrap_or_default();
    let picked = pick(context, &messages, &turns)?;
    repaint(context);
    let Some((back, choice)) = picked else {
        return Ok(());
    };
    let runtime = context
        .agent_runtime
        .as_mut()
        .context("agent session is unavailable")?;
    if matches!(choice, RewindChoice::Both | RewindChoice::Code) {
        let report = crumb_tools::restore_code(context.cwd, &folder, back)?;
        write_report(context.writer, &report)?;
    }
    if matches!(choice, RewindChoice::Both | RewindChoice::Conversation) {
        let message = runtime.rewind_conversation(context.cwd, back)?;
        let removed = back.min(messages.len());
        writeln!(
            context.writer,
            "◆ Conversation rewound: {removed} message{} removed. The message is back in the composer to edit.",
            if removed == 1 { "" } else { "s" }
        )?;
        if let Some(message) = message {
            set_composer_prefill(message);
        }
    }
    Ok(())
}

/// The two dialogs. Returns how many messages back to go and what to restore.
fn pick(
    context: &InputContext<'_>,
    messages: &[String],
    turns: &[crumb_tools::TurnManifest],
) -> Result<Option<(usize, RewindChoice)>> {
    let mut rows = messages
        .iter()
        .rev()
        .enumerate()
        .map(|(index, message)| {
            let files = crumb_tools::files_to_restore(turns, index + 1).len();
            DialogRow {
                label: clip(message, 72),
                detail: match files {
                    0 => "no tracked file changes since".to_owned(),
                    1 => "1 file changed since".to_owned(),
                    count => format!("{count} files changed since"),
                },
                checked: None,
            }
        })
        .collect::<Vec<_>>();
    let dialog = ChoiceDialog {
        title: "Rewind to before which message?",
        notes: &[],
        hint: "↑/↓ choose · Enter select · Esc cancel",
        actions: &[],
    };
    let DialogOutcome::Chosen(index) =
        run_choice_dialog(context.renderer, &dialog, &mut rows, context.fullscreen)?
    else {
        return Ok(None);
    };
    let back = index + 1;
    let files = crumb_tools::files_to_restore(turns, back).len();
    let notes = [
        match files {
            0 => "No files edited by Crumb's write tools since then.".to_owned(),
            count => {
                format!("{count} file(s) edited by Crumb's write tools since then can be restored.")
            }
        },
        SHELL_NOTE.to_owned(),
    ];
    let title = format!(
        "Rewind to before: {}",
        clip(&messages[messages.len() - back], 60)
    );
    let mut options = CHOICES
        .iter()
        .map(|(label, _)| DialogRow {
            label: (*label).to_owned(),
            detail: String::new(),
            checked: None,
        })
        .collect::<Vec<_>>();
    let dialog = ChoiceDialog {
        title: &title,
        notes: &notes,
        hint: "↑/↓ choose · Enter select · Esc cancel",
        actions: &[],
    };
    let outcome = run_choice_dialog(context.renderer, &dialog, &mut options, context.fullscreen)?;
    Ok(match outcome {
        DialogOutcome::Chosen(index) => CHOICES[index].1.map(|choice| (back, choice)),
        _ => None,
    })
}

fn repaint(context: &InputContext<'_>) {
    if context.fullscreen {
        // The dialogs drew over the bottom of the screen.
        let state = context
            .transcript
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let _ = crate::render_transcript_view(&state, context.renderer, context.header_rows);
    }
}

fn write_report(writer: &mut dyn std::io::Write, report: &RestoreReport) -> Result<()> {
    let restored = report.restored.len() + report.moved_aside.len();
    if restored == 0 && report.skipped.is_empty() {
        writeln!(writer, "◆ No file changes to restore.")?;
    } else {
        writeln!(writer, "◆ Code rewound: {restored} file(s) restored.")?;
    }
    for path in &report.restored {
        writeln!(writer, "  restored {}", path.display())?;
    }
    for path in &report.moved_aside {
        writeln!(
            writer,
            "  removed {} (created by Crumb; a copy is kept in the session folder)",
            path.display()
        )?;
    }
    for (path, reason) in &report.skipped {
        writeln!(writer, "  left alone {}: {reason}", path.display())?;
    }
    Ok(())
}

fn clip(text: &str, limit: usize) -> String {
    let line = text
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or_default()
        .trim();
    if line.chars().count() <= limit {
        return line.to_owned();
    }
    format!("{}…", line.chars().take(limit).collect::<String>())
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    use crumb_harness::{ConversationSnapshot, SavedTurn};

    use super::{register_escape_at, truncate_snapshot, turns_since};

    #[test]
    fn two_escapes_within_the_window_on_an_empty_composer_open_rewind() {
        let last = Mutex::new(None);
        let start = Instant::now();
        assert!(!register_escape_at(&last, start, true));
        assert!(register_escape_at(
            &last,
            start + Duration::from_millis(300),
            true
        ));
        // The pair is consumed; a third press starts over.
        assert!(!register_escape_at(
            &last,
            start + Duration::from_millis(400),
            true
        ));
        // Too slow.
        assert!(!register_escape_at(
            &last,
            start + Duration::from_millis(1_000),
            true
        ));
        // Text in the composer: never.
        assert!(!register_escape_at(
            &last,
            start + Duration::from_millis(1_100),
            false
        ));
        assert!(!register_escape_at(
            &last,
            start + Duration::from_millis(1_200),
            true
        ));
    }

    #[test]
    fn an_edited_message_drops_its_turn_and_the_later_ones() {
        let saved = ["hi", "read it\n\n<context>", "hi"].map(str::to_owned);
        let sent = |texts: &[&str]| {
            texts
                .iter()
                .map(|&text| text.to_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(turns_since(&saved, &sent(&["hi"])), Some(1));
        assert_eq!(turns_since(&saved, &sent(&["read it", "hi"])), Some(2));
        assert_eq!(turns_since(&saved, &sent(&["gone", "hi"])), None);
    }

    #[test]
    fn files_of_the_newest_messages_are_restored_and_reported() {
        let fixture = super::api::tests::fixture();
        let folder = crate::agent_runtime::session_root(&fixture.workspace).join("s1");
        let report = super::restore_files(&fixture.workspace, &folder, 1).expect("restored");
        assert_eq!(report["restored"], serde_json::json!(["a.txt"]));
        assert_eq!(report["removed"], serde_json::json!(["new.txt"]));
        assert_eq!(report["skipped"], serde_json::json!([]));
        assert_eq!(
            std::fs::read_to_string(fixture.workspace.join("a.txt")).expect("read"),
            "one\n"
        );
        assert!(!fixture.workspace.join("new.txt").exists());
    }

    #[test]
    fn truncating_keeps_turns_before_the_chosen_message() {
        let mut snapshot = ConversationSnapshot {
            turns: ["one", "two", "three"]
                .into_iter()
                .map(|user| SavedTurn {
                    user: user.to_owned(),
                    assistant: format!("re: {user}"),
                })
                .collect(),
            action_facts: vec!["wrote a.txt".to_owned(), "wrote b.txt".to_owned()],
            artifact_references: Vec::new(),
            summary: None,
        };
        let message = truncate_snapshot(&mut snapshot, 2, &["wrote b.txt".to_owned()]);
        assert_eq!(message.as_deref(), Some("two"));
        assert_eq!(snapshot.turns.len(), 1);
        assert_eq!(snapshot.turns[0].user, "one");
        assert_eq!(snapshot.action_facts, vec!["wrote a.txt".to_owned()]);
        snapshot.summary = Some("Set up the project.".to_owned());
        assert_eq!(
            truncate_snapshot(&mut snapshot, 1, &[]).as_deref(),
            Some("one")
        );
        assert_eq!(snapshot.summary.as_deref(), Some("Set up the project."));
        assert_eq!(truncate_snapshot(&mut snapshot, 5, &[]), None);
        assert_eq!(snapshot.summary, None);
        assert_eq!(snapshot.turns, Vec::new());
    }
}
