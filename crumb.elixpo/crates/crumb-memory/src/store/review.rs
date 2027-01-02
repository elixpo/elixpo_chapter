//! The review side of proposals: user settings, the opt-in auto-accept
//! rule, edits made during review, and the pending queue for a session.
//!
//! Only the user changes these settings, through `/memory` commands. No
//! tool reads or writes `settings.json`, so a model cannot opt itself into
//! auto-accept.

use std::collections::BTreeSet;
use std::fs;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

use super::entry::{normalize_body, normalize_summary, now_utc};
use super::usage::{DEFAULT_STALE_AFTER_DAYS, MAX_STALE_AFTER_DAYS};
use super::{
    Entry, EntryDraft, EntryListing, EntryScope, EntryStore, EntryType, ProjectId, Surface, Writer,
    validate_entry, write_atomic, write_private_file,
};

const SETTINGS_FILE: &str = "settings.json";
const MAX_SETTINGS_BYTES: u64 = 4 * 1024;

/// The only types auto-accept may cover. `rule` and `preference` change how
/// the agent behaves, and `decision` and `concept` shape the project's
/// direction, so they always need review.
pub const AUTO_ACCEPT_TYPES: [EntryType; 3] =
    [EntryType::Reference, EntryType::Thread, EntryType::Fact];

/// The `approved_by` value of an entry the auto-accept rule made active.
pub const AUTO_APPROVER: &str = "auto-accept";

/// Words that make an agent-proposed `rule` ask for a second confirmation.
const SENSITIVE_RULE_WORDS: [&str; 12] = [
    "tool",
    "permission",
    "approv",
    "network",
    "credential",
    "password",
    "token",
    "secret",
    "sudo",
    "access",
    "api key",
    "ssh",
];

/// The user's memory settings, kept in `~/.crumb/memory/settings.json`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct MemorySettings {
    /// Entry types whose proposals become active without review. Empty by
    /// default, and limited to [`AUTO_ACCEPT_TYPES`].
    pub auto_accept: BTreeSet<EntryType>,
    /// Whether leaving a session, and compacting one, distills it into
    /// proposals. On by default. The name predates compaction distillation
    /// and is kept so existing settings files still load.
    pub distill_on_exit: bool,
    /// Days without a recall after which an active entry is hinted as
    /// stale. Defaults to [`DEFAULT_STALE_AFTER_DAYS`]; at most
    /// [`MAX_STALE_AFTER_DAYS`].
    pub stale_after_days: u32,
}

impl Default for MemorySettings {
    fn default() -> Self {
        Self {
            auto_accept: BTreeSet::new(),
            distill_on_exit: true,
            stale_after_days: DEFAULT_STALE_AFTER_DAYS,
        }
    }
}

impl MemorySettings {
    /// Replaces the auto-accept types.
    ///
    /// # Errors
    ///
    /// Returns an error, and changes nothing, when a type is not in
    /// [`AUTO_ACCEPT_TYPES`].
    pub fn set_auto_accept(&mut self, types: &[EntryType]) -> Result<()> {
        if let Some(kind) = types.iter().find(|kind| !AUTO_ACCEPT_TYPES.contains(*kind)) {
            bail!(
                "`{}` proposals always need review; auto-accept covers only reference, thread and fact",
                kind.as_str()
            );
        }
        self.auto_accept = types.iter().copied().collect();
        Ok(())
    }

    /// Sets the stale threshold.
    ///
    /// # Errors
    ///
    /// Returns an error, and changes nothing, when `days` is zero or more
    /// than [`MAX_STALE_AFTER_DAYS`].
    pub fn set_stale_after_days(&mut self, days: u32) -> Result<()> {
        if days == 0 || days > MAX_STALE_AFTER_DAYS {
            bail!("the stale threshold must be between 1 and {MAX_STALE_AFTER_DAYS} days");
        }
        self.stale_after_days = days;
        Ok(())
    }
}

/// What happened to a submitted proposal.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ProposalOutcome {
    /// Waiting in `proposals/` for `/memory review`.
    Pending(Entry),
    /// Made active by the user's auto-accept setting.
    AutoAccepted(Entry),
}

impl ProposalOutcome {
    /// The proposal or the entry it became.
    #[must_use]
    pub fn entry(&self) -> &Entry {
        match self {
            Self::Pending(entry) | Self::AutoAccepted(entry) => entry,
        }
    }
}

/// Whether the auto-accept setting covers `proposal`.
///
/// It never covers tainted proposals, proposals from MCP clients,
/// Discord or `crumb memory import`, corrections of existing entries (`supersedes`), or any type
/// outside [`AUTO_ACCEPT_TYPES`], whatever the settings file says.
#[must_use]
pub fn auto_accepts(settings: &MemorySettings, proposal: &Entry) -> bool {
    let provenance = &proposal.provenance;
    AUTO_ACCEPT_TYPES.contains(&proposal.entry_type)
        && settings.auto_accept.contains(&proposal.entry_type)
        && !provenance.tainted
        && provenance.writer == Writer::Agent
        && !matches!(
            provenance.surface,
            Surface::Mcp(_) | Surface::Discord | Surface::Import
        )
        && proposal.supersedes.is_none()
}

/// Whether review should ask twice before accepting `proposal`: an agent
/// `rule` that mentions tools, permissions, network or credentials.
#[must_use]
pub fn needs_second_confirmation(proposal: &Entry) -> bool {
    if proposal.entry_type != EntryType::Rule || proposal.provenance.writer != Writer::Agent {
        return false;
    }
    let text = format!("{}\n{}", proposal.summary, proposal.body).to_lowercase();
    SENSITIVE_RULE_WORDS.iter().any(|word| text.contains(word))
}

impl EntryStore {
    /// Reads the user's settings. A missing file gives the defaults.
    ///
    /// # Errors
    ///
    /// Returns an error when the file is unreadable, too large or malformed.
    /// Callers fall back to [`MemorySettings::default`], which auto-accepts
    /// nothing.
    pub fn settings(&self) -> Result<MemorySettings> {
        let path = self.root.join(SETTINGS_FILE);
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(MemorySettings::default());
            }
            Err(error) => return Err(error).context("failed to read memory settings"),
        };
        if !metadata.file_type().is_file() || metadata.len() > MAX_SETTINGS_BYTES {
            bail!("memory settings are not a small regular file");
        }
        let mut settings: MemorySettings = serde_json::from_str(&fs::read_to_string(&path)?)
            .context("memory settings are malformed")?;
        settings
            .auto_accept
            .retain(|kind| AUTO_ACCEPT_TYPES.contains(kind));
        if settings
            .set_stale_after_days(settings.stale_after_days)
            .is_err()
        {
            settings.stale_after_days = DEFAULT_STALE_AFTER_DAYS;
        }
        Ok(settings)
    }

    /// Saves the user's settings.
    ///
    /// # Errors
    ///
    /// Returns an error when auto-accept names a type outside
    /// [`AUTO_ACCEPT_TYPES`] or the file cannot be written.
    pub fn save_settings(&self, settings: &MemorySettings) -> Result<()> {
        let mut checked = settings.clone();
        checked.set_auto_accept(&settings.auto_accept.iter().copied().collect::<Vec<_>>())?;
        checked.set_stale_after_days(settings.stale_after_days)?;
        let mut json = serde_json::to_string_pretty(&checked)?;
        json.push('\n');
        write_private_file(&self.root.join(SETTINGS_FILE), json.as_bytes(), true)
    }

    /// Adds a proposal and, when `settings` allow it (see [`auto_accepts`]),
    /// accepts it at once with `approved_by: auto-accept`.
    ///
    /// Discord proposals are always marked tainted. If auto-accepting fails
    /// the proposal stays pending.
    ///
    /// # Errors
    ///
    /// Returns an error when the proposal itself is refused (validation,
    /// secrets, the pending limit).
    pub fn submit_proposal(
        &self,
        mut draft: EntryDraft,
        settings: &MemorySettings,
    ) -> Result<ProposalOutcome> {
        if draft.provenance.surface == Surface::Discord {
            draft.provenance.tainted = true;
        }
        let proposal = self.propose(draft)?;
        if auto_accepts(settings, &proposal)
            && let Ok(entry) = self.accept_as(&proposal.id, AUTO_APPROVER)
        {
            return Ok(ProposalOutcome::AutoAccepted(entry));
        }
        Ok(ProposalOutcome::Pending(proposal))
    }

    /// Finds one pending proposal by id.
    ///
    /// # Errors
    ///
    /// Returns an error when the id is invalid or the file is broken.
    pub fn read_proposal(&self, id: &str) -> Result<Option<Entry>> {
        Ok(self.locate_proposal(id)?.map(|(_, entry)| entry))
    }

    /// Changes a pending proposal's summary and body during review. It stays
    /// a proposal, with its provenance and taint unchanged.
    ///
    /// # Errors
    ///
    /// Returns an error when the proposal is missing, the new text fails
    /// validation (including the secret scan), or saving fails.
    pub fn edit_proposal(&self, id: &str, summary: &str, body: &str) -> Result<Entry> {
        let (path, mut proposal) = self
            .locate_proposal(id)?
            .with_context(|| format!("memory proposal `{id}` was not found"))?;
        proposal.summary = normalize_summary(summary);
        proposal.body = normalize_body(body);
        proposal.updated = now_utc().max(proposal.created);
        validate_entry(&proposal)?;
        write_atomic(&path, &proposal, true)?;
        self.refresh_index();
        Ok(proposal)
    }

    /// The proposals a session in `project` reviews: global ones first, then
    /// the project's. Broken files are listed, never fatal.
    ///
    /// # Errors
    ///
    /// Returns an error only when a proposals folder cannot be read.
    pub fn pending(&self, project: Option<&ProjectId>) -> Result<EntryListing> {
        let mut listing = self.proposals(&EntryScope::Global)?;
        if let Some(project) = project {
            let more = self.proposals(&EntryScope::Project(project.clone()))?;
            listing.entries.extend(more.entries);
            listing.broken.extend(more.broken);
        }
        Ok(listing)
    }
}

#[cfg(test)]
mod tests {
    use tempfile::{TempDir, tempdir};

    use super::{AUTO_ACCEPT_TYPES, AUTO_APPROVER, MemorySettings, ProposalOutcome};
    use crate::store::{
        Entry, EntryDraft, EntryScope, EntryStatus, EntryStore, EntryType, ProjectId, Provenance,
        Surface, auto_accepts, needs_second_confirmation,
    };

    fn store() -> (TempDir, EntryStore) {
        let directory = tempdir().expect("store tempdir");
        let store = EntryStore::new(directory.path().join("memory"));
        (directory, store)
    }

    fn project() -> ProjectId {
        ProjectId::from_remote_url("https://github.com/elixpo/crumb.elixpo").expect("project id")
    }

    fn agent(kind: EntryType, summary: &str) -> EntryDraft {
        EntryDraft::new(
            kind,
            EntryScope::Project(project()),
            summary,
            "",
            Provenance::agent(Surface::Terminal, None, Some("openai".to_owned())),
        )
    }

    fn auto_all() -> MemorySettings {
        let mut settings = MemorySettings::default();
        settings
            .set_auto_accept(&AUTO_ACCEPT_TYPES)
            .expect("allowed types");
        settings
    }

    #[test]
    fn proposals_stay_pending_without_acceptance() {
        let (_directory, store) = store();
        let outcome = store
            .submit_proposal(
                agent(EntryType::Fact, "CI runs clippy 1.100"),
                &MemorySettings::default(),
            )
            .expect("propose");
        let ProposalOutcome::Pending(proposal) = outcome else {
            panic!("default settings must not auto-accept");
        };
        assert_eq!(proposal.status, EntryStatus::Proposed);
        assert!(proposal.provenance.approved_by.is_none());
        let scope = EntryScope::Project(project());
        assert_eq!(
            store.list(&scope).expect("list").entries,
            Vec::<Entry>::new()
        );
        assert_eq!(
            store
                .pending(Some(&project()))
                .expect("pending")
                .entries
                .len(),
            1
        );
        assert!(store.read(&proposal.id).expect("read").is_none());

        let accepted = store.accept(&proposal.id).expect("accept");
        assert_eq!(accepted.provenance.approved_by.as_deref(), Some("user"));
        assert_eq!(store.list(&scope).expect("list").entries.len(), 1);
        assert_eq!(
            store.pending(Some(&project())).expect("pending").entries,
            Vec::<Entry>::new()
        );
    }

    #[test]
    fn rejected_proposals_never_become_entries() {
        let (_directory, store) = store();
        let outcome = store
            .submit_proposal(
                agent(EntryType::Decision, "Keep files, not SQLite"),
                &auto_all(),
            )
            .expect("propose");
        let ProposalOutcome::Pending(proposal) = outcome else {
            panic!("decisions always need review");
        };
        store.reject(&proposal.id).expect("reject");
        let scope = EntryScope::Project(project());
        assert_eq!(
            store.list(&scope).expect("list").entries,
            Vec::<Entry>::new()
        );
        assert!(store.read_proposal(&proposal.id).expect("read").is_none());
        assert!(store.accept(&proposal.id).is_err());
    }

    #[test]
    fn auto_accept_is_limited_to_safe_types_and_never_tainted() {
        let (_directory, store) = store();
        let settings = auto_all();
        for kind in AUTO_ACCEPT_TYPES {
            let outcome = store
                .submit_proposal(agent(kind, &format!("{} entry", kind.as_str())), &settings)
                .expect("propose");
            let ProposalOutcome::AutoAccepted(entry) = outcome else {
                panic!("{} should be auto-accepted", kind.as_str());
            };
            assert_eq!(entry.status, EntryStatus::Active);
            assert_eq!(entry.provenance.approved_by.as_deref(), Some(AUTO_APPROVER));
        }
        for kind in [
            EntryType::Rule,
            EntryType::Preference,
            EntryType::Decision,
            EntryType::Concept,
        ] {
            let outcome = store
                .submit_proposal(agent(kind, &format!("{} entry", kind.as_str())), &settings)
                .expect("propose");
            assert!(matches!(outcome, ProposalOutcome::Pending(_)));
        }
        let mut tainted = agent(EntryType::Fact, "Fact read from a web page");
        tainted.provenance.tainted = true;
        let outcome = store.submit_proposal(tainted, &settings).expect("propose");
        assert!(matches!(outcome, ProposalOutcome::Pending(_)));
        assert!(outcome.entry().provenance.tainted);

        let mut discord = agent(EntryType::Fact, "Fact from a Discord message");
        discord.provenance.surface = Surface::Discord;
        let outcome = store.submit_proposal(discord, &settings).expect("propose");
        assert!(matches!(outcome, ProposalOutcome::Pending(_)));
        assert!(outcome.entry().provenance.tainted);

        let mut mcp = agent(EntryType::Reference, "Reference from another agent");
        mcp.provenance.surface = Surface::Mcp("claude-code".to_owned());
        assert!(!auto_accepts(
            &settings,
            store
                .submit_proposal(mcp, &settings)
                .expect("propose")
                .entry()
        ));
    }

    #[test]
    fn settings_refuse_unsafe_types_and_default_to_off() {
        let (_directory, store) = store();
        let defaults = store.settings().expect("missing file gives defaults");
        assert!(defaults.auto_accept.is_empty());
        assert!(defaults.distill_on_exit);

        let mut settings = MemorySettings::default();
        assert!(settings.set_auto_accept(&[EntryType::Rule]).is_err());
        assert!(settings.auto_accept.is_empty());
        settings
            .set_auto_accept(&[EntryType::Fact])
            .expect("fact is allowed");
        settings.distill_on_exit = false;
        store.save_settings(&settings).expect("save");
        assert_eq!(store.settings().expect("load"), settings);

        // A hand-edited file cannot widen auto-accept.
        std::fs::write(
            store.root().join("settings.json"),
            r#"{"auto_accept":["rule","fact"],"distill_on_exit":true}"#,
        )
        .expect("write");
        let loaded = store.settings().expect("load");
        assert_eq!(loaded.auto_accept.len(), 1);
        assert!(loaded.auto_accept.contains(&EntryType::Fact));
    }

    #[test]
    fn edits_keep_the_proposal_pending_and_refuse_secrets() {
        let (_directory, store) = store();
        let proposal = store
            .propose(agent(EntryType::Decision, "Use files"))
            .expect("propose");
        let edited = store
            .edit_proposal(
                &proposal.id,
                "Use plain files with an index",
                "Simpler to diff.",
            )
            .expect("edit");
        assert_eq!(edited.status, EntryStatus::Proposed);
        assert_eq!(edited.summary, "Use plain files with an index");
        assert!(
            store
                .edit_proposal(
                    &proposal.id,
                    "Token",
                    "ghp_abcdefghijklmnopqrstuvwxyz0123456789"
                )
                .is_err()
        );
        let kept = store
            .read_proposal(&proposal.id)
            .expect("read")
            .expect("still there");
        assert_eq!(kept.summary, "Use plain files with an index");
    }

    #[test]
    fn sensitive_agent_rules_need_a_second_confirmation() {
        let (_directory, store) = store();
        let rule = store
            .propose(agent(EntryType::Rule, "Always allow network tools"))
            .expect("propose");
        assert!(needs_second_confirmation(&rule));
        let plain = store
            .propose(agent(EntryType::Rule, "Write commit messages in English"))
            .expect("propose");
        assert!(!needs_second_confirmation(&plain));
    }
}
