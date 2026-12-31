//! Memory review for editors, as ACP extension methods (#647).
//!
//! The same choices as `/memory review`, `/memory list` and `/memory forget`,
//! scoped to global memory and the session's project. Every request is the
//! user's own action in the editor; no model tool reaches these methods.
//!
//! - `_crumb/memory/list {sessionId, all?}` →
//!   `{proposals, entries, others, staleAfterDays, now}`; `others` (other
//!   projects' active entries, read only) is filled only with `all: true`,
//!   which the memory map sends;
//! - `_crumb/memory/accept {sessionId, id, confirmed?}` → `{id}` of the new entry;
//! - `_crumb/memory/edit {sessionId, id, summary, body?}` → `{}`, a proposal only;
//! - `_crumb/memory/update {sessionId, id, summary, body?, type?, tags?}` →
//!   `{id}` of the correction that supersedes an active entry;
//! - `_crumb/memory/reject {sessionId, id}` → `{}`;
//! - `_crumb/memory/forget {sessionId, id}` → `{}`.
//!
//! Each listed entry carries its provenance, tags, links, when it was last
//! recalled, how often, and whether it looks stale. Ids, times and counts
//! only: usage holds no entry text.
//!
//! Support is advertised as `agentCapabilities._meta["com.elixpo.crumb/memory"]`.

use chrono::{DateTime, Utc};
use crumb_memory::store::{
    DEFAULT_STALE_AFTER_DAYS, Entry, EntryDraft, EntryScope, EntryStatus, EntryStore, EntryType,
    MemoryUsage, ProjectId, Provenance, Surface, needs_second_confirmation,
};
use serde_json::{Value, json};

use super::{INVALID_PARAMS, METHOD_NOT_FOUND, internal};
use crate::memory_review::{pending_proposal, scope_label, visible};

pub(crate) const CAPABILITY: &str = "com.elixpo.crumb/memory";
pub(crate) const METHOD_PREFIX: &str = "_crumb/memory/";
/// Most entries of other projects one listing returns.
const MAX_OTHER_ENTRIES: usize = 300;

/// Answers one `_crumb/memory/*` request for a session in `project`.
pub(crate) fn request(
    store: &EntryStore,
    project: &ProjectId,
    method: &str,
    params: &Value,
) -> Result<Value, (i64, String)> {
    let failed = |error: anyhow::Error| internal(&error);
    match method.strip_prefix(METHOD_PREFIX) {
        Some("list") => {
            let all = params.get("all") == Some(&Value::Bool(true));
            list(store, project, all).map_err(failed)
        }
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
            let body = params
                .get("body")
                .and_then(Value::as_str)
                .unwrap_or(&proposal.body);
            store.edit_proposal(&id, &summary, body).map_err(failed)?;
            Ok(json!({}))
        }
        Some("update") => update(store, project, params),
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

/// The user's correction of an active entry in this project or global
/// memory, written from the editor. It supersedes the old entry, so the
/// history is kept; validation and the secret scan run as for every write.
fn update(store: &EntryStore, project: &ProjectId, params: &Value) -> Result<Value, (i64, String)> {
    let failed = |error: anyhow::Error| internal(&error);
    let id = text_param(params, "id")?;
    let summary = text_param(params, "summary")?;
    let old = visible(store, project, &id).map_err(failed)?;
    let entry_type = match params.get("type").and_then(Value::as_str) {
        None => old.entry_type,
        Some(name) => EntryType::parse(name)
            .ok_or_else(|| (INVALID_PARAMS, format!("unknown memory type `{name}`")))?,
    };
    let body = params
        .get("body")
        .and_then(Value::as_str)
        .unwrap_or(&old.body);
    let mut draft = EntryDraft::new(
        entry_type,
        old.scope.clone(),
        summary,
        body,
        Provenance::user(Surface::Vscode),
    );
    draft.tags = match params.get("tags").and_then(Value::as_array) {
        None => old.tags.clone(),
        Some(tags) => tags
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|tag| !tag.is_empty())
            .map(str::to_owned)
            .collect(),
    };
    draft.links.clone_from(&old.links);
    draft.pinned = old.pinned;
    let entry = store.update(&id, draft).map_err(failed)?;
    Ok(json!({"id": entry.id}))
}

/// What every listed entry is measured against.
struct Listing<'a> {
    project: &'a ProjectId,
    usage: MemoryUsage,
    now: DateTime<Utc>,
    stale_after_days: u32,
}

fn list(store: &EntryStore, project: &ProjectId, all: bool) -> anyhow::Result<Value> {
    let listing = Listing {
        project,
        usage: store.usage(),
        now: Utc::now(),
        stale_after_days: store
            .settings()
            .map_or(DEFAULT_STALE_AFTER_DAYS, |settings| {
                settings.stale_after_days
            }),
    };
    let mut proposals = store.pending(Some(project))?.entries;
    proposals.sort_by_key(|entry| entry.provenance.tainted);
    let mut entries = Vec::new();
    let mut others = Vec::new();
    let own = [EntryScope::Global, EntryScope::Project(project.clone())];
    let scopes = if all { store.scopes()? } else { own.to_vec() };
    for scope in scopes {
        let active = store
            .list(&scope)?
            .entries
            .into_iter()
            .filter(|entry| entry.status == EntryStatus::Active);
        if own.contains(&scope) {
            entries.extend(active);
        } else {
            others.extend(active.take(MAX_OTHER_ENTRIES.saturating_sub(others.len())));
        }
    }
    Ok(json!({
        "proposals": proposals.iter().map(|entry| listing.json(entry)).collect::<Vec<_>>(),
        "entries": entries.iter().map(|entry| listing.json(entry)).collect::<Vec<_>>(),
        "others": others.iter().map(|entry| listing.json(entry)).collect::<Vec<_>>(),
        "staleAfterDays": listing.stale_after_days,
        "now": listing.now.timestamp(),
    }))
}

impl Listing<'_> {
    fn json(&self, entry: &Entry) -> Value {
        let usage = self.usage.get(&entry.id);
        let provenance = &entry.provenance;
        let (scope_kind, project) = match &entry.scope {
            EntryScope::Global => ("global", None),
            EntryScope::Project(id) if id == self.project => ("project", Some(id.as_str())),
            EntryScope::Project(id) => ("other", Some(id.as_str())),
        };
        json!({
            "id": entry.id,
            "type": entry.entry_type.as_str(),
            "scope": scope_label(&entry.scope),
            "scopeKind": scope_kind,
            "project": project,
            "status": entry.status.as_str(),
            "summary": entry.summary,
            "body": entry.body,
            "tags": entry.tags,
            "links": entry.links,
            "pinned": entry.pinned,
            "tainted": provenance.tainted,
            "needsConfirmation": needs_second_confirmation(entry),
            "supersedes": entry.supersedes,
            "supersededBy": entry.superseded_by,
            "provenance": {
                "writer": provenance.writer.as_str(),
                "surface": provenance.surface.render(),
                "source": provenance.source,
                "model": provenance.model,
                "approvedBy": provenance.approved_by,
            },
            "created": entry.created.timestamp(),
            "updated": entry.updated.timestamp(),
            "lastRecalled": usage.map(|usage| usage.last_recalled_unix),
            "recalls": usage.map_or(0, |usage| usage.recalls),
            "stale": self.usage.is_stale(entry, self.now, self.stale_after_days),
            "readOnly": scope_kind == "other",
        })
    }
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
    fn the_list_carries_usage_provenance_and_other_projects_on_request() {
        let folder = tempfile::tempdir().expect("folder");
        let store = EntryStore::new(folder.path().join("memory"));
        let mut ids = Vec::new();
        for name in ["one", "two"] {
            let id = store
                .create(EntryDraft::new(
                    EntryType::Rule,
                    EntryScope::Project(project(name)),
                    format!("Rule for {name}"),
                    "",
                    Provenance::user(Surface::Terminal),
                ))
                .expect("create")
                .id;
            ids.push(id);
        }
        store
            .record_recall(std::slice::from_ref(&ids[0]))
            .expect("recall");
        let own = request(&store, &project("one"), "_crumb/memory/list", &json!({})).expect("list");
        assert_eq!(own["others"].as_array().map(Vec::len), Some(0));
        let entry = &own["entries"][0];
        assert_eq!(entry["recalls"], 1);
        assert_eq!(entry["stale"], false);
        assert_eq!(entry["scopeKind"], "project");
        assert_eq!(entry["provenance"]["writer"], "user");
        assert_eq!(entry["provenance"]["surface"], "terminal");
        let all = request(
            &store,
            &project("one"),
            "_crumb/memory/list",
            &json!({"all": true}),
        )
        .expect("list all");
        assert_eq!(all["others"][0]["id"], ids[1].as_str());
        assert_eq!(all["others"][0]["readOnly"], true);
        let forget = json!({"id": ids[1]});
        assert!(request(&store, &project("one"), "_crumb/memory/forget", &forget).is_err());
    }

    #[test]
    fn update_supersedes_an_entry_with_the_users_edit() {
        let folder = tempfile::tempdir().expect("folder");
        let store = EntryStore::new(folder.path().join("memory"));
        let id = store
            .create(EntryDraft::new(
                EntryType::Fact,
                EntryScope::Project(project("one")),
                "CI runs on Linux",
                "",
                Provenance::user(Surface::Terminal),
            ))
            .expect("create")
            .id;
        let params = json!({
            "id": id,
            "summary": "CI runs on Linux and macOS",
            "body": "Both runners.",
            "type": "decision",
            "tags": ["ci", " "],
        });
        let updated =
            request(&store, &project("one"), "_crumb/memory/update", &params).expect("update");
        let new_id = updated["id"].as_str().expect("id");
        let entry = store.read(new_id).expect("read").expect("entry");
        assert_eq!(entry.entry_type, EntryType::Decision);
        assert_eq!(entry.body, "Both runners.");
        assert_eq!(entry.tags, vec!["ci".to_owned()]);
        assert_eq!(entry.supersedes.as_deref(), Some(id.as_str()));
        assert_eq!(entry.provenance.surface, Surface::Vscode);
        let bad = json!({"id": new_id, "summary": "x", "type": "secret"});
        assert!(request(&store, &project("one"), "_crumb/memory/update", &bad).is_err());
        assert!(request(&store, &project("two"), "_crumb/memory/update", &params).is_err());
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
