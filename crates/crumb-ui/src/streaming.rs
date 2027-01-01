//! Incremental rendering of a streamed answer.
//!
//! Markdown renders line by line; the only thing a line takes from the
//! lines before it is [`MarkdownState`] (an open code fence or mermaid
//! diagram). So every complete source line is rendered once and kept, and
//! each delta re-renders only the unfinished last line and closes any open
//! fence for display. The result is always identical to rendering the whole
//! answer with [`Renderer::agent_response_for_width`].

use crate::{MarkdownState, OutputMode, Renderer};

/// The rendered lines of a streaming answer, kept between deltas.
#[derive(Debug, Default)]
pub struct StreamingResponse {
    width: Option<u16>,
    /// Visible text already folded into `state`; it ends at a line break.
    source: String,
    state: MarkdownState,
    /// Rendered markdown for `source`. These lines never change.
    frozen: Vec<String>,
    /// How many of `frozen` the caller already has.
    emitted: usize,
    /// Lines already printed by `settled_lines`.
    printed: usize,
}

/// How to bring the caller's copy of the answer up to date: keep its first
/// `keep` lines and put `lines` after them.
#[derive(Debug, Eq, PartialEq)]
pub struct LiveUpdate {
    pub keep: usize,
    pub lines: Vec<String>,
}

impl StreamingResponse {
    /// Renders the answer as it stands. `visible` is the answer after
    /// [`crate::visible_agent_text`]. Work is proportional to the text
    /// added since the last call plus the unfinished last line, unless the
    /// text was rewritten or the width changed, which renders it afresh.
    pub fn update(&mut self, renderer: Renderer, visible: &str, terminal_width: u16) -> LiveUpdate {
        let content_width = usize::from(terminal_width.saturating_sub(10)).max(1);
        let restart = self.width != Some(terminal_width) || !visible.starts_with(&self.source);
        if restart {
            *self = Self {
                width: Some(terminal_width),
                printed: self.printed,
                ..Self::default()
            };
        }
        if let Some(last_break) = visible.rfind('\n')
            && last_break >= self.source.len()
        {
            let completed = &visible[self.source.len()..=last_break];
            for line in completed.lines() {
                self.state
                    .push_line(renderer, line, content_width, &mut self.frozen);
            }
            self.source.push_str(completed);
        }
        let mut tail = Vec::new();
        let mut state = self.state.clone();
        for line in visible[self.source.len()..].lines() {
            state.push_line(renderer, line, content_width, &mut tail);
        }
        state.finish(renderer, content_width, &mut tail);

        let framed = renderer.settings.output != OutputMode::ScreenReader;
        // The framed answer is split with `lines()`, which drops one
        // trailing empty line.
        if framed && tail.last().is_some_and(String::is_empty) {
            tail.pop();
        }
        if self.frozen.is_empty() && tail.is_empty() {
            // Nothing to show yet: the full render is just the margin.
            self.emitted = 0;
            return LiveUpdate {
                keep: 0,
                lines: renderer
                    .agent_response_for_width(visible, terminal_width)
                    .split('\n')
                    .map(str::to_owned)
                    .collect(),
            };
        }
        let mut lines = Vec::new();
        let keep = if restart {
            self.emitted = 0;
            if framed {
                lines.push(String::new());
            }
            0
        } else {
            usize::from(framed) + self.emitted
        };
        let first_new = self.emitted;
        for (index, line) in self.frozen.iter().enumerate().skip(first_new) {
            lines.push(frame(renderer, framed, index, line));
        }
        for (offset, line) in tail.iter().enumerate() {
            lines.push(frame(renderer, framed, self.frozen.len() + offset, line));
        }
        self.emitted = self.frozen.len();
        LiveUpdate { keep, lines }
    }

    /// The new lines that can no longer change, for scrollback that cannot be
    /// repainted. `finished` also returns the last, unterminated lines.
    pub fn settled_lines(
        &mut self,
        renderer: Renderer,
        visible: &str,
        terminal_width: u16,
        finished: bool,
    ) -> Vec<String> {
        let update = self.update(renderer, visible, terminal_width);
        let framed = usize::from(renderer.settings.output != OutputMode::ScreenReader);
        let ready = if finished {
            update.keep + update.lines.len()
        } else {
            framed + self.emitted
        };
        let skip = self.printed.saturating_sub(update.keep);
        let take = ready.saturating_sub(self.printed.max(update.keep));
        self.printed = self.printed.max(ready);
        update.lines.into_iter().skip(skip).take(take).collect()
    }
}

/// The answer's left margin: an arrow on the first line, an indent after.
fn frame(renderer: Renderer, framed: bool, index: usize, line: &str) -> String {
    if !framed {
        line.to_owned()
    } else if index == 0 {
        format!(
            "  {} {line}",
            renderer.paint("╰──▶", crate::Role::AccentStrong)
        )
    } else {
        format!("        {line}")
    }
}

#[cfg(test)]
mod tests {
    use super::StreamingResponse;
    use crate::{BrandingMode, MotionMode, OutputMode, Renderer, UiSettings, visible_agent_text};

    const SAMPLES: &[&str] = &[
        "Short answer.",
        "# Title\n\nA paragraph with **bold**, `code` and a [link](https://example.com).\n\n- one\n- two\n  - nested\n\n> quoted\n\n---\nDone.",
        "Before\n```rust\nfn main() {\n    println!(\"hi\");\n}\n```\nAfter the fence.",
        "An open fence:\n```\nstill streaming",
        "```mermaid\ngraph TD\n  A-->B\n  B-->C\n```\nafter the diagram",
        "<think>private plan\nmore</think>Visible answer\nsecond line",
        "Windows\r\nline endings\r\nhere",
        "  leading spaces and a very long line that has to wrap across the narrow test width more than once to check wrapping\nend",
        "<response>wrapped answer\nline two</response>",
    ];

    fn renderer(output: OutputMode) -> Renderer {
        Renderer::new(UiSettings {
            color: true,
            output,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        })
    }

    /// Streams `text` one character at a time and checks every frame
    /// against rendering the whole prefix at once.
    fn assert_streams_like_a_full_render(renderer: Renderer, text: &str, width: u16) {
        let mut stream = StreamingResponse::default();
        let mut shown: Vec<String> = Vec::new();
        let boundaries = text
            .char_indices()
            .map(|(index, _)| index)
            .skip(1)
            .chain([text.len()]);
        for end in boundaries {
            let visible = visible_agent_text(&text[..end]);
            let update = stream.update(renderer, &visible, width);
            assert!(update.keep <= shown.len(), "keep past the end at {end}");
            shown.truncate(update.keep);
            shown.extend(update.lines);
            let expected = renderer
                .agent_response_for_width(&visible, width)
                .split('\n')
                .map(str::to_owned)
                .collect::<Vec<_>>();
            assert_eq!(shown, expected, "{text:?} cut at byte {end}");
        }
    }

    #[test]
    fn streaming_matches_a_full_render_at_every_boundary() {
        for output in [
            OutputMode::Rich,
            OutputMode::Plain,
            OutputMode::ScreenReader,
        ] {
            for sample in SAMPLES {
                assert_streams_like_a_full_render(renderer(output), sample, 60);
            }
        }
    }

    #[test]
    fn settled_lines_add_up_to_the_full_render() {
        let renderer = renderer(OutputMode::Rich);
        let text = "# Title\n\nA **bold** line.\n```\ncode\n```\nend";
        let mut stream = StreamingResponse::default();
        let mut printed = Vec::new();
        for (end, _) in text.char_indices().skip(1) {
            let visible = visible_agent_text(&text[..end]);
            printed.extend(stream.settled_lines(renderer, &visible, 60, false));
        }
        printed.extend(stream.settled_lines(renderer, text, 60, true));
        let expected = renderer.agent_response_for_width(text, 60);
        assert_eq!(printed.join("\n"), expected);
    }

    #[test]
    fn complete_lines_are_not_rendered_again() {
        let renderer = renderer(OutputMode::Rich);
        let mut stream = StreamingResponse::default();
        let first = stream.update(renderer, "one\ntwo\nthr", 60);
        assert_eq!(first.keep, 0);
        let next = stream.update(renderer, "one\ntwo\nthree", 60);
        // The blank lead line and "one" and "two" stay; only the tail is new.
        assert_eq!(next.keep, 3);
        assert_eq!(next.lines.len(), 1);
    }

    #[test]
    fn a_new_width_or_rewritten_text_renders_afresh() {
        let renderer = renderer(OutputMode::Rich);
        let mut stream = StreamingResponse::default();
        stream.update(renderer, "one\ntwo", 60);
        assert_eq!(stream.update(renderer, "one\ntwo", 40).keep, 0);
        assert_eq!(stream.update(renderer, "uno\ntwo", 40).keep, 0);
    }
}
