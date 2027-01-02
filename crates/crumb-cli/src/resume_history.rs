//! A resumed session's earlier turns, drawn with the same pieces as the live
//! view: the request card, each step's output block, its finished line with
//! the model's description and its changed files, then the whole answer.
//! Very long sessions count their oldest turns on one line.

use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use chrono::TimeZone as _;
use crumb_ui::Renderer;

use crate::session_steps::Step;

/// Turns shown in full; older ones are counted on one line.
const SHOWN_TURNS: usize = 200;

/// One transcript entry of a resumed session.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum Entry {
    /// A line as the live view prints it.
    Line(String),
    /// A block that opens and closes like live tool output.
    Folded {
        collapsed: String,
        expanded: String,
        body: Vec<String>,
    },
}

/// Entries a full-screen `/resume` adds to the transcript after its output.
static STAGED: Mutex<Vec<Entry>> = Mutex::new(Vec::new());

/// Keeps `entries` for the full-screen transcript to add.
pub(crate) fn stage(entries: Vec<Entry>) {
    *STAGED
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = entries;
}

/// Takes the staged entries.
pub(crate) fn take_staged() -> Vec<Entry> {
    std::mem::take(
        &mut *STAGED
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner),
    )
}

/// The saved turns of the session in `folder` as transcript entries for a
/// terminal `width` columns wide; `None` when nothing was saved.
pub(crate) fn entries(folder: &Path, renderer: Renderer, width: u16) -> Option<Vec<Entry>> {
    let saved = crate::session_resume::load_conversation(folder)?;
    if saved.turns.is_empty() {
        return None;
    }
    let steps = crate::session_steps::steps_by_turn(crate::session_steps::load(folder), &saved);
    let hidden = saved.turns.len().saturating_sub(SHOWN_TURNS);
    let mut entries = Vec::new();
    if hidden > 0 {
        let noun = if hidden == 1 { "turn" } else { "turns" };
        entries.push(Entry::Line(
            renderer.agent_notice(&format!("{hidden} earlier {noun}")),
        ));
    }
    let user = crate::terminal_username();
    for (index, (turn, steps)) in saved.turns.iter().zip(&steps).enumerate().skip(hidden) {
        if index > hidden {
            entries.push(Entry::Line(String::new()));
        }
        let time = steps.first().and_then(|step| clock_time(step.started_ms));
        entries.push(Entry::Line(renderer.transcript_input_at(
            &user,
            crate::context_breakdown::typed_request(&turn.user),
            time.as_deref(),
            width,
        )));
        for step in steps {
            entries.extend(step_entries(step, renderer, width));
        }
        if !turn.assistant.trim().is_empty() {
            entries.push(Entry::Line(
                renderer.agent_response_for_width(turn.assistant.trim_end(), width),
            ));
        }
    }
    Some(entries)
}

/// The saved turns as text for the inline view: folded blocks show their
/// closed header, as they first appear live.
pub(crate) fn render(folder: &Path, renderer: Renderer, width: u16) -> Option<String> {
    let lines = entries(folder, renderer, width)?
        .into_iter()
        .map(|entry| match entry {
            Entry::Line(line) => line,
            Entry::Folded { collapsed, .. } => collapsed,
        })
        .collect::<Vec<_>>();
    Some(lines.join("\n"))
}

/// `HH:MM` local time for a Unix time in milliseconds.
fn clock_time(unix_ms: u64) -> Option<String> {
    let millis = i64::try_from(unix_ms).ok().filter(|millis| *millis > 0)?;
    chrono::Local
        .timestamp_millis_opt(millis)
        .single()
        .map(|time| time.format("%H:%M").to_string())
}

/// A finished step as the live view prints it: the finished line with the
/// model's description, its output block, then each file it changed.
fn step_entries(step: &Step, renderer: Renderer, width: u16) -> Vec<Entry> {
    let first = if step.tool == "spawn_agents" {
        renderer.agent_tool_result(&step.tool, step.success)
    } else {
        let elapsed = Duration::from_millis(step.ended_ms.saturating_sub(step.started_ms));
        let label = crate::finished_tool_activity(
            &step.tool,
            step.detail.as_deref(),
            step.success,
            elapsed,
        );
        renderer.agent_tool_finished(
            &crate::step_view::finished_label(
                label,
                step.outcome.as_deref(),
                step.description.as_deref(),
            ),
            step.success,
        )
    };
    let mut entries = vec![Entry::Line(first)];
    // An edit shows its change on the file line, not as output.
    if let Some(output) = step
        .output
        .as_deref()
        .filter(|output| !output.trim().is_empty())
        && step.kind != "edit"
        && step.tool != "spawn_agents"
    {
        let lines = output.trim_end().lines().count();
        entries.push(Entry::Folded {
            collapsed: renderer.agent_tool_output_toggle(false, lines, output.len()),
            expanded: renderer.agent_tool_output_toggle(true, lines, output.len()),
            body: renderer.agent_tool_output_body_for_width(output, width),
        });
    }
    entries.extend(step.files.iter().map(|file| {
        Entry::Line(renderer.agent_file_change(&file.path, file.additions, file.deletions))
    }));
    entries
}

#[cfg(test)]
mod tests {
    use crumb_harness::{ConversationSnapshot, SavedTurn};
    use crumb_ui::{Renderer, UiSettings};

    use super::{Entry, SHOWN_TURNS, entries, render};
    use crate::session_steps::{FileChange, Step, save, turn_key};

    #[test]
    fn a_resumed_session_shows_its_turns_with_their_steps() {
        let folder = tempfile::tempdir().expect("folder");
        let users = (1..=SHOWN_TURNS + 2)
            .map(|turn| format!("request {turn:03}"))
            .collect::<Vec<_>>();
        let mut turns = users
            .iter()
            .map(|user| SavedTurn {
                user: user.clone(),
                assistant: format!("answer to {user}"),
            })
            .collect::<Vec<_>>();
        let last = turns.len() - 1;
        turns[last].assistant = (1..=25)
            .map(|line| format!("line {line}"))
            .collect::<Vec<_>>()
            .join("\n");
        let snapshot = ConversationSnapshot {
            turns,
            ..ConversationSnapshot::default()
        };
        crate::session_resume::save_conversation(folder.path(), &snapshot).expect("saved");
        let step = Step {
            turn: last,
            key: turn_key(&users[last]),
            tool: "edit_file".to_owned(),
            detail: Some("src/lib.rs".to_owned()),
            description: Some("tighten the parser".to_owned()),
            kind: "edit".to_owned(),
            success: false,
            started_ms: 1_000,
            ended_ms: 2_500,
            files: vec![FileChange {
                path: "src/lib.rs".to_owned(),
                additions: 4,
                deletions: 2,
            }],
            output: None,
            outcome: None,
        };
        save(folder.path(), &[step]).expect("steps");

        let renderer = Renderer::new(UiSettings::from_environment(false));
        let shown = render(folder.path(), renderer, 100).expect("history");
        assert!(shown.contains("2 earlier turns"));
        assert!(!shown.contains("answer to request 002"));
        assert!(shown.contains("request 003"));
        assert!(shown.contains("answer to request 003"));
        assert!(shown.contains("src/lib.rs"));
        assert!(shown.contains("+4"));
        assert!(shown.contains("-2"));
        assert!(shown.contains("1.5s"));
        // The whole answer, as it was shown live.
        assert!(shown.contains("line 25"));
        assert!(shown.contains("tighten the parser"));
        let step_at = shown.find("src/lib.rs").expect("step");
        assert!(shown.find("request 012").expect("request") < step_at);
        assert!(step_at < shown.find("line 1").expect("answer"));

        let empty = tempfile::tempdir().expect("folder");
        assert_eq!(render(empty.path(), renderer, 100), None);
    }

    #[test]
    fn command_output_comes_back_as_a_folded_block() {
        let folder = tempfile::tempdir().expect("folder");
        let snapshot = ConversationSnapshot {
            turns: vec![SavedTurn {
                user: "run the tests".to_owned(),
                assistant: "All green.".to_owned(),
            }],
            ..ConversationSnapshot::default()
        };
        crate::session_resume::save_conversation(folder.path(), &snapshot).expect("saved");
        let step = Step {
            turn: 0,
            key: turn_key("run the tests"),
            tool: "run_shell".to_owned(),
            detail: Some("cargo test".to_owned()),
            description: Some("run the suite".to_owned()),
            kind: "execute".to_owned(),
            success: true,
            started_ms: 1_000,
            ended_ms: 3_000,
            files: Vec::new(),
            output: Some("test a ... ok\ntest b ... ok".to_owned()),
            outcome: None,
        };
        save(folder.path(), &[step]).expect("steps");
        let renderer = Renderer::new(UiSettings::from_environment(false));
        let shown = entries(folder.path(), renderer, 100).expect("history");
        let output_block = shown
            .iter()
            .find_map(|entry| match entry {
                Entry::Folded {
                    collapsed, body, ..
                } => Some((collapsed, body)),
                Entry::Line(_) => None,
            })
            .expect("output block");
        assert!(output_block.0.contains("2 lines"));
        assert_eq!(output_block.1.len(), 2);
        assert!(shown.iter().any(|entry| matches!(
            entry,
            Entry::Line(line) if line.contains("cargo test") && line.contains("run the suite")
        )));
    }
}
