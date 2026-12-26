//! `crumb memory export`: a short digest of a project's active memory,
//! written as a fenced, generated section of `AGENTS.md` or `CLAUDE.md`, so
//! agents without MCP support still see the rules and decisions.
//!
//! Only the section between [`EXPORT_BEGIN_MARKER`] and [`EXPORT_END_MARKER`]
//! is ever rewritten; every other byte of the file stays as it was. The
//! section is at most [`MAX_EXPORT_BYTES`] bytes, and the full secret scanner
//! runs on every exported line and again on the whole section.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use tempfile::Builder;

use super::{Entry, EntryScope, EntryStatus, EntryStore, EntryType, ProjectId, ensure_no_secrets};

/// First line of the generated section.
pub const EXPORT_BEGIN_MARKER: &str =
    "<!-- crumb-memory:begin (generated; edit with `crumb memory`, not here) -->";
/// Last line of the generated section.
pub const EXPORT_END_MARKER: &str = "<!-- crumb-memory:end -->";
/// Upper bound for the whole generated section, markers included.
pub const MAX_EXPORT_BYTES: usize = 4 * 1024;
/// Entry types that are exported, in the order they appear.
pub const EXPORTED_TYPES: [EntryType; 5] = [
    EntryType::Rule,
    EntryType::Decision,
    EntryType::Fact,
    EntryType::Preference,
    EntryType::Concept,
];

const BEGIN_PREFIX: &str = "<!-- crumb-memory:begin";
const END_PREFIX: &str = "<!-- crumb-memory:end";
const HEADING: &str = "## Project memory (from Crumb)";
const EMPTY_LINE: &str = "- No active project memory.";
/// Files larger than this are not rewritten.
const MAX_TARGET_FILE_BYTES: u64 = 1024 * 1024;

/// Which instruction file receives the export.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum ExportTarget {
    /// `AGENTS.md`, read by Codex, Cursor, Gemini CLI, Copilot and others.
    #[default]
    Agents,
    /// `CLAUDE.md`, read by Claude Code.
    Claude,
}

impl ExportTarget {
    /// Parses `agents` or `claude`.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "agents" => Some(Self::Agents),
            "claude" => Some(Self::Claude),
            _ => None,
        }
    }

    /// The file name in the project root.
    #[must_use]
    pub const fn file_name(self) -> &'static str {
        match self {
            Self::Agents => "AGENTS.md",
            Self::Claude => "CLAUDE.md",
        }
    }
}

/// The rendered section and what went into it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExportDigest {
    /// The whole section, markers included, ending in a newline.
    pub block: String,
    /// Entries listed in the section.
    pub included: usize,
    /// Entries left out because the size cap was reached.
    pub omitted: usize,
    /// Entries left out because the secret scanner flagged them or their
    /// summary contained comment markers that could break the section.
    pub refused: usize,
}

/// Renders the export section for `entries`.
///
/// Only active entries of the [`EXPORTED_TYPES`] are listed, by type, then
/// pinned first, then most recently updated. Each line is the entry's
/// one-line summary. Lines that do not fit in [`MAX_EXPORT_BYTES`] are
/// counted in [`ExportDigest::omitted`] and replaced by one closing line.
///
/// # Errors
///
/// Returns an error when the secret scanner flags the finished section; the
/// export is refused rather than masked.
pub fn render_digest(entries: &[Entry]) -> Result<ExportDigest> {
    let mut selected = entries
        .iter()
        .filter(|entry| entry.status == EntryStatus::Active)
        .filter_map(|entry| {
            let rank = EXPORTED_TYPES
                .iter()
                .position(|kind| *kind == entry.entry_type)?;
            Some((rank, entry))
        })
        .collect::<Vec<_>>();
    selected.sort_by(|(left_rank, left), (right_rank, right)| {
        left_rank
            .cmp(right_rank)
            .then(right.pinned.cmp(&left.pinned))
            .then(right.updated.cmp(&left.updated))
            .then(left.id.cmp(&right.id))
    });
    let fixed = EXPORT_BEGIN_MARKER.len() + HEADING.len() + EXPORT_END_MARKER.len() + 3;
    let reserve = omitted_line(usize::MAX).len();
    let mut lines = String::new();
    let (mut included, mut omitted, mut refused) = (0, 0, 0);
    for (_, entry) in selected {
        let summary = &entry.summary;
        if summary.contains("<!--") || summary.contains("-->") {
            refused += 1;
            continue;
        }
        let line = format!("- {}: {summary}\n", type_label(entry.entry_type));
        if ensure_no_secrets(&line).is_err() {
            refused += 1;
            continue;
        }
        if omitted > 0 || fixed + lines.len() + line.len() + reserve > MAX_EXPORT_BYTES {
            omitted += 1;
            continue;
        }
        lines.push_str(&line);
        included += 1;
    }
    if omitted > 0 {
        lines.push_str(&omitted_line(omitted));
    } else if included == 0 {
        lines.push_str(EMPTY_LINE);
        lines.push('\n');
    }
    let block = format!("{EXPORT_BEGIN_MARKER}\n{HEADING}\n{lines}{EXPORT_END_MARKER}\n");
    if block.len() > MAX_EXPORT_BYTES {
        bail!("memory export exceeds {MAX_EXPORT_BYTES} bytes");
    }
    ensure_no_secrets(&block).context("memory export refused")?;
    Ok(ExportDigest {
        block,
        included,
        omitted,
        refused,
    })
}

fn omitted_line(count: usize) -> String {
    format!("- ...and {count} more; run `crumb memory` to see them.\n")
}

const fn type_label(kind: EntryType) -> &'static str {
    match kind {
        EntryType::Preference => "Preference",
        EntryType::Rule => "Rule",
        EntryType::Fact => "Fact",
        EntryType::Decision => "Decision",
        EntryType::Concept => "Concept",
        EntryType::Reference => "Reference",
        EntryType::Thread => "Thread",
    }
}

/// Byte ranges (start, end) of whole lines in a text.
type LineRanges = Vec<(usize, usize)>;

/// Byte ranges of the lines that start with the begin and end markers.
fn marker_lines(text: &str) -> (LineRanges, LineRanges) {
    let (mut begins, mut ends) = (Vec::new(), Vec::new());
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        let range = (offset, offset + line.len());
        if line.starts_with(BEGIN_PREFIX) {
            begins.push(range);
        } else if line.starts_with(END_PREFIX) {
            ends.push(range);
        }
        offset = range.1;
    }
    (begins, ends)
}

/// Whether `text` already holds a generated section.
#[must_use]
pub fn has_export_block(text: &str) -> bool {
    !marker_lines(text).0.is_empty()
}

/// Puts `block` into `existing`.
///
/// When `existing` holds one generated section, only that section (from the
/// start of its begin line to the end of its end line) is replaced. When it
/// holds none, the block is appended after a blank line. Every other byte is
/// kept. A file with Windows line endings gets the block with `\r\n`.
///
/// # Errors
///
/// Returns an error when the markers are unmatched, repeated or out of
/// order; the file is then left for the user to fix by hand.
pub fn splice_block(existing: &str, block: &str) -> Result<String> {
    let crlf = existing.contains("\r\n");
    let newline = if crlf { "\r\n" } else { "\n" };
    let block = if crlf {
        block.replace('\n', "\r\n")
    } else {
        block.to_owned()
    };
    let (begins, ends) = marker_lines(existing);
    match (begins.as_slice(), ends.as_slice()) {
        ([], []) => {
            let mut out = existing.to_owned();
            if !out.is_empty() {
                if !out.ends_with('\n') {
                    out.push_str(newline);
                }
                if !out.ends_with(newline.repeat(2).as_str()) {
                    out.push_str(newline);
                }
            }
            out.push_str(&block);
            Ok(out)
        }
        ([(start, _)], [(end_start, end)]) if start < end_start => Ok(format!(
            "{}{block}{}",
            &existing[..*start],
            &existing[*end..]
        )),
        _ => bail!(
            "the crumb-memory section markers are unmatched or repeated; fix them by hand, then export again"
        ),
    }
}

/// A unified diff of `old` and `new` with one hunk and three lines of
/// context, or an empty string when they are equal.
#[must_use]
pub fn unified_diff(label: &str, old: &str, new: &str) -> String {
    if old == new {
        return String::new();
    }
    let old_lines = old.split_inclusive('\n').collect::<Vec<_>>();
    let new_lines = new.split_inclusive('\n').collect::<Vec<_>>();
    let shortest = old_lines.len().min(new_lines.len());
    let prefix = old_lines
        .iter()
        .zip(&new_lines)
        .take_while(|(left, right)| left == right)
        .count();
    let suffix = old_lines
        .iter()
        .rev()
        .zip(new_lines.iter().rev())
        .take(shortest - prefix)
        .take_while(|(left, right)| left == right)
        .count();
    let (old_end, new_end) = (old_lines.len() - suffix, new_lines.len() - suffix);
    let start = prefix.saturating_sub(3);
    let trailing = suffix.min(3);
    let old_count = old_end + trailing - start;
    let new_count = new_end + trailing - start;
    let mut out = format!(
        "--- a/{label}\n+++ b/{label}\n@@ -{} +{} @@\n",
        hunk_range(start, old_count),
        hunk_range(start, new_count)
    );
    for line in &old_lines[start..prefix] {
        push_diff_line(&mut out, ' ', line);
    }
    for line in &old_lines[prefix..old_end] {
        push_diff_line(&mut out, '-', line);
    }
    for line in &new_lines[prefix..new_end] {
        push_diff_line(&mut out, '+', line);
    }
    for line in &old_lines[old_end..old_end + trailing] {
        push_diff_line(&mut out, ' ', line);
    }
    out
}

fn hunk_range(start: usize, count: usize) -> String {
    if count == 0 {
        format!("{start},0")
    } else {
        format!("{},{count}", start + 1)
    }
}

fn push_diff_line(out: &mut String, sign: char, line: &str) {
    out.push(sign);
    if let Some(text) = line.strip_suffix('\n') {
        out.push_str(text.strip_suffix('\r').unwrap_or(text));
        out.push('\n');
    } else {
        out.push_str(line);
        out.push_str("\n\\ No newline at end of file\n");
    }
}

/// The directory that holds the project's instruction files: the nearest
/// ancestor of `workspace` with a `.git` entry, or `workspace` itself.
#[must_use]
pub fn export_root(workspace: &Path) -> PathBuf {
    workspace
        .ancestors()
        .find(|dir| dir.join(".git").exists())
        .unwrap_or(workspace)
        .to_path_buf()
}

/// A computed export: what the file holds now and what it would hold.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExportPlan {
    /// The instruction file that would be written.
    pub path: PathBuf,
    /// Its current contents, or `None` when it does not exist.
    pub before: Option<String>,
    /// Its contents after the export.
    pub after: String,
    pub digest: ExportDigest,
    /// Entry files in the project area that could not be read.
    pub broken: usize,
}

impl ExportPlan {
    /// Whether writing the plan would change the file.
    #[must_use]
    pub fn changed(&self) -> bool {
        self.after != self.before.as_deref().unwrap_or_default()
    }

    /// The change as a unified diff, empty when nothing changes.
    #[must_use]
    pub fn diff(&self) -> String {
        let label = self
            .path
            .file_name()
            .map_or_else(String::new, |name| name.to_string_lossy().into_owned());
        unified_diff(
            &label,
            self.before.as_deref().unwrap_or_default(),
            &self.after,
        )
    }

    /// Writes the file atomically, keeping its permissions, and writes
    /// through a symbolic link rather than replacing it.
    ///
    /// # Errors
    ///
    /// Returns an error when the file changed since the plan was made, or
    /// when it cannot be written.
    pub fn write(&self) -> Result<()> {
        if !self.changed() {
            return Ok(());
        }
        let current = read_target(&self.path)?;
        if current != self.before {
            bail!(
                "{} changed while exporting; run the export again",
                self.path.display()
            );
        }
        let path = if self.path.exists() {
            fs::canonicalize(&self.path)?
        } else {
            self.path.clone()
        };
        let parent = path.parent().context("export path has no parent")?;
        let mut temporary = Builder::new()
            .prefix(".crumb-export-")
            .tempfile_in(parent)?;
        temporary.write_all(self.after.as_bytes())?;
        temporary.as_file_mut().sync_all()?;
        match fs::metadata(&path) {
            Ok(metadata) => fs::set_permissions(temporary.path(), metadata.permissions())?,
            Err(_) => super::set_private_mode(temporary.path(), 0o644)?,
        }
        temporary.persist(&path).map_err(|error| error.error)?;
        Ok(())
    }
}

fn read_target(path: &Path) -> Result<Option<String>> {
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if !metadata.is_file() || metadata.len() > MAX_TARGET_FILE_BYTES {
        bail!(
            "{} is not a regular file of at most 1 MiB; not touching it",
            path.display()
        );
    }
    let bytes = fs::read(path)?;
    String::from_utf8(bytes)
        .map(Some)
        .with_context(|| format!("{} is not UTF-8; not touching it", path.display()))
}

impl EntryStore {
    /// Computes the export of the project that `workspace` belongs to into
    /// `target`, without writing anything.
    ///
    /// When the project has no exportable entries and the file holds no
    /// generated section yet, the plan changes nothing.
    ///
    /// # Errors
    ///
    /// Returns an error when the project area cannot be listed, the target
    /// file cannot be read, its markers are broken, or the secret scanner
    /// flags the section.
    pub fn plan_export(&self, workspace: &Path, target: ExportTarget) -> Result<ExportPlan> {
        let project = ProjectId::for_workspace(workspace);
        let listing = self.list(&EntryScope::Project(project))?;
        let digest = render_digest(&listing.entries)?;
        let path = export_root(workspace).join(target.file_name());
        let before = read_target(&path)?;
        let existing = before.as_deref().unwrap_or_default();
        let after = if digest.included == 0 && !has_export_block(existing) {
            existing.to_owned()
        } else {
            splice_block(existing, &digest.block)?
        };
        Ok(ExportPlan {
            path,
            before,
            after,
            digest,
            broken: listing.broken.len(),
        })
    }
}
