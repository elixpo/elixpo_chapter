//! The `/running` panel: helpers, background commands and local jobs in one
//! live list. `/agents` and `/jobs` open it too in an interactive terminal.
//!
//! Keys: ↑/↓ (or j/k) choose, Enter (or o) opens the item's transcript or
//! output, s stops it after a confirmation, b moves a foreground command to
//! the background, c continues a sub-agent that failed or was stopped, a goes
//! to the pending approval, Esc (or q) closes. The
//! list refreshes twice a second.

use std::time::Duration;

use anyhow::Result;
use crossterm::event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use crossterm::terminal::size;
use crumb_ui::{ChoiceDialogView, ChoiceRow, Renderer};

use crate::choice_dialog::{self, BlockPainter, ChoiceDialog, DialogOutcome, DialogRow};
use crate::running::{RunningBoard, RunningItem, RunningKind, RunningSnapshot};
use crate::{InputContext, RawModeGuard};

const REFRESH: Duration = Duration::from_millis(500);
const HINT: &str =
    "↑/↓ choose · Enter output · s stop · c continue · b background · a approval · Esc close";
const OUTPUT_HINT: &str = "↑/↓ scroll · PgUp/PgDn page · Esc back";

/// How the panel was left.
#[derive(Debug, Eq, PartialEq)]
pub(crate) enum PanelExit {
    Closed,
    /// There was nothing to show, so it did not open.
    Empty,
    /// The user wants the pending approval; the caller lets it show.
    Approval,
}

/// Whether `command` opens the panel: `/running` always (as a plain list
/// when not interactive), and bare `/agents` and `/jobs` in an interactive
/// terminal. Their other forms keep working as before.
pub(crate) fn opens(command: &str, interactive: bool) -> bool {
    command == "/running" || (interactive && matches!(command, "/agents" | "/jobs"))
}

/// Runs `/running` (or bare `/agents`, `/jobs`) at the prompt.
pub(crate) fn run_command(command: &str, context: &mut InputContext<'_>) -> Result<()> {
    let map = context.agent_runtime.as_ref().map(|runtime| {
        let config = crate::read_agent_config(context.cwd).unwrap_or_default();
        runtime.agent_map(crate::agent_map_main_label(
            context.cwd,
            &config,
            runtime.token_usage().0,
        ))
    });
    let board = crate::running::terminal_board(map.as_ref(), context.cwd);
    if !context.interactive {
        let width = size().map_or(100, |(columns, _)| usize::from(columns));
        writeln!(context.writer, "{}", plain_list(&board.snapshot(), width))?;
        return Ok(());
    }
    if command == "/agents" {
        let folder = context.cwd.file_name().unwrap_or_default();
        let message = crate::agent_window::open(board, folder.to_string_lossy().into_owned())?;
        writeln!(context.writer, "{message}")?;
        return Ok(());
    }
    let note = map.as_ref().map(|map| map.view().main).unwrap_or_default();
    if run(&board, &note, context.renderer, context.fullscreen)? == PanelExit::Empty {
        writeln!(
            context.writer,
            "  ◆ Nothing is running · helper agents, background commands and local jobs show here"
        )?;
        if let Some(hint) = crate::custom_agents::hint(context.cwd) {
            writeln!(context.writer, "  {hint}")?;
        }
    }
    if context.fullscreen {
        // The panel drew over the bottom of the screen.
        let state = context
            .transcript
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        crate::render_transcript_view(&state, context.renderer, context.header_rows)?;
    }
    Ok(())
}

/// Shows the panel until the user closes it.
pub(crate) fn run(
    board: &RunningBoard,
    note: &str,
    renderer: Renderer,
    fullscreen: bool,
) -> Result<PanelExit> {
    if board.snapshot().items.is_empty() {
        return Ok(PanelExit::Empty);
    }
    let _raw_mode = RawModeGuard::enable()?;
    let mut painter = BlockPainter::new(fullscreen);
    let mut selected: Option<String> = None;
    let mut message: Option<String> = None;
    loop {
        let snapshot = board.snapshot();
        let index = selected
            .as_deref()
            .and_then(|id| snapshot.items.iter().position(|item| item.id == id))
            .unwrap_or(0);
        let width = choice_dialog::dialog_width()?;
        let height = size()?.1;
        painter.paint(&panel_block(
            renderer,
            &snapshot,
            index,
            &panel_notes(note, &snapshot, message.as_deref()),
            (width, height),
        ))?;
        let Some(key) = read_key(REFRESH)? else {
            continue;
        };
        let count = snapshot.items.len();
        match (PanelKey::from(&key), snapshot.items.get(index)) {
            (PanelKey::Close, _) => {
                painter.clear()?;
                return Ok(PanelExit::Closed);
            }
            (PanelKey::Up, Some(_)) => {
                selected = Some(snapshot.items[(index + count - 1) % count].id.clone());
            }
            (PanelKey::Down, Some(_)) => {
                selected = Some(snapshot.items[(index + 1) % count].id.clone());
            }
            (PanelKey::Open, Some(item)) => {
                painter.clear()?;
                show_output(board, item, renderer, fullscreen)?;
            }
            (PanelKey::Stop, Some(item)) => {
                painter.clear()?;
                message = Some(confirm_stop(board, item, renderer, fullscreen)?);
            }
            (PanelKey::Background, Some(item)) => {
                message = Some(move_to_background(board, item));
            }
            (PanelKey::Continue, Some(item)) => {
                message = Some(
                    board
                        .resume(&item.id)
                        .unwrap_or_else(|error| format!("{error:#}")),
                );
            }
            (PanelKey::Approval, _) if snapshot.waiting() > 0 => {
                painter.clear()?;
                return Ok(PanelExit::Approval);
            }
            (PanelKey::Approval, _) => {
                message = Some("Nothing is waiting for approval".to_owned());
            }
            _ => {}
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PanelKey {
    Up,
    Down,
    Open,
    Stop,
    Background,
    Continue,
    Approval,
    Close,
    Other,
}

impl From<&KeyEvent> for PanelKey {
    fn from(key: &KeyEvent) -> Self {
        match key.code {
            KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => Self::Close,
            KeyCode::Up | KeyCode::Char('k') => Self::Up,
            KeyCode::Down | KeyCode::Char('j') => Self::Down,
            KeyCode::Enter | KeyCode::Char('o') => Self::Open,
            KeyCode::Char('s') => Self::Stop,
            KeyCode::Char('b') => Self::Background,
            KeyCode::Char('c') => Self::Continue,
            KeyCode::Char('a') => Self::Approval,
            KeyCode::Esc | KeyCode::Char('q') => Self::Close,
            _ => Self::Other,
        }
    }
}

/// The next key press, or `None` when `timeout` passes first.
fn read_key(timeout: Duration) -> Result<Option<KeyEvent>> {
    if !event::poll(timeout)? {
        return Ok(None);
    }
    Ok(match event::read()? {
        Event::Key(key) if matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat) => {
            Some(key)
        }
        _ => None,
    })
}

fn panel_notes(note: &str, snapshot: &RunningSnapshot, message: Option<&str>) -> Vec<String> {
    let mut notes = Vec::new();
    if !note.is_empty() {
        notes.push(note.to_owned());
    }
    notes.push(summary_line(snapshot));
    notes.extend(message.map(str::to_owned));
    notes
}

/// `2 running · 1 needs approval · 3 finished`.
pub(crate) fn summary_line(snapshot: &RunningSnapshot) -> String {
    let waiting = snapshot.waiting();
    let running = snapshot.active() - waiting;
    let finished = snapshot.items.len() - snapshot.active();
    let mut parts = vec![format!("{running} running")];
    if waiting > 0 {
        parts.push(format!("{waiting} need approval"));
    }
    if finished > 0 {
        parts.push(format!("{finished} finished"));
    }
    parts.join(" · ")
}

/// The panel as a choice dialog filling the screen's height.
fn panel_block(
    renderer: Renderer,
    snapshot: &RunningSnapshot,
    selected: usize,
    notes: &[String],
    (width, height): (u16, u16),
) -> String {
    // The dialog is 56 to 100 columns wide; a row loses its border, padding
    // and cursor.
    let row_width = usize::from(width.clamp(56, 100)).saturating_sub(6);
    // Each item hangs off the main agent in the notes above, as a tree.
    let count = snapshot.items.len();
    let labels = snapshot
        .items
        .iter()
        .enumerate()
        .map(|(index, item)| {
            format!(
                "{} {}",
                tree_branch(index, count),
                item_row(item, row_width.saturating_sub(3))
            )
        })
        .collect::<Vec<_>>();
    let rows = labels
        .iter()
        .map(|label| ChoiceRow {
            label,
            detail: "",
            checked: None,
        })
        .collect::<Vec<_>>();
    renderer.choice_dialog(
        &ChoiceDialogView {
            title: "Running",
            notes,
            rows: &rows,
            selected,
            visible_rows: usize::from(height).saturating_sub(8 + notes.len()).max(3),
            hint: HINT,
        },
        width,
    )
}

/// One item in at most `width` characters. The symbol, name and status
/// always show; kind, elapsed time, tokens and activity follow as they fit,
/// and the activity is shortened rather than dropped when it can be.
pub(crate) fn item_row(item: &RunningItem, width: usize) -> String {
    let mut line = format!(
        "{} {} · {}",
        item.status.symbol(),
        item.name,
        item.status.label()
    );
    let activity = item
        .approval
        .as_ref()
        .map_or_else(|| item.activity.clone(), |tool| format!("approve {tool}"));
    let extras = [
        Some(item.kind.label().to_owned()),
        Some(crate::elapsed_label(Duration::from_millis(item.elapsed_ms))),
        item.tokens
            .map(|tokens| format!("{} tokens", crate::compact_token_count(tokens))),
    ];
    for extra in extras.into_iter().flatten() {
        if line.chars().count() + 3 + extra.chars().count() <= width {
            line.push_str(" · ");
            line.push_str(&extra);
        }
    }
    let room = width.saturating_sub(line.chars().count() + 3);
    if !activity.is_empty() && room >= 8 {
        line.push_str(" · ");
        line.push_str(&fit(&activity, room));
    }
    fit(&line, width)
}

fn fit(text: &str, width: usize) -> String {
    if text.chars().count() <= width {
        return text.to_owned();
    }
    let mut fitted = text
        .chars()
        .take(width.saturating_sub(1))
        .collect::<String>();
    if width > 0 {
        fitted.push('…');
    }
    fitted
}

/// `/running` outside an interactive terminal.
pub(crate) fn plain_list(snapshot: &RunningSnapshot, width: usize) -> String {
    if snapshot.items.is_empty() {
        return fit("◆ Nothing is running", width);
    }
    let mut lines = vec![fit(
        &format!("◆ Running · {}", summary_line(snapshot)),
        width,
    )];
    let count = snapshot.items.len();
    for (index, item) in snapshot.items.iter().enumerate() {
        lines.push(format!(
            "  {} {}",
            tree_branch(index, count),
            item_row(item, width.saturating_sub(5))
        ));
    }
    lines.join("\n")
}

/// The tree branch for item `index` of `count`: the last one closes it.
pub(crate) const fn tree_branch(index: usize, count: usize) -> &'static str {
    if index + 1 >= count {
        "└─"
    } else {
        "├─"
    }
}

/// The `visible` lines ending `back` lines before the end; `back` is
/// clamped so the window stays full.
pub(crate) fn output_window(lines: &[String], visible: usize, back: &mut usize) -> Vec<String> {
    *back = (*back).min(lines.len().saturating_sub(visible));
    let end = lines.len() - *back;
    lines[end.saturating_sub(visible)..end].to_vec()
}

/// An item's transcript or output, refreshed while it is open.
fn show_output(
    board: &RunningBoard,
    item: &RunningItem,
    renderer: Renderer,
    fullscreen: bool,
) -> Result<()> {
    let mut painter = BlockPainter::new(fullscreen);
    let title = format!("{} · {}", item.name, item.kind.label());
    let rows = [ChoiceRow {
        label: "Back to the running view",
        detail: "",
        checked: None,
    }];
    let mut back = 0;
    loop {
        let text = board
            .output(&item.id)
            .unwrap_or_else(|| "No output for this item.".to_owned());
        let lines = text.lines().map(str::to_owned).collect::<Vec<_>>();
        let visible = usize::from(size()?.1).saturating_sub(9).max(3);
        let window = output_window(&lines, visible, &mut back);
        painter.paint(&renderer.choice_dialog(
            &ChoiceDialogView {
                title: &title,
                notes: &window,
                rows: &rows,
                selected: 0,
                visible_rows: 1,
                hint: OUTPUT_HINT,
            },
            choice_dialog::dialog_width()?,
        ))?;
        let Some(key) = read_key(REFRESH)? else {
            continue;
        };
        match key.code {
            KeyCode::Up | KeyCode::Char('k') => back += 1,
            KeyCode::Down | KeyCode::Char('j') => back = back.saturating_sub(1),
            KeyCode::PageUp => back += visible,
            KeyCode::PageDown => back = back.saturating_sub(visible),
            KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => break,
            KeyCode::Esc | KeyCode::Enter | KeyCode::Left | KeyCode::Char('q') => break,
            _ => {}
        }
    }
    painter.clear()?;
    Ok(())
}

/// What stopping an item does, for the confirmation.
const fn stop_effect(kind: RunningKind) -> &'static str {
    match kind {
        RunningKind::Agent => "only this helper stops; its team carries on",
        RunningKind::Command => "ends the command and everything it started",
        RunningKind::Job => "asks the job's worker to cancel",
        RunningKind::Service => "stops the service",
    }
}

/// Asks before stopping `item`, then stops it. Returns a line for the panel.
fn confirm_stop(
    board: &RunningBoard,
    item: &RunningItem,
    renderer: Renderer,
    fullscreen: bool,
) -> Result<String> {
    if !item.status.is_active() {
        return Ok(format!(
            "{} is {}; nothing to stop",
            item.name,
            item.status.label()
        ));
    }
    let title = format!("Stop {}?", item.name);
    let notes = vec![format!("{} · {}", item.kind.label(), item.activity)];
    // Keeping it is first, so a stray Enter does not stop anything.
    let mut rows = vec![
        DialogRow {
            label: "Keep it running".to_owned(),
            detail: String::new(),
            checked: None,
        },
        DialogRow {
            label: "Stop it".to_owned(),
            detail: stop_effect(item.kind).to_owned(),
            checked: None,
        },
    ];
    let dialog = ChoiceDialog {
        title: &title,
        notes: &notes,
        hint: "Enter choose · Esc keep it running",
        actions: &[],
    };
    Ok(
        match choice_dialog::run_choice_dialog(renderer, &dialog, &mut rows, fullscreen)? {
            DialogOutcome::Chosen(1) => match board.stop(&item.id) {
                Ok(()) => stopped_message(board, item),
                Err(error) => format!("Could not stop {}: {error:#}", item.name),
            },
            _ => format!("{} keeps running", item.name),
        },
    )
}

/// After a stop: how the item ended (`npm run dev · stopped by you · last:
/// ready`) once it has, else that it is stopping.
fn stopped_message(board: &RunningBoard, item: &RunningItem) -> String {
    board
        .snapshot()
        .items
        .into_iter()
        .find(|now| now.id == item.id && !now.status.is_active())
        .map_or_else(
            || format!("Stopping {}", item.name),
            |now| format!("{} · {}", now.name, now.activity),
        )
}

/// `b`: moves a foreground `run_shell` command to the background.
fn move_to_background(board: &RunningBoard, item: &RunningItem) -> String {
    if !item.backgroundable {
        return format!(
            "{} is not a foreground command; only those move to the background",
            item.name
        );
    }
    match board.background(&item.id) {
        Ok(()) => format!(
            "Moving {} to the background · it keeps running as a job",
            item.name
        ),
        Err(error) => format!("Could not move {}: {error:#}", item.name),
    }
}

#[cfg(test)]
mod tests {
    use crate::running::RunningStatus;
    use crate::running::tests::item;

    use super::{
        RunningSnapshot, item_row, opens, output_window, plain_list, summary_line, tree_branch,
    };

    #[test]
    fn b_moves_only_foreground_commands_and_a_stop_reports_how_it_ended() {
        use std::sync::Arc;

        use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

        use crate::running::tests::{fake, shell_item};
        use crate::running::{RunningBoard, RunningSource};

        let source = fake(vec![
            shell_item("shell:s1:1", "s1"),
            item("agent:a", RunningStatus::Running, Some("s1")),
        ]);
        let mut board = RunningBoard::default();
        board.register(Arc::clone(&source) as Arc<dyn RunningSource>);
        let snapshot = board.snapshot();
        assert_eq!(
            super::move_to_background(&board, &snapshot.items[0]),
            "Moving cargo build to the background · it keeps running as a job"
        );
        assert!(
            super::move_to_background(&board, &snapshot.items[1])
                .contains("not a foreground command")
        );
        assert_eq!(
            super::PanelKey::from(&KeyEvent::new(KeyCode::Char('b'), KeyModifiers::NONE)),
            super::PanelKey::Background
        );
        board.stop("agent:a").expect("stops");
        assert_eq!(
            super::stopped_message(&board, &snapshot.items[1]),
            "◆ agent:a · Reading · read_file"
        );
    }

    #[test]
    fn rows_fit_narrow_widths_and_keep_name_and_status() {
        let mut row = item("agent:a", RunningStatus::WaitingForApproval, Some("s1"));
        row.activity = "Searching · search_code for the parser's error recovery".to_owned();
        let wide = item_row(&row, 100);
        assert!(
            wide.starts_with("? ◆ agent:a · needs approval · agent · 1s · 1.2k tokens"),
            "{wide}"
        );
        assert!(wide.ends_with("approve edit_file"), "{wide}");
        for width in [12, 20, 30, 40, 50, 60] {
            let line = item_row(&row, width);
            assert!(line.chars().count() <= width, "{width}: {line}");
        }
        assert_eq!(item_row(&row, 30), "? ◆ agent:a · needs approval");
        let narrow = item_row(&row, 12);
        assert!(narrow.starts_with("? ◆ agent:a"), "{narrow}");
        assert!(narrow.ends_with('…'), "{narrow}");

        let mut command = item("command:s1:1", RunningStatus::Running, Some("s1"));
        command.tokens = None;
        command.activity =
            "Compiling crumb-cli v1.9.0 (/work/crates/crumb-cli) and more".to_owned();
        let line = item_row(&command, 56);
        assert!(line.chars().count() <= 56, "{line}");
        assert!(
            line.contains("· Compiling"),
            "the activity is shortened, not dropped: {line}"
        );
        assert!(line.ends_with('…'), "{line}");
    }

    #[test]
    fn the_plain_list_and_summary_count_by_status() {
        let snapshot = RunningSnapshot {
            items: vec![
                item("agent:a", RunningStatus::WaitingForApproval, Some("s1")),
                item("agent:b", RunningStatus::Running, Some("s1")),
                item("agent:c", RunningStatus::Done, Some("s1")),
            ],
        };
        assert_eq!(
            summary_line(&snapshot),
            "1 running · 1 need approval · 1 finished"
        );
        let list = plain_list(&snapshot, 40);
        assert!(
            list.lines().all(|line| line.chars().count() <= 40),
            "{list}"
        );
        assert_eq!(list.lines().count(), 4);
        assert!(
            list.lines()
                .nth(1)
                .is_some_and(|line| line.starts_with("  ├─ "))
        );
        assert!(
            list.lines()
                .nth(3)
                .is_some_and(|line| line.starts_with("  └─ "))
        );
        assert_eq!(tree_branch(0, 1), "└─");
        assert_eq!(tree_branch(0, 2), "├─");
        assert_eq!(
            plain_list(&RunningSnapshot::default(), 40),
            "◆ Nothing is running"
        );
    }

    #[test]
    fn output_scrolls_within_its_lines() {
        let lines = (1..=10).map(|n| n.to_string()).collect::<Vec<_>>();
        let mut back = 0;
        assert_eq!(output_window(&lines, 3, &mut back), ["8", "9", "10"]);
        back = 2;
        assert_eq!(output_window(&lines, 3, &mut back), ["6", "7", "8"]);
        back = 50;
        assert_eq!(output_window(&lines, 3, &mut back), ["1", "2", "3"]);
        assert_eq!(back, 7);
        let mut back = 4;
        assert_eq!(output_window(&lines[..2], 3, &mut back), ["1", "2"]);
        assert_eq!(back, 0);
    }

    #[test]
    fn running_agents_and_jobs_open_the_panel() {
        assert!(opens("/running", false));
        assert!(opens("/agents", true));
        assert!(opens("/jobs", true));
        assert!(!opens("/agents", false), "scripts keep the text map");
        assert!(!opens("/jobs list", true));
        assert!(!opens("/agents 2", true));
    }
}
