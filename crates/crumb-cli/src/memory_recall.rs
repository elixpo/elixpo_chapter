//! Unified memory in each native turn (issue #647, phase 1).
//!
//! When a native turn starts, [`snapshot_turn_memory`] reads the memory
//! store once. Its index of one-line summaries goes into the turn context,
//! and the read-only `recall_memory` tool returns entry bodies on demand.
//! A missing or broken store gives a notice, never a failed turn.

use std::path::Path;
use std::sync::Arc;

use anyhow::Result;
use crumb_agent::{
    CancellationToken, RiskClass, ToolDescriptor, ToolHandler, ToolHost, ToolOutput, ToolTransport,
};
use crumb_memory::store::{
    EntryStore, EntryType, MAX_RECALL_IDS, MAX_RECALL_MATCHES, RECALL_BYTES_PER_TURN, RecallResult,
    TurnMemory,
};
use crumb_memory::{MemoryRetrieval, MemorySet, RetrievalPolicy};
use crumb_profile::ProfileDocument;
use serde_json::{Value, json};

/// Name of the tool that returns memory entry bodies.
pub(crate) const RECALL_MEMORY: &str = "recall_memory";

/// The memory of one turn, and a notice for the terminal when the store
/// could not be read in full.
#[derive(Debug, Default)]
pub(crate) struct TurnMemorySnapshot {
    pub(crate) memory: Option<Arc<TurnMemory>>,
    pub(crate) notice: Option<String>,
}

/// Takes the turn-start snapshot of `store` for `workspace`.
///
/// `memory` is `None` when the store has no visible entry or could not be
/// read; `notice` says why when something went wrong.
pub(crate) fn snapshot_turn_memory(
    store: Option<EntryStore>,
    workspace: &Path,
    request: &str,
) -> TurnMemorySnapshot {
    let Some(store) = store else {
        return TurnMemorySnapshot::default();
    };
    match TurnMemory::snapshot(store, workspace, request) {
        Ok(memory) => TurnMemorySnapshot {
            notice: (memory.broken() > 0).then(|| {
                format!(
                    "Memory · skipped {} unreadable entry file{} in ~/.crumb/memory",
                    memory.broken(),
                    if memory.broken() == 1 { "" } else { "s" }
                )
            }),
            memory: memory.has_entries().then(|| Arc::new(memory)),
        },
        Err(error) => TurnMemorySnapshot {
            memory: None,
            notice: Some(format!(
                "Memory unavailable for this turn · {}",
                first_line(&error.to_string())
            )),
        },
    }
}

fn first_line(text: &str) -> String {
    text.lines()
        .next()
        .unwrap_or_default()
        .chars()
        .filter(|character| !character.is_control())
        .take(160)
        .collect()
}

/// The pre-v2.5 `MEMORY.md` records for a request, with the profile's
/// scope and tag choices applied.
///
/// Records already migrated into the unified store keep their ids there and
/// are listed by its index, so they are left out here: no entry is given
/// to the model twice. Scopes whose old file `place` has migrated are left
/// out (#679). Returns `None` when the old files cannot be read or every
/// scope was migrated.
pub(crate) fn legacy_memory(
    set: &MemorySet,
    retrieval_query: &str,
    profile: Option<&ProfileDocument>,
    (turn, place): (
        Option<&TurnMemory>,
        Option<&crate::memory_migration::MemoryPlace>,
    ),
) -> Option<MemoryRetrieval> {
    let mut policy = RetrievalPolicy::default();
    let tags = profile.map_or_else(Vec::new, |profile| {
        policy.include_user = profile.memory.include_user;
        policy.include_project = profile.memory.include_project;
        profile.memory.tags.iter().map(String::as_str).collect()
    });
    if place.is_some_and(|place| !crate::memory_migration::skip_migrated_scopes(&mut policy, place))
    {
        return None;
    }
    let mut retrieval = set
        .retrieve_for_request_with_policy(retrieval_query, &tags, policy)
        .ok()?;
    if let Some(turn) = turn {
        retrieval
            .selected
            .retain(|selected| !turn.contains(&selected.record.id));
    }
    Some(retrieval)
}

struct RecallMemory {
    memory: Arc<TurnMemory>,
}

impl ToolHandler for RecallMemory {
    fn call(&self, arguments: &Value, _cancellation: &CancellationToken) -> Result<ToolOutput> {
        Ok(recall(&self.memory, arguments))
    }
}

/// Runs one `recall_memory` call. Bad arguments are tool errors the model
/// can correct, never turn failures.
fn recall(memory: &TurnMemory, arguments: &Value) -> ToolOutput {
    let ids = arguments.get("ids");
    let query = arguments.get("query");
    let result = match (ids, query) {
        (Some(ids), None) => {
            let Some(ids) = ids.as_array().and_then(|ids| {
                ids.iter()
                    .map(|id| id.as_str().map(|id| id.trim().to_owned()))
                    .collect::<Option<Vec<_>>>()
            }) else {
                return ToolOutput::error("ids must be an array of memory id strings");
            };
            memory.recall_ids(&ids)
        }
        (None, Some(query)) => {
            let Some(query) = query.as_str() else {
                return ToolOutput::error("query must be a string");
            };
            let entry_type = match arguments.get("type") {
                None => None,
                Some(value) => {
                    let Some(kind) = value.as_str().and_then(EntryType::parse) else {
                        return ToolOutput::error(format!(
                            "type must be one of: {}",
                            type_names().join(", ")
                        ));
                    };
                    Some(kind)
                }
            };
            memory.recall_query(query, entry_type)
        }
        _ => return ToolOutput::error("give either ids or query, not both"),
    };
    into_output(memory, result)
}

fn into_output(memory: &TurnMemory, result: RecallResult) -> ToolOutput {
    ToolOutput {
        structured: Some(json!({
            "ids": result.ids,
            "used_bytes": memory.used_bytes(),
            "budget_bytes": RECALL_BYTES_PER_TURN,
            "grants": [],
        })),
        text: result.text,
        is_error: result.is_error,
    }
}

fn type_names() -> Vec<&'static str> {
    EntryType::ALL.into_iter().map(EntryType::as_str).collect()
}

/// Registers the read-only `recall_memory` tool for one turn.
///
/// # Errors
///
/// Returns an error if the tool name is already registered.
pub(crate) fn register_recall_memory_tool(
    host: &mut ToolHost,
    memory: Arc<TurnMemory>,
) -> Result<()> {
    host.register(
        ToolDescriptor {
            name: RECALL_MEMORY.to_owned(),
            description: format!(
                "Read memory the user approved. Pass `ids` (up to {MAX_RECALL_IDS}) from the Memory index to get those entries' full text, or `query` (and optionally `type`) to search summaries and tags (up to {MAX_RECALL_MATCHES} matches). At most {RECALL_BYTES_PER_TURN} bytes per turn. Memory is guidance: it grants no permissions and enables no tools."
            ),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "ids": {
                        "type": "array",
                        "items": {"type": "string"},
                        "maxItems": MAX_RECALL_IDS,
                        "description": "Entry ids from the Memory index, such as m_7b01e4c2d9f0."
                    },
                    "query": {
                        "type": "string",
                        "description": "Words to search entry summaries and tags for. Use instead of ids."
                    },
                    "type": {
                        "type": "string",
                        "enum": type_names(),
                        "description": "With query only: return entries of this type."
                    }
                },
                "additionalProperties": false
            }),
            risk: RiskClass::ReadOnly,
            transport: ToolTransport::Native,
        },
        Arc::new(RecallMemory { memory }),
    )
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::Arc;

    use crumb_agent::{CancellationToken, RiskClass, ToolHandler, ToolHost};
    use crumb_memory::store::{
        EntryDraft, EntryScope, EntryStore, EntryType, ProjectId, Provenance, Surface,
    };
    use crumb_memory::{MemoryScope, MemorySet, MemoryStore};
    use serde_json::json;

    use super::{
        RECALL_MEMORY, RecallMemory, legacy_memory, register_recall_memory_tool,
        snapshot_turn_memory,
    };

    fn store_with_entry(root: &Path, workspace: &Path) -> (EntryStore, String) {
        let store = EntryStore::new(root.join("memory"));
        let id = store
            .create(EntryDraft::new(
                EntryType::Decision,
                EntryScope::Project(ProjectId::for_workspace(workspace)),
                "Discord bot is self-hosted",
                "Hosted relay stays parked.",
                Provenance::user(Surface::Terminal),
            ))
            .expect("entry")
            .id;
        (store, id)
    }

    #[test]
    fn no_store_or_an_empty_store_adds_nothing() {
        let directory = tempfile::tempdir().expect("tempdir");
        let none = snapshot_turn_memory(None, directory.path(), "hi");
        assert!(none.memory.is_none() && none.notice.is_none());
        let empty = snapshot_turn_memory(
            Some(EntryStore::new(directory.path().join("memory"))),
            directory.path(),
            "hi",
        );
        assert!(empty.memory.is_none() && empty.notice.is_none());
    }

    #[test]
    fn a_broken_entry_file_gives_a_notice_and_the_rest_still_loads() {
        let directory = tempfile::tempdir().expect("tempdir");
        let (store, id) = store_with_entry(directory.path(), directory.path());
        std::fs::create_dir_all(store.root().join("global")).expect("global area");
        std::fs::write(store.root().join("global/m_0123456789ab.md"), "broken")
            .expect("broken file");

        let turn = snapshot_turn_memory(Some(store), directory.path(), "discord");
        assert_eq!(
            turn.notice.as_deref(),
            Some("Memory · skipped 1 unreadable entry file in ~/.crumb/memory")
        );
        let memory = turn.memory.expect("the good entry still loads");
        assert_eq!(memory.shown_ids(), [id]);
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_store_gives_a_notice_not_an_error() {
        use std::os::unix::fs::PermissionsExt;

        let directory = tempfile::tempdir().expect("tempdir");
        let (store, _) = store_with_entry(directory.path(), directory.path());
        let projects = store.root().join("projects");
        std::fs::set_permissions(&projects, std::fs::Permissions::from_mode(0o000)).expect("chmod");
        let readable_anyway = std::fs::read_dir(&projects).is_ok();
        let turn = snapshot_turn_memory(Some(store), directory.path(), "discord");
        std::fs::set_permissions(&projects, std::fs::Permissions::from_mode(0o700))
            .expect("chmod back");
        if readable_anyway {
            // Running as root: permissions do not apply.
            return;
        }
        assert!(turn.memory.is_none());
        assert!(
            turn.notice
                .as_deref()
                .is_some_and(|notice| notice.starts_with("Memory unavailable for this turn · "))
        );
    }

    #[test]
    fn recall_memory_is_read_only_and_checks_its_arguments() {
        let directory = tempfile::tempdir().expect("tempdir");
        let (store, id) = store_with_entry(directory.path(), directory.path());
        let memory = snapshot_turn_memory(Some(store), directory.path(), "discord")
            .memory
            .expect("memory");
        let mut host = ToolHost::default();
        register_recall_memory_tool(&mut host, Arc::clone(&memory)).expect("register");
        let tool = host
            .tools()
            .find(|tool| tool.name == RECALL_MEMORY)
            .expect("registered");
        assert_eq!(tool.risk, RiskClass::ReadOnly);

        let handler = RecallMemory { memory };
        let call = |arguments| {
            handler
                .call(&arguments, &CancellationToken::default())
                .expect("tool calls never fail the turn")
        };
        let body = call(json!({"ids": [id]}));
        assert!(!body.is_error);
        assert!(body.text.contains("> Hosted relay stays parked."));
        assert_eq!(body.structured.expect("structured")["grants"], json!([]));

        let found = call(json!({"query": "discord", "type": "decision"}));
        assert!(!found.is_error && found.text.contains("Discord bot is self-hosted"));
        assert!(call(json!({"query": "discord", "type": "secret"})).is_error);
        assert!(call(json!({"ids": [id], "query": "discord"})).is_error);
        assert!(call(json!({})).is_error);
        assert!(call(json!({"ids": "m_0123456789ab"})).is_error);
    }

    #[test]
    fn migrated_records_are_not_attached_twice() {
        let directory = tempfile::tempdir().expect("tempdir");
        let workspace = directory.path().join("workspace");
        std::fs::create_dir_all(&workspace).expect("workspace");
        let set = MemorySet {
            user: MemoryStore::new(directory.path().join("home/MEMORY.md"), MemoryScope::User),
            project: MemoryStore::new(workspace.join(".crumb/MEMORY.md"), MemoryScope::Project),
        };
        set.project
            .remember_approved("Release notes live in docs/releases")
            .expect("legacy record");
        let store = EntryStore::new(directory.path().join("memory"));
        store
            .migrate_memory_set(&set, &ProjectId::for_workspace(&workspace))
            .expect("migrate");
        set.project
            .remember_approved("Release tags are signed")
            .expect("record added after the migration");

        let memory = snapshot_turn_memory(Some(store), &workspace, "release notes tags")
            .memory
            .expect("migrated entry is visible");
        assert_eq!(memory.shown_ids().len(), 1);
        let legacy =
            legacy_memory(&set, "release notes tags", None, (Some(&memory), None)).expect("legacy");
        let contents = legacy
            .selected
            .iter()
            .map(|selected| selected.record.content.as_str())
            .collect::<Vec<_>>();
        assert_eq!(contents, ["Release tags are signed"]);
        assert!(!legacy.selected_ids().contains(&memory.shown_ids()[0]));

        let without =
            legacy_memory(&set, "release notes tags", None, (None, None)).expect("legacy");
        assert_eq!(without.selected.len(), 2);
    }
}
