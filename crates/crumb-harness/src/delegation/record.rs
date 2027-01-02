//! What a sub-agent leaves on disk: `delegate.json` in its own session
//! folder, next to its journal. It keeps the brief, the steps it took, the
//! files it changed, what it was writing, its last state and its finished
//! conversation, so a sub-agent that failed, was stopped or lost its process
//! can be continued where it stopped instead of starting over.
//!
//! The record is saved at every step. Text passes through the session's
//! redaction before it is written, and the file is readable only by its
//! owner.

use std::fs;
use std::io::Write as _;
use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use crate::ConversationSnapshot;

/// The record's file name inside the sub-agent's session folder.
pub const RECORD_FILE: &str = "delegate.json";
/// Steps kept; the oldest are dropped first.
const MAX_STEPS: usize = 200;
/// Largest text kept of what it was writing.
const MAX_PARTIAL_BYTES: usize = 16 * 1024;
/// Session folders read when listing.
const MAX_LISTED: usize = 512;
/// Steps repeated in a continuation message.
const RESUME_STEPS: usize = 40;

/// Removes secrets from text before it is written to disk.
pub type Redactor = Arc<dyn Fn(&str) -> String + Send + Sync>;

/// A sub-agent as saved on disk.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct DelegateRecord {
    /// Its id in the board that started it, such as `d1`.
    pub id: String,
    /// Its session folder name, unique across sessions.
    pub session: String,
    /// The main session that started it.
    #[serde(default)]
    pub parent_session: String,
    pub title: String,
    pub brief: String,
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default)]
    pub write: bool,
    /// `queued`, `working`, `done`, `failed` or `stopped`, as last saved.
    pub status: String,
    /// The latest thing it did.
    #[serde(default)]
    pub activity: String,
    #[serde(default)]
    pub tokens: u64,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub changed_files: Vec<String>,
    /// One line per tool call, oldest first.
    #[serde(default)]
    pub steps: Vec<String>,
    /// What it had written since its last tool call.
    #[serde(default)]
    pub partial: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<String>,
    /// Its finished turns, so a continuation keeps the conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation: Option<ConversationSnapshot>,
    /// How many times it was continued.
    #[serde(default)]
    pub continued: u32,
    /// Unix time of the last save, in milliseconds.
    #[serde(default)]
    pub updated_ms: u64,
}

impl DelegateRecord {
    /// Saved while queued or working: its process ended before it finished.
    #[must_use]
    pub fn interrupted(&self) -> bool {
        matches!(self.status.as_str(), "queued" | "working")
    }

    /// Whether it can be continued: anything but a finished report.
    #[must_use]
    pub fn continuable(&self) -> bool {
        self.status != "done"
    }

    /// The status to show: `interrupted` for one whose process ended.
    #[must_use]
    pub fn shown_status(&self) -> &str {
        if self.interrupted() {
            "interrupted"
        } else {
            &self.status
        }
    }

    pub(crate) fn push_step(&mut self, step: String) {
        self.steps.push(step);
        let extra = self.steps.len().saturating_sub(MAX_STEPS);
        self.steps.drain(..extra);
        self.partial.clear();
    }

    pub(crate) fn push_partial(&mut self, text: &str) {
        if self.partial.len() < MAX_PARTIAL_BYTES {
            self.partial.push_str(text);
            if self.partial.len() > MAX_PARTIAL_BYTES {
                let end = self.partial.floor_char_boundary(MAX_PARTIAL_BYTES);
                self.partial.truncate(end);
            }
        }
    }

    /// A copy with every free text passed through `redact`.
    #[must_use]
    pub fn redacted(&self, redact: Option<&Redactor>) -> Self {
        let Some(redact) = redact else {
            return self.clone();
        };
        let mut record = self.clone();
        record.brief = redact(&record.brief);
        record.activity = redact(&record.activity);
        record.partial = redact(&record.partial);
        for step in &mut record.steps {
            *step = redact(step);
        }
        if let Some(report) = record.report.as_mut() {
            *report = redact(report);
        }
        if let Some(conversation) = record.conversation.as_mut() {
            for turn in &mut conversation.turns {
                turn.user = redact(&turn.user);
                turn.assistant = redact(&turn.assistant);
            }
            if let Some(summary) = conversation.summary.as_mut() {
                *summary = redact(summary);
            }
        }
        record
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| {
            u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
        })
}

/// Writes `record` to `<root>/<session>/delegate.json`, replacing the
/// previous save in one step.
///
/// # Errors
///
/// Returns an error when the session name is not a plain folder name or the
/// file cannot be written.
pub fn save_record(root: &Path, record: &DelegateRecord) -> Result<()> {
    if !plain_name(&record.session) {
        anyhow::bail!(
            "sub-agent session `{}` is not a folder name",
            record.session
        );
    }
    let folder = root.join(&record.session);
    fs::create_dir_all(&folder)
        .with_context(|| format!("failed to create `{}`", folder.display()))?;
    let mut record = record.clone();
    record.updated_ms = now_ms();
    let bytes = serde_json::to_vec_pretty(&record).context("failed to encode the sub-agent")?;
    let temporary = folder.join(format!("{RECORD_FILE}.tmp"));
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options
        .open(&temporary)
        .with_context(|| format!("failed to write `{}`", temporary.display()))?;
    file.write_all(&bytes)?;
    file.sync_all()?;
    drop(file);
    fs::rename(&temporary, folder.join(RECORD_FILE))
        .with_context(|| format!("failed to save `{}`", folder.display()))
}

/// The record in `<root>/<session>`, when there is one.
#[must_use]
pub fn load_record(root: &Path, session: &str) -> Option<DelegateRecord> {
    if !plain_name(session) {
        return None;
    }
    let bytes = fs::read(root.join(session).join(RECORD_FILE)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Saved sub-agents under `root`, newest first; only those started by
/// `parent_session` when it is given.
#[must_use]
pub fn list_records(root: &Path, parent_session: Option<&str>) -> Vec<DelegateRecord> {
    let Ok(folders) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut records = folders
        .filter_map(Result::ok)
        .take(MAX_LISTED)
        .filter_map(|folder| load_record(root, folder.file_name().to_str()?))
        .filter(|record| parent_session.is_none_or(|parent| record.parent_session == parent))
        .collect::<Vec<_>>();
    records.sort_by_key(|record| std::cmp::Reverse(record.updated_ms));
    records
}

/// Saved sub-agents of `parent_session` that can be continued, newest
/// first.
#[must_use]
pub fn continuable_records(root: &Path, parent_session: &str) -> Vec<DelegateRecord> {
    list_records(root, Some(parent_session))
        .into_iter()
        .filter(DelegateRecord::continuable)
        .collect()
}

/// Finds a record by its session name, or by its id among `parent_session`'s
/// sub-agents, newest first.
#[must_use]
pub fn find_record(root: &Path, parent_session: &str, key: &str) -> Option<DelegateRecord> {
    let key = key.trim();
    if let Some(record) = load_record(root, key) {
        return Some(record);
    }
    list_records(root, Some(parent_session))
        .into_iter()
        .find(|record| record.id == key)
}

fn plain_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "-_.".contains(character))
}

/// The first message of a continued sub-agent: how it stopped, its brief,
/// the steps it already took and what it had written.
#[must_use]
pub fn continuation_message(record: &DelegateRecord, note: Option<&str>) -> String {
    let access = if record.write {
        "You may edit files and run commands; keep to the brief's scope and verify your changes before reporting."
    } else {
        "You are read-only: investigate and report; do not request changes."
    };
    let mut message = format!(
        "You are sub-agent \"{}\" ({}), continuing work that stopped before it finished ({}; last step: {}). {access} Do not redo steps that already succeeded: check the current state of the files first, then finish the brief. The user does not see your work until you report, so do not ask the user questions. Finish with a complete report: what you did, what you found with concrete paths and evidence, files changed, how you verified it, and anything left open.\n\nBrief from the main agent:\n{}",
        record.title,
        record.id,
        record.shown_status(),
        if record.activity.is_empty() {
            "none"
        } else {
            &record.activity
        },
        record.brief
    );
    if !record.steps.is_empty() {
        let skipped = record.steps.len().saturating_sub(RESUME_STEPS);
        message.push_str(if skipped > 0 {
            "\n\nThe last steps you already took:"
        } else {
            "\n\nSteps you already took:"
        });
        for step in &record.steps[skipped..] {
            message.push_str("\n- ");
            message.push_str(step);
        }
    }
    if !record.changed_files.is_empty() {
        message.push_str("\n\nFiles you changed: ");
        message.push_str(&record.changed_files.join(", "));
    }
    if !record.partial.trim().is_empty() {
        message.push_str("\n\nWhat you were writing when you stopped:\n");
        message.push_str(record.partial.trim());
    }
    if let Some(note) = note.map(str::trim).filter(|note| !note.is_empty()) {
        message.push_str("\n\nMessage from the main agent:\n");
        message.push_str(note);
    }
    message
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::{
        DelegateRecord, Redactor, continuable_records, continuation_message, find_record,
        list_records, load_record, save_record,
    };

    fn record(id: &str, session: &str, status: &str) -> DelegateRecord {
        DelegateRecord {
            id: id.to_owned(),
            session: session.to_owned(),
            parent_session: "main-1".to_owned(),
            title: "Audit parser".to_owned(),
            brief: "Read src/parser and list lossy error paths; token sk-secret".to_owned(),
            status: status.to_owned(),
            activity: "Reading file · src/parser/mod.rs".to_owned(),
            ..DelegateRecord::default()
        }
    }

    #[test]
    fn a_record_is_saved_and_loaded_with_secrets_redacted() {
        let root = tempfile::tempdir().expect("root");
        let mut saved = record("d1", "agent-1-2-d1", "working");
        saved.push_step("Read file · src/parser/mod.rs".to_owned());
        saved.push_partial("Found one path so far");
        let redact: Redactor = Arc::new(|text: &str| text.replace("sk-secret", "[redacted]"));
        save_record(root.path(), &saved.redacted(Some(&redact))).expect("saved");
        let loaded = load_record(root.path(), "agent-1-2-d1").expect("loaded");
        assert!(loaded.brief.contains("[redacted]"));
        assert!(!loaded.brief.contains("sk-secret"));
        assert_eq!(loaded.steps, ["Read file · src/parser/mod.rs"]);
        assert_eq!(loaded.partial, "Found one path so far");
        assert!(loaded.interrupted());
        assert_eq!(loaded.shown_status(), "interrupted");
        assert!(loaded.updated_ms > 0);
    }

    #[test]
    fn only_continuable_records_of_the_session_are_listed() {
        let root = tempfile::tempdir().expect("root");
        save_record(root.path(), &record("d1", "agent-1-1-d1", "failed")).expect("saved");
        save_record(root.path(), &record("d2", "agent-1-2-d2", "done")).expect("saved");
        let mut other = record("d1", "agent-9-1-d1", "stopped");
        other.parent_session = "main-2".to_owned();
        save_record(root.path(), &other).expect("saved");
        let shown = continuable_records(root.path(), "main-1");
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].session, "agent-1-1-d1");
        assert_eq!(list_records(root.path(), None).len(), 3);
        assert_eq!(
            find_record(root.path(), "main-2", "d1").map(|record| record.session),
            Some("agent-9-1-d1".to_owned())
        );
        assert_eq!(
            find_record(root.path(), "main-1", "agent-9-1-d1").map(|record| record.id),
            Some("d1".to_owned())
        );
        assert_eq!(find_record(root.path(), "main-1", "../etc"), None);
    }

    #[test]
    fn unsafe_session_names_are_refused() {
        let root = tempfile::tempdir().expect("root");
        assert!(save_record(root.path(), &record("d1", "../escape", "failed")).is_err());
        assert_eq!(load_record(root.path(), ".."), None);
    }

    #[test]
    fn a_continuation_carries_the_brief_steps_and_partial_text() {
        let mut saved = record("d3", "agent-1-3-d3", "failed");
        saved.push_step("Ran command · $ cargo test".to_owned());
        saved.changed_files.push("src/parser/mod.rs".to_owned());
        saved.push_partial("Two paths lose the line");
        let message = continuation_message(&saved, Some("also check lexer.rs"));
        assert!(message.contains("continuing work that stopped"));
        assert!(message.contains("failed"));
        assert!(message.contains("Read src/parser"));
        assert!(message.contains("- Ran command · $ cargo test"));
        assert!(message.contains("Files you changed: src/parser/mod.rs"));
        assert!(message.contains("Two paths lose the line"));
        assert!(message.contains("also check lexer.rs"));
    }

    #[test]
    fn a_new_step_ends_the_partial_text() {
        let mut saved = record("d1", "agent-1-1-d1", "working");
        saved.push_partial("thinking aloud");
        saved.push_step("Searched code".to_owned());
        assert_eq!(saved.partial, String::new());
        assert!(saved.continuable());
    }
}
