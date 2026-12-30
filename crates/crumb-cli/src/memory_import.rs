//! `crumb memory import` (#647, phase 2): proposals from other agents'
//! instruction files.
//!
//! It reads, from the current git checkout (or folder):
//!
//! | `--from` | Files |
//! | --- | --- |
//! | `claude` | `CLAUDE.md`, `.claude/CLAUDE.md`, and Claude Code's auto memory topic files in `~/.claude/projects/<project>/memory/` |
//! | `agents` | `AGENTS.md` |
//! | `cursor` | `.cursor/rules/**/*.mdc`, `.cursorrules` |
//! | `windsurf` | `.devin/rules/*.md`, `.windsurf/rules/*.md`, `.windsurfrules` |
//!
//! `all` (the default) reads every one. The files are only read, never
//! changed. Each file is split into candidates (see
//! [`crumb_memory::store::split_import_file`]), and every candidate becomes
//! a proposal in the project area, never an active entry: auto-accept
//! never covers imports. Candidates the secret scanner flags or that break
//! the size limits are refused and counted, never printed. A candidate
//! whose normalised summary matches an entry or proposal already in memory,
//! or an earlier candidate, is skipped as a duplicate.

use std::collections::BTreeSet;
use std::ffi::OsString;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use crumb_memory::store::{
    EntryDraft, EntryScope, EntryStatus, EntryStore, EntryType, ImportCandidate, ImportFormat,
    MAX_IMPORT_FILE_BYTES, MAX_PENDING_PROPOSALS, ProjectId, Provenance, Surface,
    git_checkout_root, git_main_root, screen_candidate, split_import_file, summary_key,
};

pub(crate) const USAGE: &str =
    "usage: crumb memory import [--from claude|agents|cursor|windsurf|all] [--dry-run]";
/// Most rule files read from one rules folder.
const MAX_RULE_FILES: usize = 200;
/// How deep rules folders are searched.
const MAX_RULE_DEPTH: usize = 4;
/// Claude Code shortens longer project folder names with a hash this
/// command cannot reproduce, so such projects are skipped.
const MAX_CLAUDE_PROJECT_NAME: usize = 200;
/// Claude Code's auto memory index; it repeats the topic files.
const CLAUDE_MEMORY_INDEX: &str = "MEMORY.md";

/// Which tool's files to read.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ImportFrom {
    Claude,
    Agents,
    Cursor,
    Windsurf,
    All,
}

impl ImportFrom {
    fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "claude" => Self::Claude,
            "agents" => Self::Agents,
            "cursor" => Self::Cursor,
            "windsurf" | "devin" => Self::Windsurf,
            "all" => Self::All,
            _ => return None,
        })
    }

    fn includes(self, tool: Self) -> bool {
        self == Self::All || self == tool
    }
}

/// Parsed `crumb memory import` arguments.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct ImportOptions {
    pub(crate) from: ImportFrom,
    pub(crate) dry_run: bool,
}

/// Parses `crumb memory import …`; `None` for any other command.
pub(crate) fn parse_cli(arguments: &[OsString]) -> Result<Option<ImportOptions>> {
    let words = arguments
        .iter()
        .map(OsString::as_os_str)
        .map(std::ffi::OsStr::to_str)
        .collect::<Vec<_>>();
    let [Some("memory"), Some("import"), rest @ ..] = words.as_slice() else {
        return Ok(None);
    };
    let mut options = ImportOptions {
        from: ImportFrom::All,
        dry_run: false,
    };
    let mut rest = rest.iter();
    while let Some(word) = rest.next() {
        let from = match *word {
            Some("--dry-run") => {
                options.dry_run = true;
                continue;
            }
            Some("--from") => rest.next().copied().flatten(),
            Some(word) => word.strip_prefix("--from="),
            None => None,
        };
        options.from = from.and_then(ImportFrom::parse).context(USAGE)?;
    }
    Ok(Some(options))
}

/// Runs `crumb memory import` in the current folder when `arguments` ask
/// for it.
pub(crate) fn run_cli(arguments: &[OsString]) -> Result<bool> {
    let Some(options) = parse_cli(arguments)? else {
        return Ok(false);
    };
    let cwd = std::env::current_dir()?;
    let place = crate::memory_migration::MemoryPlace::discover(&cwd)?;
    let mut out = std::io::stdout().lock();
    if !options.dry_run
        && let Some(notice) = crate::memory_migration::migrate_for_command(&place)
    {
        writeln!(out, "◇ {notice}")?;
    }
    let places = ImportPlaces::discover(&cwd);
    let sources = discover_sources(&places, options.from);
    import_command(
        &place.store,
        &place.project,
        &sources,
        options.dry_run,
        &mut out,
    )?;
    Ok(true)
}

/// Where the files are: the checkout's root, and Claude Code's auto memory
/// folder for this repository, if it can be named.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct ImportPlaces {
    pub(crate) checkout: PathBuf,
    pub(crate) claude_memory: Option<PathBuf>,
}

impl ImportPlaces {
    fn discover(cwd: &Path) -> Self {
        let checkout = git_checkout_root(cwd).unwrap_or_else(|| cwd.to_path_buf());
        let repository = git_main_root(cwd).unwrap_or_else(|| checkout.clone());
        let claude_memory = claude_config_dir().and_then(|config| {
            let name = std::env::var("CLAUDE_CODE_PROJECT_DIR_NAME")
                .ok()
                .filter(|name| {
                    std::env::var_os("CLAUDE_CONFIG_DIR").is_some() && valid_dir_name(name)
                })
                .or_else(|| claude_project_dir_name(&repository))?;
            Some(config.join("projects").join(name).join("memory"))
        });
        Self {
            checkout,
            claude_memory,
        }
    }
}

/// `$CLAUDE_CONFIG_DIR`, or `~/.claude`.
fn claude_config_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|dir| !dir.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    directories::BaseDirs::new().map(|dirs| dirs.home_dir().join(".claude"))
}

/// Claude Code's documented override: 1-64 letters, digits, `-` or `_`.
fn valid_dir_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "-_".contains(character))
}

/// Claude Code's folder name for a project: the path with every character
/// that is not an ASCII letter or digit replaced by `-`. `None` when the
/// name would be long enough for Claude Code to shorten it with a hash.
pub(crate) fn claude_project_dir_name(repository: &Path) -> Option<String> {
    let path = fs::canonicalize(repository).unwrap_or_else(|_| repository.to_path_buf());
    let name = path
        .to_string_lossy()
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() {
                character
            } else {
                '-'
            }
        })
        .collect::<String>();
    (name.len() <= MAX_CLAUDE_PROJECT_NAME).then_some(name)
}

/// One file to import.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct SourceFile {
    /// Shown to the user and kept as the proposal's provenance source.
    pub(crate) label: String,
    pub(crate) path: PathBuf,
    pub(crate) format: ImportFormat,
}

/// The files that exist for `from`, in a fixed order.
pub(crate) fn discover_sources(places: &ImportPlaces, from: ImportFrom) -> Vec<SourceFile> {
    let root = &places.checkout;
    let mut sources = Vec::new();
    if from.includes(ImportFrom::Claude) {
        push_file(&mut sources, root, "CLAUDE.md", ImportFormat::Instructions);
        push_file(
            &mut sources,
            root,
            ".claude/CLAUDE.md",
            ImportFormat::Instructions,
        );
    }
    if from.includes(ImportFrom::Agents) {
        push_file(&mut sources, root, "AGENTS.md", ImportFormat::Instructions);
    }
    if from.includes(ImportFrom::Cursor) {
        push_rule_dir(&mut sources, root, ".cursor/rules", "mdc");
        push_file(&mut sources, root, ".cursorrules", ImportFormat::Rules);
    }
    if from.includes(ImportFrom::Windsurf) {
        push_rule_dir(&mut sources, root, ".devin/rules", "md");
        push_rule_dir(&mut sources, root, ".windsurf/rules", "md");
        push_file(&mut sources, root, ".windsurfrules", ImportFormat::Rules);
    }
    if from.includes(ImportFrom::Claude)
        && let Some(memory) = &places.claude_memory
    {
        push_claude_memory(&mut sources, memory);
    }
    sources
}

fn push_file(sources: &mut Vec<SourceFile>, root: &Path, relative: &str, format: ImportFormat) {
    let path = root.join(relative);
    if path.is_file() {
        sources.push(SourceFile {
            label: relative.to_owned(),
            path,
            format,
        });
    }
}

/// Rule files under `root/relative`, sorted, without following links to
/// folders.
fn push_rule_dir(sources: &mut Vec<SourceFile>, root: &Path, relative: &str, extension: &str) {
    let mut found = Vec::new();
    collect_files(&root.join(relative), extension, 0, &mut found);
    found.sort();
    for path in found.into_iter().take(MAX_RULE_FILES) {
        let label = path.strip_prefix(root).map_or_else(
            |_| path.display().to_string(),
            |relative| relative.to_string_lossy().replace('\\', "/"),
        );
        sources.push(SourceFile {
            label,
            path,
            format: ImportFormat::Rules,
        });
    }
}

fn collect_files(dir: &Path, extension: &str, depth: usize, found: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_dir() {
            if depth + 1 < MAX_RULE_DEPTH {
                collect_files(&path, extension, depth + 1, found);
            }
        } else if path.extension().is_some_and(|value| value == extension) && path.is_file() {
            found.push(path);
        }
    }
}

/// Claude Code's auto memory topic files, sorted; the `MEMORY.md` index is
/// left out because it only repeats them.
fn push_claude_memory(sources: &mut Vec<SourceFile>, memory: &Path) {
    let Ok(entries) = fs::read_dir(memory) else {
        return;
    };
    let mut files = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file()
                && path.extension().is_some_and(|value| value == "md")
                && path
                    .file_name()
                    .is_some_and(|name| name != CLAUDE_MEMORY_INDEX)
        })
        .collect::<Vec<_>>();
    files.sort();
    for path in files.into_iter().take(MAX_RULE_FILES) {
        sources.push(SourceFile {
            label: home_label(&path),
            path,
            format: ImportFormat::ClaudeMemory,
        });
    }
}

/// The path with the home folder written as `~`.
fn home_label(path: &Path) -> String {
    directories::BaseDirs::new()
        .and_then(|dirs| {
            path.strip_prefix(dirs.home_dir())
                .ok()
                .map(|rest| format!("~/{}", rest.to_string_lossy().replace('\\', "/")))
        })
        .unwrap_or_else(|| path.display().to_string())
}

/// What happened to one file.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct FileReport {
    pub(crate) found: usize,
    pub(crate) proposed: usize,
    pub(crate) duplicates: usize,
    pub(crate) refused: usize,
    pub(crate) queue_full: usize,
    pub(crate) unreadable: bool,
    /// Type and summary of each proposal, shown by `--dry-run`.
    pub(crate) summaries: Vec<(EntryType, String)>,
}

impl FileReport {
    fn add(&mut self, other: &Self) {
        self.found += other.found;
        self.proposed += other.proposed;
        self.duplicates += other.duplicates;
        self.refused += other.refused;
        self.queue_full += other.queue_full;
    }
}

/// State shared across the files of one import.
struct ImportRun<'a> {
    store: &'a EntryStore,
    project: &'a ProjectId,
    dry_run: bool,
    /// Summary keys already in memory or taken by an earlier candidate.
    seen: BTreeSet<String>,
    /// Pending proposals in the project area, counting this import's.
    pending: usize,
}

/// Imports (or with `dry_run`, plans) `sources` into proposals and prints
/// a report. Refused candidates are counted, never printed.
///
/// # Errors
///
/// Returns an error when the store cannot be read or the report cannot be
/// written.
pub(crate) fn import_command(
    store: &EntryStore,
    project: &ProjectId,
    sources: &[SourceFile],
    dry_run: bool,
    writer: &mut dyn Write,
) -> Result<Vec<FileReport>> {
    writeln!(
        writer,
        "◆ Memory import{}",
        if dry_run {
            " (dry run, nothing is written)"
        } else {
            ""
        }
    )?;
    if sources.is_empty() {
        writeln!(
            writer,
            "  No CLAUDE.md, AGENTS.md, Cursor or Windsurf rules, or Claude Code auto memory found here."
        )?;
        return Ok(Vec::new());
    }
    let mut run = ImportRun::new(store, project, dry_run)?;
    let mut totals = FileReport::default();
    let mut reports = Vec::new();
    for source in sources {
        let report = run.import_file(source);
        write_file_report(writer, source, &report, dry_run)?;
        totals.add(&report);
        reports.push(report);
    }
    write_totals(writer, &totals, dry_run)?;
    Ok(reports)
}

impl<'a> ImportRun<'a> {
    fn new(store: &'a EntryStore, project: &'a ProjectId, dry_run: bool) -> Result<Self> {
        let own = EntryScope::Project(project.clone());
        let index = store.index().context("memory store could not be read")?;
        let visible = index
            .entries
            .iter()
            .filter(|entry| entry.scope == EntryScope::Global || entry.scope == own)
            .filter(|entry| matches!(entry.status, EntryStatus::Active | EntryStatus::Proposed));
        let seen = visible.map(|entry| summary_key(&entry.summary)).collect();
        let pending = index
            .entries
            .iter()
            .filter(|entry| entry.scope == own && entry.status == EntryStatus::Proposed)
            .count();
        Ok(Self {
            store,
            project,
            dry_run,
            seen,
            pending,
        })
    }

    fn import_file(&mut self, source: &SourceFile) -> FileReport {
        let mut report = FileReport::default();
        let Some(text) = read_source(&source.path) else {
            report.unreadable = true;
            return report;
        };
        for candidate in split_import_file(&text, source.format) {
            report.found += 1;
            if screen_candidate(&candidate).is_err() {
                report.refused += 1;
                continue;
            }
            if !self.seen.insert(summary_key(&candidate.summary)) {
                report.duplicates += 1;
                continue;
            }
            if self.pending >= MAX_PENDING_PROPOSALS {
                report.queue_full += 1;
                continue;
            }
            let shown = (candidate.entry_type, candidate.summary.clone());
            if !self.dry_run
                && self
                    .store
                    .propose(draft(candidate, self.project, &source.label))
                    .is_err()
            {
                report.refused += 1;
                continue;
            }
            self.pending += 1;
            report.proposed += 1;
            report.summaries.push(shown);
        }
        report
    }
}

/// The text of a source file, or `None` when it is missing, too large or
/// not UTF-8. The file is opened for reading only.
fn read_source(path: &Path) -> Option<String> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_IMPORT_FILE_BYTES {
        return None;
    }
    fs::read_to_string(path).ok()
}

/// The proposal for one candidate: project scope, written by an agent from
/// the `import` surface, with the source path as provenance.
fn draft(candidate: ImportCandidate, project: &ProjectId, source: &str) -> EntryDraft {
    let mut provenance = Provenance::agent(Surface::Import, None, None);
    provenance.source = Some(source.to_owned());
    let mut draft = EntryDraft::new(
        candidate.entry_type,
        EntryScope::Project(project.clone()),
        candidate.summary,
        candidate.body,
        provenance,
    );
    draft.tags = candidate.tags;
    draft
}

fn write_file_report(
    writer: &mut dyn Write,
    source: &SourceFile,
    report: &FileReport,
    dry_run: bool,
) -> Result<()> {
    writeln!(writer, "  {}", source.label)?;
    if report.unreadable {
        writeln!(
            writer,
            "    could not be read (missing, over {} KiB, or not UTF-8)",
            MAX_IMPORT_FILE_BYTES / 1024
        )?;
        return Ok(());
    }
    let mut parts = vec![
        format!("{} found", report.found),
        format!(
            "{} {}",
            report.proposed,
            if dry_run {
                "would be proposed"
            } else {
                "proposed"
            }
        ),
    ];
    if report.duplicates > 0 {
        parts.push(format!("{} already in memory", report.duplicates));
    }
    if report.refused > 0 {
        parts.push(format!("{} refused", report.refused));
    }
    if report.queue_full > 0 {
        parts.push(format!("{} skipped, review queue full", report.queue_full));
    }
    writeln!(writer, "    {}", parts.join(" · "))?;
    if dry_run {
        for (kind, summary) in &report.summaries {
            writeln!(writer, "      {} · {summary}", kind.as_str())?;
        }
    }
    Ok(())
}

fn write_totals(writer: &mut dyn Write, totals: &FileReport, dry_run: bool) -> Result<()> {
    if totals.refused > 0 {
        writeln!(
            writer,
            "  Refused items looked like secrets or were over the size limits; their text is not shown."
        )?;
    }
    if totals.queue_full > 0 {
        writeln!(
            writer,
            "  The review queue holds at most {MAX_PENDING_PROPOSALS} proposals. Review some, then run the import again."
        )?;
    }
    writeln!(writer, "  The source files were only read, not changed.")?;
    if dry_run {
        writeln!(
            writer,
            "◇ {} would be proposed · run without --dry-run to propose them",
            totals.proposed
        )?;
    } else if let Some(notice) = crate::memory_proposals::notice_text(totals.proposed, 0) {
        writeln!(writer, "◇ {notice}")?;
        writeln!(
            writer,
            "  Nothing is active until you accept it with /memory review in a Crumb session."
        )?;
    } else {
        writeln!(writer, "◇ Nothing new to propose.")?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "memory_import_tests.rs"]
mod tests;
