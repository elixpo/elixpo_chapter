//! `/discord drafts`, `/discord draft <id>`, `/discord approve <id>` and
//! `/discord reject <id>` for the interactive shell.
//!
//! Milestone 1 owns the `/discord` dispatcher. It calls [`discord_subcommand`]
//! first and prints the returned text; `None` means the subcommand is not
//! one of these, so it carries on with its own (`status`, `login`, …).

use anyhow::{Result, bail};

use super::drafts::{Draft, DraftStore, MAX_POST_CHARS, closed_review};
use super::fencing::sanitize_reply;
use super::ports::{DraftChannel, PostAudit};
use super::post_reply;

/// What the terminal handlers need.
pub struct DraftDesk<'a> {
    pub store: &'a DraftStore,
    /// The REST client; `None` when no bot token is configured.
    pub channel: Option<&'a dyn DraftChannel>,
    pub audit: &'a dyn PostAudit,
    pub now: u64,
}

/// Runs a draft subcommand. `args` are the words after `/discord`.
///
/// Returns `None` for subcommands this module does not own.
#[must_use]
pub fn discord_subcommand(args: &[&str], desk: &DraftDesk<'_>) -> Option<Result<String>> {
    let result = match args {
        ["drafts"] => list(desk),
        ["draft", id] => show(desk, id),
        ["approve", id] => approve(desk, id),
        ["reject", id] => reject(desk, id),
        ["draft" | "approve" | "reject", ..] => {
            Ok(format!("Usage: /discord {} <draft id>", args[0]))
        }
        _ => return None,
    };
    Some(result)
}

fn list(desk: &DraftDesk<'_>) -> Result<String> {
    let drafts = desk.store.pending(desk.now)?;
    if drafts.is_empty() {
        return Ok("No Discord drafts are waiting.".to_owned());
    }
    let mut lines = vec![format!("{} Discord draft(s) waiting:", drafts.len())];
    for draft in &drafts {
        let preview: String = sanitize_reply(&draft.text, 60).replace('\n', " ");
        lines.push(format!(
            "  {}  {} · asked by {} · expires in {} · {}",
            draft.id,
            place(draft),
            draft.asked_by_name,
            remaining(draft, desk.now),
            preview
        ));
    }
    lines.push(
        "Show one with /discord draft <id>; post or discard with /discord approve|reject <id>."
            .to_owned(),
    );
    Ok(lines.join("\n"))
}

fn show(desk: &DraftDesk<'_>, id: &str) -> Result<String> {
    let Some(draft) = desk.store.get(id, desk.now)? else {
        bail!("no pending Discord draft `{}`", sanitize_reply(id, 20));
    };
    Ok(format!(
        "Draft {} · {} · asked by {}\n{}\n\n{}",
        draft.id,
        place(&draft),
        draft.asked_by_name,
        draft.link(),
        sanitize_reply(&draft.text, MAX_POST_CHARS)
    ))
}

fn approve(desk: &DraftDesk<'_>, id: &str) -> Result<String> {
    let Some(channel) = desk.channel else {
        bail!("the Discord bot is not set up; run `crumb discord login` first");
    };
    let Some(draft) = desk.store.take(id, desk.now)? else {
        bail!("no pending Discord draft `{}`", sanitize_reply(id, 20));
    };
    let text = draft.text.clone();
    if let Err(error) = post_reply(
        channel,
        desk.audit,
        &draft.target(),
        &text,
        "terminal-approved",
        desk.now,
    ) {
        desk.store.insert(draft, desk.now)?;
        return Err(error.context("Discord did not accept the post; the draft is still pending"));
    }
    close_review(channel, &draft, "Approved in the terminal and posted.");
    Ok(format!("Posted draft {} in {}.", draft.id, place(&draft)))
}

fn reject(desk: &DraftDesk<'_>, id: &str) -> Result<String> {
    let Some(draft) = desk.store.take(id, desk.now)? else {
        bail!("no pending Discord draft `{}`", sanitize_reply(id, 20));
    };
    if let Some(channel) = desk.channel {
        close_review(
            channel,
            &draft,
            "Rejected in the terminal. Nothing was posted.",
        );
    }
    Ok(format!("Discarded draft {}.", draft.id))
}

/// Removes the buttons from the owner's DM; best effort.
fn close_review(channel: &dyn DraftChannel, draft: &Draft, text: &str) {
    if let Some(message) = &draft.review_message {
        let _ = channel.edit_message(message, &closed_review(text));
    }
}

fn place(draft: &Draft) -> String {
    draft.guild_id.as_ref().map_or_else(
        || "a direct message".to_owned(),
        |guild| format!("server {guild}, channel {}", draft.channel_id),
    )
}

fn remaining(draft: &Draft, now: u64) -> String {
    let minutes = draft.expires_at.saturating_sub(now) / 60;
    if minutes >= 60 {
        format!("{}h", minutes / 60)
    } else {
        format!("{minutes}m")
    }
}
