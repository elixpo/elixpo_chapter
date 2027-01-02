use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};

use crumb_memory::store::{
    EntryDraft, EntryScope, EntryStatus, EntryStore, EntryType, ImportFormat, ProjectId,
    Provenance, Surface,
};
use tempfile::{TempDir, tempdir};

use super::{
    ImportFrom, ImportOptions, ImportPlaces, SourceFile, claude_project_dir_name, discover_sources,
    import_command, parse_cli,
};

const TOKEN: &str = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

struct Fixture {
    _directory: TempDir,
    store: EntryStore,
    project: ProjectId,
    places: ImportPlaces,
}

/// A temporary home (store and Claude Code folder) and checkout. Nothing
/// here touches the real `~/.crumb` or `~/.claude`.
fn fixture() -> Fixture {
    let directory = tempdir().expect("tempdir");
    let home = directory.path().join("home");
    let checkout = directory.path().join("checkout");
    fs::create_dir_all(checkout.join(".git")).expect("checkout");
    let write = |relative: &str, text: &str| {
        let path = checkout.join(relative);
        fs::create_dir_all(path.parent().expect("parent")).expect("folders");
        fs::write(path, text).expect("write");
    };
    write(
        "CLAUDE.md",
        &format!(
            "# Guide\n\n## Development\n\n- Always run cargo fmt before committing\n- Deploy with {TOKEN}\n- The CI uses clippy pedantic\n"
        ),
    );
    write(".claude/CLAUDE.md", "- Prefer small pull requests\n");
    write(
        "AGENTS.md",
        "## Rules\n\n- always run cargo fmt before committing\n- Network activity never blocks startup\n",
    );
    write(
        ".cursor/rules/rust.mdc",
        "---\ndescription: Rust\nalwaysApply: true\n---\n- Prefer iterators over index loops\n",
    );
    write(
        ".cursor/rules/nested/docs.mdc",
        "- Docs use plain English\n",
    );
    write(".cursor/rules/ignored.txt", "- Not a rule file\n");
    write(".cursorrules", "- Keep functions under 100 lines\n");
    write(".devin/rules/style.md", "- Use tabs in Makefiles\n");
    let memory = home.join(".claude/projects/-checkout/memory");
    fs::create_dir_all(&memory).expect("memory");
    fs::write(memory.join("MEMORY.md"), "- [Testing](testing.md)\n").expect("index");
    fs::write(
        memory.join("testing.md"),
        "---\nname: testing\ndescription: Integration tests hit a real database\ntype: feedback\n---\nMocks hid a broken migration.\n",
    )
    .expect("topic");
    Fixture {
        store: EntryStore::new(home.join(".crumb/memory")),
        project: ProjectId::from_remote_url("https://github.com/elixpo/crumb.elixpo")
            .expect("project"),
        places: ImportPlaces {
            checkout,
            claude_memory: Some(memory),
        },
        _directory: directory,
    }
}

fn labels(sources: &[SourceFile]) -> Vec<&str> {
    sources.iter().map(|source| source.label.as_str()).collect()
}

/// Every source file's bytes, to check that import never changes them.
fn snapshot(sources: &[SourceFile]) -> Vec<(PathBuf, Vec<u8>)> {
    sources
        .iter()
        .map(|source| (source.path.clone(), fs::read(&source.path).expect("read")))
        .collect()
}

fn run(fixture: &Fixture, sources: &[SourceFile], dry_run: bool) -> String {
    let mut out = Vec::new();
    import_command(&fixture.store, &fixture.project, sources, dry_run, &mut out).expect("import");
    String::from_utf8(out).expect("utf-8")
}

#[test]
fn cli_parses_sources_and_dry_run() {
    let words = |text: &str| {
        text.split_whitespace()
            .map(OsString::from)
            .collect::<Vec<_>>()
    };
    let parse = |text: &str| parse_cli(&words(text));
    assert_eq!(
        parse("memory import").expect("parse"),
        Some(ImportOptions {
            from: ImportFrom::All,
            dry_run: false,
        })
    );
    assert_eq!(
        parse("memory import --from cursor --dry-run").expect("parse"),
        Some(ImportOptions {
            from: ImportFrom::Cursor,
            dry_run: true,
        })
    );
    assert_eq!(
        parse("memory import --from=claude")
            .expect("parse")
            .map(|options| options.from),
        Some(ImportFrom::Claude)
    );
    assert_eq!(parse("memory migrate").expect("other"), None);
    assert_eq!(parse("mcp list").expect("other"), None);
    assert!(parse("memory import --from vim").is_err());
    assert!(parse("memory import --from").is_err());
    assert!(parse("memory import --force").is_err());
}

#[test]
fn sources_are_found_per_tool_in_a_fixed_order() {
    let fixture = fixture();
    let all = discover_sources(&fixture.places, ImportFrom::All);
    let memory_label = all.last().expect("auto memory").label.clone();
    assert_eq!(
        labels(&all)[..all.len() - 1],
        [
            "CLAUDE.md",
            ".claude/CLAUDE.md",
            "AGENTS.md",
            ".cursor/rules/nested/docs.mdc",
            ".cursor/rules/rust.mdc",
            ".cursorrules",
            ".devin/rules/style.md",
        ]
    );
    assert!(
        memory_label
            .replace('\\', "/")
            .ends_with("memory/testing.md"),
        "{memory_label}"
    );
    assert_eq!(
        all.last().expect("memory").format,
        ImportFormat::ClaudeMemory
    );
    assert!(
        !labels(&all)
            .iter()
            .any(|label| label.ends_with("MEMORY.md")),
        "the auto memory index only repeats the topic files"
    );

    let cursor = discover_sources(&fixture.places, ImportFrom::Cursor);
    assert_eq!(
        labels(&cursor),
        [
            ".cursor/rules/nested/docs.mdc",
            ".cursor/rules/rust.mdc",
            ".cursorrules"
        ]
    );
    assert!(
        cursor
            .iter()
            .all(|source| source.format == ImportFormat::Rules)
    );
    assert_eq!(
        labels(&discover_sources(&fixture.places, ImportFrom::Agents)),
        ["AGENTS.md"]
    );
}

#[test]
fn everything_lands_as_proposals_with_secrets_refused_and_duplicates_skipped() {
    let fixture = fixture();
    let scope = EntryScope::Project(fixture.project.clone());
    // An entry already in memory is not proposed again.
    fixture
        .store
        .create(EntryDraft::new(
            EntryType::Rule,
            scope.clone(),
            "Prefer small  pull requests",
            "",
            Provenance::user(Surface::Terminal),
        ))
        .expect("existing entry");
    let sources = discover_sources(&fixture.places, ImportFrom::All);
    let before = snapshot(&sources);

    let output = run(&fixture, &sources, false);
    assert!(!output.contains(TOKEN), "refused text is never printed");
    assert!(output.contains("1 refused"), "{output}");
    assert!(output.contains("/memory review"), "{output}");

    let active = fixture.store.list(&scope).expect("list").entries;
    assert_eq!(active.len(), 1, "only the entry that was already there");
    let proposals = fixture.store.proposals(&scope).expect("proposals").entries;
    let summaries = proposals
        .iter()
        .map(|proposal| proposal.summary.as_str())
        .collect::<Vec<_>>();
    // CLAUDE.md: 2 of 3 (one secret); .claude/CLAUDE.md: 0 (already in
    // memory); AGENTS.md: 1 of 2 (one repeats CLAUDE.md); four rule files;
    // one auto memory topic.
    assert_eq!(proposals.len(), 8, "{summaries:?}");
    assert!(!summaries.iter().any(|summary| summary.contains("Deploy")));
    assert!(proposals.iter().all(|proposal| {
        proposal.status == EntryStatus::Proposed
            && proposal.provenance.surface == Surface::Import
            && proposal.provenance.approved_by.is_none()
            && proposal.provenance.source.is_some()
    }));
    let feedback = proposals
        .iter()
        .find(|proposal| proposal.summary == "Integration tests hit a real database")
        .expect("auto memory topic");
    assert_eq!(feedback.entry_type, EntryType::Rule);
    let cursor = proposals
        .iter()
        .find(|proposal| proposal.summary == "Prefer iterators over index loops")
        .expect("cursor rule");
    assert_eq!(
        cursor.provenance.source.as_deref(),
        Some(".cursor/rules/rust.mdc")
    );

    // Running it again proposes nothing new.
    let again = run(&fixture, &sources, false);
    assert!(again.contains("Nothing new to propose"), "{again}");
    assert_eq!(
        fixture
            .store
            .proposals(&scope)
            .expect("proposals")
            .entries
            .len(),
        8
    );
    assert_eq!(snapshot(&sources), before, "source files are never changed");
}

#[test]
fn dry_run_shows_counts_and_summaries_and_writes_nothing() {
    let fixture = fixture();
    let sources = discover_sources(&fixture.places, ImportFrom::Agents);
    let output = run(&fixture, &sources, true);
    assert!(output.contains("dry run"), "{output}");
    assert!(output.contains("2 found · 2 would be proposed"), "{output}");
    assert!(
        output.contains("rule · always run cargo fmt before committing"),
        "{output}"
    );
    let scope = EntryScope::Project(fixture.project.clone());
    assert_eq!(
        fixture
            .store
            .proposals(&scope)
            .expect("proposals")
            .entries
            .len(),
        0
    );
}

#[test]
fn nothing_found_is_reported_plainly() {
    let fixture = fixture();
    let output = run(&fixture, &[], false);
    assert!(output.contains("No CLAUDE.md"), "{output}");
}

#[test]
fn claude_project_folders_follow_the_documented_naming() {
    let name =
        claude_project_dir_name(Path::new("/no/such/home/me/my_repo.rs")).expect("short path");
    assert_eq!(name, "-no-such-home-me-my-repo-rs");
    let long = format!("/{}", "a".repeat(240));
    assert_eq!(claude_project_dir_name(Path::new(&long)), None);
}
