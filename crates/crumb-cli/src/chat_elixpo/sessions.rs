//! chat.elixpo sessions: `crumb chat sessions` lists them, and
//! `crumb --teleport <id>` fetches one as a session file.

use std::io::Write;
use std::path::Path;

use anyhow::{Context, Result, anyhow, bail};
use reqwest::{Method, StatusCode};
use serde::Deserialize;

use super::{ChatApi, Failure, SIGN_IN_AGAIN, TokenStore, clean, get_json, send, signed_out};
use crate::session_file::MAX_FILE_BYTES;
use crate::session_teleport::{TeleportSource, read_capped};

const NEEDS_SIGN_IN: &str = "teleporting a chat.elixpo session by its id needs sign-in to \
                             chat.elixpo: run `crumb chat login`, then try again";
const MAX_SESSION_ID: usize = 64;

/// A chat.elixpo session id: 1-64 ASCII letters, digits, `-` or `_`.
pub(crate) fn is_session_id(text: &str) -> bool {
    (1..=MAX_SESSION_ID).contains(&text.len())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

/// The chat.elixpo session `source` names: a file source that looks like a
/// session id and is not a file in `cwd`. A file of that name wins.
pub(crate) fn chat_session_id(source: &TeleportSource, cwd: &Path) -> Option<String> {
    let TeleportSource::File(path) = source else {
        return None;
    };
    let text = path.to_str().filter(|text| is_session_id(text))?;
    (!cwd.join(path).exists()).then(|| text.to_owned())
}

#[derive(Deserialize)]
struct SessionList {
    #[serde(default)]
    sessions: Vec<SessionSummary>,
}

#[derive(Deserialize)]
struct SessionSummary {
    id: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    repo: Option<String>,
    #[serde(default)]
    branch: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    updated_at_ms: Option<i64>,
}

/// `crumb chat sessions`.
pub(super) fn list(api: &ChatApi, store: &TokenStore, writer: &mut dyn Write) -> Result<()> {
    let list = get_json::<SessionList>(api, store, "/sessions")?;
    writeln!(writer, "◆ chat.elixpo sessions")?;
    let mut shown = 0;
    for session in &list.sessions {
        if !is_session_id(&session.id) {
            continue;
        }
        shown += 1;
        let title = session
            .title
            .as_deref()
            .map(clean)
            .filter(|title| !title.is_empty())
            .unwrap_or_else(|| "(untitled)".to_owned());
        writeln!(writer, "  {:<24} {title}", session.id)?;
        let mut details = Vec::new();
        if let Some(repo) = session.repo.as_deref().map(clean) {
            let branch = session.branch.as_deref().map(clean);
            details
                .push(branch.map_or_else(|| repo.clone(), |branch| format!("{repo} @ {branch}")));
        }
        if let Some(status) = session.status.as_deref().map(clean) {
            details.push(status);
        }
        if let Some(updated) = session
            .updated_at_ms
            .and_then(chrono::DateTime::from_timestamp_millis)
        {
            details.push(format!("updated {}", updated.format("%Y-%m-%d %H:%M UTC")));
        }
        if !details.is_empty() {
            writeln!(writer, "  {:<24} {}", "", details.join(" · "))?;
        }
    }
    if shown == 0 {
        writeln!(writer, "  No sessions yet")?;
    } else {
        writeln!(writer, "  Continue one here with `crumb --teleport <id>`")?;
    }
    Ok(())
}

/// Fetches `/sessions/{id}/export` with the saved sign-in.
pub(crate) fn fetch_export_by_id(id: &str) -> Result<Vec<u8>> {
    let store = TokenStore::default_store().map_err(|_| anyhow!(NEEDS_SIGN_IN))?;
    fetch_export(&ChatApi::production()?, &store, id)
}

/// Fetches one session file, at most 32 MiB, and explains each refusal.
pub(crate) fn fetch_export(api: &ChatApi, store: &TokenStore, id: &str) -> Result<Vec<u8>> {
    if !is_session_id(id) {
        bail!("`{id}` is not a chat.elixpo session id");
    }
    let token = store.load()?.context(NEEDS_SIGN_IN)?;
    let response = send(api.authorized(Method::GET, &format!("/sessions/{id}/export"), &token)?)?;
    let status = response.status();
    if status.is_success() {
        if response
            .content_length()
            .is_some_and(|length| length > MAX_FILE_BYTES)
        {
            bail!("chat session {id} is too large to move (more than 32 MiB)");
        }
        return read_capped(response, MAX_FILE_BYTES);
    }
    if status == StatusCode::UNAUTHORIZED {
        return Err(signed_out(store));
    }
    Err(export_error(id, &Failure::read(response)))
}

fn export_error(id: &str, failure: &Failure) -> anyhow::Error {
    match failure.status.as_u16() {
        401 => anyhow!(SIGN_IN_AGAIN),
        403 | 404 => anyhow!("chat session {id} was not found, or it is not yours"),
        409 => anyhow!(
            "a turn is still running on the web in chat session {id}; wait for it to finish or \
             stop it there, then try again"
        ),
        413 => anyhow!("chat session {id} is too large to move (more than 32 MiB)"),
        429 => anyhow!(
            "too many session moves: chat.elixpo allows 30 every 10 minutes. Try again in {}.",
            failure
                .retry_after
                .map_or_else(|| "a few minutes".to_owned(), wait)
        ),
        _ => anyhow!("{}", failure.describe()),
    }
}

/// A `Retry-After` wait in words.
fn wait(seconds: u64) -> String {
    match seconds {
        0 | 1 => "a second".to_owned(),
        2..=59 => format!("{seconds} seconds"),
        60..=119 => "a minute".to_owned(),
        _ => format!("{} minutes", seconds.div_ceil(60)),
    }
}
