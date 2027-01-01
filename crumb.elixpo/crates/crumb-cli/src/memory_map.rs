//! `/memory map`: every active memory of the global area and this project
//! as a tree, scope, then type, then entry, with how each is used, pins,
//! taint and links. In a terminal it opens as a list to move through with
//! the arrow keys; Enter shows the chosen entry in full. Elsewhere it
//! prints the same tree.

use std::cmp::Reverse;

use anyhow::Result;
use chrono::{DateTime, Utc};
use crumb_memory::store::{Entry, EntryScope, EntryStore, EntryType, MemoryUsage, ProjectId};

use crate::InputContext;
use crate::choice_dialog::{ChoiceDialog, DialogOutcome, DialogRow, run_choice_dialog};
use crate::memory_review::{ago, entry_details, write_broken};

/// One row of the map: its tree line, the usage shown beside it, and the
/// entry it stands for, when it is one.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct MapRow {
    pub label: String,
    pub detail: String,
    pub entry: Option<usize>,
}

/// Everything the map shows, read once.
pub(crate) struct MapData {
    pub entries: Vec<Entry>,
    pub usage: MemoryUsage,
    pub proposals: usize,
    pub stale_after_days: u32,
    pub broken: Vec<String>,
}

impl MapData {
    pub(crate) fn load(store: &EntryStore, project: &ProjectId) -> Result<Self> {
        let mut entries = Vec::new();
        let mut broken = Vec::new();
        for scope in [EntryScope::Global, EntryScope::Project(project.clone())] {
            let listing = store.list(&scope)?;
            broken.extend(listing.broken);
            entries.extend(
                listing
                    .entries
                    .into_iter()
                    .filter(|entry| entry.status == crumb_memory::store::EntryStatus::Active),
            );
        }
        Ok(Self {
            entries,
            usage: store.usage(),
            proposals: store
                .pending(Some(project))
                .map(|pending| pending.entries.len())
                .unwrap_or_default(),
            stale_after_days: store.settings().unwrap_or_default().stale_after_days,
            broken,
        })
    }
}

/// `Memory map · 12 active · 2 proposals · 3 stale`.
pub(crate) fn summary(data: &MapData, now: DateTime<Utc>) -> String {
    let stale = data
        .entries
        .iter()
        .filter(|entry| data.usage.is_stale(entry, now, data.stale_after_days))
        .count();
    let mut parts = vec![format!("{} active", data.entries.len())];
    if data.proposals > 0 {
        parts.push(format!("{} to review", data.proposals));
    }
    if stale > 0 {
        parts.push(format!("{stale} stale"));
    }
    format!("Memory map · {}", parts.join(" · "))
}

/// The tree: one row per scope and type that has entries, then its
/// entries, most recently used first.
pub(crate) fn map_rows(data: &MapData, now: DateTime<Utc>) -> Vec<MapRow> {
    let scopes = [("Global", true), ("This project", false)];
    let mut rows = Vec::new();
    for (scope_index, (name, global)) in scopes.into_iter().enumerate() {
        let in_scope = |entry: &&Entry| matches!(entry.scope, EntryScope::Global) == global;
        let count = data.entries.iter().filter(in_scope).count();
        rows.push(MapRow {
            label: format!("◆ {name}"),
            detail: format!("{count} {}", if count == 1 { "entry" } else { "entries" }),
            entry: None,
        });
        let types = EntryType::ALL
            .into_iter()
            .filter(|kind| {
                data.entries
                    .iter()
                    .filter(in_scope)
                    .any(|entry| entry.entry_type == *kind)
            })
            .collect::<Vec<_>>();
        if types.is_empty() {
            rows.push(MapRow {
                label: "└─ nothing saved yet".to_owned(),
                detail: String::new(),
                entry: None,
            });
        }
        for (type_index, kind) in types.iter().enumerate() {
            let last_type = type_index + 1 == types.len();
            type_rows(data, now, (*kind, last_type), &in_scope, &mut rows);
        }
        if scope_index == 0 {
            rows.push(MapRow {
                label: String::new(),
                detail: String::new(),
                entry: None,
            });
        }
    }
    rows
}

fn type_rows(
    data: &MapData,
    now: DateTime<Utc>,
    (kind, last_type): (EntryType, bool),
    in_scope: &dyn Fn(&&Entry) -> bool,
    rows: &mut Vec<MapRow>,
) {
    let mut members = data
        .entries
        .iter()
        .enumerate()
        .filter(|(_, entry)| in_scope(entry) && entry.entry_type == kind)
        .collect::<Vec<_>>();
    members.sort_by_key(|(_, entry)| (Reverse(data.usage.last_used(entry)), entry.id.clone()));
    rows.push(MapRow {
        label: format!("{} {}", if last_type { "└─" } else { "├─" }, kind.as_str()),
        detail: members.len().to_string(),
        entry: None,
    });
    let stem = if last_type { "   " } else { "│  " };
    for (position, (index, entry)) in members.iter().enumerate() {
        let branch = if position + 1 == members.len() {
            "└─"
        } else {
            "├─"
        };
        rows.push(MapRow {
            label: format!(
                "{stem}{branch} {} {}",
                marker(data, entry, now),
                entry.summary
            ),
            detail: entry_usage(data, entry, now),
            entry: Some(*index),
        });
    }
}

/// `★` pinned, `!` tainted, `○` stale, `●` in use.
fn marker(data: &MapData, entry: &Entry, now: DateTime<Utc>) -> &'static str {
    if entry.pinned {
        "★"
    } else if entry.provenance.tainted {
        "!"
    } else if data.usage.is_stale(entry, now, data.stale_after_days) {
        "○"
    } else {
        "●"
    }
}

/// `3 d ago · 5× · 2 links`, or `never recalled`.
fn entry_usage(data: &MapData, entry: &Entry, now: DateTime<Utc>) -> String {
    let mut parts = vec![
        data.usage
            .get(&entry.id)
            .and_then(|used| Some((used.last_recalled()?, used.recalls)))
            .map_or_else(
                || "never recalled".to_owned(),
                |(at, recalls)| format!("{} · {recalls}×", ago(now, at)),
            ),
    ];
    if !entry.links.is_empty() {
        let links = entry.links.len();
        parts.push(format!("{links} link{}", if links == 1 { "" } else { "s" }));
    }
    if entry.supersedes.is_some() {
        parts.push("replaces one".to_owned());
    }
    parts.join(" · ")
}

/// The map as text: the summary, then each row with its usage.
pub(crate) fn map_text(data: &MapData, now: DateTime<Utc>) -> String {
    let mut lines = vec![format!("◆ {}", summary(data, now))];
    lines.extend(map_rows(data, now).into_iter().map(|row| {
        if row.detail.is_empty() {
            format!("  {}", row.label).trim_end().to_owned()
        } else {
            format!("  {}  · {}", row.label, row.detail)
        }
    }));
    lines.push("  ★ pinned · ● in use · ○ stale · ! tainted · /memory show <id>".to_owned());
    lines.join("\n")
}

/// Runs `/memory map`.
pub(crate) fn run(
    store: &EntryStore,
    project: &ProjectId,
    context: &mut InputContext<'_>,
) -> Result<()> {
    let data = MapData::load(store, project)?;
    let now = Utc::now();
    if !context.interactive || context.renderer.is_screen_reader() || data.entries.is_empty() {
        writeln!(context.writer, "{}", map_text(&data, now))?;
        return write_broken(&data.broken, context.writer);
    }
    let map = map_rows(&data, now);
    let mut rows = map
        .iter()
        .map(|row| DialogRow {
            label: row.label.clone(),
            detail: row.detail.clone(),
            checked: None,
        })
        .collect::<Vec<_>>();
    let notes = vec![
        summary(&data, now),
        "★ pinned · ● in use · ○ stale · ! tainted".to_owned(),
    ];
    let dialog = ChoiceDialog {
        title: "Memory",
        notes: &notes,
        hint: "↑/↓ move · Enter show entry · Esc close",
        actions: &[],
    };
    let outcome = run_choice_dialog(context.renderer, &dialog, &mut rows, context.fullscreen)?;
    crate::memory_review::repaint(context)?;
    if let DialogOutcome::Chosen(index) = outcome
        && let Some(entry) = map
            .get(index)
            .and_then(|row| row.entry)
            .and_then(|entry| data.entries.get(entry))
    {
        for line in entry_details(entry) {
            writeln!(context.writer, "{line}")?;
        }
    }
    write_broken(&data.broken, context.writer)
}

#[cfg(test)]
mod tests {
    use chrono::{TimeZone as _, Utc};
    use crumb_memory::store::{
        Entry, EntryScope, EntryStatus, EntryType, MemoryUsage, ProjectId, Provenance, Surface,
    };

    use super::{MapData, map_rows, map_text, summary};

    fn entry(id: &str, kind: EntryType, global: bool, summary: &str) -> Entry {
        let at = Utc
            .with_ymd_and_hms(2026, 12, 30, 0, 0, 0)
            .single()
            .expect("time");
        Entry {
            id: id.to_owned(),
            entry_type: kind,
            scope: if global {
                EntryScope::Global
            } else {
                EntryScope::Project(ProjectId::for_workspace(std::path::Path::new("/tmp/map")))
            },
            status: EntryStatus::Active,
            summary: summary.to_owned(),
            body: String::new(),
            tags: Vec::new(),
            links: Vec::new(),
            pinned: false,
            supersedes: None,
            superseded_by: None,
            provenance: Provenance::user(Surface::Terminal),
            created: at,
            updated: at,
        }
    }

    #[test]
    fn the_map_is_a_tree_of_scopes_types_and_entries() {
        let data = MapData {
            entries: vec![
                entry("m_000000000001", EntryType::Rule, true, "Run fmt first"),
                entry("m_000000000002", EntryType::Decision, false, "Use reedline"),
                entry(
                    "m_000000000003",
                    EntryType::Decision,
                    false,
                    "Keep inline opt-out",
                ),
            ],
            usage: MemoryUsage::default(),
            proposals: 1,
            stale_after_days: 30,
            broken: Vec::new(),
        };
        let now = Utc
            .with_ymd_and_hms(2027, 1, 1, 0, 0, 0)
            .single()
            .expect("time");
        let rows = map_rows(&data, now);
        let labels = rows
            .iter()
            .map(|row| row.label.as_str())
            .collect::<Vec<_>>();
        assert_eq!(labels[0], "◆ Global");
        assert_eq!(labels[1], "└─ rule");
        assert!(labels[2].starts_with("   └─ "), "{}", labels[2]);
        assert!(labels[2].ends_with("Run fmt first"));
        assert_eq!(rows[2].entry, Some(0));
        assert!(labels.contains(&"◆ This project"));
        assert!(labels.contains(&"└─ decision"));
        assert_eq!(rows.iter().filter(|row| row.entry.is_some()).count(), 3);
        assert!(summary(&data, now).contains("3 active · 1 to review"));
        let text = map_text(&data, now);
        assert!(text.contains("never recalled"));
        assert!(text.contains("★ pinned"));
    }
}
