//! The older `/memory` command forms, now on the unified store (#647).
//!
//! Nothing here writes the old `MEMORY.md` files. The forms map as follows:
//!
//! | Old form | Now |
//! | --- | --- |
//! | `/memory remember [project\|user\|global] <text>` | a user-written entry; type inferred |
//! | `/memory show` | `/memory list` |
//! | `/memory show project\|user\|global` | the active entries of that area, numbered |
//! | `/memory inspect <scope> <id>` | `/memory show <id>` |
//! | `/memory forget <scope> <id\|number>` | `/memory forget <id>` (to the trash) |
//! | `/memory replace <scope> <id> <text>` | a correction that supersedes the entry |
//! | `/memory tag\|untag <scope> <id> <tag>` | a correction with the tag added or removed |
//! | `/memory search <words>` | searches summaries, bodies and tags |
//! | `/memory status` | counts (active, proposals, stale), and what happened to the old files |
//! | `/memory compact\|conflicts\|resolve\|repair` | retired, with a pointer to the above |
//!
//! The new forms (`list`, `stale`, `show <id>`, `forget <id>`, `review`,
//! `auto-accept`, `distill`) go to [`crate::memory_review`].

use std::io::Write;

use anyhow::{Context, Result, anyhow, bail};
use crumb_memory::MemoryScope;
use crumb_memory::store::{
    Entry, EntryDraft, EntryScope, EntryStatus, EntryType, MemoryUsage, Provenance, Surface,
    Writer, is_valid_entry_id, split_content,
};

use crate::memory_migration::MemoryPlace;
use crate::memory_review::{
    ago, counts_line, entry_line, run_text_command, usage_label, visible, write_broken,
};
use crate::table;

const USAGE: &str = "usage: /memory [status | list | stale [after <days>] | show [<id> | project | global] | remember [project|global] <text> | forget <id> | replace <id> <text> | tag|untag <id> <tag> | search <words> | review | auto-accept | distill on|off]";

/// The type of a `/memory remember` entry: a `rule` when the text reads as
/// an instruction, otherwise a `fact`. The heuristic is shared with
/// `crumb memory import`; see [`crumb_memory::store::infer_entry_type`].
pub(crate) fn infer_entry_type(text: &str) -> EntryType {
    crumb_memory::store::infer_entry_type(text)
}

/// Runs a `/memory` command on the unified store.
pub(crate) fn run(command: &str, place: &MemoryPlace, writer: &mut dyn Write) -> Result<()> {
    let rest = command.strip_prefix("/memory").unwrap_or_default().trim();
    let (verb, arguments) = rest
        .split_once(char::is_whitespace)
        .map_or((rest, ""), |(verb, arguments)| (verb, arguments.trim()));
    let store = &place.store;
    match verb {
        "" | "status" => status(place, writer),
        "remember" => remember(arguments, place, writer),
        "show" if arguments.is_empty() => run_text_command("list", store, &place.project, writer),
        "show" | "inspect" if !is_valid_entry_id(arguments) => {
            let (scope, id) = split_scope(arguments, place)?;
            match id {
                "" if verb == "show" => list_area(&scope, place, writer),
                id if is_valid_entry_id(id) => {
                    run_text_command(&format!("show {id}"), store, &place.project, writer)
                }
                _ => Err(anyhow!(USAGE)),
            }
        }
        "forget" if !is_valid_entry_id(arguments) => forget_scoped(arguments, place, writer),
        "replace" => correct(arguments, place, Correction::Replace, writer),
        "tag" => correct(arguments, place, Correction::Tag, writer),
        "untag" => correct(arguments, place, Correction::Untag, writer),
        "search" if !arguments.is_empty() => search(arguments, place, writer),
        "compact" | "conflicts" | "resolve" | "repair" => {
            writeln!(
                writer,
                "◆ `/memory {verb}` worked on the old MEMORY.md files, which Crumb no longer writes."
            )?;
            writeln!(
                writer,
                "  Corrections now keep their history: use /memory replace <id> <text>, or /memory forget <id>."
            )?;
            Ok(())
        }
        "list" | "stale" | "show" | "inspect" | "forget" | "review" | "auto-accept" | "distill" => {
            let rest = rest.replacen("inspect", "show", 1);
            run_text_command(&rest, store, &place.project, writer)
        }
        _ => Err(anyhow!(USAGE)),
    }
}

/// `project`, `user` or `global` as an area of the store.
fn parse_scope(word: &str, place: &MemoryPlace) -> Option<EntryScope> {
    match word {
        "project" => Some(EntryScope::Project(place.project.clone())),
        "user" | "global" => Some(EntryScope::Global),
        _ => None,
    }
}

/// Splits `<scope> <rest>`; a missing scope is fine when the rest is an id.
fn split_scope<'a>(arguments: &'a str, place: &MemoryPlace) -> Result<(EntryScope, &'a str)> {
    let (first, rest) = arguments
        .split_once(char::is_whitespace)
        .map_or((arguments, ""), |(first, rest)| (first, rest.trim()));
    let scope = parse_scope(first, place)
        .with_context(|| format!("memory scope must be `project` or `global`; {USAGE}"))?;
    Ok((scope, rest))
}

fn remember(arguments: &str, place: &MemoryPlace, writer: &mut dyn Write) -> Result<()> {
    let (first, rest) = arguments
        .split_once(char::is_whitespace)
        .map_or((arguments, ""), |(first, rest)| (first, rest.trim()));
    let (scope, text) = match parse_scope(first, place) {
        Some(scope) => (scope, rest),
        None if place.in_project => (EntryScope::Project(place.project.clone()), arguments),
        None => (EntryScope::Global, arguments),
    };
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        bail!("usage: /memory remember [project|global] <text>");
    }
    let (summary, body) = split_content(&text);
    if let Some(existing) = active_entries(&scope, place)?
        .into_iter()
        .find(|entry| entry.summary == summary && entry.body == body)
    {
        writeln!(writer, "◆ Already remembered · {}", entry_line(&existing))?;
        return Ok(());
    }
    let entry = place.store.create(EntryDraft::new(
        infer_entry_type(&text),
        scope,
        summary,
        body,
        Provenance::user(Surface::Terminal),
    ))?;
    writeln!(writer, "◆ Remembered · {}", entry_line(&entry))?;
    writeln!(
        writer,
        "  Saved in {} · secrets are refused · /memory forget {} undoes it",
        place.store.root().display(),
        entry.id
    )?;
    Ok(())
}

/// Active entries of one area, in the order `/memory show <scope>` numbers
/// them.
fn active_entries(scope: &EntryScope, place: &MemoryPlace) -> Result<Vec<Entry>> {
    Ok(place
        .store
        .list(scope)?
        .entries
        .into_iter()
        .filter(|entry| entry.status == EntryStatus::Active)
        .collect())
}

fn list_area(scope: &EntryScope, place: &MemoryPlace, writer: &mut dyn Write) -> Result<()> {
    let listing = place.store.list(scope)?;
    let name = match scope {
        EntryScope::Global => "Global",
        EntryScope::Project(_) => "Project",
    };
    let entries = listing
        .entries
        .iter()
        .filter(|entry| entry.status == EntryStatus::Active)
        .collect::<Vec<_>>();
    if entries.is_empty() {
        writeln!(writer, "◆ {name} memory · no active entries")?;
    } else {
        writeln!(writer, "◆ {name} memory · {} active entries", entries.len())?;
    }
    for (index, entry) in entries.iter().enumerate() {
        writeln!(writer, "  {}. {}", index + 1, entry_line(entry))?;
    }
    write_broken(&listing.broken, writer)
}

/// `/memory forget <scope> <id|number>`: the number is the one
/// `/memory show <scope>` prints.
fn forget_scoped(arguments: &str, place: &MemoryPlace, writer: &mut dyn Write) -> Result<()> {
    let (scope, target) = split_scope(arguments, place)?;
    let id = if is_valid_entry_id(target) {
        target.to_owned()
    } else {
        let number = target
            .parse::<usize>()
            .ok()
            .filter(|number| *number > 0)
            .context("memory target must be an entry id or the number /memory show prints")?;
        active_entries(&scope, place)?
            .get(number - 1)
            .map(|entry| entry.id.clone())
            .with_context(|| format!("there is no memory number {number} in that area"))?
    };
    run_text_command(
        &format!("forget {id}"),
        &place.store,
        &place.project,
        writer,
    )
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Correction {
    Replace,
    Tag,
    Untag,
}

/// `replace`, `tag` and `untag`: each writes a correction that supersedes
/// the entry, so its history is kept. The old `<scope>` word is optional.
fn correct(
    arguments: &str,
    place: &MemoryPlace,
    correction: Correction,
    writer: &mut dyn Write,
) -> Result<()> {
    let arguments = match arguments.split_once(char::is_whitespace) {
        Some((first, rest)) if parse_scope(first, place).is_some() => rest.trim(),
        _ => arguments,
    };
    let (id, value) = arguments
        .split_once(char::is_whitespace)
        .map(|(id, value)| (id, value.trim()))
        .filter(|(id, value)| is_valid_entry_id(id) && !value.is_empty())
        .with_context(|| format!("this command needs an entry id and a value; {USAGE}"))?;
    let old = visible(&place.store, &place.project, id)?;
    let mut draft = EntryDraft::new(
        old.entry_type,
        old.scope.clone(),
        old.summary.clone(),
        old.body.clone(),
        Provenance::user(Surface::Terminal),
    );
    draft.tags.clone_from(&old.tags);
    draft.links.clone_from(&old.links);
    draft.pinned = old.pinned;
    let has_tag = old.tags.iter().any(|tag| tag.eq_ignore_ascii_case(value));
    match correction {
        Correction::Replace => {
            let text = value.split_whitespace().collect::<Vec<_>>().join(" ");
            (draft.summary, draft.body) = split_content(&text);
        }
        Correction::Tag if has_tag => {
            writeln!(writer, "◆ {id} already has tag `{value}`")?;
            return Ok(());
        }
        Correction::Untag if !has_tag => {
            writeln!(writer, "◆ {id} has no tag `{value}`")?;
            return Ok(());
        }
        Correction::Tag => draft.tags.push(value.to_owned()),
        Correction::Untag => draft.tags.retain(|tag| !tag.eq_ignore_ascii_case(value)),
    }
    let entry = place.store.update(id, draft)?;
    writeln!(writer, "◆ {id} corrected · now {}", entry_line(&entry))?;
    Ok(())
}

fn search(query: &str, place: &MemoryPlace, writer: &mut dyn Write) -> Result<()> {
    let words = query
        .split_whitespace()
        .map(str::to_lowercase)
        .collect::<Vec<_>>();
    let mut hits = Vec::new();
    for scope in [
        EntryScope::Global,
        EntryScope::Project(place.project.clone()),
    ] {
        for entry in active_entries(&scope, place)? {
            let text =
                format!("{} {} {}", entry.summary, entry.body, entry.tags.join(" ")).to_lowercase();
            let score = words.iter().filter(|word| text.contains(*word)).count();
            if score > 0 {
                hits.push((score, entry));
            }
        }
    }
    hits.sort_by(|left, right| right.0.cmp(&left.0).then(left.1.id.cmp(&right.1.id)));
    writeln!(writer, "◆ Memory search · {query}")?;
    if hits.is_empty() {
        writeln!(writer, "  No matching memory")?;
    }
    for (_, entry) in hits.iter().take(20) {
        writeln!(writer, "  {}", entry_line(entry))?;
    }
    Ok(())
}

fn status(place: &MemoryPlace, writer: &mut dyn Write) -> Result<()> {
    writeln!(writer, "◆ Memory · {}", place.store.root().display())?;
    writeln!(writer, "  {}", counts_line(&place.store, &place.project)?)?;
    let now = chrono::Utc::now();
    let usage = place.store.usage();
    let mut broken = Vec::new();
    for (name, scope) in [
        ("Global", EntryScope::Global),
        ("This project", EntryScope::Project(place.project.clone())),
    ] {
        let listing = place.store.list(&scope)?;
        broken.extend(listing.broken);
        let entries = listing
            .entries
            .iter()
            .filter(|entry| entry.status == EntryStatus::Active)
            .collect::<Vec<_>>();
        writeln!(writer, "\n  {name} · {} active entries", entries.len())?;
        if entries.is_empty() {
            writeln!(writer, "    nothing yet · /memory remember <text>")?;
        } else {
            write_entries(&entries, now, Some(&usage), writer)?;
        }
    }
    let pending = place.store.pending(Some(&place.project))?;
    broken.extend(pending.broken);
    writeln!(
        writer,
        "\n  {} proposals waiting · /memory review",
        pending.entries.len()
    )?;
    if !pending.entries.is_empty() {
        write_entries(
            &pending.entries.iter().collect::<Vec<_>>(),
            now,
            None,
            writer,
        )?;
    }
    write_broken(&broken, writer)?;
    for (name, scope, path) in [
        ("user", MemoryScope::User, place.legacy.user.path()),
        ("project", MemoryScope::Project, place.legacy.project.path()),
    ] {
        let state = if place.memory_migrated(scope) {
            "moved to the store"
        } else if path.exists() {
            "not moved yet, still read as before"
        } else {
            continue;
        };
        writeln!(
            writer,
            "  Old {name} MEMORY.md · {state} · {}",
            path.display()
        )?;
    }
    writeln!(
        writer,
        "\n  Models read memory as context, never as permission."
    )?;
    Ok(())
}

/// Entries as a table with where each came from and, for active entries
/// (`usage` given), when each was last recalled.
fn write_entries(
    entries: &[&Entry],
    now: chrono::DateTime<chrono::Utc>,
    usage: Option<&MemoryUsage>,
    writer: &mut dyn Write,
) -> Result<()> {
    let rows = entries
        .iter()
        .map(|entry| {
            let age = ago(now, entry.created);
            let used = usage.map_or_else(
                || "not active yet".to_owned(),
                |usage| usage_label(usage, entry, now),
            );
            let author = match entry.provenance.writer {
                Writer::User => "you",
                Writer::Agent => "agent",
            };
            let mut notes = Vec::new();
            if entry.pinned {
                notes.push("pinned".to_owned());
            }
            if entry.provenance.tainted {
                notes.push("tainted".to_owned());
            }
            notes.extend(entry.tags.iter().map(|tag| format!("#{tag}")));
            vec![
                entry.entry_type.as_str().to_owned(),
                entry.summary.clone(),
                author.to_owned(),
                age,
                used,
                notes.join(" "),
                entry.id.clone(),
            ]
        })
        .collect::<Vec<_>>();
    writeln!(
        writer,
        "{}",
        table::render(
            &["Type", "Summary", "By", "Added", "Used", "Notes", "Id"],
            &rows,
            table::terminal_width()
        )
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::memory_migration::tests::temp_place;

    fn run_ok(command: &str, place: &MemoryPlace) -> String {
        let mut output = Vec::new();
        run(command, place, &mut output).expect(command);
        String::from_utf8(output).expect("utf-8")
    }

    #[test]
    fn the_type_heuristic_tells_rules_from_facts() {
        for rule in [
            "Use tabs for indentation",
            "Never push to main directly",
            "Don’t add new crates without asking",
            "Run cargo fmt before committing",
            "Commits must be signed",
            "PR titles should be short",
            "please keep answers short",
        ] {
            assert_eq!(infer_entry_type(rule), EntryType::Rule, "{rule}");
        }
        for fact in [
            "Debian packaging tracks debcargo-conf",
            "The release branch is cut on Fridays",
            "CI runs clippy 1.100",
            "Docs live in docs/",
        ] {
            assert_eq!(infer_entry_type(fact), EntryType::Fact, "{fact}");
        }
    }

    #[test]
    fn remember_writes_the_store_and_not_the_old_file() {
        let (_directory, place) = temp_place();
        let output = run_ok("/memory remember Run the workspace merge gate", &place);
        assert!(output.contains("◆ Remembered"));
        assert!(output.contains("rule · project"));
        assert!(!place.legacy.project.path().exists());
        assert!(!place.legacy.user.path().exists());
        let project = EntryScope::Project(place.project.clone());
        let entries = active_entries(&project, &place).expect("entries");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].summary, "Run the workspace merge gate");
        assert_eq!(entries[0].provenance.surface, Surface::Terminal);

        let again = run_ok(
            "/memory remember project Run the workspace merge gate",
            &place,
        );
        assert!(again.contains("Already remembered"));
        let global = run_ok("/memory remember user The laptop runs Debian", &place);
        assert!(global.contains("fact · global"));
        assert!(!place.legacy.user.path().exists());
    }

    #[test]
    fn remember_defaults_to_global_outside_a_project() {
        let (_directory, mut place) = temp_place();
        place.in_project = false;
        let output = run_ok("/memory remember Prefers short answers", &place);
        assert!(output.contains("· global ·"));
    }

    #[test]
    fn remember_refuses_secrets_without_echoing_them() {
        let (_directory, place) = temp_place();
        let token = ["ghp_", "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5"].concat();
        let mut output = Vec::new();
        let error = run(
            &format!("/memory remember project The token is {token}"),
            &place,
            &mut output,
        )
        .expect_err("refused");
        assert!(!format!("{error:#}").contains(&token));
        assert!(!String::from_utf8(output).expect("utf-8").contains(&token));
        assert!(!place.legacy.project.path().exists());
    }

    #[test]
    fn old_forms_map_onto_the_store() {
        let (_directory, place) = temp_place();
        run_ok("/memory remember project Use tabs for indentation", &place);
        run_ok(
            "/memory remember project Releases are cut on Fridays",
            &place,
        );
        let listing = run_ok("/memory show project", &place);
        assert!(listing.contains("◆ Project memory · 2 active entries"));
        assert!(listing.contains("  1. m_"));
        let project = EntryScope::Project(place.project.clone());
        let first = active_entries(&project, &place)
            .expect("entries")
            .into_iter()
            .find(|entry| entry.summary.contains("tabs"))
            .expect("tabs entry");

        let inspect = run_ok(&format!("/memory inspect project {}", first.id), &place);
        assert!(inspect.contains(&first.summary));
        let tagged = run_ok(&format!("/memory tag project {} style", first.id), &place);
        assert!(tagged.contains("corrected"));
        let entries = active_entries(&project, &place).expect("entries");
        let retagged = entries
            .iter()
            .find(|entry| entry.supersedes.as_deref() == Some(first.id.as_str()))
            .expect("correction");
        assert_eq!(retagged.tags, vec!["style".to_owned()]);
        assert!(run_ok("/memory search tabs", &place).contains(&retagged.id));

        run_ok(
            &format!("/memory replace project {} Use four spaces", retagged.id),
            &place,
        );
        run_ok("/memory forget project 1", &place);
        let left = active_entries(&project, &place).expect("entries");
        assert_eq!(left.len(), 1);
        assert!(run_ok("/memory compact project", &place).contains("no longer writes"));
        assert!(run_ok("/memory status", &place).contains("1 active entries"));
        assert!(!place.legacy.project.path().exists());
    }

    #[test]
    fn old_files_are_untouched_by_commands() {
        let (_directory, place) = temp_place();
        place
            .legacy
            .project
            .remember_approved("Uses cargo workspaces")
            .expect("old record");
        let before = fs::read(place.legacy.project.path()).expect("bytes");
        run_ok("/memory remember project Avoid unsafe code", &place);
        run_ok("/memory show project", &place);
        run_ok("/memory status", &place);
        assert_eq!(
            fs::read(place.legacy.project.path()).expect("bytes"),
            before
        );
    }
}
