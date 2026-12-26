//! Splitting other agents' instruction files into candidate memories
//! (#647, phase 2).
//!
//! `crumb memory import` reads `CLAUDE.md`, `AGENTS.md`, Cursor and Windsurf
//! rules and Claude Code's auto memory. This module only parses text: it
//! never reads or writes files. Every candidate it returns becomes a
//! proposal, never an active entry, and goes through the store's full
//! validation (secret scan and size limits) when it is filed.
//!
//! # The split heuristic
//!
//! Instruction and rule files ([`ImportFormat::Instructions`] and
//! [`ImportFormat::Rules`]):
//!
//! - Front matter (`---` … `---` at the top, as in `.mdc` files) is skipped.
//! - Each top-level bullet or numbered item is one candidate. Its first line
//!   is the summary; nested items and indented lines are the body.
//! - Prose under a heading (paragraphs, tables, code blocks) is one
//!   candidate per heading: the heading is the summary and the prose the
//!   body. Prose before any heading uses its first line as the summary.
//! - A summary longer than [`MAX_SUMMARY_CHARS`] is cut at a word, and the
//!   full text moves into the body.
//! - The nearest heading becomes a tag, with `imported`.
//! - Type: `decision` when the heading or the text mentions a decision
//!   ("decided", "decision", "chose", "chosen"). Otherwise, in rule files,
//!   `rule`; in instruction files, `rule` when the text reads as an
//!   instruction (see [`infer_entry_type`]) and `fact` otherwise.
//!
//! A Claude Code auto memory topic file ([`ImportFormat::ClaudeMemory`]) is
//! one candidate: the front matter `description` (or `name`, or the first
//! line) is the summary, the rest is the body, and its `type` maps to ours:
//! user → preference, feedback → rule, project → fact,
//! reference → reference.

use super::entry::{is_valid_tag, normalize_body, normalize_summary};
use super::{EntryType, MAX_BODY_BYTES, MAX_SUMMARY_CHARS, ensure_no_secrets};

/// Largest instruction file read, in bytes. Bigger files are skipped.
pub const MAX_IMPORT_FILE_BYTES: u64 = 256 * 1024;
/// Most candidates taken from one file.
pub const MAX_IMPORT_CANDIDATES: usize = 200;
/// The tag every imported candidate carries.
pub const IMPORT_TAG: &str = "imported";
const MAX_HEADING_TAG_BYTES: usize = 40;

/// Words that make text an instruction when they open it.
const RULE_OPENERS: &[&str] = &[
    "always", "never", "don't", "dont", "do", "use", "avoid", "run", "keep", "make", "prefer",
    "put", "write", "add", "remove", "ask", "check", "follow", "call", "set", "stop", "please",
    "only", "must", "should",
];
/// Words that make text an instruction anywhere in it.
const RULE_WORDS: &[&str] = &[
    "must",
    "mustn't",
    "should",
    "shouldn't",
    "never",
    "always",
    "don't",
];
/// Words that make text a decision.
const DECISION_WORDS: &[&str] = &["decided", "decision", "decisions", "chose", "chosen"];

/// How a source file is laid out.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ImportFormat {
    /// Free Markdown instructions: `CLAUDE.md`, `AGENTS.md`.
    Instructions,
    /// Rule files, where every item is meant as a rule: Cursor `.mdc`,
    /// `.cursorrules`, Windsurf/Devin rules.
    Rules,
    /// One Claude Code auto memory topic file.
    ClaudeMemory,
}

/// One candidate memory read from a file. It is not validated yet: see
/// [`screen_candidate`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ImportCandidate {
    pub entry_type: EntryType,
    pub summary: String,
    pub body: String,
    pub tags: Vec<String>,
}

/// Why a candidate cannot become a proposal.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ImportRefusal {
    /// The secret scanner flagged it.
    Secret,
    /// The body is over [`MAX_BODY_BYTES`].
    TooLong,
}

/// The type of a short piece of user text. Deliberately simple: the text is
/// a `rule` when it reads as an instruction, which means it opens with an
/// imperative such as "use", "run", "avoid" or "never" or contains "must",
/// "should", "never", "always" or "don't" anywhere. Anything else is a
/// `fact`.
#[must_use]
pub fn infer_entry_type(text: &str) -> EntryType {
    let words = words(text);
    let instruction = words
        .first()
        .is_some_and(|word| RULE_OPENERS.contains(&word.as_str()))
        || words.iter().any(|word| RULE_WORDS.contains(&word.as_str()));
    if instruction {
        EntryType::Rule
    } else {
        EntryType::Fact
    }
}

fn words(text: &str) -> Vec<String> {
    text.to_lowercase()
        .replace('\u{2019}', "'")
        .split(|character: char| !(character.is_alphanumeric() || character == '\''))
        .filter(|word| !word.is_empty())
        .map(str::to_owned)
        .collect()
}

fn mentions_decision(text: &str) -> bool {
    words(text)
        .iter()
        .any(|word| DECISION_WORDS.contains(&word.as_str()))
}

/// Checks a candidate against the store's limits and the full secret
/// scanner, so a dry run counts exactly what a real import would refuse.
/// The store validates again when the proposal is written.
///
/// # Errors
///
/// Returns the reason the candidate would be refused.
pub fn screen_candidate(candidate: &ImportCandidate) -> Result<(), ImportRefusal> {
    if candidate.body.len() > MAX_BODY_BYTES
        || candidate.summary.chars().count() > MAX_SUMMARY_CHARS
    {
        return Err(ImportRefusal::TooLong);
    }
    let scanned = format!(
        "{}\n{}\n{}",
        candidate.summary,
        candidate.body,
        candidate.tags.join("\n")
    );
    ensure_no_secrets(&scanned).map_err(|_| ImportRefusal::Secret)
}

/// Splits one file into at most [`MAX_IMPORT_CANDIDATES`] candidates. See
/// the module documentation for the heuristic.
#[must_use]
pub fn split_import_file(text: &str, format: ImportFormat) -> Vec<ImportCandidate> {
    let text = text.replace("\r\n", "\n");
    let (front, body) = split_front_matter(&text);
    let mut candidates = match format {
        ImportFormat::ClaudeMemory => claude_memory(&front, body).into_iter().collect(),
        ImportFormat::Instructions | ImportFormat::Rules => split_markdown(body, format),
    };
    candidates.truncate(MAX_IMPORT_CANDIDATES);
    candidates
}

/// `key: value` pairs of a leading front matter block, and the rest.
fn split_front_matter(text: &str) -> (Vec<(String, String)>, &str) {
    let Some(rest) = text.strip_prefix("---\n") else {
        return (Vec::new(), text);
    };
    let (header, body) = if let Some(end) = rest.find("\n---\n") {
        (&rest[..end], &rest[end + 5..])
    } else if let Some(header) = rest.strip_suffix("\n---") {
        (header, "")
    } else {
        return (Vec::new(), text);
    };
    let fields = header
        .lines()
        .filter_map(|line| line.split_once(':'))
        .map(|(key, value)| {
            let value = value.trim();
            let value = value
                .strip_prefix('"')
                .and_then(|value| value.strip_suffix('"'))
                .or_else(|| {
                    value
                        .strip_prefix('\'')
                        .and_then(|value| value.strip_suffix('\''))
                })
                .unwrap_or(value);
            (key.trim().to_lowercase(), value.to_owned())
        })
        .collect();
    (fields, body)
}

fn claude_memory(front: &[(String, String)], body: &str) -> Option<ImportCandidate> {
    let field = |key: &str| {
        front
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.trim())
            .filter(|value| !value.is_empty())
    };
    let body = normalize_body(body);
    let first_line = body
        .lines()
        .map(|line| clean_inline(line.trim_start_matches('#')))
        .find(|line| !line.is_empty());
    let summary = field("description")
        .or_else(|| field("name"))
        .map(clean_inline)
        .or(first_line)?;
    let entry_type = match field("type") {
        Some("user") => EntryType::Preference,
        Some("feedback") => EntryType::Rule,
        Some("project") => EntryType::Fact,
        Some("reference") => EntryType::Reference,
        _ => infer_entry_type(&summary),
    };
    let (summary, overflow) = fit_summary(&summary);
    let body = match overflow {
        Some(full) if body.is_empty() => full,
        Some(full) => format!("{full}\n\n{body}"),
        None => body,
    };
    Some(ImportCandidate {
        entry_type,
        summary,
        body,
        tags: tags(None),
    })
}

/// A block being collected: a list item or the prose of one section.
struct Block {
    item: bool,
    lines: Vec<String>,
}

struct Splitter {
    format: ImportFormat,
    heading: Option<String>,
    block: Option<Block>,
    out: Vec<ImportCandidate>,
}

fn split_markdown(body: &str, format: ImportFormat) -> Vec<ImportCandidate> {
    let mut splitter = Splitter {
        format,
        heading: None,
        block: None,
        out: Vec::new(),
    };
    let mut fence: Option<&str> = None;
    for line in body.lines() {
        let trimmed = line.trim();
        let marker = ["```", "~~~"]
            .into_iter()
            .find(|marker| trimmed.starts_with(marker));
        if let Some(marker) = marker
            && fence.is_none_or(|open| open == marker)
        {
            fence = if fence.is_some() { None } else { Some(marker) };
            splitter.push_any(line);
            continue;
        }
        if fence.is_some() {
            splitter.push_any(line);
        } else {
            splitter.line(line);
        }
    }
    splitter.flush();
    splitter.out
}

impl Splitter {
    fn line(&mut self, line: &str) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            if let Some(block) = self.block.as_mut() {
                block.lines.push(String::new());
            }
            return;
        }
        if trimmed.starts_with("<!--") {
            return;
        }
        if let Some(heading) = heading_text(trimmed) {
            self.flush();
            self.heading = (!heading.is_empty()).then_some(heading);
            return;
        }
        let indent = indent_width(line);
        if indent < 2
            && let Some(item) = bullet_text(trimmed)
        {
            self.flush();
            self.block = Some(Block {
                item: true,
                lines: vec![item.to_owned()],
            });
            return;
        }
        let continues = self
            .block
            .as_ref()
            .is_some_and(|block| !block.item || indent >= 2);
        if !continues {
            self.flush();
            self.block = Some(Block {
                item: false,
                lines: Vec::new(),
            });
        }
        self.push_any(line);
    }

    /// Adds a line to the open block, opening a prose block if none is.
    fn push_any(&mut self, line: &str) {
        let block = self.block.get_or_insert_with(|| Block {
            item: false,
            lines: Vec::new(),
        });
        let line = if block.item {
            line.trim()
        } else {
            line.trim_end()
        };
        block.lines.push(line.to_owned());
    }

    fn flush(&mut self) {
        let Some(block) = self.block.take() else {
            return;
        };
        let text = normalize_body(&block.lines.join("\n"));
        if text.is_empty() {
            return;
        }
        let heading = self.heading.as_deref();
        let first_line = text
            .split_once('\n')
            .map(|(first, rest)| (first.to_owned(), rest.to_owned()));
        let (summary_source, rest) = match (heading, first_line) {
            (Some(heading), _) if !block.item => (heading.to_owned(), text),
            (_, Some(split)) => split,
            (_, None) => (text, String::new()),
        };
        let summary_source = clean_inline(&summary_source);
        if summary_source.is_empty() {
            return;
        }
        let (summary, overflow) = fit_summary(&summary_source);
        let body = normalize_body(&match overflow {
            Some(full) if rest.trim().is_empty() => full,
            Some(full) => format!("{full}\n{rest}"),
            None => rest,
        });
        let entry_type = self.classify(&summary_source, &body);
        self.out.push(ImportCandidate {
            entry_type,
            summary,
            body,
            tags: tags(heading),
        });
    }

    fn classify(&self, summary: &str, body: &str) -> EntryType {
        let heading = self.heading.as_deref().unwrap_or_default();
        if mentions_decision(heading) || mentions_decision(summary) {
            return EntryType::Decision;
        }
        match self.format {
            ImportFormat::Rules => EntryType::Rule,
            _ if infer_entry_type(summary) == EntryType::Rule => EntryType::Rule,
            _ if body.is_empty() => EntryType::Fact,
            _ => infer_entry_type(body),
        }
    }
}

fn heading_text(line: &str) -> Option<String> {
    let rest = line.trim_start_matches('#');
    let level = line.len() - rest.len();
    if level == 0 || level > 6 || !(rest.is_empty() || rest.starts_with(' ')) {
        return None;
    }
    Some(clean_inline(rest.trim().trim_end_matches('#')))
}

fn bullet_text(line: &str) -> Option<&str> {
    if let Some(rest) = ["- ", "* ", "+ "]
        .into_iter()
        .find_map(|marker| line.strip_prefix(marker))
    {
        return Some(rest.trim());
    }
    let digits = line.chars().take_while(char::is_ascii_digit).count();
    if digits == 0 || digits > 3 {
        return None;
    }
    let rest = &line[digits..];
    rest.strip_prefix(". ")
        .or_else(|| rest.strip_prefix(") "))
        .map(str::trim)
}

fn indent_width(line: &str) -> usize {
    line.chars()
        .take_while(|character| character.is_whitespace())
        .map(|character| if character == '\t' { 4 } else { 1 })
        .sum()
}

/// One line of plain text: no checkbox, bold markers or control characters.
fn clean_inline(text: &str) -> String {
    let text = text.trim();
    let text = ["[ ] ", "[x] ", "[X] "]
        .into_iter()
        .find_map(|marker| text.strip_prefix(marker))
        .unwrap_or(text);
    let text = text.replace("**", "").replace("__", "");
    let text = text
        .chars()
        .filter(|character| !character.is_control())
        .collect::<String>();
    normalize_summary(&text)
}

/// The summary cut to [`MAX_SUMMARY_CHARS`] at a word, plus the full text
/// when it had to be cut.
fn fit_summary(text: &str) -> (String, Option<String>) {
    if text.chars().count() <= MAX_SUMMARY_CHARS {
        return (text.to_owned(), None);
    }
    let cut = text.chars().take(MAX_SUMMARY_CHARS - 1).collect::<String>();
    let cut = match cut.rfind(' ') {
        Some(space) if space > MAX_SUMMARY_CHARS / 2 => cut[..space].to_owned(),
        _ => cut,
    };
    (format!("{}…", cut.trim_end()), Some(text.to_owned()))
}

/// `imported`, plus the heading as a tag when it makes a valid one.
fn tags(heading: Option<&str>) -> Vec<String> {
    let mut tags = vec![IMPORT_TAG.to_owned()];
    if let Some(heading) = heading {
        let mut slug = heading
            .to_lowercase()
            .split(|character: char| !character.is_alphanumeric())
            .filter(|word| !word.is_empty())
            .collect::<Vec<_>>()
            .join("-");
        while slug.len() > MAX_HEADING_TAG_BYTES {
            slug.pop();
        }
        let slug = slug.trim_end_matches('-').to_owned();
        if is_valid_tag(&slug) && slug != IMPORT_TAG {
            tags.push(slug);
        }
    }
    tags
}

#[cfg(test)]
#[path = "import_tests.rs"]
mod tests;
