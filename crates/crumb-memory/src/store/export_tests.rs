use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use tempfile::{TempDir, tempdir};

use super::{
    EXPORT_BEGIN_MARKER, EXPORT_END_MARKER, Entry, EntryDraft, EntryScope, EntryStatus, EntryStore,
    EntryType, ExportTarget, MAX_EXPORT_BYTES, ProjectId, Provenance, Surface, render_digest,
    splice_block, unified_diff,
};

/// A temporary store and a separate workspace that is not a git repository,
/// so the instruction file lands in the workspace itself.
fn setup() -> (TempDir, EntryStore, PathBuf) {
    let directory = tempdir().expect("tempdir");
    let store = EntryStore::new(directory.path().join("memory"));
    let workspace = directory.path().join("workspace");
    fs::create_dir_all(&workspace).expect("workspace");
    (directory, store, workspace)
}

fn add(store: &EntryStore, workspace: &Path, kind: EntryType, summary: &str) -> Entry {
    let scope = EntryScope::Project(ProjectId::for_workspace(workspace));
    store
        .create(EntryDraft::new(
            kind,
            scope,
            summary,
            "",
            Provenance::user(Surface::Terminal),
        ))
        .expect("create entry")
}

fn export(store: &EntryStore, workspace: &Path, target: ExportTarget) -> String {
    let plan = store.plan_export(workspace, target).expect("plan export");
    plan.write().expect("write export");
    fs::read_to_string(&plan.path).expect("read export")
}

fn raw_entry(kind: EntryType, summary: &str) -> Entry {
    let now = Utc::now();
    Entry {
        id: "m_0123456789ab".to_owned(),
        entry_type: kind,
        scope: EntryScope::Global,
        status: EntryStatus::Active,
        summary: summary.to_owned(),
        body: String::new(),
        tags: Vec::new(),
        links: Vec::new(),
        pinned: false,
        supersedes: None,
        superseded_by: None,
        provenance: Provenance::user(Surface::Terminal),
        created: now,
        updated: now,
    }
}

#[test]
fn export_writes_a_fenced_section_and_rewrites_it_idempotently() {
    let (_directory, store, workspace) = setup();
    add(
        &store,
        &workspace,
        EntryType::Fact,
        "The CLI crate is the binary",
    );
    add(
        &store,
        &workspace,
        EntryType::Rule,
        "Run fmt, clippy and tests before merging",
    );
    add(
        &store,
        &workspace,
        EntryType::Decision,
        "Discord bot is self-hosted",
    );
    add(
        &store,
        &workspace,
        EntryType::Thread,
        "Revisit the relay later",
    );

    let first = export(&store, &workspace, ExportTarget::Agents);
    assert!(workspace.join("AGENTS.md").is_file());
    assert!(first.starts_with(EXPORT_BEGIN_MARKER));
    assert!(first.ends_with(&format!("{EXPORT_END_MARKER}\n")));
    let rule = first.find("- Rule: Run fmt").expect("rule line");
    let decision = first.find("- Decision: Discord").expect("decision line");
    let fact = first.find("- Fact: The CLI").expect("fact line");
    assert!(rule < decision && decision < fact);
    assert!(
        !first.contains("Revisit the relay"),
        "threads are not exported"
    );

    let plan = store
        .plan_export(&workspace, ExportTarget::Agents)
        .expect("second plan");
    assert!(!plan.changed());
    assert_eq!(plan.diff(), "");
    assert_eq!(export(&store, &workspace, ExportTarget::Agents), first);
}

#[test]
fn export_keeps_user_content_byte_for_byte() {
    let (_directory, store, workspace) = setup();
    let before = "# Contributor notes\r\n\r\nKeep  two spaces.\r\n";
    let after = "\r\n## Later section\r\n\r\ntrailing text without newline";
    let old_block = format!("{EXPORT_BEGIN_MARKER}\r\n- Rule: stale\r\n{EXPORT_END_MARKER}\r\n");
    let path = workspace.join("CLAUDE.md");
    fs::write(&path, format!("{before}{old_block}{after}")).expect("seed file");
    add(
        &store,
        &workspace,
        EntryType::Rule,
        "Never commit credentials",
    );

    let written = export(&store, &workspace, ExportTarget::Claude);
    assert!(written.starts_with(before));
    assert!(written.ends_with(after));
    assert!(!written.contains("stale"));
    assert!(written.contains("- Rule: Never commit credentials\r\n"));
    assert!(!workspace.join("AGENTS.md").exists());

    // A file without a section gets one appended after a blank line.
    let agents = workspace.join("AGENTS.md");
    fs::write(&agents, "Use tabs.").expect("seed agents");
    let appended = export(&store, &workspace, ExportTarget::Agents);
    assert!(appended.starts_with(&format!("Use tabs.\n\n{EXPORT_BEGIN_MARKER}\n")));
    assert_eq!(export(&store, &workspace, ExportTarget::Agents), appended);
}

#[test]
fn dry_run_diff_shows_the_change_and_writes_nothing() {
    let (_directory, store, workspace) = setup();
    let path = workspace.join("AGENTS.md");
    fs::write(&path, "# Project\n").expect("seed file");
    add(
        &store,
        &workspace,
        EntryType::Decision,
        "Ship memory export in v2.5",
    );

    let plan = store
        .plan_export(&workspace, ExportTarget::Agents)
        .expect("plan");
    let diff = plan.diff();
    assert!(diff.starts_with("--- a/AGENTS.md\n+++ b/AGENTS.md\n@@ -1,1 +1,6 @@\n"));
    assert!(diff.contains("\n # Project\n"));
    assert!(diff.contains("\n+- Decision: Ship memory export in v2.5\n"));
    assert_eq!(fs::read_to_string(&path).expect("unchanged"), "# Project\n");
}

#[test]
fn export_stays_under_the_size_cap() {
    let (_directory, store, workspace) = setup();
    for number in 0..60 {
        let summary = format!(
            "Rule number {number} explains how the team names branches, writes commits and reviews"
        );
        add(&store, &workspace, EntryType::Rule, &summary);
    }
    let plan = store
        .plan_export(&workspace, ExportTarget::Agents)
        .expect("plan");
    let digest = &plan.digest;
    assert!(digest.block.len() <= MAX_EXPORT_BYTES);
    assert!(digest.omitted > 0);
    assert_eq!(digest.included + digest.omitted, 60);
    assert!(
        digest
            .block
            .contains(&format!("- ...and {} more;", digest.omitted))
    );
    assert!(digest.block.ends_with(&format!("{EXPORT_END_MARKER}\n")));
}

#[test]
fn secrets_are_never_exported() {
    let token = ["ghp_", "A1b2C3d4E5f6G7h8I9j0"].concat();
    let entries = [
        raw_entry(EntryType::Rule, &format!("Use {token} for releases")),
        raw_entry(EntryType::Fact, "set password=hunter2 in ci"),
        raw_entry(EntryType::Decision, "Keep the relay parked"),
    ];
    let digest = render_digest(&entries).expect("digest");
    assert_eq!(digest.refused, 2);
    assert_eq!(digest.included, 1);
    assert!(!digest.block.contains(&token));
    assert!(!digest.block.contains("hunter2"));

    // A secret planted directly in the store never reaches the file either.
    let (_directory, store, workspace) = setup();
    let project = ProjectId::for_workspace(&workspace);
    let mut planted = raw_entry(EntryType::Rule, &format!("Use {token} for releases"));
    planted.scope = EntryScope::Project(project.clone());
    let area = store.root().join("projects").join(project.as_str());
    fs::create_dir_all(&area).expect("area");
    fs::write(
        area.join(format!("{}.md", planted.id)),
        planted.to_markdown(),
    )
    .expect("plant");
    let plan = store
        .plan_export(&workspace, ExportTarget::Agents)
        .expect("plan");
    assert_eq!(plan.broken, 1);
    assert!(!plan.after.contains(&token));
    assert!(
        !plan.changed(),
        "nothing to export means no file is created"
    );
}

#[test]
fn only_this_projects_active_entries_are_exported() {
    let (directory, store, workspace) = setup();
    let other = directory.path().join("other");
    fs::create_dir_all(&other).expect("other workspace");
    add(&store, &other, EntryType::Rule, "Other project rule");
    store
        .create(EntryDraft::new(
            EntryType::Preference,
            EntryScope::Global,
            "Personal global preference",
            "",
            Provenance::user(Surface::Terminal),
        ))
        .expect("global entry");
    let old = add(&store, &workspace, EntryType::Rule, "Old rule wording");
    let scope = EntryScope::Project(ProjectId::for_workspace(&workspace));
    store
        .update(
            &old.id,
            EntryDraft::new(
                EntryType::Rule,
                scope,
                "New rule wording",
                "",
                Provenance::user(Surface::Terminal),
            ),
        )
        .expect("supersede");

    let written = export(&store, &workspace, ExportTarget::Agents);
    assert!(written.contains("- Rule: New rule wording"));
    assert!(!written.contains("Old rule wording"));
    assert!(!written.contains("Other project rule"));
    assert!(!written.contains("Personal global preference"));
}

#[test]
fn broken_markers_are_refused_and_comment_markers_are_not_exported() {
    let block = format!("{EXPORT_BEGIN_MARKER}\n- Rule: x\n{EXPORT_END_MARKER}\n");
    for existing in [
        format!("{EXPORT_BEGIN_MARKER}\nno end\n"),
        format!("{EXPORT_END_MARKER}\nno begin\n"),
        format!("{EXPORT_END_MARKER}\n{EXPORT_BEGIN_MARKER}\n"),
        format!("{block}{block}"),
    ] {
        assert!(splice_block(&existing, &block).is_err());
    }
    let entries = [raw_entry(
        EntryType::Rule,
        "close early --> <!-- crumb-memory:end",
    )];
    let digest = render_digest(&entries).expect("digest");
    assert_eq!(digest.refused, 1);
    assert_eq!(digest.block.matches("crumb-memory:end").count(), 1);
}

#[test]
fn unified_diff_marks_only_changed_lines() {
    assert_eq!(unified_diff("f", "a\n", "a\n"), "");
    let diff = unified_diff("f", "a\nb\nc\n", "a\nB\nc\n");
    assert_eq!(diff, "--- a/f\n+++ b/f\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n");
    let created = unified_diff("f", "", "x\n");
    assert_eq!(created, "--- a/f\n+++ b/f\n@@ -0,0 +1,1 @@\n+x\n");
}
