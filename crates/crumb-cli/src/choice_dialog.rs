//! Arrow-key choice lists and one-line text prompts drawn at the bottom of
//! the terminal. Shared by `/sessions` and agent questions.

use std::io::{self, Write};

use anyhow::Result;
use crossterm::cursor::{MoveTo, MoveToColumn, MoveUp};
use crossterm::event::{
    Event, KeyCode, KeyEventKind, KeyModifiers, MouseButton, MouseEventKind, read,
};
use crossterm::terminal::{Clear, ClearType, size};
use crumb_ui::{ChoiceDialogView, ChoiceRow, Renderer};

use crate::{FULLSCREEN_SIDE_GUTTER, RawModeGuard};

/// Rows shown at once; longer lists scroll with the selection.
const VISIBLE_ROWS: usize = 10;

/// One row of a choice dialog.
pub(crate) struct DialogRow {
    pub label: String,
    pub detail: String,
    /// `Some` makes the row a checkbox the user toggles with Space.
    pub checked: Option<bool>,
}

/// What the user did in a choice dialog.
#[derive(Debug, Eq, PartialEq)]
pub(crate) enum DialogOutcome {
    Chosen(usize),
    /// A caller-defined action key pressed on the selected row.
    Action(char, usize),
    Cancelled,
}

/// Text and keys for one choice dialog.
pub(crate) struct ChoiceDialog<'a> {
    pub title: &'a str,
    pub notes: &'a [String],
    pub hint: &'a str,
    pub actions: &'a [char],
}

/// Shows a choice list until the user picks, acts, or cancels. In fullscreen
/// the caller repaints the transcript afterwards; inline the box is erased.
pub(crate) fn run_choice_dialog(
    renderer: Renderer,
    dialog: &ChoiceDialog<'_>,
    rows: &mut [DialogRow],
    fullscreen: bool,
) -> Result<DialogOutcome> {
    run_choice_dialog_at(renderer, dialog, rows, 0, fullscreen)
}

/// [`run_choice_dialog`] with the cursor starting on row `start`.
pub(crate) fn run_choice_dialog_at(
    renderer: Renderer,
    dialog: &ChoiceDialog<'_>,
    rows: &mut [DialogRow],
    start: usize,
    fullscreen: bool,
) -> Result<DialogOutcome> {
    if rows.is_empty() {
        return Ok(DialogOutcome::Cancelled);
    }
    let _raw_mode = RawModeGuard::enable()?;
    let mut painter = BlockPainter::new(fullscreen);
    let mut selected = start.min(rows.len() - 1);
    loop {
        let views = rows
            .iter()
            .map(|row| ChoiceRow {
                label: &row.label,
                detail: &row.detail,
                checked: row.checked,
            })
            .collect::<Vec<_>>();
        let view = ChoiceDialogView {
            title: dialog.title,
            notes: dialog.notes,
            rows: &views,
            selected,
            visible_rows: VISIBLE_ROWS,
            hint: dialog.hint,
        };
        painter.paint(&renderer.choice_dialog(&view, dialog_width()?))?;
        let key = match read()? {
            Event::Key(key) => key,
            Event::Mouse(mouse) if mouse.kind == MouseEventKind::Down(MouseButton::Left) => {
                if let Some(index) = painter.clicked_row(mouse.row, dialog, rows.len(), selected) {
                    painter.clear()?;
                    return Ok(DialogOutcome::Chosen(index));
                }
                continue;
            }
            _ => continue,
        };
        if !matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat) {
            continue;
        }
        let outcome = match key.code {
            KeyCode::Up | KeyCode::Char('k') => {
                selected = selected.checked_sub(1).unwrap_or(rows.len() - 1);
                None
            }
            KeyCode::Down | KeyCode::Char('j') => {
                selected = (selected + 1) % rows.len();
                None
            }
            KeyCode::Char(' ') => {
                if let Some(checked) = rows[selected].checked.as_mut() {
                    *checked = !*checked;
                }
                None
            }
            KeyCode::Left if dialog.actions.contains(&'←') => {
                Some(DialogOutcome::Action('←', selected))
            }
            KeyCode::Right if dialog.actions.contains(&'→') => {
                Some(DialogOutcome::Action('→', selected))
            }
            KeyCode::Enter => Some(DialogOutcome::Chosen(selected)),
            KeyCode::Esc => Some(DialogOutcome::Cancelled),
            KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                Some(DialogOutcome::Cancelled)
            }
            KeyCode::Char(action) if dialog.actions.contains(&action) => {
                Some(DialogOutcome::Action(action, selected))
            }
            KeyCode::Char(digit @ '1'..='9') => {
                let index = usize::from(digit as u8 - b'1');
                if index < rows.len() {
                    selected = index;
                }
                None
            }
            _ => None,
        };
        if let Some(outcome) = outcome {
            painter.clear()?;
            return Ok(outcome);
        }
    }
}

/// Asks for one line of text. Returns `None` when cancelled or left empty.
pub(crate) fn run_text_prompt(
    renderer: Renderer,
    title: &str,
    initial: &str,
    fullscreen: bool,
) -> Result<Option<String>> {
    run_placeholder_prompt(renderer, title, initial, "", fullscreen)
}

/// [`run_text_prompt`] with a grey example that Tab takes.
pub(crate) fn run_placeholder_prompt(
    renderer: Renderer,
    title: &str,
    initial: &str,
    placeholder: &str,
    fullscreen: bool,
) -> Result<Option<String>> {
    let _raw_mode = RawModeGuard::enable()?;
    let mut painter = BlockPainter::new(fullscreen);
    let mut value = initial.to_owned();
    loop {
        painter.paint(&renderer.text_prompt_dialog(
            title,
            &value,
            placeholder,
            if placeholder.is_empty() {
                "Enter save · Esc cancel"
            } else {
                "Tab use example · Enter save · Esc cancel"
            },
            dialog_width()?,
        ))?;
        let Event::Key(key) = read()? else {
            continue;
        };
        if !matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat) {
            continue;
        }
        match key.code {
            KeyCode::Enter => {
                painter.clear()?;
                let value = value.trim();
                return Ok((!value.is_empty()).then(|| value.to_owned()));
            }
            KeyCode::Esc => {
                painter.clear()?;
                return Ok(None);
            }
            KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                painter.clear()?;
                return Ok(None);
            }
            KeyCode::Tab if value.is_empty() => placeholder.clone_into(&mut value),
            KeyCode::Backspace => {
                value.pop();
            }
            KeyCode::Char(character) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                value.push(character);
            }
            _ => {}
        }
    }
}

/// The choice under line `line` of a painted dialog with `notes` note lines.
fn row_at_line(line: usize, notes: usize, rows: usize, selected: usize) -> Option<usize> {
    let visible = VISIBLE_ROWS.min(rows);
    let first = (selected + 1).saturating_sub(visible).min(rows - visible);
    let first_row_line = 3 + notes + usize::from(first > 0);
    let offset = line.checked_sub(first_row_line)?;
    (offset < visible).then_some(first + offset)
}

pub(crate) fn dialog_width() -> io::Result<u16> {
    Ok(size()?.0.saturating_sub(FULLSCREEN_SIDE_GUTTER * 2))
}

/// Draws a block at the bottom of the screen (fullscreen) or in place below
/// the cursor (inline), replacing the previous paint each time.
pub(crate) struct BlockPainter {
    fullscreen: bool,
    painted_rows: u16,
}

impl BlockPainter {
    pub(crate) const fn new(fullscreen: bool) -> Self {
        Self {
            fullscreen,
            painted_rows: 0,
        }
    }

    pub(crate) fn paint(&mut self, block: &str) -> io::Result<()> {
        let indent = " ".repeat(usize::from(FULLSCREEN_SIDE_GUTTER));
        let lines = block
            .lines()
            .map(|line| format!("{indent}{line}"))
            .collect::<Vec<_>>();
        let rows = u16::try_from(lines.len()).unwrap_or(u16::MAX);
        let mut terminal = io::stdout();
        self.move_to_block_start(&mut terminal, rows)?;
        crossterm::queue!(terminal, Clear(ClearType::FromCursorDown))?;
        write!(terminal, "{}", lines.join("\r\n"))?;
        terminal.flush()?;
        self.painted_rows = rows;
        Ok(())
    }

    /// The dialog row under a click at terminal `row`, in fullscreen, where
    /// the block's position is known. Mirrors `Renderer::choice_dialog`'s
    /// layout: border, title, notes, a blank line, then the visible rows.
    fn clicked_row(
        &self,
        row: u16,
        dialog: &ChoiceDialog<'_>,
        rows: usize,
        selected: usize,
    ) -> Option<usize> {
        if !self.fullscreen || rows == 0 {
            return None;
        }
        let (_, height) = size().ok()?;
        let block_top = height.saturating_sub(self.painted_rows);
        row_at_line(
            usize::from(row.checked_sub(block_top)?),
            dialog.notes.len(),
            rows,
            selected,
        )
    }

    pub(crate) fn clear(&mut self) -> io::Result<()> {
        let mut terminal = io::stdout();
        self.move_to_block_start(&mut terminal, self.painted_rows)?;
        crossterm::queue!(terminal, Clear(ClearType::FromCursorDown))?;
        self.painted_rows = 0;
        terminal.flush()
    }

    fn move_to_block_start(&self, terminal: &mut impl Write, rows: u16) -> io::Result<()> {
        if self.fullscreen {
            let (_, height) = size()?;
            crossterm::queue!(terminal, MoveTo(0, height.saturating_sub(rows)))
        } else {
            if self.painted_rows > 1 {
                crossterm::queue!(terminal, MoveUp(self.painted_rows - 1))?;
            }
            crossterm::queue!(terminal, MoveToColumn(0))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::row_at_line;

    #[test]
    fn clicks_map_to_the_rows_under_them() {
        // Border, title, one note, blank, then rows from line 4.
        assert_eq!(row_at_line(4, 1, 3, 0), Some(0));
        assert_eq!(row_at_line(6, 1, 3, 0), Some(2));
        assert_eq!(row_at_line(3, 1, 3, 0), None, "the blank line");
        assert_eq!(row_at_line(7, 1, 3, 0), None, "past the last row");
        // Scrolled: selecting row 14 of 20 shows rows 5..15 below an "↑ more" line.
        assert_eq!(row_at_line(5, 1, 20, 14), Some(5));
    }
}
