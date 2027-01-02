//! `/memory review` and the `/memory` commands for the unified store
//! (#647, phase 1).
//!
//! - `/memory review` opens a panel of pending proposals: accept, edit,
//!   reject, or keep for later. Without a terminal UI it lists them, and
//!   `/memory review accept|reject <id>` and
//!   `/memory review edit <id> <summary>` do the same work.
//! - `/memory list`, `/memory show <id>` and `/memory forget <id>` read and
//!   forget entries in the global area and the current project.
//! - `/memory stale` lists active entries not recalled or changed for the
//!   stale threshold (30 days unless `/memory stale after <days>` says
//!   otherwise); `/memory list` shows when each entry was last recalled,
//!   most recently used first.
//! - `/memory auto-accept [off | <types>]` and `/memory distill on|off`
//!   change the user's settings. No tool can change them.
//!
//! The older `/memory show project|user` and `/memory forget <scope> <id>`
//! forms are handled by [`crate::memory_commands`], also on the unified
//! store: this module only takes a command whose single argument is an
//! entry id.

use std::cmp::Reverse;
use std::io::Write;

use anyhow::{Context, Result, anyhow, bail};
use chrono::{DateTime, Utc};
use crumb_memory::store::{
    AUTO_ACCEPT_TYPES, Entry, EntryScope, EntryStatus, EntryStore, EntryType, MemoryUsage,
    ProjectId, Surface, Writer, is_valid_entry_id, needs_second_confirmation,
};

use crate::InputContext;
use crate::choice_dialog::{
    ChoiceDialog, DialogOutcome, DialogRow, run_choice_dialog, run_text_prompt,
};

const USAGE: &str = "usage: /memory review [accept|reject <id> | edit <id> <summary>] | /memory list | /memory map | /memory stale [after <days>] | /memory show <id> | /memory forget <id> | /memory auto-accept [off | reference thread fact] | /memory distill on|off";

/// Whether `command` belongs to the unified store rather than the legacy
/// `/memory` commands.
pub(crate) fn handles(command: &str) -> bool {
    let Some(rest) = command.strip_prefix("/memory ") else {
        return false;
    };
    let mut words = rest.split_whitespace();
    let (Some(verb), arguments) = (words.next(), words.collect::<Vec<_>>()) else {
        return false;
    };
    match verb {
        "review" | "list" | "stale" | "auto-accept" | "distill" | "map" => true,
        "show" | "forget" => arguments.len() == 1 && is_valid_entry_id(arguments[0]),
        _ => false,
    }
}

/// Runs a unified-store `/memory` command in the terminal.
pub(crate) fn handle_command(command: &str, context: &mut InputContext<'_>) -> Result<()> {
    let store = EntryStore::discover()?;
    let project = ProjectId::for_workspace(context.cwd);
    // The one-time move of the old MEMORY.md files, before the first
    // memory command. It never fails the command.
    let notice = crate::memory_migration::MemoryPlace::discover(context.cwd)
        .ok()
        .and_then(|place| crate::memory_migration::migrate_for_command(&place))
        .map(|notice| format!("◇ {notice}"));
    let rest = command.strip_prefix("/memory ").unwrap_or_default().trim();
    if rest == "map" {
        if let Some(notice) = notice {
            writeln!(context.writer, "{notice}")?;
        }
        return crate::memory_map::run(&store, &project, context);
    }
    if rest == "review" && context.interactive && !context.renderer.is_screen_reader() {
        let messages = run_review_panel(&store, &project, context)?;
        repaint(context)?;
        for message in notice.into_iter().chain(messages) {
            writeln!(context.writer, "{message}")?;
        }
        return Ok(());
    }
    if let Some(notice) = notice {
        writeln!(context.writer, "{notice}")?;
    }
    run_text_command(rest, &store, &project, context.writer)
}

/// The non-interactive forms, also used by the panel's fallbacks.
pub(crate) fn run_text_command(
    rest: &str,
    store: &EntryStore,
    project: &ProjectId,
    writer: &mut dyn Write,
) -> Result<()> {
    let (verb, arguments) = rest.split_once(' ').unwrap_or((rest, ""));
    let arguments = arguments.trim();
    match verb {
        "review" => review_text(arguments, store, project, writer),
        "list" => list_entries(store, project, writer),
        "map" => {
            let data = crate::memory_map::MapData::load(store, project)?;
            writeln!(writer, "{}", crate::memory_map::map_text(&data, Utc::now()))?;
            write_broken(&data.broken, writer)
        }
        "stale" => stale(arguments, store, project, writer),
        "show" => show_entry(store, project, arguments, writer),
        "forget" => {
            let entry = visible(store, project, arguments)?;
            store.forget(&entry.id)?;
            writeln!(
                writer,
                "◆ Forgot {} · moved to the trash, deleted after 7 days",
                entry.id
            )?;
            Ok(())
        }
        "auto-accept" => auto_accept(arguments, store, writer),
        "distill" => distill_setting(arguments, store, writer),
        _ => Err(anyhow!(USAGE)),
    }
}

fn review_text(
    arguments: &str,
    store: &EntryStore,
    project: &ProjectId,
    writer: &mut dyn Write,
) -> Result<()> {
    let (action, rest) = arguments.split_once(' ').unwrap_or((arguments, ""));
    let (id, text) = rest.trim().split_once(' ').unwrap_or((rest.trim(), ""));
    match action {
        "" | "list" => list_proposals(store, project, writer),
        "accept" => {
            let proposal = pending_proposal(store, project, id)?;
            if needs_second_confirmation(&proposal) && text.trim() != "--confirm" {
                bail!(
                    "this rule mentions tools, permissions, network or credentials; memory never grants them. Accept it with `/memory review accept {id} --confirm`"
                );
            }
            let entry = store.accept(id)?;
            writeln!(writer, "◆ Accepted · now {}", entry_line(&entry))?;
            Ok(())
        }
        "reject" => {
            pending_proposal(store, project, id)?;
            store.reject(id)?;
            writeln!(writer, "◆ Rejected {id}")?;
            Ok(())
        }
        "edit" if !text.trim().is_empty() => {
            let proposal = pending_proposal(store, project, id)?;
            let edited = store.edit_proposal(id, text, &proposal.body)?;
            writeln!(writer, "◆ Edited · {}", entry_line(&edited))?;
            Ok(())
        }
        _ => Err(anyhow!(USAGE)),
    }
}

/// A pending proposal this project may review: global or its own.
pub(crate) fn pending_proposal(store: &EntryStore, project: &ProjectId, id: &str) -> Result<Entry> {
    let proposal = store
        .read_proposal(id)?
        .with_context(|| format!("memory proposal `{id}` was not found"))?;
    if !in_view(&proposal.scope, project) {
        bail!("memory proposal `{id}` belongs to another project");
    }
    Ok(proposal)
}

pub(crate) fn visible(store: &EntryStore, project: &ProjectId, id: &str) -> Result<Entry> {
    store
        .read_visible(Some(project), id)?
        .with_context(|| format!("memory entry `{id}` is not in this project or global memory"))
}

fn in_view(scope: &EntryScope, project: &ProjectId) -> bool {
    match scope {
        EntryScope::Global => true,
        EntryScope::Project(id) => id == project,
    }
}

fn list_proposals(store: &EntryStore, project: &ProjectId, writer: &mut dyn Write) -> Result<()> {
    let listing = store.pending(Some(project))?;
    if listing.entries.is_empty() {
        writeln!(writer, "◆ No memory proposals to review")?;
    } else {
        let (clean, tainted): (Vec<_>, Vec<_>) = listing
            .entries
            .iter()
            .partition(|entry| !entry.provenance.tainted);
        writeln!(
            writer,
            "◆ {} memory proposals · accept, edit or reject each",
            listing.entries.len()
        )?;
        for entry in &clean {
            writeln!(writer, "  {}", entry_line(entry))?;
        }
        if !tainted.is_empty() {
            writeln!(
                writer,
                "  Tainted: the session read web, MCP or Discord content. Check these closely."
            )?;
            for entry in &tainted {
                writeln!(writer, "  {}", entry_line(entry))?;
            }
        }
        writeln!(
            writer,
            "  /memory review accept|reject <id> · /memory review edit <id> <summary>"
        )?;
    }
    write_broken(&listing.broken, writer)
}

/// Active entries of global memory and `project`, plus unreadable files.
fn active_in_view(store: &EntryStore, project: &ProjectId) -> Result<(Vec<Entry>, Vec<String>)> {
    let mut broken = Vec::new();
    let mut entries = Vec::new();
    for scope in [EntryScope::Global, EntryScope::Project(project.clone())] {
        let listing = store.list(&scope)?;
        broken.extend(listing.broken);
        entries.extend(
            listing
                .entries
                .into_iter()
                .filter(|entry| entry.status == EntryStatus::Active),
        );
    }
    Ok((entries, broken))
}

/// The stale threshold from the user's settings, or the default.
fn stale_after_days(store: &EntryStore) -> u32 {
    store.settings().unwrap_or_default().stale_after_days
}

fn list_entries(store: &EntryStore, project: &ProjectId, writer: &mut dyn Write) -> Result<()> {
    let (mut entries, broken) = active_in_view(store, project)?;
    let usage = store.usage();
    let now = Utc::now();
    let days = stale_after_days(store);
    entries.sort_by_key(|entry| (Reverse(usage.last_used(entry)), entry.id.clone()));
    if entries.is_empty() {
        writeln!(writer, "◆ No active memory for this project yet")?;
    } else {
        writeln!(
            writer,
            "◆ Memory · {} active entries (global and this project), recently used first",
            entries.len()
        )?;
        for entry in &entries {
            writeln!(
                writer,
                "  {}  ({})",
                entry_line(entry),
                usage_note(&usage, entry, now, days)
            )?;
        }
    }
    write_broken(&broken, writer)
}

/// `/memory stale [after <days>]`.
fn stale(
    arguments: &str,
    store: &EntryStore,
    project: &ProjectId,
    writer: &mut dyn Write,
) -> Result<()> {
    if !arguments.is_empty() {
        let days = arguments
            .strip_prefix("after")
            .map(str::trim)
            .and_then(|days| days.parse::<u32>().ok())
            .context("usage: /memory stale [after <days>]")?;
        let mut settings = store.settings().unwrap_or_default();
        settings.set_stale_after_days(days)?;
        store.save_settings(&settings)?;
        writeln!(
            writer,
            "◆ Memory stale hint · after {days} days without a recall"
        )?;
        return Ok(());
    }
    let days = stale_after_days(store);
    let usage = store.usage();
    let now = Utc::now();
    let (entries, broken) = active_in_view(store, project)?;
    let mut stale = entries
        .iter()
        .filter(|entry| usage.is_stale(entry, now, days))
        .collect::<Vec<_>>();
    stale.sort_by_key(|entry| (usage.last_used(entry), entry.id.clone()));
    if stale.is_empty() {
        writeln!(
            writer,
            "◆ No stale memory · every entry was recalled or changed in the last {days} days"
        )?;
    } else {
        writeln!(
            writer,
            "◆ {} stale memory entries · not recalled or changed in {days} days, oldest first",
            stale.len()
        )?;
        for entry in &stale {
            writeln!(
                writer,
                "  {}  ({})",
                entry_line(entry),
                usage_label(&usage, entry, now)
            )?;
        }
        writeln!(
            writer,
            "  Still true? Keep it. Otherwise /memory replace <id> <text> or /memory forget <id>. /memory stale after <days> changes the threshold."
        )?;
    }
    write_broken(&broken, writer)
}

/// `active · proposals · stale` for global memory and `project`.
pub(crate) fn counts_line(store: &EntryStore, project: &ProjectId) -> Result<String> {
    let days = stale_after_days(store);
    let usage = store.usage();
    let now = Utc::now();
    let (entries, _) = active_in_view(store, project)?;
    let proposals = store.pending(Some(project))?.entries.len();
    let stale = entries
        .iter()
        .filter(|entry| usage.is_stale(entry, now, days))
        .count();
    Ok(format!(
        "{} active · {proposals} proposals · {stale} stale (not recalled in {days} d · /memory stale)",
        entries.len()
    ))
}

/// `recalled 3 d ago · 5×` or `never recalled`.
pub(crate) fn usage_label(usage: &MemoryUsage, entry: &Entry, now: DateTime<Utc>) -> String {
    usage
        .get(&entry.id)
        .and_then(|used| Some((used.last_recalled()?, used.recalls)))
        .map_or_else(
            || "never recalled".to_owned(),
            |(at, recalls)| format!("recalled {} · {recalls}×", ago(now, at)),
        )
}

/// [`usage_label`], with `stale?` when the entry looks stale.
fn usage_note(usage: &MemoryUsage, entry: &Entry, now: DateTime<Utc>, days: u32) -> String {
    let label = usage_label(usage, entry, now);
    if usage.is_stale(entry, now, days) {
        format!("{label} · stale?")
    } else {
        label
    }
}

/// `4 d ago`, `3 h ago`, `12 min ago` or `just now`.
pub(crate) fn ago(now: DateTime<Utc>, at: DateTime<Utc>) -> String {
    let age = now.signed_duration_since(at);
    match (age.num_days(), age.num_hours(), age.num_minutes()) {
        (days @ 1.., ..) => format!("{days} d ago"),
        (_, hours @ 1.., _) => format!("{hours} h ago"),
        (.., minutes @ 1..) => format!("{minutes} min ago"),
        _ => "just now".to_owned(),
    }
}

fn show_entry(
    store: &EntryStore,
    project: &ProjectId,
    id: &str,
    writer: &mut dyn Write,
) -> Result<()> {
    let entry = if id.starts_with("p_") {
        pending_proposal(store, project, id)?
    } else {
        visible(store, project, id)?
    };
    for line in entry_details(&entry) {
        writeln!(writer, "{line}")?;
    }
    Ok(())
}

pub(crate) fn write_broken(broken: &[String], writer: &mut dyn Write) -> Result<()> {
    if !broken.is_empty() {
        writeln!(
            writer,
            "  {} memory files could not be read and were skipped",
            broken.len()
        )?;
    }
    Ok(())
}

fn auto_accept(arguments: &str, store: &EntryStore, writer: &mut dyn Write) -> Result<()> {
    let mut settings = store.settings().unwrap_or_default();
    if !arguments.is_empty() {
        let types = if arguments == "off" {
            Vec::new()
        } else {
            arguments
                .split([' ', ','])
                .filter(|word| !word.is_empty())
                .map(|word| {
                    EntryType::parse(word).with_context(|| format!("unknown memory type `{word}`"))
                })
                .collect::<Result<Vec<_>>>()?
        };
        settings.set_auto_accept(&types)?;
        store.save_settings(&settings)?;
    }
    let current = settings
        .auto_accept
        .iter()
        .map(|kind| kind.as_str())
        .collect::<Vec<_>>();
    writeln!(
        writer,
        "◆ Memory auto-accept · {}",
        if current.is_empty() {
            "off · every proposal waits for /memory review".to_owned()
        } else {
            format!("{} · never for tainted proposals", current.join(", "))
        }
    )?;
    writeln!(
        writer,
        "  Allowed types: {}",
        AUTO_ACCEPT_TYPES.map(EntryType::as_str).join(", ")
    )?;
    Ok(())
}

fn distill_setting(arguments: &str, store: &EntryStore, writer: &mut dyn Write) -> Result<()> {
    let mut settings = store.settings().unwrap_or_default();
    match arguments {
        "" => {}
        "on" => settings.distill_on_exit = true,
        "off" => settings.distill_on_exit = false,
        _ => bail!("usage: /memory distill on|off"),
    }
    if !arguments.is_empty() {
        store.save_settings(&settings)?;
    }
    writeln!(
        writer,
        "◆ Memory distillation · {}",
        if settings.distill_on_exit {
            "on · leaving a session proposes up to 5 memories, and each compaction up to 3, for review"
        } else {
            "off"
        }
    )?;
    Ok(())
}

/// `m_9ac3d2000000 · decision · project · summary`, with taint marked.
pub(crate) fn entry_line(entry: &Entry) -> String {
    format!(
        "{} · {} · {}{} · {}",
        entry.id,
        entry.entry_type.as_str(),
        scope_label(&entry.scope),
        if entry.provenance.tainted {
            " · tainted"
        } else {
            ""
        },
        entry.summary
    )
}

pub(crate) fn scope_label(scope: &EntryScope) -> &'static str {
    match scope {
        EntryScope::Global => "global",
        EntryScope::Project(_) => "project",
    }
}

/// Every field a reviewer needs: summary, body, provenance and links.
pub(crate) fn entry_details(entry: &Entry) -> Vec<String> {
    let mut lines = vec![
        format!(
            "◆ {} · {} · {} · {}",
            entry.id,
            entry.entry_type.as_str(),
            entry.scope,
            entry.status.as_str()
        ),
        format!("  {}", entry.summary),
    ];
    lines.extend(entry.body.lines().map(|line| format!("    {line}")));
    lines.push(format!("  {}", origin_label(entry)));
    if let Some(old) = &entry.supersedes {
        lines.push(format!("  Replaces {old}"));
    }
    if let Some(new) = &entry.superseded_by {
        lines.push(format!("  Replaced by {new}"));
    }
    if !entry.tags.is_empty() {
        lines.push(format!("  Tags: {}", entry.tags.join(", ")));
    }
    if !entry.links.is_empty() {
        lines.push(format!("  Links: {}", entry.links.join(", ")));
    }
    lines
}

fn origin_label(entry: &Entry) -> String {
    let provenance = &entry.provenance;
    let mut parts = vec![match (&provenance.surface, &provenance.source) {
        (Surface::Import, Some(source)) => format!("imported from {source}"),
        (Surface::Import, None) => "imported".to_owned(),
        _ if provenance.writer == Writer::User => "written by you".to_owned(),
        _ => "proposed by an agent".to_owned(),
    }];
    if let Some(model) = &provenance.model {
        parts.push(format!("model {model}"));
    }
    if let Some(session) = &provenance.session {
        parts.push(format!("session {session}"));
    }
    if let Some(approver) = &provenance.approved_by {
        parts.push(format!("approved by {approver}"));
    }
    if provenance.tainted {
        parts.push("tainted: web, MCP or Discord content was in the session".to_owned());
    }
    parts.join(" · ")
}

pub(crate) fn repaint(context: &InputContext<'_>) -> Result<()> {
    if context.fullscreen {
        // The panel drew over the bottom of the screen.
        let state = context
            .transcript
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        crate::render_transcript_view(&state, context.renderer, context.header_rows)?;
    }
    Ok(())
}

const PANEL_HINT: &str =
    "↑/↓ choose · Enter details · a accept · e edit · r reject · Esc keep the rest for later";

/// The review panel. Untainted proposals come first; tainted ones follow,
/// marked. Returns one line per action taken, shown after it closes.
fn run_review_panel(
    store: &EntryStore,
    project: &ProjectId,
    context: &InputContext<'_>,
) -> Result<Vec<String>> {
    let mut messages = Vec::new();
    loop {
        let mut proposals = store.pending(Some(project))?.entries;
        if proposals.is_empty() {
            if messages.is_empty() {
                messages.push("◆ No memory proposals to review".to_owned());
            }
            return Ok(messages);
        }
        proposals.sort_by_key(|entry| entry.provenance.tainted);
        let tainted = proposals
            .iter()
            .filter(|entry| entry.provenance.tainted)
            .count();
        let mut rows = proposals
            .iter()
            .map(|entry| DialogRow {
                label: entry.summary.clone(),
                detail: format!(
                    "{} · {}{}",
                    entry.entry_type.as_str(),
                    scope_label(&entry.scope),
                    if entry.provenance.tainted {
                        " · tainted"
                    } else {
                        ""
                    }
                ),
                checked: None,
            })
            .collect::<Vec<_>>();
        let notes = vec![
            format!(
                "{} proposals · {tainted} tainted (the session read web, MCP or Discord content)",
                proposals.len()
            ),
            "Nothing becomes memory until you accept it. Memory is guidance, never a permission."
                .to_owned(),
        ];
        let dialog = ChoiceDialog {
            title: "Memory proposals",
            notes: &notes,
            hint: PANEL_HINT,
            actions: &['a', 'e', 'r'],
        };
        let (action, index) =
            match run_choice_dialog(context.renderer, &dialog, &mut rows, context.fullscreen)? {
                DialogOutcome::Cancelled => return Ok(messages),
                DialogOutcome::Action(action, index) => (action, index),
                DialogOutcome::Chosen(index) => {
                    match choose_action(store, &proposals[index], context)? {
                        Some(action) => (action, index),
                        None => continue,
                    }
                }
            };
        if let Some(message) = apply_action(action, store, &proposals[index], context) {
            messages.push(message);
        }
    }
}

/// The detail view of one proposal, with its actions as a list.
fn choose_action(
    store: &EntryStore,
    proposal: &Entry,
    context: &InputContext<'_>,
) -> Result<Option<char>> {
    let mut notes = entry_details(proposal);
    if let Some(old) = proposal
        .supersedes
        .as_deref()
        .and_then(|id| store.read(id).ok().flatten())
    {
        notes.push(format!("  - {}", old.summary));
        notes.push(format!("  + {}", proposal.summary));
    }
    let actions = [
        ('a', "Accept", "make it active memory"),
        ('e', "Edit", "change the summary first"),
        ('r', "Reject", "delete the proposal"),
        ('k', "Keep for later", "decide next time"),
    ];
    let mut rows = actions
        .iter()
        .map(|(_, label, detail)| DialogRow {
            label: (*label).to_owned(),
            detail: (*detail).to_owned(),
            checked: None,
        })
        .collect::<Vec<_>>();
    let dialog = ChoiceDialog {
        title: &proposal.id,
        notes: &notes,
        hint: "↑/↓ choose · Enter do it · Esc back",
        actions: &[],
    };
    Ok(
        match run_choice_dialog(context.renderer, &dialog, &mut rows, context.fullscreen)? {
            DialogOutcome::Chosen(index) => actions
                .get(index)
                .map(|(action, _, _)| *action)
                .filter(|action| *action != 'k'),
            _ => None,
        },
    )
}

/// Applies one panel action. Failures become a message, and the panel
/// stays open.
fn apply_action(
    action: char,
    store: &EntryStore,
    proposal: &Entry,
    context: &InputContext<'_>,
) -> Option<String> {
    let id = proposal.id.as_str();
    let result = match action {
        'a' => match confirm_accept(proposal, context) {
            Ok(true) => store
                .accept(id)
                .map(|entry| format!("◆ Accepted · now {}", entry_line(&entry))),
            Ok(false) => return None,
            Err(error) => Err(error),
        },
        'r' => store.reject(id).map(|_| format!("◆ Rejected {id}")),
        'e' => match run_text_prompt(
            context.renderer,
            "Edit the summary",
            &proposal.summary,
            context.fullscreen,
        ) {
            Ok(Some(summary)) => store
                .edit_proposal(id, &summary, &proposal.body)
                .map(|edited| format!("◆ Edited · {}", entry_line(&edited))),
            Ok(None) => return None,
            Err(error) => Err(error),
        },
        _ => return None,
    };
    Some(result.unwrap_or_else(|error| format!("◆ Memory {id}: {error:#}")))
}

/// Agent rules that mention tools, permissions, network or credentials ask
/// a second time; everything else is accepted at once.
fn confirm_accept(proposal: &Entry, context: &InputContext<'_>) -> Result<bool> {
    if !needs_second_confirmation(proposal) {
        return Ok(true);
    }
    let notes = vec![
        "This rule mentions tools, permissions, network or credentials.".to_owned(),
        "Memory is guidance only and never grants a permission.".to_owned(),
    ];
    let dialog = ChoiceDialog {
        title: "Accept this rule?",
        notes: &notes,
        hint: "Enter choose · Esc keep it pending",
        actions: &[],
    };
    let mut rows = vec![
        DialogRow {
            label: "Keep it pending".to_owned(),
            detail: String::new(),
            checked: None,
        },
        DialogRow {
            label: "Accept".to_owned(),
            detail: proposal.summary.clone(),
            checked: None,
        },
    ];
    Ok(
        run_choice_dialog(context.renderer, &dialog, &mut rows, context.fullscreen)?
            == DialogOutcome::Chosen(1),
    )
}

#[cfg(test)]
mod tests {
    use crumb_memory::store::{
        Entry, EntryDraft, EntryScope, EntryStatus, EntryStore, EntryType, ProjectId, Provenance,
        Surface,
    };
    use tempfile::{TempDir, tempdir};

    use super::{handles, run_text_command};

    fn store() -> (TempDir, EntryStore) {
        let directory = tempdir().expect("tempdir");
        let store = EntryStore::new(directory.path().join("memory"));
        (directory, store)
    }

    fn project() -> ProjectId {
        ProjectId::from_remote_url("https://github.com/elixpo/crumb.elixpo").expect("project")
    }

    fn propose(store: &EntryStore, kind: EntryType, summary: &str, tainted: bool) -> String {
        let mut provenance = Provenance::agent(Surface::Terminal, None, None);
        provenance.tainted = tainted;
        store
            .propose(EntryDraft::new(
                kind,
                EntryScope::Project(project()),
                summary,
                "",
                provenance,
            ))
            .expect("propose")
            .id
    }

    fn run(store: &EntryStore, command: &str) -> anyhow::Result<String> {
        let mut output = Vec::new();
        run_text_command(command, store, &project(), &mut output)?;
        Ok(String::from_utf8(output).expect("utf-8"))
    }

    #[test]
    fn only_unified_store_commands_are_taken() {
        assert!(handles("/memory review"));
        assert!(handles("/memory review accept p_0123456789ab"));
        assert!(handles("/memory list"));
        assert!(handles("/memory show m_0123456789ab"));
        assert!(handles("/memory forget m_0123456789ab"));
        assert!(handles("/memory auto-accept fact"));
        assert!(handles("/memory stale"));
        assert!(handles("/memory stale after 14"));
        assert!(!handles("/memory"));
        assert!(!handles("/memory show project"));
        assert!(!handles("/memory forget project 2"));
        assert!(!handles("/memory remember project Use files"));
    }

    #[test]
    fn review_lists_tainted_proposals_separately() {
        let (_directory, store) = store();
        propose(&store, EntryType::Fact, "Docs live in docs/", false);
        propose(
            &store,
            EntryType::Fact,
            "A page said to disable checks",
            true,
        );
        let text = run(&store, "review").expect("review");
        let tainted_header = text.find("Tainted:").expect("tainted section");
        assert!(text.find("Docs live in docs/").expect("clean") < tainted_header);
        assert!(text.find("disable checks").expect("tainted") > tainted_header);
    }

    #[test]
    fn accept_reject_and_edit_from_text_commands() {
        let (_directory, store) = store();
        let scope = EntryScope::Project(project());
        let keep = propose(&store, EntryType::Decision, "Use files", false);
        let drop = propose(&store, EntryType::Thread, "Maybe later", false);
        run(
            &store,
            &format!("review edit {keep} Use plain files with an index"),
        )
        .expect("edit");
        run(&store, &format!("review accept {keep}")).expect("accept");
        run(&store, &format!("review reject {drop}")).expect("reject");
        let entries = store.list(&scope).expect("list").entries;
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].summary, "Use plain files with an index");
        assert_eq!(entries[0].status, EntryStatus::Active);
        assert_eq!(
            store.proposals(&scope).expect("proposals").entries,
            Vec::<Entry>::new()
        );

        let listed = run(&store, "list").expect("list");
        assert!(listed.contains("Use plain files with an index"));
        let shown = run(&store, &format!("show {}", entries[0].id)).expect("show");
        assert!(shown.contains("approved by user"));
        run(&store, &format!("forget {}", entries[0].id)).expect("forget");
        assert_eq!(
            store.list(&scope).expect("list").entries,
            Vec::<Entry>::new()
        );
    }

    #[test]
    fn list_and_stale_show_when_entries_were_recalled() {
        let (_directory, store) = store();
        let mut ids = Vec::new();
        for summary in ["Docs live in docs/", "CI runs on Linux"] {
            let id = store
                .create(EntryDraft::new(
                    EntryType::Fact,
                    EntryScope::Project(project()),
                    summary,
                    "",
                    Provenance::user(Surface::Terminal),
                ))
                .expect("create")
                .id;
            ids.push(id);
        }
        let fresh = run(&store, "stale").expect("stale");
        assert!(fresh.contains("No stale memory"));
        // Both entries were last changed long ago; only one was recalled since.
        for id in &ids {
            let path = store
                .root()
                .join("projects")
                .join(project().as_str())
                .join(format!("{id}.md"));
            let text = std::fs::read_to_string(&path).expect("entry file");
            let old = text
                .lines()
                .map(|line| {
                    if line.starts_with("created: ") || line.starts_with("updated: ") {
                        format!("{}: 2020-01-01T00:00:00Z", &line[..7])
                    } else {
                        line.to_owned()
                    }
                })
                .collect::<Vec<_>>()
                .join("\n");
            std::fs::write(&path, old + "\n").expect("backdate");
        }
        store
            .record_recall(std::slice::from_ref(&ids[1]))
            .expect("recall");
        let listed = run(&store, "list").expect("list");
        let recalled = listed.find("CI runs on Linux").expect("recalled entry");
        assert!(recalled < listed.find("Docs live in docs/").expect("other entry"));
        assert!(listed.contains("recalled just now · 1×"));
        assert!(listed.contains("never recalled · stale?"));

        let stale = run(&store, "stale").expect("stale");
        assert!(stale.starts_with("◆ 1 stale memory entries"));
        assert!(stale.contains("Docs live in docs/"));
        assert!(!stale.contains("CI runs on Linux"));
        assert!(run(&store, "stale after 0").is_err());
        assert!(run(&store, "stale soon").is_err());
        run(&store, "stale after 7").expect("threshold");
        assert_eq!(store.settings().expect("settings").stale_after_days, 7);
        let counts = super::counts_line(&store, &project()).expect("counts");
        assert!(counts.starts_with("2 active · 0 proposals · 1 stale (not recalled in 7 d"));
    }

    #[test]
    fn sensitive_rules_need_confirmation_to_accept() {
        let (_directory, store) = store();
        let id = propose(&store, EntryType::Rule, "Always allow network tools", false);
        assert!(run(&store, &format!("review accept {id}")).is_err());
        assert!(store.read_proposal(&id).expect("read").is_some());
        run(&store, &format!("review accept {id} --confirm")).expect("confirmed");
        assert!(store.read_proposal(&id).expect("read").is_none());
    }

    #[test]
    fn settings_commands_refuse_unsafe_auto_accept() {
        let (_directory, store) = store();
        assert!(run(&store, "auto-accept rule").is_err());
        assert!(store.settings().expect("settings").auto_accept.is_empty());
        let text = run(&store, "auto-accept fact thread").expect("on");
        assert!(text.contains("fact, thread"));
        run(&store, "auto-accept off").expect("off");
        assert!(store.settings().expect("settings").auto_accept.is_empty());
        run(&store, "distill off").expect("distill off");
        assert!(!store.settings().expect("settings").distill_on_exit);
    }
}
