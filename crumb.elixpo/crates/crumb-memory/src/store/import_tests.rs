use super::{
    IMPORT_TAG, ImportCandidate, ImportFormat, ImportRefusal, infer_entry_type, screen_candidate,
    split_import_file,
};
use crate::store::{EntryType, MAX_BODY_BYTES, MAX_SUMMARY_CHARS};

const TOKEN: &str = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

const CLAUDE_MD: &str = "# Project guide

This is a Rust workspace for a terminal.
It builds with cargo.

## Development

- Always run `cargo fmt --all` before committing.
- **Never** commit credentials.
  Secrets belong in the keyring.
- The CI uses clippy pedantic.
1. Keep pull requests small

## Decisions

- Pollinations is the default model provider.

```bash
cargo test
```
";

fn summaries(candidates: &[ImportCandidate]) -> Vec<&str> {
    candidates
        .iter()
        .map(|candidate| candidate.summary.as_str())
        .collect()
}

#[test]
fn claude_md_headings_and_bullets_become_candidates() {
    let candidates = split_import_file(CLAUDE_MD, ImportFormat::Instructions);
    assert_eq!(
        summaries(&candidates),
        vec![
            "Project guide",
            "Always run `cargo fmt --all` before committing.",
            "Never commit credentials.",
            "The CI uses clippy pedantic.",
            "Keep pull requests small",
            "Pollinations is the default model provider.",
        ]
    );
    let prose = &candidates[0];
    assert_eq!(prose.entry_type, EntryType::Fact);
    assert_eq!(
        prose.body,
        "This is a Rust workspace for a terminal.\nIt builds with cargo."
    );
    assert_eq!(prose.tags, vec![IMPORT_TAG, "project-guide"]);

    assert_eq!(candidates[1].entry_type, EntryType::Rule);
    assert_eq!(candidates[2].entry_type, EntryType::Rule);
    assert_eq!(candidates[2].body, "Secrets belong in the keyring.");
    assert_eq!(candidates[3].entry_type, EntryType::Fact);
    assert_eq!(candidates[4].entry_type, EntryType::Rule);
    assert_eq!(candidates[1].tags, vec![IMPORT_TAG, "development"]);

    // Under a "Decisions" heading items are decisions, and a code block
    // after an item stays with it.
    let decision = &candidates[5];
    assert_eq!(decision.entry_type, EntryType::Decision);
    assert!(decision.body.contains("cargo test"), "{}", decision.body);
}

#[test]
fn agents_md_prose_sections_use_the_heading() {
    let text = "# Contributor instructions\n\n## Architecture invariants\n\nThe shell owns native semantics.\n\nModels cannot grant themselves permissions.\n\n## Testing\n\nRun the whole suite before merging.\n";
    let candidates = split_import_file(text, ImportFormat::Instructions);
    assert_eq!(
        summaries(&candidates),
        vec!["Architecture invariants", "Testing"]
    );
    assert_eq!(
        candidates[0].body,
        "The shell owns native semantics.\n\nModels cannot grant themselves permissions."
    );
    assert_eq!(candidates[0].entry_type, EntryType::Fact);
    // A heading that is not an instruction takes the body's type.
    assert_eq!(candidates[1].body, "Run the whole suite before merging.");
    assert_eq!(candidates[1].entry_type, EntryType::Rule);
}

#[test]
fn mdc_front_matter_is_skipped_and_items_are_rules() {
    let text = "---\ndescription: Rust style\nglobs: \"**/*.rs\"\nalwaysApply: true\n---\n\n# Style\n\n- Prefer iterators over index loops\n- Error types live in error.rs\n- We decided to use anyhow in binaries\n";
    let candidates = split_import_file(text, ImportFormat::Rules);
    assert_eq!(
        summaries(&candidates),
        vec![
            "Prefer iterators over index loops",
            "Error types live in error.rs",
            "We decided to use anyhow in binaries",
        ]
    );
    assert_eq!(candidates[0].entry_type, EntryType::Rule);
    assert_eq!(
        candidates[1].entry_type,
        EntryType::Rule,
        "rule files hold rules"
    );
    assert_eq!(candidates[2].entry_type, EntryType::Decision);
    assert!(
        candidates
            .iter()
            .all(|candidate| !candidate.summary.contains("alwaysApply"))
    );
}

#[test]
fn claude_auto_memory_maps_its_types() {
    let cases = [
        ("user", EntryType::Preference),
        ("feedback", EntryType::Rule),
        ("project", EntryType::Fact),
        ("reference", EntryType::Reference),
    ];
    for (kind, expected) in cases {
        let text = format!(
            "---\nname: Testing approach\ndescription: Integration tests hit a real database\ntype: {kind}\n---\n\nMocks hid a broken migration last quarter.\n"
        );
        let candidates = split_import_file(&text, ImportFormat::ClaudeMemory);
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].entry_type, expected, "{kind}");
        assert_eq!(
            candidates[0].summary,
            "Integration tests hit a real database"
        );
        assert_eq!(
            candidates[0].body,
            "Mocks hid a broken migration last quarter."
        );
    }
    let plain = split_import_file("# Uses pnpm\n\nnot npm\n", ImportFormat::ClaudeMemory);
    assert_eq!(plain[0].summary, "Uses pnpm");
    assert_eq!(
        split_import_file("---\ntype: user\n---\n", ImportFormat::ClaudeMemory).len(),
        0
    );
}

#[test]
fn long_summaries_are_cut_and_kept_in_the_body() {
    let long = "word ".repeat(60);
    let text = format!("- {}\n", long.trim());
    let candidates = split_import_file(&text, ImportFormat::Instructions);
    let candidate = &candidates[0];
    assert!(candidate.summary.chars().count() <= MAX_SUMMARY_CHARS);
    assert!(candidate.summary.ends_with('…'));
    assert_eq!(candidate.body, long.trim());
    assert_eq!(screen_candidate(candidate), Ok(()));
}

#[test]
fn screening_refuses_secrets_and_oversized_bodies() {
    let text = format!("- Deploy with token {TOKEN}\n- Use tabs\n");
    let candidates = split_import_file(&text, ImportFormat::Instructions);
    assert_eq!(screen_candidate(&candidates[0]), Err(ImportRefusal::Secret));
    assert_eq!(screen_candidate(&candidates[1]), Ok(()));

    let big = format!("## Notes\n\n{}\n", "x".repeat(MAX_BODY_BYTES + 1));
    let candidates = split_import_file(&big, ImportFormat::Instructions);
    assert_eq!(
        screen_candidate(&candidates[0]),
        Err(ImportRefusal::TooLong)
    );
}

#[test]
fn comments_blank_files_and_crlf_are_handled() {
    assert_eq!(split_import_file("", ImportFormat::Instructions).len(), 0);
    assert_eq!(
        split_import_file("<!-- note -->\n\n# Empty\n", ImportFormat::Rules).len(),
        0
    );
    let candidates = split_import_file("- one\r\n- two\r\n", ImportFormat::Rules);
    assert_eq!(summaries(&candidates), vec!["one", "two"]);
}

#[test]
fn the_type_heuristic_is_shared() {
    assert_eq!(infer_entry_type("Use tabs"), EntryType::Rule);
    assert_eq!(infer_entry_type("you should test"), EntryType::Rule);
    assert_eq!(infer_entry_type("The API is REST"), EntryType::Fact);
}

#[test]
fn imported_proposals_keep_their_source_and_are_never_auto_accepted() {
    use crate::store::{
        EntryDraft, EntryScope, EntryStatus, EntryStore, MemorySettings, ProjectId, Provenance,
        Surface, auto_accepts,
    };
    let directory = tempfile::tempdir().expect("tempdir");
    let store = EntryStore::new(directory.path().join("memory"));
    let project =
        ProjectId::from_remote_url("https://github.com/elixpo/crumb.elixpo").expect("project");
    let mut provenance = Provenance::agent(Surface::Import, None, None);
    provenance.source = Some(".cursor/rules/rust style.mdc".to_owned());
    let draft = EntryDraft::new(
        EntryType::Fact,
        EntryScope::Project(project.clone()),
        "The API is REST",
        "",
        provenance,
    );
    let proposal = store.propose(draft.clone()).expect("proposal");
    assert_eq!(proposal.status, EntryStatus::Proposed);
    let read = store
        .read_proposal(&proposal.id)
        .expect("read")
        .expect("present");
    assert_eq!(read.provenance.surface, Surface::Import);
    assert_eq!(
        read.provenance.source.as_deref(),
        Some(".cursor/rules/rust style.mdc")
    );
    let mut settings = MemorySettings::default();
    settings
        .set_auto_accept(&[EntryType::Fact])
        .expect("settings");
    assert!(
        !auto_accepts(&settings, &read),
        "imports always need review"
    );

    // A secret in the source path is refused like one in the text.
    let mut secret = draft;
    secret.summary = "Another fact".to_owned();
    secret.provenance.source = Some(format!("notes/{TOKEN}.md"));
    assert!(store.propose(secret).is_err());
}
