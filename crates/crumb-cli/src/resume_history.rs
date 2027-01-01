//! A resumed session's earlier turns, printed the way the live view showed
//! them: the request, one line for each step with its changed files, then
//! the answer. Long sessions show only their newest turns.

use std::path::Path;
use std::time::Duration;

use crumb_ui::Renderer;

use crate::session_steps::Step;

/// Turns shown in full; older ones are counted on one line.
const SHOWN_TURNS: usize = 10;
/// Answer lines shown for each turn.
const ANSWER_LINES: usize = 20;

/// The saved turns of the session in `folder`, rendered for a terminal
/// `width` columns wide; `None` when nothing was saved.
pub(crate) fn render(folder: &Path, renderer: Renderer, width: u16) -> Option<String> {
    let saved = crate::session_resume::load_conversation(folder)?;
    if saved.turns.is_empty() {
        return None;
    }
    let steps = crate::session_steps::steps_by_turn(crate::session_steps::load(folder), &saved);
    let hidden = saved.turns.len().saturating_sub(SHOWN_TURNS);
    let mut lines = Vec::new();
    if hidden > 0 {
        let noun = if hidden == 1 { "turn" } else { "turns" };
        lines.push(renderer.agent_notice(&format!("{hidden} earlier {noun}")));
    }
    for (turn, steps) in saved.turns.iter().zip(&steps).skip(hidden) {
        lines.push(renderer.transcript_input_at("", &turn.user, None, width));
        for step in steps {
            lines.extend(step_lines(step, renderer));
        }
        if !turn.assistant.trim().is_empty() {
            lines.push(renderer.agent_response_for_width(&clip_answer(&turn.assistant), width));
        }
    }
    Some(lines.join("\n"))
}

/// A finished step as the live view prints it, then each file it changed.
fn step_lines(step: &Step, renderer: Renderer) -> Vec<String> {
    let first = if step.tool == "spawn_agents" {
        renderer.agent_tool_result(&step.tool, step.success)
    } else {
        let elapsed = Duration::from_millis(step.ended_ms.saturating_sub(step.started_ms));
        renderer.agent_tool_finished(
            &crate::finished_tool_activity(
                &step.tool,
                step.detail.as_deref(),
                step.success,
                elapsed,
            ),
            step.success,
        )
    };
    let mut lines = vec![first];
    lines.extend(
        step.files
            .iter()
            .map(|file| renderer.agent_file_change(&file.path, file.additions, file.deletions)),
    );
    lines
}

/// The first [`ANSWER_LINES`] lines of an answer, noting how many more
/// there were.
fn clip_answer(answer: &str) -> String {
    let lines = answer.trim_end().lines().collect::<Vec<_>>();
    if lines.len() <= ANSWER_LINES {
        return answer.trim_end().to_owned();
    }
    let more = lines.len() - ANSWER_LINES;
    format!(
        "{}\n\n… {more} more lines",
        lines[..ANSWER_LINES].join("\n")
    )
}

#[cfg(test)]
mod tests {
    use crumb_harness::{ConversationSnapshot, SavedTurn};
    use crumb_ui::{Renderer, UiSettings};

    use super::{ANSWER_LINES, SHOWN_TURNS, render};
    use crate::session_steps::{FileChange, Step, save, turn_key};

    #[test]
    fn a_resumed_session_shows_its_turns_with_their_steps() {
        let folder = tempfile::tempdir().expect("folder");
        let users = (1..=SHOWN_TURNS + 2)
            .map(|turn| format!("request {turn}"))
            .collect::<Vec<_>>();
        let mut turns = users
            .iter()
            .map(|user| SavedTurn {
                user: user.clone(),
                assistant: format!("answer to {user}"),
            })
            .collect::<Vec<_>>();
        let last = turns.len() - 1;
        turns[last].assistant = (1..=ANSWER_LINES + 5)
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
            description: None,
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
        };
        save(folder.path(), &[step]).expect("steps");

        let renderer = Renderer::new(UiSettings::from_environment(false));
        let shown = render(folder.path(), renderer, 100).expect("history");
        assert!(shown.contains("2 earlier turns"));
        assert!(!shown.contains("answer to request 2"));
        assert!(shown.contains("request 3"));
        assert!(shown.contains("answer to request 3"));
        assert!(shown.contains("src/lib.rs"));
        assert!(shown.contains("+4"));
        assert!(shown.contains("-2"));
        assert!(shown.contains("1.5s"));
        assert!(shown.contains("line 20"));
        assert!(!shown.contains("line 21"));
        assert!(shown.contains("5 more lines"));
        let step_at = shown.find("src/lib.rs").expect("step");
        assert!(shown.find("request 12").expect("request") < step_at);
        assert!(step_at < shown.find("line 1").expect("answer"));

        let empty = tempfile::tempdir().expect("folder");
        assert_eq!(render(empty.path(), renderer, 100), None);
    }
}
