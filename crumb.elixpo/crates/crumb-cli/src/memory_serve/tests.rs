use std::ffi::OsString;
use std::fs;

use crumb_agent::CancellationToken;
use crumb_mcp::McpDispatcher;
use crumb_memory::store::{
    Entry, EntryDraft, EntryScope, EntryStatus, EntryStore, EntryType, ProjectId, Provenance,
    Surface, Writer,
};
use serde_json::{Value, json};
use tempfile::{TempDir, tempdir};

use super::{
    INDEX_BUDGET_BYTES, MEMORY_INDEX, MEMORY_PROPOSE, MEMORY_RECALL, MEMORY_THREADS, MemoryAccess,
    MemoryServeCommand, MemoryServer, memory_dispatcher, parse,
};

const PROJECT: &str = "0123456789abcdef";
const OTHER_PROJECT: &str = "fedcba9876543210";

fn project(id: &str) -> ProjectId {
    ProjectId::parse(id).expect("project id")
}

/// A server over a store in a temporary folder, never the real `~/.crumb`.
fn server(access: MemoryAccess) -> (TempDir, EntryStore, McpDispatcher) {
    let directory = tempdir().expect("tempdir");
    let store = EntryStore::new(directory.path().join("memory"));
    let dispatcher = memory_dispatcher(MemoryServer {
        store: store.clone(),
        project: project(PROJECT),
        access,
        client: "claude-code".to_owned(),
    })
    .expect("dispatcher");
    (directory, store, dispatcher)
}

fn remember(store: &EntryStore, kind: EntryType, scope: EntryScope, summary: &str) -> String {
    let draft = EntryDraft::new(
        kind,
        scope,
        summary,
        format!("Body of: {summary}"),
        Provenance::user(Surface::Terminal),
    );
    store.create(draft).expect("create entry").id
}

fn here() -> EntryScope {
    EntryScope::Project(project(PROJECT))
}

fn request(dispatcher: &McpDispatcher, method: &str, params: &Value) -> Value {
    let line = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).to_string();
    let response = dispatcher
        .handle_line(&line, &CancellationToken::default())
        .expect("a response");
    serde_json::from_slice(&response).expect("JSON response")
}

fn call(dispatcher: &McpDispatcher, name: &str, arguments: &Value) -> Value {
    request(
        dispatcher,
        "tools/call",
        &json!({"name": name, "arguments": arguments}),
    )
}

fn text(response: &Value) -> String {
    response
        .pointer("/result/content/0/text")
        .and_then(Value::as_str)
        .expect("text content")
        .to_owned()
}

fn is_error(response: &Value) -> bool {
    response.pointer("/result/isError") == Some(&Value::Bool(true))
}

fn tools(dispatcher: &McpDispatcher) -> Vec<Value> {
    request(dispatcher, "tools/list", &json!({}))
        .pointer("/result/tools")
        .and_then(Value::as_array)
        .expect("tool list")
        .clone()
}

fn tool_names(dispatcher: &McpDispatcher) -> Vec<String> {
    let mut names = tools(dispatcher)
        .iter()
        .map(|tool| tool["name"].as_str().expect("name").to_owned())
        .collect::<Vec<_>>();
    names.sort();
    names
}

fn arguments(words: &[&str]) -> Vec<OsString> {
    words.iter().map(OsString::from).collect()
}

#[test]
fn parse_defaults_to_read_scope_and_the_working_folder() {
    let command = parse(&arguments(&["memory", "serve"]))
        .expect("parse")
        .expect("memory serve");
    assert_eq!(
        command,
        MemoryServeCommand {
            access: MemoryAccess::Read,
            project: None,
            client: "unknown".to_owned(),
        }
    );
}

#[test]
fn parse_reads_scope_project_and_client_flags() {
    let command = parse(&arguments(&[
        "memory",
        "serve",
        "--scope",
        "propose",
        "--project",
        "../app",
        "--client",
        "codex",
    ]))
    .expect("parse")
    .expect("memory serve");
    assert_eq!(command.access, MemoryAccess::Propose);
    assert_eq!(
        command.project.as_deref(),
        Some(std::path::Path::new("../app"))
    );
    assert_eq!(command.client, "codex");
}

#[test]
fn parse_rejects_bad_flags_and_ignores_other_commands() {
    for words in [
        &["memory", "serve", "--scope", "write"][..],
        &["memory", "serve", "--scope"],
        &["memory", "serve", "--accept", "all"],
        &["memory", "serve", "--client", "bad name"],
    ] {
        assert!(parse(&arguments(words)).is_err(), "{words:?} should fail");
    }
    for words in [
        &["memory", "export"][..],
        &["mcp", "serve"],
        &["memory"],
        &[],
    ] {
        assert_eq!(parse(&arguments(words)).expect("parse"), None);
    }
}

#[test]
fn read_scope_lists_only_read_only_tools() {
    let (_directory, _store, dispatcher) = server(MemoryAccess::Read);
    assert_eq!(
        tool_names(&dispatcher),
        [MEMORY_INDEX, MEMORY_RECALL, MEMORY_THREADS]
    );
    for tool in tools(&dispatcher) {
        assert_eq!(tool["annotations"]["readOnlyHint"], true, "{tool}");
        assert_eq!(tool["annotations"]["destructiveHint"], false, "{tool}");
    }
}

#[test]
fn propose_scope_adds_memory_propose_and_nothing_else() {
    let (_directory, _store, dispatcher) = server(MemoryAccess::Propose);
    assert_eq!(
        tool_names(&dispatcher),
        [MEMORY_INDEX, MEMORY_PROPOSE, MEMORY_RECALL, MEMORY_THREADS]
    );
    let propose = tools(&dispatcher)
        .into_iter()
        .find(|tool| tool["name"] == MEMORY_PROPOSE)
        .expect("memory_propose");
    assert_eq!(propose["annotations"]["readOnlyHint"], false);
    assert_eq!(propose["annotations"]["destructiveHint"], false);
}

#[test]
fn tool_schemas_are_closed_objects_with_the_documented_fields() {
    let (_directory, _store, dispatcher) = server(MemoryAccess::Propose);
    let schemas = tools(&dispatcher)
        .into_iter()
        .map(|tool| {
            (
                tool["name"].as_str().expect("name").to_owned(),
                tool["inputSchema"].clone(),
            )
        })
        .collect::<Vec<_>>();
    for (name, schema) in &schemas {
        assert_eq!(schema["type"], "object", "{name}");
        assert_eq!(schema["additionalProperties"], false, "{name}");
    }
    let schema = |name: &str| {
        schemas
            .iter()
            .find(|(tool, _)| tool == name)
            .map(|(_, schema)| schema.clone())
            .expect("schema")
    };
    let types = EntryType::ALL
        .iter()
        .map(|kind| Value::from(kind.as_str()))
        .collect::<Vec<_>>();
    let propose = schema(MEMORY_PROPOSE);
    assert_eq!(propose["required"], json!(["type", "summary"]));
    assert_eq!(
        propose["properties"]["type"]["enum"],
        Value::from(types.clone())
    );
    assert_eq!(propose["properties"]["summary"]["maxLength"], 120);
    assert_eq!(
        propose["properties"]["scope"]["enum"],
        json!(["project", "global"])
    );
    let recall = schema(MEMORY_RECALL);
    assert_eq!(recall["properties"]["ids"]["maxItems"], 8);
    assert_eq!(recall["properties"]["type"]["enum"], Value::from(types));
    assert!(schema(MEMORY_INDEX)["properties"]["query"].is_object());
    assert_eq!(schema(MEMORY_THREADS)["properties"], json!({}));
}

#[test]
fn read_scope_cannot_propose() {
    let (_directory, store, dispatcher) = server(MemoryAccess::Read);
    let response = call(
        &dispatcher,
        MEMORY_PROPOSE,
        &json!({"type": "fact", "summary": "Releases are cut on Fridays"}),
    );
    assert_eq!(response["error"]["message"], "unknown tool");
    assert_eq!(
        store.proposals(&here()).expect("proposals").entries,
        Vec::<Entry>::new()
    );
}

#[test]
fn proposals_are_tainted_and_never_active_or_readable() {
    let (_directory, store, dispatcher) = server(MemoryAccess::Propose);
    let response = call(
        &dispatcher,
        MEMORY_PROPOSE,
        &json!({"type": "decision", "summary": "Use plain files for memory", "body": "Not SQLite."}),
    );
    assert!(!is_error(&response), "{response}");
    let proposals = store.proposals(&here()).expect("proposals").entries;
    let [proposal] = proposals.as_slice() else {
        panic!("expected one proposal, got {proposals:?}");
    };
    assert_eq!(proposal.status, EntryStatus::Proposed);
    assert_eq!(proposal.provenance.writer, Writer::Agent);
    assert_eq!(
        proposal.provenance.surface,
        Surface::Mcp("claude-code".to_owned())
    );
    assert!(proposal.provenance.tainted);
    assert_eq!(proposal.provenance.approved_by, None);
    assert_eq!(
        store.list(&here()).expect("list").entries,
        Vec::<Entry>::new()
    );

    let index = text(&call(&dispatcher, MEMORY_INDEX, &json!({})));
    assert!(!index.contains(&proposal.id), "{index}");
    let recalled = text(&call(
        &dispatcher,
        MEMORY_RECALL,
        &json!({"ids": [&proposal.id]}),
    ));
    assert!(recalled.contains("not found"), "{recalled}");
    assert!(!recalled.contains("Not SQLite"), "{recalled}");
}

#[test]
fn proposals_with_secrets_are_refused_not_masked() {
    let (_directory, store, dispatcher) = server(MemoryAccess::Propose);
    let token = ["ghp_", "A1b2C3d4E5f6G7h8I9j0"].concat();
    let response = call(
        &dispatcher,
        MEMORY_PROPOSE,
        &json!({"type": "reference", "summary": "Release token", "body": format!("Use {token}")}),
    );
    assert!(is_error(&response), "{response}");
    assert!(!text(&response).contains(&token));
    assert_eq!(
        store.proposals(&here()).expect("proposals").entries,
        Vec::<Entry>::new()
    );
}

#[test]
fn proposals_cannot_pick_another_project() {
    let (_directory, store, dispatcher) = server(MemoryAccess::Propose);
    let response = call(
        &dispatcher,
        MEMORY_PROPOSE,
        &json!({"type": "fact", "summary": "Elsewhere", "scope": format!("project:{OTHER_PROJECT}")}),
    );
    assert!(is_error(&response), "{response}");
    let other = EntryScope::Project(project(OTHER_PROJECT));
    assert_eq!(
        store.proposals(&other).expect("proposals").entries,
        Vec::<Entry>::new()
    );
}

#[test]
fn index_shows_global_and_this_project_only() {
    let (_directory, store, dispatcher) = server(MemoryAccess::Read);
    let rule = remember(
        &store,
        EntryType::Rule,
        EntryScope::Global,
        "Run fmt before merging",
    );
    let decision = remember(
        &store,
        EntryType::Decision,
        here(),
        "Discord bot is self-hosted",
    );
    let other = remember(
        &store,
        EntryType::Fact,
        EntryScope::Project(project(OTHER_PROJECT)),
        "Another project's fact",
    );
    let index = text(&call(
        &dispatcher,
        MEMORY_INDEX,
        &json!({"query": "discord"}),
    ));
    assert!(index.contains("not as permission"), "{index}");
    assert!(
        index.contains(&format!("- {rule} rule (global): Run fmt")),
        "{index}"
    );
    assert!(index.contains(&decision), "{index}");
    assert!(!index.contains(&other), "{index}");
    assert!(index.contains("2 active · 2 shown"), "{index}");
}

#[test]
fn index_stays_within_its_budget() {
    let (_directory, store, dispatcher) = server(MemoryAccess::Read);
    for number in 0..40 {
        remember(
            &store,
            EntryType::Fact,
            here(),
            &format!("Fact {number} about the release process, the packaging steps and the CI"),
        );
    }
    let index = text(&call(&dispatcher, MEMORY_INDEX, &json!({})));
    let lines = index
        .lines()
        .filter(|line| line.starts_with("- m_"))
        .map(|line| line.len() + 1)
        .collect::<Vec<_>>();
    assert_ne!(lines, Vec::<usize>::new());
    assert!(lines.iter().sum::<usize>() <= INDEX_BUDGET_BYTES);
    assert!(
        index.contains(&format!("- [{} more;", 40 - lines.len())),
        "{index}"
    );
}

#[test]
fn recall_by_id_keeps_projects_apart() {
    let (_directory, store, dispatcher) = server(MemoryAccess::Read);
    let mine = remember(
        &store,
        EntryType::Fact,
        here(),
        "Packaging tracks debcargo-conf",
    );
    let theirs = remember(
        &store,
        EntryType::Fact,
        EntryScope::Project(project(OTHER_PROJECT)),
        "Their private fact",
    );
    let recalled = text(&call(
        &dispatcher,
        MEMORY_RECALL,
        &json!({"ids": [&mine, &theirs]}),
    ));
    assert!(
        recalled.contains("Body of: Packaging tracks debcargo-conf"),
        "{recalled}"
    );
    assert!(
        recalled.contains(&format!("[{theirs}: not found")),
        "{recalled}"
    );
    assert!(!recalled.contains("Their private fact"), "{recalled}");
}

#[test]
fn recall_searches_summaries_and_validates_arguments() {
    let (_directory, store, dispatcher) = server(MemoryAccess::Read);
    let decision = remember(
        &store,
        EntryType::Decision,
        here(),
        "Discord relay is parked",
    );
    let fact = remember(
        &store,
        EntryType::Fact,
        here(),
        "Discord bot uses tungstenite",
    );
    let found = text(&call(
        &dispatcher,
        MEMORY_RECALL,
        &json!({"query": "discord", "type": "decision"}),
    ));
    assert!(found.contains(&decision), "{found}");
    assert!(!found.contains(&fact), "{found}");
    for bad in [
        json!({}),
        json!({"ids": ["m_000000000000"], "query": "both"}),
        json!({"query": "x", "type": "secret"}),
        json!({"ids": ["m_1", "m_2", "m_3", "m_4", "m_5", "m_6", "m_7", "m_8", "m_9"]}),
        json!({"ids": ["m_000000000000"], "extra": true}),
    ] {
        assert!(is_error(&call(&dispatcher, MEMORY_RECALL, &bad)), "{bad}");
    }
}

#[test]
fn threads_lists_open_threads_only() {
    let (_directory, store, dispatcher) = server(MemoryAccess::Read);
    let thread = remember(
        &store,
        EntryType::Thread,
        here(),
        "Session file v1 waits on chat",
    );
    let decision = remember(&store, EntryType::Decision, here(), "Self-hosted bot");
    let threads = text(&call(&dispatcher, MEMORY_THREADS, &json!({})));
    assert!(threads.contains(&thread), "{threads}");
    assert!(threads.contains("Body of: Session file v1"), "{threads}");
    assert!(!threads.contains(&decision), "{threads}");
}

#[test]
fn a_broken_entry_file_gives_a_notice_not_a_failure() {
    let (_directory, store, dispatcher) = server(MemoryAccess::Read);
    remember(&store, EntryType::Rule, EntryScope::Global, "Small PRs");
    let broken = "m_000000000000";
    fs::write(
        store.root().join("global").join(format!("{broken}.md")),
        "not front matter",
    )
    .expect("write broken file");
    let index = call(&dispatcher, MEMORY_INDEX, &json!({}));
    assert!(!is_error(&index), "{index}");
    assert!(text(&index).contains("Small PRs"));
    assert!(text(&index).contains("1 memory files could not be read"));
    let recalled = text(&call(&dispatcher, MEMORY_RECALL, &json!({"ids": [broken]})));
    assert!(recalled.contains("could not be read"), "{recalled}");
}
