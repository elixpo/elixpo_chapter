//! Long inline output shows its first lines; Ctrl+O prints it in full.

use std::io::IsTerminal as _;
use std::sync::{Mutex, MutexGuard, PoisonError};

use crumb_ui::{Renderer, Role, active_theme};

/// Height of the scrolling grey window while the model writes.
pub(crate) const LIVE_LINES: u16 = 8;
const SHOWN_LINES: usize = 5;
const MAX_KEPT: usize = 20;

struct Kept {
    blocks: Vec<String>,
    /// How many blocks back the next Ctrl+O prints.
    back: usize,
}

static KEPT: Mutex<Kept> = Mutex::new(Kept {
    blocks: Vec::new(),
    back: 0,
});

fn kept() -> MutexGuard<'static, Kept> {
    KEPT.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Folds a long block for an interactive terminal; piped output stays whole.
pub(crate) fn fold(renderer: Renderer, block: &str) -> String {
    if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
        return block.to_owned();
    }
    let Some((head, hidden)) = split(block) else {
        return block.to_owned();
    };
    let mut kept = kept();
    if kept.blocks.len() == MAX_KEPT {
        kept.blocks.remove(0);
    }
    kept.blocks.push(block.to_owned());
    kept.back = 0;
    let marker = format!("  ▶ {hidden} more lines · Ctrl+O shows all");
    let marker = if renderer.has_color() {
        active_theme().paint(&marker, Role::Muted)
    } else {
        marker
    };
    format!("{head}\n{marker}")
}

/// The lines to show and how many are hidden, when folding saves anything.
fn split(block: &str) -> Option<(String, usize)> {
    let lines = block.split('\n').collect::<Vec<_>>();
    (lines.len() > SHOWN_LINES + 1)
        .then(|| (lines[..SHOWN_LINES].join("\n"), lines.len() - SHOWN_LINES))
}

/// The latest folded block, then the one before it on each further call.
pub(crate) fn next_block() -> Option<String> {
    let mut kept = kept();
    let count = kept.blocks.len();
    if count == 0 {
        return None;
    }
    let index = count - 1 - kept.back % count;
    kept.back += 1;
    Some(kept.blocks[index].clone())
}

#[cfg(test)]
mod tests {
    use super::split;

    #[test]
    fn only_long_blocks_fold() {
        assert_eq!(split("1\n2\n3\n4\n5\n6"), None);
        assert_eq!(
            split("1\n2\n3\n4\n5\n6\n7"),
            Some(("1\n2\n3\n4\n5".to_owned(), 2))
        );
    }
}
