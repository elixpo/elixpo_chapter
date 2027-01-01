//! Pending reply drafts and the auto-post counters.
//!
//! State lives in `.crumb/discord-drafts.json` (mode 0600 on Unix) so the
//! interactive shell can list and approve drafts that `crumb discord serve`
//! created in another process; every change holds a lock file
//! (`discord-drafts.json.lock`) so two processes never overwrite each
//! other. A draft keeps the reply text and Discord ids
//! only; the messages that triggered it are not stored. Drafts are removed
//! once approved, rejected or expired.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::fencing::sanitize_reply;
use super::ports::SentMessage;
use crate::discord::config::AutoPostLimits;
use crate::discord::file_lock::FileLock;

/// Longest draft, leaving room for the review header in one Discord message.
pub const MAX_DRAFT_CHARS: usize = 1_700;
/// Longest message Discord accepts.
pub const MAX_POST_CHARS: usize = 2_000;
/// Prefix of every component `custom_id` this module creates.
const CUSTOM_ID_PREFIX: &str = "crumb:draft:";
/// Pending drafts kept at most; the oldest go first.
const MAX_PENDING_DRAFTS: usize = 100;

/// A reply waiting for the owner.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Draft {
    pub id: String,
    pub guild_id: Option<String>,
    pub channel_id: String,
    /// The triggering message; `None` for a slash command.
    pub reply_to: Option<String>,
    pub asked_by_id: String,
    /// Cleaned display name.
    pub asked_by_name: String,
    /// Cleaned reply text, at most [`MAX_DRAFT_CHARS`].
    pub text: String,
    pub created_at: u64,
    pub expires_at: u64,
    /// The DM that shows this draft to the owner, edited once it is handled.
    #[serde(default)]
    pub review_message: Option<SentMessage>,
}

impl Draft {
    /// A link to the triggering message, or to the channel.
    #[must_use]
    pub fn link(&self) -> String {
        let guild = self.guild_id.as_deref().unwrap_or("@me");
        let channel = format!("https://discord.com/channels/{guild}/{}", self.channel_id);
        match &self.reply_to {
            Some(message) => format!("{channel}/{message}"),
            None => channel,
        }
    }
}

/// What a draft button asks for.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DraftAction {
    Approve,
    Edit,
    Reject,
    /// The edit modal was submitted.
    Edited,
}

impl DraftAction {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Approve => "approve",
            Self::Edit => "edit",
            Self::Reject => "reject",
            Self::Edited => "edited",
        }
    }

    /// The component `custom_id` for this action on `draft_id`.
    #[must_use]
    pub fn custom_id(self, draft_id: &str) -> String {
        format!("{CUSTOM_ID_PREFIX}{}:{draft_id}", self.as_str())
    }

    /// Parses a `custom_id` this module created.
    #[must_use]
    pub fn parse(custom_id: &str) -> Option<(Self, &str)> {
        let rest = custom_id.strip_prefix(CUSTOM_ID_PREFIX)?;
        let (action, id) = rest.split_once(':')?;
        let action = match action {
            "approve" => Self::Approve,
            "edit" => Self::Edit,
            "reject" => Self::Reject,
            "edited" => Self::Edited,
            _ => return None,
        };
        (!id.is_empty() && id.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some((action, id))
    }
}

/// The owner's review message: a short header, the draft and the buttons.
#[must_use]
pub fn review_message(draft: &Draft) -> Value {
    json!({
        "content": format!(
            "**Draft reply** `{}` · <#{}> · asked by {}\n{}\n\n{}",
            draft.id,
            draft.channel_id,
            draft.asked_by_name,
            draft.link(),
            draft.text
        ),
        "allowed_mentions": {"parse": []},
        "components": [{
            "type": 1,
            "components": [
                button("Approve", 3, &DraftAction::Approve.custom_id(&draft.id)),
                button("Edit", 1, &DraftAction::Edit.custom_id(&draft.id)),
                button("Reject", 4, &DraftAction::Reject.custom_id(&draft.id)),
            ]
        }]
    })
}

fn button(label: &str, style: u8, custom_id: &str) -> Value {
    json!({"type": 2, "style": style, "label": label, "custom_id": custom_id})
}

/// The edit modal, prefilled with the draft.
#[must_use]
pub fn edit_modal(draft: &Draft) -> Value {
    json!({
        "custom_id": DraftAction::Edited.custom_id(&draft.id),
        "title": "Edit the reply",
        "components": [{
            "type": 1,
            "components": [{
                "type": 4,
                "custom_id": "text",
                "label": "Reply",
                "style": 2,
                "min_length": 1,
                "max_length": MAX_POST_CHARS,
                "required": true,
                "value": draft.text
            }]
        }]
    })
}

/// The channel post for an approved draft: a reply to the triggering
/// message when there is one, and never a ping.
#[must_use]
pub fn channel_post(text: &str, reply_to: Option<&str>) -> Value {
    let mut body = json!({
        "content": sanitize_reply(text, MAX_POST_CHARS),
        "allowed_mentions": {"parse": []},
    });
    if let Some(message_id) = reply_to {
        body["message_reference"] = json!({"message_id": message_id, "fail_if_not_exists": false});
    }
    body
}

/// The review message once handled: the outcome, without buttons.
#[must_use]
pub fn closed_review(outcome: &str) -> Value {
    json!({"content": outcome, "components": [], "allowed_mentions": {"parse": []}})
}

/// Lowercase hex SHA-256 of posted text, for the audit log.
#[must_use]
pub fn content_hash(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .fold(String::with_capacity(64), |mut hex, byte| {
            use std::fmt::Write as _;
            let _ = write!(hex, "{byte:02x}");
            hex
        })
}

/// Auto-posts in one channel on one UTC day.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
struct ChannelUsage {
    day: u64,
    count: u32,
    last_at: u64,
}

#[derive(Debug, Default, Deserialize, Serialize)]
struct StoreState {
    #[serde(default)]
    drafts: Vec<Draft>,
    #[serde(default)]
    auto_post: BTreeMap<String, ChannelUsage>,
}

/// The draft and auto-post state of one workspace.
pub struct DraftStore {
    path: PathBuf,
    lock: Mutex<()>,
}

impl DraftStore {
    /// The store of `workspace`; nothing is read until it is used.
    #[must_use]
    pub fn in_workspace(workspace: &Path) -> Self {
        Self {
            path: workspace.join(".crumb").join("discord-drafts.json"),
            lock: Mutex::new(()),
        }
    }

    fn update<T>(&self, now: u64, change: impl FnOnce(&mut StoreState) -> T) -> Result<T> {
        let _guard = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // `crumb discord serve` and the shell's job may share this file.
        let _file = FileLock::acquire(&self.path)?;
        let mut state = self.read()?;
        state.drafts.retain(|draft| draft.expires_at > now);
        let result = change(&mut state);
        self.write(&state)?;
        Ok(result)
    }

    fn read(&self) -> Result<StoreState> {
        match std::fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .with_context(|| format!("`{}` is not valid", self.path.display())),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(StoreState::default()),
            Err(error) => {
                Err(error).with_context(|| format!("`{}` could not be read", self.path.display()))
            }
        }
    }

    fn write(&self, state: &StoreState) -> Result<()> {
        let parent = self.path.parent().context("draft store has no folder")?;
        std::fs::create_dir_all(parent)?;
        let temporary = self
            .path
            .with_extension(format!("json.{}.tmp", std::process::id()));
        let encoded = serde_json::to_vec_pretty(state)?;
        write_private(&temporary, &encoded)?;
        std::fs::rename(&temporary, &self.path)
            .with_context(|| format!("`{}` could not be written", self.path.display()))
    }

    /// Adds a draft, dropping the oldest beyond the pending limit.
    ///
    /// # Errors
    ///
    /// Returns an error when the store cannot be read or written.
    pub fn insert(&self, draft: Draft, now: u64) -> Result<()> {
        self.update(now, |state| {
            state.drafts.push(draft);
            let excess = state.drafts.len().saturating_sub(MAX_PENDING_DRAFTS);
            state.drafts.drain(..excess);
        })
    }

    /// Pending drafts, oldest first; expired ones are dropped.
    ///
    /// # Errors
    ///
    /// Returns an error when the store cannot be read or written.
    pub fn pending(&self, now: u64) -> Result<Vec<Draft>> {
        self.update(now, |state| state.drafts.clone())
    }

    /// A pending draft by id.
    ///
    /// # Errors
    ///
    /// Returns an error when the store cannot be read or written.
    pub fn get(&self, id: &str, now: u64) -> Result<Option<Draft>> {
        self.update(now, |state| {
            state.drafts.iter().find(|draft| draft.id == id).cloned()
        })
    }

    /// Removes and returns a pending draft, so only one caller acts on it.
    ///
    /// # Errors
    ///
    /// Returns an error when the store cannot be read or written.
    pub fn take(&self, id: &str, now: u64) -> Result<Option<Draft>> {
        self.update(now, |state| {
            let index = state.drafts.iter().position(|draft| draft.id == id)?;
            Some(state.drafts.remove(index))
        })
    }

    /// Records where the owner sees the draft.
    ///
    /// # Errors
    ///
    /// Returns an error when the store cannot be read or written.
    pub fn set_review_message(&self, id: &str, message: SentMessage, now: u64) -> Result<()> {
        self.update(now, |state| {
            if let Some(draft) = state.drafts.iter_mut().find(|draft| draft.id == id) {
                draft.review_message = Some(message);
            }
        })
    }

    /// Claims one auto-post in `channel_id` when the limits allow it. Returns
    /// `false` (post a draft instead) once the daily cap is reached or the
    /// last auto-post is too recent.
    ///
    /// # Errors
    ///
    /// Returns an error when the store cannot be read or written.
    pub fn claim_auto_post(
        &self,
        channel_id: &str,
        limits: AutoPostLimits,
        now: u64,
    ) -> Result<bool> {
        self.update(now, |state| {
            let day = now / 86_400;
            let usage = state.auto_post.entry(channel_id.to_owned()).or_default();
            if usage.day != day {
                *usage = ChannelUsage {
                    day,
                    count: 0,
                    last_at: usage.last_at,
                };
            }
            let too_soon =
                usage.count > 0 && now.saturating_sub(usage.last_at) < limits.min_interval_seconds;
            if usage.count >= limits.daily_cap || too_soon {
                return false;
            }
            usage.count += 1;
            usage.last_at = now;
            true
        })
    }
}

#[cfg(unix)]
fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write as _;
    use std::os::unix::fs::OpenOptionsExt as _;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)?;
    Ok(())
}

#[cfg(not(unix))]
fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    std::fs::write(path, bytes)?;
    Ok(())
}

/// A new draft id: 12 hex characters, unique within this process.
#[must_use]
pub fn new_draft_id(now: u64) -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let count = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.subsec_nanos());
    let seed = format!("{now}:{nanos}:{count}:{}", std::process::id());
    content_hash(&seed)[..12].to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft(id: &str, now: u64) -> Draft {
        Draft {
            id: id.to_owned(),
            guild_id: Some("g1".to_owned()),
            channel_id: "c1".to_owned(),
            reply_to: Some("m1".to_owned()),
            asked_by_id: "200".to_owned(),
            asked_by_name: "Ana".to_owned(),
            text: "the answer".to_owned(),
            created_at: now,
            expires_at: now + 100,
            review_message: None,
        }
    }

    #[test]
    fn custom_ids_round_trip_and_reject_foreign_ids() {
        for action in [
            DraftAction::Approve,
            DraftAction::Edit,
            DraftAction::Reject,
            DraftAction::Edited,
        ] {
            let id = action.custom_id("0a1b");
            assert!(id.len() <= 100);
            assert_eq!(DraftAction::parse(&id), Some((action, "0a1b")));
        }
        assert_eq!(DraftAction::parse("crumb:draft:approve:../x"), None);
        assert_eq!(DraftAction::parse("other:approve:ab"), None);
        assert_eq!(DraftAction::parse("crumb:draft:delete:ab"), None);
    }

    #[test]
    fn store_take_is_once_and_expiry_drops_drafts() {
        let workspace = tempfile::tempdir().expect("workspace");
        let store = DraftStore::in_workspace(workspace.path());
        store.insert(draft("aa", 1_000), 1_000).expect("insert");
        store.insert(draft("bb", 1_000), 1_000).expect("insert");
        assert_eq!(store.pending(1_050).expect("pending").len(), 2);
        assert!(store.take("aa", 1_050).expect("take").is_some());
        assert!(store.take("aa", 1_050).expect("take").is_none());
        // `bb` expires at 1_100.
        assert!(store.get("bb", 1_100).expect("get").is_none());
        assert_eq!(
            store.pending(1_100).expect("pending"),
            [] as [crate::discord_inbound::drafts::Draft; 0]
        );
    }

    #[cfg(unix)]
    #[test]
    fn store_file_is_private() {
        use std::os::unix::fs::PermissionsExt as _;
        let workspace = tempfile::tempdir().expect("workspace");
        let store = DraftStore::in_workspace(workspace.path());
        store.insert(draft("aa", 1), 1).expect("insert");
        let mode = std::fs::metadata(workspace.path().join(".crumb/discord-drafts.json"))
            .expect("metadata")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn auto_post_cap_interval_and_new_day() {
        let workspace = tempfile::tempdir().expect("workspace");
        let store = DraftStore::in_workspace(workspace.path());
        let limits = AutoPostLimits {
            daily_cap: 2,
            min_interval_seconds: 60,
        };
        let day = 86_400 * 10;
        assert!(store.claim_auto_post("c", limits, day).expect("claim"));
        assert!(
            !store
                .claim_auto_post("c", limits, day + 30)
                .expect("too soon")
        );
        assert!(store.claim_auto_post("c", limits, day + 61).expect("claim"));
        assert!(
            !store
                .claim_auto_post("c", limits, day + 500)
                .expect("capped")
        );
        assert!(
            store
                .claim_auto_post("other", limits, day + 500)
                .expect("own cap")
        );
        assert!(
            store
                .claim_auto_post("c", limits, day + 86_400)
                .expect("next day")
        );
    }

    #[test]
    fn payloads_never_ping_and_reply_to_the_trigger() {
        let post = channel_post("hi @everyone", Some("m1"));
        assert_eq!(post["allowed_mentions"], json!({"parse": []}));
        assert_eq!(post["message_reference"]["message_id"], "m1");
        assert!(channel_post("x", None).get("message_reference").is_none());
        let review = review_message(&draft("ab", 1));
        assert_eq!(review["allowed_mentions"], json!({"parse": []}));
        assert_eq!(
            review["components"][0]["components"][0]["custom_id"],
            "crumb:draft:approve:ab"
        );
        let content = review["content"].as_str().expect("content");
        assert!(content.contains("https://discord.com/channels/g1/c1/m1"));
        assert!(content.chars().count() <= MAX_POST_CHARS);
        assert_eq!(
            edit_modal(&draft("ab", 1))["components"][0]["components"][0]["value"],
            "the answer"
        );
        assert_ne!(new_draft_id(1), new_draft_id(1));
    }
}
