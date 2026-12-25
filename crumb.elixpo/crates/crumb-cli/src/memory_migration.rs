//! Moves the pre-v2.5 `MEMORY.md` files onto the unified memory store
//! (#647, phase 1).
//!
//! - **When:** lazily. The first memory read of a turn, or the first
//!   `/memory` or `crumb memory` command, runs the migration once for the
//!   user file and the current project's file. Terminal startup never
//!   touches memory, so it is never slowed down.
//! - **Marker:** each imported file gets a record in
//!   `~/.crumb/memory/migrations.json`, keyed by the file and its target
//!   area (global, or `project:<id>`). [`MemoryPlace::memory_migrated`] reads
//!   it. A file that could not be read or fully written gets no record, so
//!   Crumb keeps reading it the old way and retries in a later process.
//! - **Old files** are read only, and stay where they are.
//! - **Notice:** one line when something was moved or refused. Counts only:
//!   the text of a refused record is never printed.

use std::collections::BTreeSet;
use std::ffi::OsString;
use std::fmt::Write as _;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use anyhow::{Result, bail};
use crumb_memory::store::{
    Entry, EntryScope, EntryStatus, EntryStore, EntryType, LegacySource, MigrationReport, ProjectId,
};
use crumb_memory::{MemoryScope, MemorySet, RetrievalPolicy};

pub(crate) const USAGE: &str = "usage: crumb memory migrate [--dry-run] | crumb memory import [--from claude|agents|cursor|windsurf|all] [--dry-run]";

/// Everything memory code needs for one workspace: the unified store, the
/// old files and the project id.
#[derive(Clone, Debug)]
pub(crate) struct MemoryPlace {
    pub(crate) store: EntryStore,
    pub(crate) legacy: MemorySet,
    pub(crate) project: ProjectId,
    /// Whether the workspace is inside a git checkout. `/memory remember`
    /// writes to the project area only then, unless told otherwise.
    pub(crate) in_project: bool,
}

impl MemoryPlace {
    /// The user's store and the old files for `workspace`. Unit tests never
    /// open the real `~/.crumb`: under `cfg(test)` this always fails, and the
    /// tests build a place from temporary folders.
    pub(crate) fn discover(workspace: &Path) -> Result<Self> {
        if cfg!(test) {
            bail!("memory is unavailable in unit tests");
        }
        Ok(Self {
            store: EntryStore::discover()?,
            legacy: MemorySet::discover(workspace)?,
            project: ProjectId::for_workspace(workspace),
            in_project: in_git_checkout(workspace),
        })
    }

    /// Whether the old file of `scope` was moved into the store. Once it
    /// was, the store's index and `recall_memory` serve its entries and the
    /// old file is no longer attached inline. A scope whose migration failed
    /// or has not run yet keeps the old behaviour.
    ///
    /// This is the one check both the old inline block and the unified
    /// index use (#670's `attach_turn_memory`).
    pub(crate) fn memory_migrated(&self, scope: MemoryScope) -> bool {
        self.sources()
            .iter()
            .find(|source| source.legacy_scope == scope)
            .is_some_and(|source| self.store.legacy_migrated(source))
    }

    fn sources(&self) -> [LegacySource; 2] {
        LegacySource::for_memory_set(&self.legacy, &self.project)
    }
}

fn in_git_checkout(workspace: &Path) -> bool {
    workspace
        .ancestors()
        .any(|directory| directory.join(".git").exists())
}

/// Leaves migrated scopes out of the old inline memory. Returns whether any
/// scope is left to read from the old files.
pub(crate) fn skip_migrated_scopes(policy: &mut RetrievalPolicy, place: &MemoryPlace) -> bool {
    policy.include_user &= !place.memory_migrated(MemoryScope::User);
    policy.include_project &= !place.memory_migrated(MemoryScope::Project);
    policy.include_user || policy.include_project
}

/// Most store entries rendered inline for a non-native turn, as the old
/// inline block allowed.
pub(crate) const INLINE_RECORDS: usize = 24;
/// Byte budget shared by the old block and the inline store entries.
pub(crate) const INLINE_BYTES: usize = 16 * 1024;
/// The top entries that also get their body inline.
const INLINE_BODIES: usize = 3;

/// Store entries rendered inline, and their ids for the audit.
#[derive(Debug, Default, Eq, PartialEq)]
pub(crate) struct InlineMemory {
    pub(crate) text: String,
    pub(crate) ids: Vec<String>,
}

/// Ranks active entries for a request, like #670's turn index: pinned
/// first, then word overlap with the summary and tags (tags count double),
/// then type (rule, preference, decision and thread, the rest), then newest.
///
/// This is a stand-in until #670 lands; at merge, swap it for the index's
/// ranking so both paths order memory the same way.
pub(crate) fn rank_entries(mut entries: Vec<Entry>, request: &str) -> Vec<Entry> {
    let words = request
        .split(|character: char| !character.is_alphanumeric())
        .filter(|word| word.len() > 2)
        .map(str::to_lowercase)
        .collect::<BTreeSet<_>>();
    let overlap = |entry: &Entry| {
        let summary = entry.summary.to_lowercase();
        let in_summary = words.iter().filter(|word| summary.contains(*word)).count();
        let in_tags = words
            .iter()
            .filter(|word| entry.tags.iter().any(|tag| tag.eq_ignore_ascii_case(word)))
            .count();
        in_summary + 2 * in_tags
    };
    let type_rank = |kind: EntryType| match kind {
        EntryType::Rule => 0,
        EntryType::Preference => 1,
        EntryType::Decision | EntryType::Thread => 2,
        _ => 3,
    };
    entries.sort_by(|left, right| {
        right
            .pinned
            .cmp(&left.pinned)
            .then_with(|| overlap(right).cmp(&overlap(left)))
            .then_with(|| type_rank(left.entry_type).cmp(&type_rank(right.entry_type)))
            .then_with(|| right.updated.cmp(&left.updated))
            .then_with(|| left.id.cmp(&right.id))
    });
    entries
}

/// Renders the store's active entries (global and/or this project) inline,
/// for harnesses that cannot call `recall_memory`. Entries whose id is in
/// `skip` (already in the old block) are left out. Stays within `budget`
/// bytes and [`INLINE_RECORDS`] entries; the top [`INLINE_BODIES`] also get
/// their body, quoted so it cannot pose as another entry.
pub(crate) fn inline_store_memory(
    place: &MemoryPlace,
    request: &str,
    (global, project): (bool, bool),
    skip: &[String],
    budget: usize,
) -> Option<InlineMemory> {
    let mut scopes = Vec::new();
    if global {
        scopes.push(EntryScope::Global);
    }
    if project {
        scopes.push(EntryScope::Project(place.project.clone()));
    }
    let mut entries = Vec::new();
    for scope in scopes {
        let listing = place.store.list(&scope).ok()?;
        entries.extend(
            listing
                .entries
                .into_iter()
                .filter(|entry| entry.status == EntryStatus::Active && !skip.contains(&entry.id)),
        );
    }
    let ranked = rank_entries(entries, request);
    let mut memory = InlineMemory::default();
    let header = "## Memory store";
    let mut used = header.len() + 1;
    for (index, entry) in ranked.iter().enumerate() {
        let block = inline_block(entry, index < INLINE_BODIES);
        if memory.ids.len() == INLINE_RECORDS || used + block.len() > budget {
            let more = format!("- [{} more memory entries omitted]\n", ranked.len() - index);
            if used + more.len() <= budget {
                memory.text.push_str(&more);
            }
            break;
        }
        used += block.len();
        memory.text.push_str(&block);
        memory.ids.push(entry.id.clone());
    }
    if memory.ids.is_empty() {
        return None;
    }
    memory.text.insert_str(0, &format!("{header}\n"));
    Some(memory)
}

/// One entry: `- [memory:<id>; type:<type>; scope:<area>] <summary>`, and
/// with `body`, its body lines quoted with `> `.
fn inline_block(entry: &Entry, body: bool) -> String {
    let clean = |text: &str| {
        text.chars()
            .map(|character| {
                if character.is_control() {
                    ' '
                } else {
                    character
                }
            })
            .collect::<String>()
    };
    let scope = match entry.scope {
        EntryScope::Global => "global",
        EntryScope::Project(_) => "project",
    };
    let mut block = format!(
        "- [memory:{}; type:{}; scope:{scope}] {}\n",
        entry.id,
        entry.entry_type.as_str(),
        clean(&entry.summary)
    );
    if body {
        for line in entry.body.lines() {
            block.push_str("  > ");
            block.push_str(&clean(line));
            block.push('\n');
        }
    }
    block
}

/// Runs the migration for `place` and returns the notice to show, if any.
/// It never fails: an error becomes the notice, and the old files keep
/// working.
pub(crate) fn migrate_once(place: &MemoryPlace) -> Option<String> {
    match place
        .store
        .migrate_memory_set(&place.legacy, &place.project)
    {
        Ok(report) => migration_notice(&report),
        Err(error) => Some(format!(
            "Memory migration skipped · Crumb keeps using the old memory files ({error})"
        )),
    }
}

/// The one-line notice for a migration run. Counts only.
pub(crate) fn migration_notice(report: &MigrationReport) -> Option<String> {
    let mut parts = Vec::new();
    if report.imported > 0 {
        parts.push(format!(
            "Moved {} to Crumb's new memory store (old file kept)",
            memories(report.imported)
        ));
    }
    if report.refused > 0 {
        parts.push(format!(
            "{} not moved: they looked like secrets or were invalid",
            memories(report.refused)
        ));
    }
    if report.sources_failed > 0 {
        parts.push(
            "some old memory could not be moved, so Crumb keeps reading the old file and retries next start"
                .to_owned(),
        );
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
}

fn memories(count: usize) -> String {
    if count == 1 {
        "1 memory".to_owned()
    } else {
        format!("{count} memories")
    }
}

/// Runs the migration at most once per process for each workspace's old
/// project file, and keeps its notice until a caller shows it.
pub(crate) struct LazyMigration {
    attempted: Mutex<BTreeSet<PathBuf>>,
    notices: Mutex<Vec<String>>,
}

static LAZY: LazyMigration = LazyMigration::new();

impl LazyMigration {
    pub(crate) const fn new() -> Self {
        Self {
            attempted: Mutex::new(BTreeSet::new()),
            notices: Mutex::new(Vec::new()),
        }
    }

    /// Migrates `place` unless this process already tried; returns the
    /// notice of this run.
    pub(crate) fn ensure(&self, place: &MemoryPlace) -> Option<String> {
        let key = place.legacy.project.path().to_path_buf();
        let first = self
            .attempted
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(key);
        if first { migrate_once(place) } else { None }
    }

    /// Like [`Self::ensure`], but keeps the notice for [`Self::take_notice`].
    pub(crate) fn ensure_quietly(&self, place: &MemoryPlace) {
        if let Some(notice) = self.ensure(place) {
            self.notices
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(notice);
        }
    }

    /// The kept notices, once.
    pub(crate) fn take_notice(&self) -> Option<String> {
        let notices =
            std::mem::take(&mut *self.notices.lock().unwrap_or_else(PoisonError::into_inner));
        (!notices.is_empty()).then(|| notices.join(" · "))
    }
}

/// Called on the first memory read of a turn. The notice is shown after
/// the turn, with the memory-proposal line.
pub(crate) fn migrate_for_turn(place: &MemoryPlace) {
    LAZY.ensure_quietly(place);
}

/// Called before a `/memory` command; returns the notice to print first.
pub(crate) fn migrate_for_command(place: &MemoryPlace) -> Option<String> {
    LAZY.ensure(place)
}

/// The migration notice kept by a turn, once.
pub(crate) fn take_turn_notice() -> Option<String> {
    LAZY.take_notice()
}

/// Parses `crumb memory …`. Returns `Some(dry_run)` for `migrate`.
pub(crate) fn parse_cli(arguments: &[OsString]) -> Result<Option<bool>> {
    let Some((group, rest)) = arguments.split_first() else {
        return Ok(None);
    };
    if group != "memory" {
        return Ok(None);
    }
    let rest = rest
        .iter()
        .map(OsString::as_os_str)
        .map(std::ffi::OsStr::to_str)
        .collect::<Vec<_>>();
    match rest.as_slice() {
        [Some("migrate")] => Ok(Some(false)),
        [Some("migrate"), Some("--dry-run")] => Ok(Some(true)),
        // Other `crumb memory` actions (`export`) are parsed elsewhere.
        [] | [Some("migrate"), ..] => bail!(USAGE),
        _ => Ok(None),
    }
}

/// Runs `crumb memory migrate` in the current folder when `arguments` ask
/// for it.
pub(crate) fn run_cli(arguments: &[OsString]) -> Result<bool> {
    let Some(dry_run) = parse_cli(arguments)? else {
        return Ok(false);
    };
    let place = MemoryPlace::discover(&std::env::current_dir()?)?;
    migrate_command(&place, dry_run, &mut std::io::stdout().lock())?;
    Ok(true)
}

/// Runs (or with `dry_run`, plans) the migration and prints counts per old
/// file. Entry text is never printed.
pub(crate) fn migrate_command(
    place: &MemoryPlace,
    dry_run: bool,
    writer: &mut dyn Write,
) -> Result<()> {
    writeln!(
        writer,
        "◆ Memory migration{} · {}",
        if dry_run {
            " (dry run, nothing is written)"
        } else {
            ""
        },
        place.store.root().display()
    )?;
    for source in place.sources() {
        let report = if dry_run {
            place
                .store
                .plan_legacy_migration(std::slice::from_ref(&source))
        } else {
            place.store.migrate_legacy(std::slice::from_ref(&source))?
        };
        writeln!(
            writer,
            "  {:<8} {}",
            scope_name(source.legacy_scope),
            source_line(&report, dry_run)
        )?;
        writeln!(writer, "           {}", source.path.display())?;
    }
    writeln!(
        writer,
        "  Old MEMORY.md files are kept and never changed. Refused entries looked like secrets or were invalid; their text is not shown."
    )?;
    Ok(())
}

fn source_line(report: &MigrationReport, dry_run: bool) -> String {
    if report.sources_already_done > 0 {
        return "already moved".to_owned();
    }
    if report.sources_missing > 0 {
        return "no old file".to_owned();
    }
    if report.sources_failed > 0 && report.imported == 0 && report.write_failures == 0 {
        return "the old file could not be read; it is still used as before".to_owned();
    }
    let mut line = format!(
        "{} {} · {} refused · {} already in the store",
        if dry_run { "would move" } else { "moved" },
        report.imported,
        report.refused,
        report.already_present
    );
    if report.write_failures > 0 {
        // Writing into a `String` cannot fail.
        let _ = write!(
            line,
            " · {} could not be written, retried next time",
            report.write_failures
        );
    }
    line
}

const fn scope_name(scope: MemoryScope) -> &'static str {
    match scope {
        MemoryScope::User => "user",
        MemoryScope::Project => "project",
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::fs;

    use crumb_memory::MemoryStore;
    use tempfile::{TempDir, tempdir};

    use super::*;

    /// A place built from temporary folders only: a fake home and a fake
    /// workspace. Never the real `~/.crumb`.
    pub(crate) fn temp_place() -> (TempDir, MemoryPlace) {
        let directory = tempdir().expect("tempdir");
        let home = directory.path().join("home");
        let workspace = directory.path().join("workspace");
        fs::create_dir_all(workspace.join(".git")).expect("workspace");
        let place = MemoryPlace {
            store: EntryStore::new(home.join(".crumb/memory")),
            legacy: MemorySet {
                user: MemoryStore::new(home.join(".crumb/memory/MEMORY.md"), MemoryScope::User),
                project: MemoryStore::new(workspace.join(".crumb/MEMORY.md"), MemoryScope::Project),
            },
            project: ProjectId::from_remote_url("https://github.com/elixpo/crumb.elixpo")
                .expect("project id"),
            in_project: true,
        };
        (directory, place)
    }

    fn secret_note() -> String {
        format!("Old note {}", ["aB3dE5fG7h", "J9kL1mN3pQ5rS7tU"].concat())
    }

    #[test]
    fn migration_runs_once_per_scope_and_keeps_old_files() {
        let (_directory, place) = temp_place();
        place
            .legacy
            .user
            .remember_approved("Prefers short answers")
            .expect("user");
        place
            .legacy
            .project
            .remember_approved("Releases are cut on Fridays")
            .expect("project");
        let user_before = fs::read(place.legacy.user.path()).expect("user bytes");
        let project_before = fs::read(place.legacy.project.path()).expect("project bytes");
        assert!(!place.memory_migrated(MemoryScope::User));

        let lazy = LazyMigration::new();
        let notice = lazy.ensure(&place).expect("notice");
        assert_eq!(
            notice,
            "Moved 2 memories to Crumb's new memory store (old file kept)"
        );
        assert!(place.memory_migrated(MemoryScope::User));
        assert!(place.memory_migrated(MemoryScope::Project));
        assert_eq!(lazy.ensure(&place), None, "once per process");
        // A new process finds the marker and imports nothing.
        assert_eq!(LazyMigration::new().ensure(&place), None);
        assert_eq!(
            place
                .store
                .list(&EntryScope::Global)
                .expect("global")
                .entries
                .len(),
            1
        );
        assert_eq!(
            fs::read(place.legacy.user.path()).expect("user"),
            user_before
        );
        assert_eq!(
            fs::read(place.legacy.project.path()).expect("project"),
            project_before
        );
    }

    #[test]
    fn refused_records_are_counted_and_never_printed() {
        let (_directory, place) = temp_place();
        let secret = secret_note();
        place
            .legacy
            .project
            .remember_approved(&secret)
            .expect("old store accepts it");
        place
            .legacy
            .project
            .remember_approved("CI runs on every push")
            .expect("project");

        let mut output = Vec::new();
        migrate_command(&place, true, &mut output).expect("dry run");
        let dry = String::from_utf8(output).expect("utf-8");
        assert!(dry.contains("would move 1 · 1 refused"));
        assert!(!place.memory_migrated(MemoryScope::Project));

        let notice = migrate_once(&place).expect("notice");
        assert!(notice.contains("Moved 1 memory"));
        assert!(notice.contains("1 memory not moved"));
        for text in [&dry, &notice] {
            assert!(!text.contains("aB3dE5fG7h"));
            assert!(!text.contains(&secret));
        }
        let log = fs::read_to_string(place.store.root().join("migrations.json")).expect("log");
        assert!(!log.contains("aB3dE5fG7h"));
    }

    #[test]
    fn a_failed_migration_keeps_the_old_inline_memory_and_says_so() {
        let (_directory, place) = temp_place();
        place
            .legacy
            .project
            .remember_approved("The docs live in docs/")
            .expect("project");
        // Block the store root, so neither entries nor the marker can be
        // written.
        fs::create_dir_all(place.store.root().parent().expect("parent")).expect("home");
        fs::write(place.store.root(), b"not a directory").expect("blocker");

        let notice = migrate_once(&place).expect("notice");
        assert!(notice.contains("Crumb keeps reading the old file"));
        assert!(!place.memory_migrated(MemoryScope::Project));
        let mut policy = RetrievalPolicy::default();
        assert!(skip_migrated_scopes(&mut policy, &place));
        assert!(policy.include_project);
        let retrieval = place
            .legacy
            .retrieve_for_request_with_policy("docs", &[], policy)
            .expect("old memory still reads");
        assert_eq!(retrieval.selected.len(), 1);
    }

    #[test]
    fn a_fully_migrated_place_attaches_no_old_block() {
        let (_directory, place) = temp_place();
        place
            .legacy
            .user
            .remember_approved("Prefers tabs")
            .expect("user");
        place
            .legacy
            .project
            .remember_approved("Uses cargo workspaces")
            .expect("project");
        migrate_once(&place);
        let mut policy = RetrievalPolicy::default();
        assert!(!skip_migrated_scopes(&mut policy, &place));
        assert!(!policy.include_user && !policy.include_project);
    }

    #[test]
    fn the_lazy_path_does_nothing_until_memory_is_first_read() {
        let (_directory, place) = temp_place();
        place
            .legacy
            .project
            .remember_approved("Uses cargo workspaces")
            .expect("project");
        // Startup builds nothing and touches no memory files.
        let lazy = LazyMigration::new();
        assert!(!place.store.root().exists());
        assert_eq!(lazy.take_notice(), None);

        lazy.ensure_quietly(&place);
        assert!(place.store.root().join("migrations.json").is_file());
        let notice = lazy.take_notice().expect("kept notice");
        assert!(notice.starts_with("Moved 1 memory"));
        assert_eq!(lazy.take_notice(), None, "shown once");
    }

    #[test]
    fn inline_store_memory_ranks_and_stays_within_budget() {
        use crumb_memory::store::{EntryDraft, Provenance, Surface};
        let (_directory, place) = temp_place();
        for (kind, summary) in [
            (EntryType::Fact, "The docs site deploys from main"),
            (EntryType::Rule, "Run cargo fmt before committing"),
            (EntryType::Fact, "Releases are cut on Fridays"),
        ] {
            place
                .store
                .create(EntryDraft::new(
                    kind,
                    EntryScope::Global,
                    summary,
                    "",
                    Provenance::user(Surface::Terminal),
                ))
                .expect("entry");
        }
        let all = inline_store_memory(&place, "when are releases cut", (true, true), &[], 4096)
            .expect("inline");
        assert_eq!(all.ids.len(), 3);
        let lines = all.text.lines().collect::<Vec<_>>();
        assert_eq!(lines[0], "## Memory store");
        assert!(
            lines[1].ends_with("Releases are cut on Fridays"),
            "overlap first"
        );
        assert!(
            lines[2].ends_with("Run cargo fmt before committing"),
            "then rules"
        );

        let small = inline_store_memory(&place, "releases", (true, true), &[], 120)
            .expect("one entry fits");
        assert_eq!(small.ids.len(), 1);
        assert!(small.text.len() <= 120);
        assert!(inline_store_memory(&place, "releases", (false, true), &[], 4096).is_none());
    }

    #[test]
    fn cli_parses_migrate_and_dry_run_only() {
        let words = |text: &str| {
            text.split_whitespace()
                .map(OsString::from)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            parse_cli(&words("memory migrate")).expect("parse"),
            Some(false)
        );
        assert_eq!(
            parse_cli(&words("memory migrate --dry-run")).expect("parse"),
            Some(true)
        );
        assert_eq!(parse_cli(&words("mcp list")).expect("other"), None);
        assert!(parse_cli(&words("memory")).is_err());
        assert!(parse_cli(&words("memory migrate --force")).is_err());
    }
}
