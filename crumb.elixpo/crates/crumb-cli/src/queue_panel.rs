//! The `/queue` panel: the follow-ups waiting behind a turn, to edit, delete,
//! reorder or send now. Full screen only; inline mode prints the list.

use anyhow::Result;
use crossterm::event::{Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers, read};
use crossterm::terminal::size;
use crumb_agent::SteeringQueue;
use crumb_ui::{ChoiceDialogView, ChoiceRow, Renderer};

use crate::RawModeGuard;
use crate::choice_dialog::{BlockPainter, dialog_width};
use crate::queue_command::preview;

const KEYS: &str = "e edit · d delete · c clear all · s send now";
const HINT: &str = "↑/↓ choose · Alt+↑/↓ reorder · Esc close";

/// How the panel was left.
#[derive(Debug, Eq, PartialEq)]
pub(crate) enum PanelExit {
    Closed,
    /// Load this message (zero-based) into the follow-up line.
    Edit(usize),
    /// The chosen message is now first in the queue; steer with it.
    SendNow,
}

/// Shows the panel until the user leaves it or the queue empties.
pub(crate) fn run(
    queue: &mut SteeringQueue,
    renderer: Renderer,
    fullscreen: bool,
) -> Result<PanelExit> {
    let _raw_mode = RawModeGuard::enable()?;
    let mut painter = BlockPainter::new(fullscreen);
    let mut selected = 0;
    loop {
        let screen = (dialog_width()?, size()?.1);
        painter.paint(&panel_block(renderer, queue, selected, screen))?;
        let Event::Key(key) = read()? else {
            continue;
        };
        if !matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat) {
            continue;
        }
        if let Some(exit) = apply_key(queue, &mut selected, &key) {
            painter.clear()?;
            return Ok(exit);
        }
    }
}

fn apply_key(queue: &mut SteeringQueue, selected: &mut usize, key: &KeyEvent) -> Option<PanelExit> {
    let last = queue.len().saturating_sub(1);
    let alt = key.modifiers.contains(KeyModifiers::ALT);
    match key.code {
        KeyCode::Esc | KeyCode::Char('q') => return Some(PanelExit::Closed),
        KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            return Some(PanelExit::Closed);
        }
        KeyCode::Up if alt => reorder(queue, selected, selected.saturating_sub(1)),
        KeyCode::Down if alt => reorder(queue, selected, selected.saturating_add(1)),
        KeyCode::Up | KeyCode::Char('k') => {
            *selected = selected.checked_sub(1).unwrap_or(last);
        }
        KeyCode::Down | KeyCode::Char('j') => {
            *selected = if *selected < last { *selected + 1 } else { 0 };
        }
        KeyCode::Char('e') => return Some(PanelExit::Edit(*selected)),
        KeyCode::Char('s') => {
            return queue
                .move_item(*selected, 0)
                .is_ok()
                .then_some(PanelExit::SendNow);
        }
        KeyCode::Char('d') | KeyCode::Delete => {
            queue.remove(*selected);
            *selected = (*selected).min(queue.len().saturating_sub(1));
        }
        KeyCode::Char('c') => queue.clear(),
        _ => {}
    }
    queue.is_empty().then_some(PanelExit::Closed)
}

/// Moves the selected message; past either end it stays put.
fn reorder(queue: &mut SteeringQueue, selected: &mut usize, to: usize) {
    if queue.move_item(*selected, to).is_ok() {
        *selected = to;
    }
}

/// The panel as a choice dialog, which cuts every row to the width.
fn panel_block(
    renderer: Renderer,
    queue: &SteeringQueue,
    selected: usize,
    (width, height): (u16, u16),
) -> String {
    let labels = queue
        .iter()
        .enumerate()
        .map(|(index, message)| format!("{} ▸ {}", index + 1, preview(message)))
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
            title: "Queue",
            notes: &[KEYS.to_owned()],
            rows: &rows,
            selected,
            visible_rows: usize::from(height).saturating_sub(9).max(1),
            hint: HINT,
        },
        width,
    )
}

#[cfg(test)]
mod tests {
    use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
    use crumb_agent::{SteeringAction, SteeringQueue};

    use super::{PanelExit, apply_key};

    fn queue_of(messages: &[&str]) -> SteeringQueue {
        let mut queue = SteeringQueue::new(8, 4096).expect("valid limits");
        for message in messages {
            queue
                .submit(SteeringAction::Queue, message)
                .expect("message queues");
        }
        queue
    }

    fn press(
        queue: &mut SteeringQueue,
        selected: &mut usize,
        code: KeyCode,
        modifiers: KeyModifiers,
    ) -> Option<PanelExit> {
        apply_key(queue, selected, &KeyEvent::new(code, modifiers))
    }

    #[test]
    fn keys_reorder_delete_and_edit_and_the_turn_runs_that_order() {
        let mut queue = queue_of(&["one", "two", "three"]);
        let mut selected = 0;
        let none = KeyModifiers::NONE;
        let alt = KeyModifiers::ALT;

        press(&mut queue, &mut selected, KeyCode::Up, alt);
        assert_eq!(selected, 0, "the first message cannot move up");
        press(&mut queue, &mut selected, KeyCode::Down, alt);
        assert_eq!(selected, 1);
        assert_eq!(queue.iter().collect::<Vec<_>>(), ["two", "one", "three"]);
        press(&mut queue, &mut selected, KeyCode::Up, none);
        press(&mut queue, &mut selected, KeyCode::Delete, none);
        assert_eq!(
            press(&mut queue, &mut selected, KeyCode::Char('e'), none),
            Some(PanelExit::Edit(0))
        );
        queue.replace_at(0, "uno").expect("edit fits");

        assert_eq!(queue.pop().as_deref(), Some("uno"));
        assert_eq!(queue.pop().as_deref(), Some("three"));
    }

    #[test]
    fn send_now_moves_the_message_first_and_emptying_closes() {
        let mut queue = queue_of(&["one", "two"]);
        let mut selected = 0;
        let none = KeyModifiers::NONE;

        press(&mut queue, &mut selected, KeyCode::Down, none);
        assert_eq!(
            press(&mut queue, &mut selected, KeyCode::Char('s'), none),
            Some(PanelExit::SendNow)
        );
        assert_eq!(queue.get(0), Some("two"));
        assert_eq!(
            press(&mut queue, &mut selected, KeyCode::Char('c'), none),
            Some(PanelExit::Closed)
        );
        assert!(queue.is_empty());
    }
}
