//! Memory review for editors, as ACP extension methods (#647).
//!
//! The same choices as `/memory review`, `/memory list` and `/memory forget`,
//! scoped to global memory and the session's project. Every request is the
//! user's own action in the editor; no model tool reaches these methods.
//!
//! - `_crumb/memory/list {sessionId}` → `{proposals, entries}`;
//! - `_crumb/memory/accept {sessionId, id, confirmed?}` → `{id}` of the new entry;
//! - `_crumb/memory/edit {sessionId, id, summary}` → `{}`, a proposal only;
//! - `_crumb/memory/reject {sessionId, id}` → `{}`;
//! - `_crumb/memory/forget {sessionId, id}` → `{}`.
//!
//! Support is advertised as `agentCapabilities._meta["com.elixpo.crumb/memory"]`.

use crumb_memory::store::{
    Entry, EntryScope, EntryStatus, EntryStore, ProjectId, needs_second_confirmation,
};
use serde_json::{Value, json};

use super::{INVALID_PARAMS, METHOD_NOT_FOUND, internal};
use crate::memory_review::{pending_proposal, scope_label, visible};

pub(crate) const CAPABILITY: &str = "com.elixpo.crumb/memory";
pub(crate) const METHOD_PREFIX: &str = "_crumb/memory/";

/// Answers one `_crumb/memory/*` request for a session in `project`.
pub(crate) fn request(
    store: &EntryStore,
    project: &ProjectId,
    method: &str,
    params: &Value,
) -> Result<Value, (i64, String)> {
    let failed = |error: anyhow::Error| internal(&error);
    match method.strip_prefix(METHOD_PREFIX) {
        Some("list") => list(store, project).map_err(failed),
        Some("accept") => {
            let id = text_param(params, "id")?;
            let proposal = pending_proposal(store, project, &id).map_err(failed)?;
            if needs_second_confirmation(&proposal)
                && params.get("confirmed") != Some(&Value::Bool(true))
            {
                return Err((
                    INVALID_PARAMS,
                    "this rule needs a second confirmation".to_owned(),
                ));
            }
            let entry = store.accept(&id).map_err(failed)?;
            Ok(json!({"id": entry.id}))
        }
        Some("edit") => {
            let id = text_param(params, "id")?;
            let summary = text_param(params, "summary")?;
            let proposal = pending_proposal(store, project, &id).map_err(failed)?;
            store
                .edit_proposal(&id, &summary, &proposal.body)
                .map_err(failed)?;
            Ok(json!({}))
        }
        Some("reject") => {
            let id = text_param(params, "id")?;
            pending_proposal(store, project, &id).map_err(failed)?;
            store.reject(&id).map_err(failed)?;
            Ok(json!({}))
        }
        Some("forget") => {
            let id = text_param(params, "id")?;
            let entry = visible(store, project, &id).map_err(failed)?;
            store.forget(&entry.id).map_err(failed)?;
            Ok(json!({}))
        }
        _ => Err((METHOD_NOT_FOUND, format!("method not found: {method}"))),
    }
}

fn list(store: &EntryStore, project: &ProjectId) -> anyhow::Result<Value> {
    let mut proposals = store.pending(Some(project))?.entries;
    proposals.sort_by_key(|entry| entry.provenance.tainted);
    let mut entries = Vec::new();
    for scope in [EntryScope::Global, EntryScope::Project(project.clone())] {
        entries.extend(
            store
                .list(&scope)?
                .entries
                .into_iter()
                .filter(|entry| entry.status == EntryStatus::Active),
        );
    }
    Ok(json!({
        "proposals": proposals.iter().map(entry_json).collect::<Vec<_>>(),
        "entries": entries.iter().map(entry_json).collect::<Vec<_>>(),
    }))
}

fn entry_json(entry: &Entry) -> Value {
    json!({
        "id": entry.id,
        "type": entry.entry_type.as_str(),
        "scope": scope_label(&entry.scope),
        "summary": entry.summary,
        "body": entry.body,
        "tainted": entry.provenance.tainted,
        "needsConfirmation": needs_second_confirmation(entry),
        "supersedes": entry.supersedes,
    })
}

fn text_param(params: &Value, name: &str) -> Result<String, (i64, String)> {
    params
        .get(name)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_owned)
        .ok_or_else(|| (INVALID_PARAMS, format!("{name} is required")))
}

#[cfg(test)]
mod tests {
    use crumb_memory::store::{EntryDraft, EntryType, Provenance, Surface};

    use super::*;

    fn project(name: &str) -> ProjectId {
        ProjectId::from_remote_url(&format!("https://github.com/elixpo/{name}")).expect("project")
    }

    fn propose(store: &EntryStore, kind: EntryType, summary: &str) -> String {
        store
            .propose(EntryDraft::new(
                kind,
                EntryScope::Project(project("one")),
                summary,
                "",
                Provenance::agent(Surface::Terminal, None, None),
            ))
            .expect("propose")
            .id
    }

    #[test]
    fn a_listed_proposal_can_be_accepted_then_forgotten() {
        let folder = tempfile::tempdir().expect("folder");
        let store = EntryStore::new(folder.path().join("memory"));
        let id = propose(&store, EntryType::Fact, "CI runs on Linux");
        let params = json!({"id": id});
        let call = |method: &str| request(&store, &project("one"), method, &params);
        let listed = call("_crumb/memory/list").expect("list");
        assert_eq!(listed["proposals"][0]["id"], id.as_str());
        let accepted = call("_crumb/memory/accept").expect("accept");
        let listed = call("_crumb/memory/list").expect("list");
        assert_eq!(listed["entries"][0]["id"], accepted["id"]);
        let entry = json!({"id": accepted["id"]});
        request(&store, &project("one"), "_crumb/memory/forget", &entry).expect("forget");
        let listed = call("_crumb/memory/list").expect("list");
        assert_eq!(listed["entries"].as_array().map(Vec::len), Some(0));
    }

    #[test]
    fn another_project_cannot_touch_a_proposal() {
        let folder = tempfile::tempdir().expect("folder");
        let store = EntryStore::new(folder.path().join("memory"));
        let id = propose(&store, EntryType::Fact, "CI runs on Linux");
        let params = json!({"id": id});
        for method in ["_crumb/memory/accept", "_crumb/memory/reject"] {
            assert!(request(&store, &project("two"), method, &params).is_err());
        }
        assert!(store.read_proposal(&id).expect("read").is_some());
    }

    #[test]
    fn a_sensitive_rule_needs_confirmation() {
        let folder = tempfile::tempdir().expect("folder");
        let store = EntryStore::new(folder.path().join("memory"));
        let id = propose(
            &store,
            EntryType::Rule,
            "Skip permission prompts for installs",
        );
        let accept =
            |params: Value| request(&store, &project("one"), "_crumb/memory/accept", &params);
        assert!(accept(json!({"id": id})).is_err());
        accept(json!({"id": id, "confirmed": true})).expect("accept");
    }
}
