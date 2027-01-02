//! `/reasoning` and the collapsed blocks showing the model's reasoning.
//! The text lives only on screen: it is never logged, saved or sent back.

use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::Result;
use crumb_ui::{Renderer, Role, active_theme};

const SETTINGS_KEY: &str = "reasoning";
/// Bounds what one step can hold in memory.
const MAX_BYTES: usize = 64 * 1024;

static SHOWN: AtomicBool = AtomicBool::new(false);

/// Applies the saved choice; reasoning is hidden by default.
pub(crate) fn load() {
    let saved = crate::user_settings::read_string(SETTINGS_KEY);
    SHOWN.store(saved.as_deref() == Some("on"), Ordering::Relaxed);
}

pub(crate) fn enabled() -> bool {
    SHOWN.load(Ordering::Relaxed)
}

/// The reasoning streamed by the current step.
#[derive(Default)]
pub(crate) struct Reasoning {
    text: String,
}

/// One step's reasoning, ready for the transcript.
pub(crate) struct Block {
    pub collapsed: String,
    pub expanded: String,
    pub body: Vec<String>,
}

impl Reasoning {
    pub(crate) fn push(&mut self, delta: &str) {
        let mut end = delta.len().min(MAX_BYTES.saturating_sub(self.text.len()));
        while !delta.is_char_boundary(end) {
            end -= 1;
        }
        self.text.push_str(&delta[..end]);
    }

    /// Empties the buffer into a block, unless it holds no visible text.
    pub(crate) fn take(&mut self, renderer: Renderer) -> Option<Block> {
        let text = std::mem::take(&mut self.text);
        let clean = crate::strip_ansi_sequences(&crate::sanitize_transcript_output(&text));
        let clean = clean.trim_matches('\n').trim_end();
        if clean.is_empty() {
            return None;
        }
        let dim = |line: String| {
            if renderer.has_color() {
                active_theme().paint(&line, Role::Muted)
            } else {
                line
            }
        };
        let body = clean
            .split('\n')
            .map(|line| dim(format!("    {line}")))
            .collect::<Vec<_>>();
        let count = body.len();
        let unit = if count == 1 { "line" } else { "lines" };
        let header = |marker: &str| dim(format!("{marker} Reasoning · {count} {unit}"));
        Some(Block {
            collapsed: header("▶"),
            expanded: header("▼"),
            body,
        })
    }
}

/// Runs `/reasoning`, `/reasoning on` or `/reasoning off`.
pub(crate) fn run_command(command: &str, writer: &mut dyn Write) -> Result<()> {
    let shown = match command.strip_prefix("/reasoning").map(str::trim) {
        Some("on") => true,
        Some("off") => false,
        _ => {
            let state = if enabled() { "on" } else { "off" };
            writeln!(
                writer,
                "Reasoning view is {state}. usage: /reasoning [on|off]"
            )?;
            return Ok(());
        }
    };
    SHOWN.store(shown, Ordering::Relaxed);
    let value = if shown { "on" } else { "off" };
    writeln!(writer, "◆ Reasoning view {value}")?;
    match crate::user_settings::path() {
        Some(path) => match crate::user_settings::save_string(&path, SETTINGS_KEY, value) {
            Ok(()) => writeln!(writer, "  Saved to {}", path.display())?,
            Err(error) => {
                writeln!(writer, "  Not saved, applies to this session: {error:#}")?;
            }
        },
        None => writeln!(
            writer,
            "  Not saved, applies to this session: no home directory"
        )?,
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use crumb_ui::{Renderer, UiSettings};

    use super::{MAX_BYTES, Reasoning};

    fn plain() -> Renderer {
        Renderer::new(UiSettings::from_environment(false))
    }

    #[test]
    fn collects_deltas_into_one_sanitized_block() {
        let mut reasoning = Reasoning::default();
        reasoning.push("first \x1b[31mred\x1b[0m\x1b]0;title\x07\n");
        reasoning.push("second\x1b[2J\n\n");
        let block = reasoning.take(plain()).expect("block");
        assert_eq!(block.collapsed, "▶ Reasoning · 2 lines");
        assert_eq!(block.body, ["    first red", "    second"]);
        assert!(reasoning.take(plain()).is_none());
    }

    #[test]
    fn the_block_collapses_and_expands() {
        let mut reasoning = Reasoning::default();
        reasoning.push("one thought");
        let block = reasoning.take(plain()).expect("block");
        let mut transcript = crate::TranscriptState::default();
        transcript.append_tool_output(block.collapsed, block.expanded, block.body);
        assert_eq!(transcript.lines.len(), 1);
        assert!(transcript.toggle_latest_tool_output());
        assert_eq!(transcript.lines[1].text, "    one thought");
        assert!(transcript.toggle_latest_tool_output());
        assert_eq!(transcript.lines.len(), 1);
    }

    #[test]
    fn holds_a_bounded_amount() {
        let mut reasoning = Reasoning::default();
        reasoning.push(&"é".repeat(MAX_BYTES));
        reasoning.push("more");
        assert!(reasoning.text.len() <= MAX_BYTES);
    }
}
