//! The owner's pending Discord drafts as ACP extension methods (#572).
//!
//! When `crumb discord serve` drafts a reply, the owner approves, edits or
//! rejects it. The terminal does that with `/discord approve`; an editor does
//! it with these `_crumb/discord/*` requests, which the ACP spec reserves for
//! extensions (names that start with `_`):
//!
//! - `_crumb/discord/drafts` → `{drafts: [{id, server, channel, author,
//!   preview, text, expiresAt, link?}]}`, `expiresAt` in Unix milliseconds;
//! - `_crumb/discord/approve {id}` → `{}`;
//! - `_crumb/discord/edit {id, text}` → `{}`, posting the edited text;
//! - `_crumb/discord/reject {id}` → `{}`.
//!
//! Crumb sends the notification `_crumb/discord/drafts_changed` (no params)
//! when drafts are added, posted, rejected or expire. Support is advertised in
//! `initialize` as `agentCapabilities._meta["com.elixpo.crumb/discord-drafts"]`,
//! true only when a draft store exists, that is when a Discord bot token is
//! configured.

use anyhow::Result;
use serde_json::{Map, Value, json};

use super::{INVALID_PARAMS, METHOD_NOT_FOUND, internal};

/// The `_meta` key in `agentCapabilities` that advertises the methods.
pub(crate) const CAPABILITY: &str = "com.elixpo.crumb/discord-drafts";
/// The prefix of every Discord draft method.
pub(crate) const METHOD_PREFIX: &str = "_crumb/discord/";
/// The notification sent when the pending drafts change.
pub(crate) const CHANGED: &str = "_crumb/discord/drafts_changed";

/// Discord rejects messages longer than this many characters.
const MAX_MESSAGE_CHARS: usize = 2000;
/// How many characters of a draft its one-line preview keeps.
const PREVIEW_CHARS: usize = 80;

/// One reply waiting for the owner's decision.
#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(
    not(test),
    allow(dead_code, reason = "built by the milestone 3 draft store")
)]
pub(crate) struct DiscordDraft {
    pub id: String,
    /// The server's name, or a label such as "Direct message".
    pub server: String,
    pub channel: String,
    /// Who asked: the display name of the message's author.
    pub author: String,
    pub text: String,
    /// When the draft expires, in milliseconds since the Unix epoch.
    pub expires_at_ms: u64,
    /// A link to the message that asked, when there is one.
    pub link: Option<String>,
}

/// The owner's pending drafts, as `crumb discord serve` keeps them.
///
/// Every action is the owner's own choice, exactly as `/discord approve`,
/// `/discord reject` and an edit in the terminal are. Posting goes through the
/// store's one posting path, so it is written to the audit log and is sent
/// with empty `allowed_mentions`.
pub(crate) trait DraftStore {
    /// The drafts still pending, oldest first; expired ones are left out.
    fn list(&self) -> Result<Vec<DiscordDraft>>;
    /// Posts draft `id` as it is.
    fn approve(&mut self, id: &str) -> Result<()>;
    /// Posts `text` in place of draft `id`'s text.
    fn edit_and_post(&mut self, id: &str, text: &str) -> Result<()>;
    /// Drops draft `id` without posting.
    fn reject(&mut self, id: &str) -> Result<()>;
    /// Whether the drafts changed since the last call.
    fn take_changed(&mut self) -> bool;
}

/// Adds the capability to an `initialize` result and returns it.
pub(crate) fn advertise(result: &mut Value, supported: bool) -> bool {
    let capabilities = &mut result["agentCapabilities"];
    if !capabilities.get("_meta").is_some_and(Value::is_object) {
        capabilities["_meta"] = Value::Object(Map::new());
    }
    capabilities["_meta"][CAPABILITY] = Value::Bool(supported);
    supported
}

/// The `drafts_changed` notification.
pub(crate) fn changed_notification() -> Value {
    json!({"jsonrpc": "2.0", "method": CHANGED, "params": {}})
}

/// Answers one `_crumb/discord/*` request.
pub(crate) fn request(
    store: &mut dyn DraftStore,
    method: &str,
    params: &Value,
) -> Result<Value, (i64, String)> {
    let done = match method.strip_prefix(METHOD_PREFIX) {
        Some("drafts") => {
            let drafts = store.list().map_err(|error| internal(&error))?;
            return Ok(json!({"drafts": drafts.iter().map(draft_json).collect::<Vec<_>>()}));
        }
        Some("approve") => store.approve(&id_param(params)?),
        Some("edit") => {
            let id = id_param(params)?;
            let text = text_param(params)?;
            store.edit_and_post(&id, &text)
        }
        Some("reject") => store.reject(&id_param(params)?),
        _ => return Err((METHOD_NOT_FOUND, format!("method not found: {method}"))),
    };
    done.map(|()| json!({})).map_err(|error| internal(&error))
}

fn draft_json(draft: &DiscordDraft) -> Value {
    let mut value = json!({
        "id": draft.id,
        "server": draft.server,
        "channel": draft.channel,
        "author": draft.author,
        "preview": preview(&draft.text),
        "text": draft.text,
        "expiresAt": draft.expires_at_ms,
    });
    if let Some(link) = &draft.link {
        value["link"] = Value::from(link.as_str());
    }
    value
}

/// The draft's first non-empty line, shortened to [`PREVIEW_CHARS`].
fn preview(text: &str) -> String {
    let line = text.lines().map(str::trim).find(|line| !line.is_empty());
    let line = line.unwrap_or_default();
    if line.chars().count() <= PREVIEW_CHARS {
        return line.to_owned();
    }
    let mut short: String = line.chars().take(PREVIEW_CHARS - 1).collect();
    short.push('…');
    short
}

fn id_param(params: &Value) -> Result<String, (i64, String)> {
    params
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| (INVALID_PARAMS, "id is required".to_owned()))
}

fn text_param(params: &Value) -> Result<String, (i64, String)> {
    let text = params
        .get("text")
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
        .ok_or_else(|| (INVALID_PARAMS, "text is required".to_owned()))?;
    if text.chars().count() > MAX_MESSAGE_CHARS {
        return Err((
            INVALID_PARAMS,
            format!("text is longer than Discord's {MAX_MESSAGE_CHARS} characters"),
        ));
    }
    Ok(text.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn previews_keep_the_first_line_and_shorten_it() {
        assert_eq!(preview("\n  hello there \nsecond"), "hello there");
        let long = "x".repeat(200);
        let short = preview(&long);
        assert_eq!(short.chars().count(), PREVIEW_CHARS);
        assert!(short.ends_with('…'));
        assert_eq!(preview(""), "");
    }

    #[test]
    fn advertising_keeps_other_meta_keys() {
        let mut result = json!({"agentCapabilities": {"_meta": {"other": 1}}});
        assert!(advertise(&mut result, true));
        assert_eq!(result["agentCapabilities"]["_meta"]["other"], 1);
        assert_eq!(result["agentCapabilities"]["_meta"][CAPABILITY], true);
        let mut result = json!({"agentCapabilities": {}});
        assert!(!advertise(&mut result, false));
        assert_eq!(result["agentCapabilities"]["_meta"][CAPABILITY], false);
    }
}
