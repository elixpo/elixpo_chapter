//! Turning Discord content into model-facing text.
//!
//! Everything other people wrote (messages, names, embed titles, file names)
//! is untrusted. It is wrapped with [`fence_untrusted_output`], the one fence
//! Crumb uses for outside content (it defuses text that imitates the fence),
//! every line of a message starts with `│ ` so a message's lines stay
//! visibly its own, terminal control and text-direction characters are
//! removed, and the whole output stays under the tool's byte limit with the
//! fence always closed.

use std::fmt::Write as _;

use crumb_agent::fence_untrusted_output;

use super::remote::{DiscordChannel, DiscordMessage};

/// The `source` the Discord tools give the untrusted-content fence.
pub const FENCE_SOURCE: &str = "discord";
/// Longest message text shown, in bytes; Discord allows 4000 characters.
pub const MAX_MESSAGE_BYTES: usize = 4000;
const MAX_NAME_BYTES: usize = 100;

/// Removes terminal control characters (except newline and tab) and
/// characters that change how surrounding text displays without showing.
#[must_use]
pub fn sanitize(text: &str) -> String {
    text.replace("\r\n", "\n")
        .chars()
        .filter(|character| {
            (matches!(character, '\n' | '\t') || !character.is_control()) && !hidden(*character)
        })
        .collect()
}

/// Characters that change how surrounding text displays without showing.
#[must_use]
pub const fn hidden(character: char) -> bool {
    matches!(character, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}')
}

/// A name or title on one line: sanitised, whitespace collapsed, bounded.
#[must_use]
pub fn name(text: &str) -> String {
    let line = sanitize(text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let line = if line.is_empty() {
        "(unnamed)".to_owned()
    } else {
        line
    };
    cut(&line, MAX_NAME_BYTES)
}

/// `text` cut at a character boundary to at most `limit` bytes, with `…`
/// when something was cut.
#[must_use]
pub fn cut(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.to_owned();
    }
    let mut boundary = limit.saturating_sub('…'.len_utf8());
    while !text.is_char_boundary(boundary) {
        boundary -= 1;
    }
    format!("{}…", &text[..boundary])
}

/// One message as a block: a header line, then each line of its text,
/// attachments and embeds behind `│ `.
#[must_use]
pub fn message(message: &DiscordMessage) -> String {
    let mut block = format!(
        "[{}] message {} · {}",
        name(&message.timestamp),
        message.id,
        name(&message.author)
    );
    if message.author_is_bot {
        block.push_str(" (bot)");
    }
    if let Some(reply) = &message.reply_to {
        let _ = write!(block, " · reply to {reply}");
    }
    let content = sanitize(&message.content);
    let content = cut(&content, MAX_MESSAGE_BYTES);
    for line in content.lines() {
        let _ = write!(block, "\n│ {line}");
    }
    for (filename, size) in &message.attachments {
        let _ = write!(block, "\n│ [attachment: {}, {size} bytes]", name(filename));
    }
    for title in &message.embeds {
        if title.trim().is_empty() {
            block.push_str("\n│ [embed]");
        } else {
            let _ = write!(block, "\n│ [embed: {}]", name(title));
        }
    }
    if content.is_empty() && message.attachments.is_empty() && message.embeds.is_empty() {
        block.push_str("\n│ (no text)");
    }
    block
}

/// A channel as one line.
#[must_use]
pub fn channel(channel: &DiscordChannel) -> String {
    let kind = match channel.kind {
        0 => "text",
        2 => "voice",
        4 => "category",
        5 => "announcement",
        10..=12 => "thread",
        13 => "stage",
        15 => "forum",
        16 => "media",
        _ => "other",
    };
    format!("#{} · {} · {kind}", name(&channel.name), channel.id)
}

/// Builds the fenced output: `heading` (Crumb's own words), then `blocks`
/// inside the untrusted-content fence, oldest first as given, stopping
/// before the output would pass `limit` bytes and saying how many were left
/// out.
#[must_use]
pub fn fenced(heading: &str, blocks: &[String], limit: usize) -> String {
    // The fence's own text, the heading line, and room for the omission note.
    let reserve = heading.len() + 1 + fence_untrusted_output(FENCE_SOURCE, "").len() + 80;
    let mut body = String::new();
    let mut shown = 0;
    for block in blocks {
        let separator = if body.is_empty() { 0 } else { 2 };
        if body.len() + separator + block.len() + reserve > limit {
            break;
        }
        if separator > 0 {
            body.push_str("\n\n");
        }
        body.push_str(block);
        shown += 1;
    }
    if blocks.is_empty() {
        body.push_str("(nothing)");
    }
    let omitted = blocks.len() - shown;
    if omitted > 0 {
        if !body.is_empty() {
            body.push_str("\n\n");
        }
        let _ = write!(
            body,
            "[{omitted} more left out to stay under the output limit]"
        );
    }
    format!("{heading}\n{}", fence_untrusted_output(FENCE_SOURCE, &body))
}
