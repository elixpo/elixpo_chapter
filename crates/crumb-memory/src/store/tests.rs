use std::fs;
use std::path::Path;

use chrono::{Duration, Utc};
use tempfile::{TempDir, tempdir};

use super::{
    Entry, EntryDraft, EntryScope, EntryStatus, EntryStore, EntryType, LegacySource,
    MAX_PENDING_PROPOSALS, ProjectId, Provenance, Surface, Writer, normalize_remote_url,
};
use crate::{LEGACY_HEADER, MemoryScope, MemorySet, MemoryStore};

fn store() -> (TempDir, EntryStore) {
    let directory = tempdir().expect("store tempdir");
    let store = EntryStore::new(directory.path().join("memory"));
    (directory, store)
}

fn project() -> ProjectId {
    ProjectId::from_remote_url("https://github.com/elixpo/crumb.elixpo").expect("project id")
}

fn user_draft(summary: &str) -> EntryDraft {
    EntryDraft::new(
        EntryType::Decision,
        EntryScope::Project(project()),
        summary,
        "We moved the bot into the CLI.\n\nRevisit if users ask.",
        Provenance::user(Surface::Terminal),
    )
}

fn agent_draft(summary: &str) -> EntryDraft {
    EntryDraft::new(
        EntryType::Thread,
        EntryScope::Project(project()),
        summary,
        "",
        Provenance::agent(
            Surface::Terminal,
            Some("crumb-4121-1766400000000".to_owned()),
            Some("pollinations/openai".to_owned()),
        ),
    )
}

fn files_in(dir: &Path) -> usize {
    fs::read_dir(dir).map_or(0, Iterator::count)
}

#[test]
fn entries_round_trip_through_markdown_and_disk() {
    let (_directory, store) = store();
    let mut draft = user_draft("Discord bot is self-hosted; hosted relay parked");
    draft.tags = vec!["discord".to_owned(), "conflict:relay".to_owned()];
    draft.links = vec!["m_9ac3d2000000".to_owned()];
    draft.pinned = true;
    let created = store.create(draft).expect("create");

    assert!(created.id.starts_with("m_"));
    assert_eq!(created.status, EntryStatus::Active);
    assert_eq!(created.provenance.approved_by.as_deref(), Some("user"));
    assert_eq!(
        store.read(&created.id).expect("read"),
        Some(created.clone())
    );
    assert_eq!(
        Entry::from_markdown(&created.to_markdown()).expect("parse"),
        created
    );
    let listing = store.list(&created.scope).expect("list");
    assert_eq!(listing.entries, std::slice::from_ref(&created));
    assert_eq!(listing.broken, Vec::<String>::new());
    assert_eq!(
        store
            .read_visible(None, &created.id)
            .expect("isolated read"),
        None
    );
    assert!(
        store
            .read_visible(Some(&project()), &created.id)
            .expect("visible read")
            .is_some()
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let path = store
            .root()
            .join("projects")
            .join(project().as_str())
            .join(format!("{}.md", created.id));
        let mode = fs::metadata(path)
            .expect("entry metadata")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
        let root_mode = fs::metadata(store.root())
            .expect("root")
            .permissions()
            .mode();
        assert_eq!(root_mode & 0o777, 0o700);
    }
}

#[test]
fn hand_written_entry_with_design_front_matter_parses() {
    let id = project();
    let text = format!(
        "---\nid: m_7b01e4000000\ntype: decision\nscope: project:{}\nsummary: Discord bot is self-hosted\nstatus: active\nlinks: [\"m_9ac3d2000000\"]\ntags: [\"discord\"]\ncreated: 2026-12-20T10:42:00Z\nupdated: 2026-12-20T10:42:00Z\nprovenance:\n  writer: agent\n  surface: terminal\n  session: crumb-4121-1766400000000\n  model: pollinations/openai\n  approved_by: user\n---\nWe moved the bot into the CLI.\n",
        id.as_str()
    );
    let entry = Entry::from_markdown(&text).expect("parse");
    assert_eq!(entry.entry_type, EntryType::Decision);
    assert_eq!(entry.summary, "Discord bot is self-hosted");
    assert_eq!(entry.provenance.writer, Writer::Agent);
    assert_eq!(entry.body, "We moved the bot into the CLI.");
    assert!(Entry::from_markdown(&text.replace("  writer: agent\n", "")).is_err());
}

#[test]
fn update_supersedes_and_keeps_history() {
    let (_directory, store) = store();
    let old = store.create(user_draft("Relay is hosted")).expect("create");
    let new = store
        .update(&old.id, user_draft("Relay is self-hosted"))
        .expect("update");

    assert_eq!(new.supersedes.as_deref(), Some(old.id.as_str()));
    let old_now = store.read(&old.id).expect("read old").expect("old kept");
    assert_eq!(old_now.status, EntryStatus::Superseded);
    assert_eq!(old_now.superseded_by.as_deref(), Some(new.id.as_str()));
    assert_eq!(old_now.summary, "Relay is hosted");
    assert!(store.update(&old.id, user_draft("Again")).is_err());
    assert_eq!(store.list(&old.scope).expect("list").entries.len(), 2);
}

#[test]
fn forget_moves_to_trash_and_purge_deletes_after_retention() {
    let (_directory, store) = store();
    let entry = store
        .create(user_draft("Temporary decision"))
        .expect("create");
    store.forget(&entry.id).expect("forget");

    assert_eq!(store.read(&entry.id).expect("read"), None);
    let trash = store.root().join("trash");
    assert_eq!(files_in(&trash), 1);
    assert_eq!(store.purge_expired().expect("purge expired"), 0);
    assert_eq!(files_in(&trash), 1);
    assert_eq!(
        store
            .purge_trash(Utc::now() + Duration::days(8))
            .expect("purge"),
        1
    );
    assert_eq!(files_in(&trash), 0);
    assert!(store.forget(&entry.id).is_err());
}

#[test]
fn secrets_are_refused_not_masked() {
    let (_directory, store) = store();
    let github_token = ["ghp_", "A1b2C3d4E5f6G7h8I9j0"].concat();
    let mut with_token = user_draft("Deploy notes");
    with_token.body = format!("Use {github_token} for the release");
    assert!(store.create(with_token).is_err());
    assert!(
        store
            .create(user_draft("set password=hunter2 in ci"))
            .is_err()
    );
    let random = ["aB3dE5fG7h", "J9kL1mN3pQ5rS7tU"].concat();
    assert!(
        store
            .create(user_draft(&format!("cache key {random}")))
            .is_err()
    );
    let mut tagged = user_draft("Fine summary");
    tagged.tags = vec![["xoxb-", "123456789012345678"].concat()];
    assert!(store.create(tagged).is_err());
    let mut proposal = agent_draft("Thread to revisit");
    proposal.body = format!("token {github_token}");
    assert!(store.propose(proposal).is_err());

    assert!(!store.root().join("projects").exists());
    assert!(!store.root().join("proposals").exists());
}

#[test]
fn size_type_and_line_checks_apply_to_every_write() {
    let (_directory, store) = store();
    assert!(store.create(user_draft(&"x".repeat(121))).is_err());
    assert!(store.create(user_draft("   ")).is_err());
    let mut long_body = user_draft("Big body");
    long_body.body = "y".repeat(2 * 1024 + 1);
    assert!(store.create(long_body).is_err());
    let mut bad_link = user_draft("Bad link");
    bad_link.links = vec!["not-an-id".to_owned()];
    assert!(store.create(bad_link).is_err());

    let multi_line = store
        .create(user_draft("first line\nsecond line"))
        .expect("summary is collapsed to one line");
    assert_eq!(multi_line.summary, "first line second line");
    assert!(
        store
            .create(agent_draft("Agents cannot write active memory"))
            .is_err()
    );
}

#[test]
fn proposals_need_user_acceptance() {
    let (_directory, store) = store();
    let scope = EntryScope::Project(project());
    let proposal = store
        .propose(agent_draft("Session file waits on chat.elixpo"))
        .expect("propose");
    assert!(proposal.id.starts_with("p_"));
    assert_eq!(proposal.status, EntryStatus::Proposed);
    assert_eq!(proposal.provenance.approved_by, None);
    assert_eq!(store.read(&proposal.id).expect("read"), None);
    assert_eq!(store.proposals(&scope).expect("proposals").entries.len(), 1);

    let accepted = store.accept(&proposal.id).expect("accept");
    assert!(accepted.id.starts_with("m_"));
    assert_eq!(accepted.status, EntryStatus::Active);
    assert_eq!(accepted.provenance.writer, Writer::Agent);
    assert_eq!(accepted.provenance.approved_by.as_deref(), Some("user"));
    assert_eq!(
        store.proposals(&scope).expect("proposals").entries,
        Vec::<Entry>::new()
    );

    let rejected = store.propose(agent_draft("Wrong idea")).expect("propose");
    store.reject(&rejected.id).expect("reject");
    assert!(store.accept(&rejected.id).is_err());

    let mut correction = agent_draft("Session file v1 is confirmed");
    correction.supersedes = Some(accepted.id.clone());
    let correction = store.propose(correction).expect("propose correction");
    let replacement = store.accept(&correction.id).expect("accept correction");
    let old = store.read(&accepted.id).expect("read").expect("kept");
    assert_eq!(old.superseded_by.as_deref(), Some(replacement.id.as_str()));
}

#[test]
fn pending_proposals_are_capped() {
    let (_directory, store) = store();
    for index in 0..MAX_PENDING_PROPOSALS {
        store
            .propose(agent_draft(&format!("Thread number {index}")))
            .expect("propose");
    }
    assert!(store.propose(agent_draft("One too many")).is_err());
}

#[test]
fn index_rebuilds_from_files() {
    let (_directory, store) = store();
    let first = store.create(user_draft("First decision")).expect("create");
    store
        .propose(agent_draft("Pending thread"))
        .expect("propose");
    let index_path = store.root().join("index.json");
    assert!(index_path.is_file());
    let built = store.index().expect("index");
    assert_eq!(built.entries.len(), 2);

    fs::remove_file(&index_path).expect("remove index");
    assert_eq!(store.index().expect("rebuilt").entries, built.entries);
    fs::write(&index_path, "{not json").expect("corrupt index");
    assert_eq!(store.index().expect("rebuilt").entries, built.entries);

    let area = store.root().join("projects").join(project().as_str());
    fs::write(area.join("m_000000000bad.md"), "not front matter").expect("broken file");
    let with_broken = store.index().expect("index with broken file");
    assert_eq!(with_broken.broken, 1);
    assert_eq!(with_broken.entries.len(), 2);

    let path = area.join(format!("{}.md", first.id));
    let edited = fs::read_to_string(&path)
        .expect("read entry")
        .replace("First decision", "First decision, edited by hand");
    fs::write(&path, edited).expect("hand edit");
    let after_edit = store.index().expect("index after edit");
    assert!(
        after_edit
            .entries
            .iter()
            .any(|entry| entry.summary == "First decision, edited by hand")
    );
}

#[test]
fn legacy_files_migrate_once_and_stay_in_place() {
    let directory = tempdir().expect("tempdir");
    let user_path = directory.path().join("home/.crumb/memory/MEMORY.md");
    let project_path = directory.path().join("workspace/.crumb/MEMORY.md");
    fs::create_dir_all(user_path.parent().expect("parent")).expect("user dir");
    let user_text = format!("{LEGACY_HEADER}- Prefers small PRs, one work package each\n");
    fs::write(&user_path, &user_text).expect("legacy user file");
    let set = MemorySet {
        user: MemoryStore::new(&user_path, MemoryScope::User),
        project: MemoryStore::new(&project_path, MemoryScope::Project),
    };
    set.project
        .remember_approved("Debian packaging tracks debcargo-conf")
        .expect("remember");
    let old = set.project.records().expect("records")[0].clone();
    set.project
        .replace_approved(
            &old.id,
            "Debian packaging tracks the crates in debcargo-conf",
        )
        .expect("replace");
    set.project
        .remember_approved(&"long ".repeat(60))
        .expect("long");
    let random = ["aB3dE5fG7h", "J9kL1mN3pQ5rS7tU"].concat();
    set.project
        .remember_approved(&format!("Old note {random}"))
        .expect("old store accepts it");
    let project_before = fs::read(&project_path).expect("project bytes");

    let store = EntryStore::new(directory.path().join("home/.crumb/memory"));
    let report = store.migrate_memory_set(&set, &project()).expect("migrate");
    assert_eq!(report.sources_imported, 2);
    assert_eq!(report.imported, 4);
    assert_eq!(report.refused, 1);

    assert_eq!(fs::read_to_string(&user_path).expect("user"), user_text);
    assert_eq!(fs::read(&project_path).expect("project"), project_before);
    let global = store.list(&EntryScope::Global).expect("global").entries;
    assert_eq!(global.len(), 1);
    assert_eq!(global[0].entry_type, EntryType::Preference);
    assert_eq!(global[0].provenance.surface, Surface::Legacy);
    let migrated_old = store.read(&old.id).expect("read").expect("old migrated");
    assert_eq!(migrated_old.status, EntryStatus::Superseded);
    assert_eq!(migrated_old.entry_type, EntryType::Fact);
    let long = store
        .list(&EntryScope::Project(project()))
        .expect("project list")
        .entries
        .into_iter()
        .find(|entry| entry.summary.starts_with("long"))
        .expect("long entry");
    assert_eq!(long.summary.chars().count(), 120);
    assert!(long.body.starts_with("long long"));

    let again = store.migrate_memory_set(&set, &project()).expect("rerun");
    assert_eq!(again.sources_already_done, 2);
    assert_eq!(again.imported, 0);
    assert!(store.root().join("migrations.json").is_file());
}

#[test]
fn missing_legacy_sources_are_retried_later() {
    let (directory, store) = store();
    let source = LegacySource {
        path: directory.path().join("absent/MEMORY.md"),
        legacy_scope: MemoryScope::User,
        target: EntryScope::Global,
    };
    let report = store.migrate_legacy(&[source]).expect("migrate");
    assert_eq!(report.sources_missing, 1);
    assert!(!store.root().join("migrations.json").exists());
}

#[test]
fn migration_marker_is_set_per_source_and_dry_run_writes_nothing() {
    let directory = tempdir().expect("tempdir");
    let user_path = directory.path().join("home/.crumb/memory/MEMORY.md");
    let project_path = directory.path().join("workspace/.crumb/MEMORY.md");
    let set = MemorySet {
        user: MemoryStore::new(&user_path, MemoryScope::User),
        project: MemoryStore::new(&project_path, MemoryScope::Project),
    };
    set.project
        .remember_approved("The release branch is cut on Fridays")
        .expect("remember");
    let random = ["aB3dE5fG7h", "J9kL1mN3pQ5rS7tU"].concat();
    set.project
        .remember_approved(&format!("Old note {random}"))
        .expect("old store accepts it");
    let before = fs::read(&project_path).expect("project bytes");
    let store = EntryStore::new(directory.path().join("home/.crumb/memory"));
    let [user_source, project_source] = LegacySource::for_memory_set(&set, &project());

    let plan = store.plan_legacy_migration(&[user_source.clone(), project_source.clone()]);
    assert_eq!(plan.imported, 1);
    assert_eq!(plan.refused, 1);
    assert_eq!(plan.sources_missing, 1);
    assert!(!store.root().join("migrations.json").exists());
    assert!(!store.root().join("projects").exists());
    assert!(!store.legacy_migrated(&project_source));

    let report = store.migrate_memory_set(&set, &project()).expect("migrate");
    assert_eq!((report.imported, report.refused), (1, 1));
    assert!(store.legacy_migrated(&project_source));
    assert!(!store.legacy_migrated(&user_source));
    assert_eq!(fs::read(&project_path).expect("project"), before);
    let log = fs::read_to_string(store.root().join("migrations.json")).expect("log");
    assert!(!log.contains(&random));

    let again = store.plan_legacy_migration(&[project_source]);
    assert_eq!(again.sources_already_done, 1);
    assert_eq!(again.imported, 0);
}

#[test]
fn write_failures_leave_the_source_unmarked_for_a_retry() {
    let directory = tempdir().expect("tempdir");
    let project_path = directory.path().join("workspace/.crumb/MEMORY.md");
    let set = MemorySet {
        user: MemoryStore::new(directory.path().join("absent/MEMORY.md"), MemoryScope::User),
        project: MemoryStore::new(&project_path, MemoryScope::Project),
    };
    set.project
        .remember_approved("Builds run on the self-hosted runner")
        .expect("remember");
    let store = EntryStore::new(directory.path().join("memory"));
    fs::create_dir_all(store.root().join("projects")).expect("projects dir");
    // A file where the project area's directory should be makes every
    // entry write fail.
    fs::write(
        store.root().join("projects").join(project().as_str()),
        b"not a directory",
    )
    .expect("blocker");
    let [_, project_source] = LegacySource::for_memory_set(&set, &project());

    let report = store.migrate_memory_set(&set, &project()).expect("migrate");
    assert_eq!(report.write_failures, 1);
    assert_eq!(report.sources_failed, 1);
    assert_eq!(report.refused, 0);
    assert!(!store.legacy_migrated(&project_source));
}

#[test]
fn remote_urls_normalise_across_spellings() {
    let expected = Some("github.com/elixpo/crumb.elixpo".to_owned());
    for url in [
        "https://github.com/elixpo/crumb.elixpo.git",
        "https://github.com/Elixpo/crumb.elixpo/",
        "git@github.com:elixpo/crumb.elixpo.git",
        "ssh://git@github.com:22/elixpo/crumb.elixpo",
        "https://someone:pass@github.com/elixpo/crumb.elixpo",
    ] {
        assert_eq!(normalize_remote_url(url), expected, "{url}");
    }
    assert_eq!(normalize_remote_url("  "), None);
    assert_ne!(
        ProjectId::from_remote_url("git@github.com:elixpo/crumb.elixpo"),
        ProjectId::from_remote_url("git@github.com:elixpo/other")
    );
}

fn write_repo(root: &Path, remote: Option<&str>) {
    let git = root.join(".git");
    fs::create_dir_all(git.join("worktrees/feature")).expect("git dir");
    let mut config = "[core]\n\tbare = false\n".to_owned();
    if let Some(url) = remote {
        config.push_str("[remote \"origin\"]\n\turl = ");
        config.push_str(url);
        config.push_str("\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n");
    }
    fs::write(git.join("config"), config).expect("config");
    fs::write(git.join("worktrees/feature/commondir"), "../..\n").expect("commondir");
}

fn add_worktree(repo: &Path, worktree: &Path) {
    fs::create_dir_all(worktree).expect("worktree dir");
    let pointer = format!(
        "gitdir: {}\n",
        repo.join(".git/worktrees/feature").display()
    );
    fs::write(worktree.join(".git"), pointer).expect("worktree pointer");
}

#[test]
fn project_id_comes_from_remote_and_is_shared_by_clones_and_worktrees() {
    let directory = tempdir().expect("tempdir");
    let https_clone = directory.path().join("https");
    let ssh_clone = directory.path().join("ssh");
    write_repo(
        &https_clone,
        Some("https://github.com/elixpo/crumb.elixpo.git"),
    );
    write_repo(&ssh_clone, Some("git@github.com:elixpo/crumb.elixpo.git"));
    let worktree = directory.path().join("wt");
    add_worktree(&ssh_clone, &worktree);
    fs::create_dir_all(https_clone.join("crates/deep")).expect("subdir");

    let id = ProjectId::for_workspace(&https_clone.join("crates/deep"));
    assert_eq!(id, project());
    assert_eq!(ProjectId::for_workspace(&ssh_clone), id);
    assert_eq!(ProjectId::for_workspace(&worktree), id);
}

#[test]
fn project_id_falls_back_to_paths_without_a_remote() {
    let directory = tempdir().expect("tempdir");
    let repo = directory.path().join("repo");
    write_repo(&repo, None);
    let worktree = directory.path().join("wt");
    add_worktree(&repo, &worktree);
    let repo_id = ProjectId::for_workspace(&repo);
    assert_eq!(ProjectId::for_workspace(&worktree), repo_id);
    assert_ne!(repo_id, project());

    let first_plain = directory.path().join("plain-a");
    let second_plain = directory.path().join("plain-b");
    fs::create_dir_all(&first_plain).expect("first plain");
    fs::create_dir_all(&second_plain).expect("second plain");
    let first_id = ProjectId::for_workspace(&first_plain);
    assert_eq!(ProjectId::for_workspace(&first_plain), first_id);
    assert_ne!(ProjectId::for_workspace(&second_plain), first_id);
    assert!(ProjectId::parse(first_id.as_str()).is_some());
}
