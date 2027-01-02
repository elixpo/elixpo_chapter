//! `/clear`: start a fresh agent conversation without leaving the terminal.
//!
//! The agent's conversation, the transcript and the context meter start
//! over, and the next request opens a new session in the same folder. The
//! ended session stays saved, so `/sessions` can resume it. The shell
//! (folder, environment, history), the mode, model and permissions, and the
//! memory files are untouched. Nothing on disk is deleted.

use anyhow::Result;

/// Shown when `/clear` is typed while a turn is running or paused.
pub(crate) const BUSY: &str =
    "/clear waits for the running turn · press Esc (or /cancel) to stop it, then /clear";

/// The label on the divider between the old and the new conversation.
const DIVIDER_LABEL: &str = " New conversation ";
/// Width of the divider when the terminal width is unknown.
const DEFAULT_WIDTH: usize = 60;

/// Whether `command` is `/clear`, with or without arguments.
pub(crate) fn is_clear(command: &str) -> bool {
    let command = command.trim();
    command == "/clear" || command.starts_with("/clear ")
}

/// The refusal for a line typed while a turn runs, when the line is `/clear`.
pub(crate) fn busy_reply(input: &str) -> Option<&'static str> {
    is_clear(input).then_some(BUSY)
}

/// Runs `/clear` between turns.
pub(crate) fn run(command: &str, context: &mut crate::InputContext<'_>) -> Result<()> {
    if command.trim() != "/clear" {
        writeln!(context.writer, "/clear takes no arguments.")?;
        return Ok(());
    }
    let ended = context
        .agent_runtime
        .as_mut()
        .and_then(crate::agent_runtime::AgentRuntime::start_new_conversation);
    if context.fullscreen {
        let mut state = context
            .transcript
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        reset_transcript(&mut state);
    }
    let width = crossterm::terminal::size().map_or(DEFAULT_WIDTH, |(columns, _)| {
        usize::from(columns).saturating_sub(4)
    });
    writeln!(context.writer, "{}", divider(width))?;
    writeln!(context.writer, "{}", summary(ended.as_deref()))?;
    Ok(())
}

/// Empties the full-screen transcript; the footer is redrawn after the command.
fn reset_transcript(state: &mut crate::TranscriptState) {
    let footer_items = std::mem::take(&mut state.footer_items);
    // The next turn shows its pack, mode and effort again.
    crate::LAST_AGENT_HEADER
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clear();
    *state = crate::TranscriptState {
        footer_items,
        ..crate::TranscriptState::default()
    };
}

/// `──── New conversation ────`, `width` columns wide.
fn divider(width: usize) -> String {
    let label = DIVIDER_LABEL.chars().count();
    let rule = width.saturating_sub(label).max(8);
    let left = rule / 2;
    format!(
        "{}{DIVIDER_LABEL}{}",
        "─".repeat(left),
        "─".repeat(rule - left)
    )
}

/// What happened to the previous conversation.
fn summary(ended: Option<&str>) -> String {
    match ended {
        Some(id) => format!(
            "◇ Context cleared · the previous conversation is saved as {id} · /sessions resumes it"
        ),
        None => "◇ Context cleared · the next request starts a new conversation".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_only_the_clear_command() {
        assert!(is_clear("/clear"));
        assert!(is_clear("  /clear  "));
        assert!(is_clear("/clear now"));
        assert!(!is_clear("/clearly"));
        assert!(!is_clear("clear"));
        assert!(!is_clear("/compact"));
    }

    #[test]
    fn clear_is_refused_while_a_turn_runs() {
        assert_eq!(busy_reply("/clear"), Some(BUSY));
        assert!(BUSY.contains("Esc"));
        assert_eq!(busy_reply("fix the tests"), None);
        assert_eq!(busy_reply("/cancel"), None);
    }

    #[test]
    fn reset_transcript_drops_lines_and_keeps_the_footer() {
        let mut state = crate::TranscriptState::default();
        state.append("first answer\nsecond line");
        state.scroll_offset = 1;
        state.unseen_lines = 2;
        state.live_lines = 1;
        state
            .footer_items
            .push((crumb_ui::FooterItem::Context, "12k context".to_owned()));
        reset_transcript(&mut state);
        assert!(state.lines.is_empty());
        assert!(state.tool_outputs.is_empty());
        assert_eq!(state.scroll_offset, 0);
        assert_eq!(state.unseen_lines, 0);
        assert_eq!(state.live_lines, 0);
        assert_eq!(state.footer_items.len(), 1);
    }

    #[test]
    fn divider_fills_the_width_around_its_label() {
        let line = divider(40);
        assert!(line.contains("New conversation"));
        assert_eq!(line.chars().count(), 40);
        assert!(divider(0).contains("New conversation"));
    }

    #[test]
    fn summary_names_the_saved_session() {
        assert!(summary(Some("abc123")).contains("abc123"));
        assert!(summary(Some("abc123")).contains("/sessions"));
        assert!(summary(None).contains("new conversation"));
    }
}
