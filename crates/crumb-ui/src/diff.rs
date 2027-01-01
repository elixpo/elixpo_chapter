//! Line diffs for file edits: computed from two texts, shown as unified
//! hunks in approval prompts and the transcript.
//!
//! File content is untrusted, so every shown line has its control
//! characters removed before it reaches the terminal.

use std::fmt::Write as _;

use crate::{OutputMode, Renderer, Role};

/// Unchanged lines kept around each change.
const CONTEXT_LINES: usize = 3;
/// Above this many comparisons the diff falls back to "all removed, all
/// added", which is still correct, just not minimal.
const MAX_LCS_CELLS: usize = 1_000_000;

/// One row of a unified diff.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DiffRow {
    /// `@@ -old_start,old_len +new_start,new_len @@`
    Hunk(String),
    Context(String),
    Added(String),
    Removed(String),
}

/// The unified-diff rows that turn `old` into `new`, with three lines of
/// context. `old` is `None` for a new file.
#[must_use]
pub fn unified_diff(old: Option<&str>, new: &str) -> Vec<DiffRow> {
    let before = old.unwrap_or_default().lines().collect::<Vec<_>>();
    let after = new.lines().collect::<Vec<_>>();
    let operations = line_operations(&before, &after);
    hunks(&operations, &before, &after)
}

/// Lines added and removed, as the transcript's `+A -D` counts them.
#[must_use]
pub fn change_counts(rows: &[DiffRow]) -> (usize, usize) {
    rows.iter().fold((0, 0), |(added, removed), row| match row {
        DiffRow::Added(_) => (added + 1, removed),
        DiffRow::Removed(_) => (added, removed + 1),
        _ => (added, removed),
    })
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Operation {
    Keep,
    Remove,
    Add,
}

/// The edit script: a longest-common-subsequence over the lines between
/// the shared prefix and suffix.
fn line_operations(before: &[&str], after: &[&str]) -> Vec<Operation> {
    let prefix = before
        .iter()
        .zip(after)
        .take_while(|(left, right)| left == right)
        .count();
    let suffix = before[prefix..]
        .iter()
        .rev()
        .zip(after[prefix..].iter().rev())
        .take_while(|(left, right)| left == right)
        .count();
    let old = &before[prefix..before.len() - suffix];
    let new = &after[prefix..after.len() - suffix];
    let mut operations = vec![Operation::Keep; prefix];
    if old.len().saturating_mul(new.len()) > MAX_LCS_CELLS {
        operations.extend(std::iter::repeat_n(Operation::Remove, old.len()));
        operations.extend(std::iter::repeat_n(Operation::Add, new.len()));
    } else {
        operations.extend(middle_operations(old, new));
    }
    operations.extend(std::iter::repeat_n(Operation::Keep, suffix));
    operations
}

fn middle_operations(old: &[&str], new: &[&str]) -> Vec<Operation> {
    let width = new.len() + 1;
    // lengths[i * width + j]: common lines of old[i..] and new[j..].
    let mut lengths = vec![0_u32; (old.len() + 1) * width];
    for (i, old_line) in old.iter().enumerate().rev() {
        for (j, new_line) in new.iter().enumerate().rev() {
            lengths[i * width + j] = if old_line == new_line {
                lengths[(i + 1) * width + j + 1] + 1
            } else {
                lengths[(i + 1) * width + j].max(lengths[i * width + j + 1])
            };
        }
    }
    let (mut i, mut j) = (0, 0);
    let mut operations = Vec::with_capacity(old.len() + new.len());
    while i < old.len() && j < new.len() {
        if old[i] == new[j] {
            operations.push(Operation::Keep);
            i += 1;
            j += 1;
        } else if lengths[(i + 1) * width + j] >= lengths[i * width + j + 1] {
            operations.push(Operation::Remove);
            i += 1;
        } else {
            operations.push(Operation::Add);
            j += 1;
        }
    }
    operations.extend(std::iter::repeat_n(Operation::Remove, old.len() - i));
    operations.extend(std::iter::repeat_n(Operation::Add, new.len() - j));
    operations
}

/// Groups the edit script into hunks with context.
fn hunks(operations: &[Operation], before: &[&str], after: &[&str]) -> Vec<DiffRow> {
    let changes = operations
        .iter()
        .enumerate()
        .filter(|(_, operation)| **operation != Operation::Keep)
        .map(|(index, _)| index)
        .collect::<Vec<_>>();
    let mut rows = Vec::new();
    let mut start_change = 0;
    while start_change < changes.len() {
        // Extend the hunk while the next change is close enough to share
        // context with this one.
        let mut end_change = start_change;
        while end_change + 1 < changes.len()
            && changes[end_change + 1] - changes[end_change] <= CONTEXT_LINES * 2 + 1
        {
            end_change += 1;
        }
        let first = changes[start_change].saturating_sub(CONTEXT_LINES);
        let last = (changes[end_change] + CONTEXT_LINES + 1).min(operations.len());
        push_hunk(&mut rows, &operations[..last], first, before, after);
        start_change = end_change + 1;
    }
    rows
}

fn push_hunk(
    rows: &mut Vec<DiffRow>,
    operations: &[Operation],
    first: usize,
    before: &[&str],
    after: &[&str],
) {
    // Line positions at the start of the hunk.
    let (mut old_line, mut new_line) =
        operations[..first]
            .iter()
            .fold((0, 0), |(old, new), operation| match operation {
                Operation::Keep => (old + 1, new + 1),
                Operation::Remove => (old + 1, new),
                Operation::Add => (old, new + 1),
            });
    let (old_start, new_start) = (old_line, new_line);
    let header_index = rows.len();
    rows.push(DiffRow::Hunk(String::new()));
    for operation in &operations[first..] {
        match operation {
            Operation::Keep => {
                rows.push(DiffRow::Context(clean(before[old_line])));
                old_line += 1;
                new_line += 1;
            }
            Operation::Remove => {
                rows.push(DiffRow::Removed(clean(before[old_line])));
                old_line += 1;
            }
            Operation::Add => {
                rows.push(DiffRow::Added(clean(after[new_line])));
                new_line += 1;
            }
        }
    }
    rows[header_index] = DiffRow::Hunk(format!(
        "@@ -{} +{} @@",
        hunk_range(old_start, old_line - old_start),
        hunk_range(new_start, new_line - new_start)
    ));
}

/// `start,len` as unified diffs write it, one-based; an empty side names
/// the line before it.
fn hunk_range(start: usize, len: usize) -> String {
    let start = if len == 0 { start } else { start + 1 };
    if len == 1 {
        start.to_string()
    } else {
        format!("{start},{len}")
    }
}

/// Tabs become spaces and every other control character is dropped, so
/// file content cannot move the cursor or recolour the terminal.
fn clean(line: &str) -> String {
    line.chars()
        .filter_map(|character| match character {
            '\t' => Some(' '),
            character if character.is_control() => None,
            character => Some(character),
        })
        .collect()
}

impl Renderer {
    /// Renders diff rows, at most `max_rows` of them and each cut to
    /// `width` columns, ending with how many rows were left out. Plain and
    /// screen-reader output keep the `+`/`-` markers without colour.
    #[must_use]
    pub fn diff_block(&self, rows: &[DiffRow], max_rows: usize, width: usize) -> String {
        let width = width.max(8);
        let mut block = String::new();
        for row in rows.iter().take(max_rows) {
            let (marker, text, colour) = match row {
                DiffRow::Hunk(text) => ("", text.as_str(), Role::DiffHunk),
                DiffRow::Context(text) => (" ", text.as_str(), Role::Muted),
                DiffRow::Added(text) => ("+", text.as_str(), Role::DiffAdd),
                DiffRow::Removed(text) => ("-", text.as_str(), Role::DiffRemove),
            };
            let line = crate::fit_terminal_text(&format!("{marker}{text}"), width);
            let line = if self.settings.output == OutputMode::ScreenReader {
                line
            } else {
                self.paint(&line, colour)
            };
            let _ = writeln!(block, "     {line}");
        }
        if rows.len() > max_rows {
            let hidden = rows.len() - max_rows;
            let _ = writeln!(
                block,
                "     {}",
                self.paint(
                    &format!("… {hidden} more line{}", if hidden == 1 { "" } else { "s" }),
                    Role::Muted
                )
            );
        }
        block.truncate(block.trim_end_matches('\n').len());
        block
    }
}

impl Renderer {
    /// The body of an edit's collapsible transcript block: diff rows under
    /// the tool-output gutter.
    #[must_use]
    pub fn diff_transcript_body(
        &self,
        rows: &[DiffRow],
        max_rows: usize,
        width: usize,
    ) -> Vec<String> {
        self.diff_block(rows, max_rows, width.saturating_sub(6))
            .lines()
            .map(|line| {
                let line = line.trim_start_matches(' ');
                if self.settings.output == OutputMode::ScreenReader {
                    line.to_owned()
                } else {
                    format!("      {line}")
                }
            })
            .collect()
    }

    /// The header of an edit's collapsible transcript block.
    #[must_use]
    pub fn agent_file_change_toggle(
        &self,
        expanded: bool,
        path: &str,
        additions: u64,
        deletions: u64,
    ) -> String {
        let action = if expanded { "hide" } else { "show" };
        let mut header =
            self.agent_change_activity(&format!("Edited · {path}"), additions, deletions);
        if self.settings.output != OutputMode::ScreenReader {
            header.push_str(&self.paint(&format!(" · ctrl+o to {action} the diff"), Role::Muted));
        }
        header
    }
}

#[cfg(test)]
mod tests {
    use super::{DiffRow, change_counts, clean, unified_diff};
    use crate::{BrandingMode, MotionMode, OutputMode, Renderer, UiSettings};

    fn plain() -> Renderer {
        Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        })
    }

    #[test]
    fn a_one_line_change_has_context_and_a_header() {
        let old = "a\nb\nc\nd\ne\nf\ng\nh\n";
        let new = "a\nb\nc\nd\nE\nf\ng\nh\n";
        let rows = unified_diff(Some(old), new);
        assert_eq!(rows[0], DiffRow::Hunk("@@ -2,7 +2,7 @@".to_owned()));
        assert!(rows.contains(&DiffRow::Removed("e".to_owned())));
        assert!(rows.contains(&DiffRow::Added("E".to_owned())));
        assert_eq!(change_counts(&rows), (1, 1));
        // Three lines of context on each side.
        assert_eq!(rows.len(), 1 + 3 + 2 + 3);
    }

    #[test]
    fn distant_changes_make_separate_hunks() {
        let old = (1..=30).map(|n| n.to_string() + "\n").collect::<String>();
        let new = (1..=30)
            .map(|n| match n {
                2 => "two\n".to_owned(),
                28 => "twenty-eight\n".to_owned(),
                n => n.to_string() + "\n",
            })
            .collect::<String>();
        let rows = unified_diff(Some(&old), &new);
        let headers = rows
            .iter()
            .filter(|row| matches!(row, DiffRow::Hunk(_)))
            .count();
        assert_eq!(headers, 2);
        assert_eq!(change_counts(&rows), (2, 2));
    }

    #[test]
    fn a_new_file_is_all_additions() {
        let rows = unified_diff(None, "one\ntwo\n");
        assert_eq!(
            rows,
            vec![
                DiffRow::Hunk("@@ -0,0 +1,2 @@".to_owned()),
                DiffRow::Added("one".to_owned()),
                DiffRow::Added("two".to_owned()),
            ]
        );
    }

    #[test]
    fn control_characters_in_content_are_removed() {
        assert_eq!(clean("ok\x1b[31mred\x07\tend"), "ok[31mred end");
        let rows = unified_diff(Some("x\n"), "\x1b]0;title\x07\n");
        assert!(rows.contains(&DiffRow::Added("]0;title".to_owned())));
    }

    #[test]
    fn long_diffs_are_cut_with_a_count_and_plain_mode_has_no_colour() {
        let new = (1..=40)
            .map(|n| format!("line {n}"))
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        let rows = unified_diff(None, &new);
        let block = plain().diff_block(&rows, 10, 80);
        assert_eq!(block.lines().count(), 11);
        assert!(block.lines().nth(1).unwrap().ends_with("+line 1"));
        assert!(block.ends_with("… 31 more lines"));
        assert!(!block.contains('\x1b'));
    }
}
