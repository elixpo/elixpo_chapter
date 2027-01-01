//! `/copy`: copies the last answer, or a code block from it, to the
//! clipboard.
//!
//! The system clipboard is used when there is one. Over SSH, or when the
//! clipboard cannot be opened, the text goes through the terminal instead
//! with an OSC 52 escape sequence, which most terminals turn into a local
//! clipboard write. The confirmation says which way was used.

use std::io::{self, Write};
use std::sync::{Mutex, OnceLock, PoisonError};

use anyhow::{Context, Result, anyhow};
use arboard::Clipboard;

const USAGE: &str = "usage: /copy [code [N]]";

/// What `/copy` copies.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum CopyTarget {
    /// The whole last answer, as Markdown.
    Answer,
    /// The last code block of the last answer.
    LastBlock,
    /// The Nth code block of the last answer, counted from 1.
    Block(usize),
}

/// How the text reached the clipboard.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CopyMethod {
    System,
    Terminal,
}

/// Parses `/copy` and its arguments. Returns `None` for other commands.
pub(crate) fn parse(command: &str) -> Option<Result<CopyTarget>> {
    let rest = command.strip_prefix("/copy")?;
    if !(rest.is_empty() || rest.starts_with(' ')) {
        return None;
    }
    let words = rest.split_whitespace().collect::<Vec<_>>();
    Some(match words.as_slice() {
        [] => Ok(CopyTarget::Answer),
        ["code"] => Ok(CopyTarget::LastBlock),
        ["code", number] => match number.parse::<usize>() {
            Ok(number) if number > 0 => Ok(CopyTarget::Block(number)),
            _ => Err(anyhow!("code block numbers start at 1\n{USAGE}")),
        },
        _ => Err(anyhow!(USAGE)),
    })
}

/// Runs `/copy` in the interactive shell.
pub(crate) fn run(command: &str, context: &mut crate::InputContext<'_>) -> Result<()> {
    let target = parse(command).context(USAGE)??;
    let Some(answer) = context
        .agent_runtime
        .as_ref()
        .and_then(crate::agent_runtime::AgentRuntime::last_response)
    else {
        writeln!(context.writer, "◇ No answer to copy yet")?;
        return Ok(());
    };
    let (text, what) = match select(answer, target) {
        Ok(selection) => selection,
        Err(message) => {
            writeln!(context.writer, "◇ {message}")?;
            return Ok(());
        }
    };
    let text = clean(&text);
    let method = copy(&text)?;
    writeln!(context.writer, "{}", confirmation(&what, &text, method))?;
    Ok(())
}

/// Picks the text for `target` from `answer`, with a short description of
/// what was picked, or a message saying why nothing can be.
fn select(answer: &str, target: CopyTarget) -> Result<(String, String), String> {
    if target == CopyTarget::Answer {
        return Ok((answer.to_owned(), "the last answer".to_owned()));
    }
    let blocks = code_blocks(answer);
    if blocks.is_empty() {
        return Err("The last answer has no code blocks".to_owned());
    }
    let number = match target {
        CopyTarget::Block(number) => number,
        _ => blocks.len(),
    };
    blocks
        .get(number - 1)
        .map(|block| {
            (
                block.clone(),
                format!("code block {number} of {}", blocks.len()),
            )
        })
        .ok_or_else(|| {
            format!(
                "The last answer has {} code block{}",
                blocks.len(),
                if blocks.len() == 1 { "" } else { "s" }
            )
        })
}

/// The contents of every fenced code block in `markdown`, in order. Fences
/// are three or more backticks or tildes; a block closes only at a fence of
/// the same character at least as long as the one that opened it, so
/// shorter fences inside it are kept as text. An unclosed block runs to the
/// end.
pub(crate) fn code_blocks(markdown: &str) -> Vec<String> {
    let mut blocks = Vec::new();
    let mut open: Option<(char, usize, Vec<&str>)> = None;
    for line in markdown.lines() {
        let trimmed = line.trim_start();
        let fence = fence_of(trimmed);
        if let Some((character, length, lines)) = open.as_mut() {
            // Fence characters are one byte, so the length is a byte offset.
            let closes = fence.is_some_and(|(fence_character, fence_length)| {
                fence_character == *character
                    && fence_length >= *length
                    && trimmed[fence_length..].trim().is_empty()
            });
            if closes {
                blocks.push(lines.join("\n"));
                open = None;
            } else {
                lines.push(line);
            }
        } else if let Some((character, length)) = fence {
            open = Some((character, length, Vec::new()));
        }
    }
    if let Some((_, _, lines)) = open {
        blocks.push(lines.join("\n"));
    }
    blocks
}

/// The fence character and length when `line` starts with a code fence.
fn fence_of(line: &str) -> Option<(char, usize)> {
    let character = line.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let length = line.chars().take_while(|c| *c == character).count();
    (length >= 3).then_some((character, length))
}

/// Strips terminal escape sequences and control characters, keeping new
/// lines and tabs, so copied text cannot carry hidden terminal commands.
fn clean(text: &str) -> String {
    crate::sanitize_terminal_text(text, false)
}

/// Copies `text`, preferring the system clipboard unless this is an SSH
/// session, whose system clipboard belongs to the remote machine.
fn copy(text: &str) -> Result<CopyMethod> {
    let over_ssh =
        std::env::var_os("SSH_CONNECTION").is_some() || std::env::var_os("SSH_TTY").is_some();
    if !over_ssh && copy_to_system(text).is_ok() {
        return Ok(CopyMethod::System);
    }
    copy_through_terminal(text)?;
    Ok(CopyMethod::Terminal)
}

/// The clipboard stays open for the life of the process: on Linux, Crumb
/// serves the copied text itself, and it would vanish if the handle were
/// dropped before a clipboard manager or another program took it.
fn copy_to_system(text: &str) -> Result<(), arboard::Error> {
    static CLIPBOARD: OnceLock<Option<Mutex<Clipboard>>> = OnceLock::new();
    let clipboard = CLIPBOARD
        .get_or_init(|| Clipboard::new().ok().map(Mutex::new))
        .as_ref()
        .ok_or(arboard::Error::ClipboardNotSupported)?;
    clipboard
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .set_text(text)
}

fn copy_through_terminal(text: &str) -> io::Result<()> {
    let _frame = crumb_ui::lock_terminal_output();
    let mut stdout = io::stdout();
    write!(stdout, "\x1b]52;c;{}\x07", base64(text.as_bytes()))?;
    stdout.flush()
}

/// Standard base64 with padding, for the OSC 52 payload.
fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut encoded = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let triple = chunk
            .iter()
            .enumerate()
            .fold(0_usize, |acc, (index, byte)| {
                acc | (usize::from(*byte) << (16 - 8 * index))
            });
        for index in 0..4 {
            if index <= chunk.len() {
                let sextet = (triple >> (18 - 6 * index)) & 0x3f;
                encoded.push(char::from(ALPHABET[sextet]));
            } else {
                encoded.push('=');
            }
        }
    }
    encoded
}

fn confirmation(what: &str, text: &str, method: CopyMethod) -> String {
    let lines = text.lines().count().max(1);
    let plural = if lines == 1 { "" } else { "s" };
    match method {
        CopyMethod::System => format!("◆ Copied {what} ({lines} line{plural})"),
        CopyMethod::Terminal => format!(
            "◆ Sent {what} ({lines} line{plural}) to the clipboard through the terminal (OSC 52); if it did not arrive, allow clipboard access in your terminal's settings"
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_three_forms() {
        assert_eq!(parse("/copy").unwrap().unwrap(), CopyTarget::Answer);
        assert_eq!(parse("/copy code").unwrap().unwrap(), CopyTarget::LastBlock);
        assert_eq!(
            parse("/copy code 2").unwrap().unwrap(),
            CopyTarget::Block(2)
        );
        assert!(parse("/copy code 0").unwrap().is_err());
        assert!(parse("/copy code x").unwrap().is_err());
        assert!(parse("/copy everything").unwrap().is_err());
        assert!(parse("/copying").is_none());
        assert!(parse("/compact").is_none());
    }

    #[test]
    fn finds_backtick_and_tilde_blocks() {
        let markdown = "Intro\n```rust\nfn main() {}\n```\ntext\n~~~\nls -la\n~~~\n";
        assert_eq!(code_blocks(markdown), ["fn main() {}", "ls -la"]);
    }

    #[test]
    fn keeps_shorter_inner_fences_as_text() {
        let markdown = "````markdown\nExample:\n```sh\necho hi\n```\n````\n";
        assert_eq!(code_blocks(markdown), ["Example:\n```sh\necho hi\n```"]);
    }

    #[test]
    fn a_tilde_fence_does_not_close_a_backtick_block() {
        let markdown = "```\na\n~~~\nb\n```";
        assert_eq!(code_blocks(markdown), ["a\n~~~\nb"]);
    }

    #[test]
    fn a_fence_with_text_after_it_does_not_close_a_block() {
        let markdown = "```\na\n```not a close\nb\n```";
        assert_eq!(code_blocks(markdown), ["a\n```not a close\nb"]);
    }

    #[test]
    fn an_unclosed_block_runs_to_the_end() {
        assert_eq!(code_blocks("```\nlast line"), ["last line"]);
    }

    #[test]
    fn no_blocks_in_plain_text() {
        assert_eq!(
            code_blocks("no code here\n``not a fence``"),
            Vec::<String>::new()
        );
    }

    #[test]
    fn select_picks_blocks_by_number_or_last() {
        let answer = "```\none\n```\n```\ntwo\n```";
        assert_eq!(
            select(answer, CopyTarget::LastBlock).unwrap(),
            ("two".to_owned(), "code block 2 of 2".to_owned())
        );
        assert_eq!(select(answer, CopyTarget::Block(1)).unwrap().0, "one");
        assert_eq!(
            select(answer, CopyTarget::Block(3)).unwrap_err(),
            "The last answer has 2 code blocks"
        );
        assert_eq!(
            select("plain", CopyTarget::LastBlock).unwrap_err(),
            "The last answer has no code blocks"
        );
        assert_eq!(select("plain", CopyTarget::Answer).unwrap().0, "plain");
    }

    #[test]
    fn clean_strips_escapes_and_control_characters() {
        let dirty = "safe\x1b[31mred\x1b[0m\x1b]52;c;ZXZpbA==\x07\x07\ttab\nnext\x00";
        assert_eq!(clean(dirty), "safered\ttab\nnext");
    }

    #[test]
    fn base64_matches_the_standard_alphabet() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64("é ✓".as_bytes()), "w6kg4pyT");
    }

    #[test]
    fn confirmation_names_the_method() {
        assert_eq!(
            confirmation("the last answer", "a\nb", CopyMethod::System),
            "◆ Copied the last answer (2 lines)"
        );
        assert!(
            confirmation("code block 1 of 1", "x", CopyMethod::Terminal)
                .contains("(1 line) to the clipboard through the terminal (OSC 52)")
        );
    }
}
