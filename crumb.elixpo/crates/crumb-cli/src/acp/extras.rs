//! Crumb's other editor extension methods:
//!
//! - `_crumb/ask {sessionId, prompt, kind, options, allowOther}` is sent by
//!   Crumb to an editor that advertised `_meta["com.elixpo.crumb/ask"]`; the
//!   editor answers `{selected: [label]}`, `{text}` or anything else to
//!   dismiss;
//! - `_crumb/mcp/resources {sessionId}` → `{resources: [{server, uri, name,
//!   description, mimeType}], problems: [{server, message}]}`;
//! - `_crumb/mcp/read {sessionId, server, uri}` → `{server, uri, text}`;
//! - `_crumb/session/list {cwd}` → `{sessions: [{sessionId, title, updatedAt,
//!   archived}]}`, archived ones included;
//! - `_crumb/session/rename {cwd, sessionId, title}` and
//!   `_crumb/session/archive {cwd, sessionId, archived}` → `{}`;
//! - `_crumb/context {sessionId}` → `{used, size, reserved, rows, tokens,
//!   cost}`;
//! - `_crumb/conversation/rewind {sessionId, messages, restoreFiles?}` → `{}`
//!   drops the turns from the first of those sent messages on; files are not
//!   touched unless `restoreFiles` is true, when the files Crumb's write tools
//!   changed in those turns are put back as `/rewind` does and the result is
//!   `{files: {restored, removed, skipped: [{path, reason}]}}`;
//! - `_crumb/conversation/fork {sessionId, messages}` → `{sessionId}` copies
//!   the conversation into a new session, leaving out the turns from the
//!   first of those sent messages on (none: the whole conversation); the
//!   editor then opens the new session with `session/load`;
//! - `_crumb/tools/list {sessionId}` → `{tools: [{name, description,
//!   enabled}]}` and `_crumb/tools/set {sessionId, disabled: [name]}` → `{}`.
//!
//! The MCP methods are requests from the editor's user, not agent tools. A
//! server held back for a changed script is not started.

use std::path::Path;

use crumb_agent::{QuestionAnswer, QuestionKind, UserQuestion};
use crumb_mcp::StdioMcpLimits;
use serde_json::{Value, json};

use super::{
    INTERNAL_ERROR, INVALID_PARAMS, METHOD_NOT_FOUND, iso_timestamp, request_title, string_param,
};

pub(crate) const ASK_METHOD: &str = "_crumb/ask";
pub(crate) const ASK_CAPABILITY: &str = "com.elixpo.crumb/ask";
pub(crate) const COMPACT_METHOD: &str = "_crumb/compact";
pub(crate) const COMPACT_CAPABILITY: &str = "com.elixpo.crumb/compact";
pub(crate) const MCP_PREFIX: &str = "_crumb/mcp/";
pub(crate) const MCP_CAPABILITY: &str = "com.elixpo.crumb/mcp-resources";
pub(crate) const SESSIONS_PREFIX: &str = "_crumb/session/";
pub(crate) const SESSIONS_CAPABILITY: &str = "com.elixpo.crumb/sessions";
pub(crate) const CONTEXT_METHOD: &str = "_crumb/context";
pub(crate) const CONTEXT_CAPABILITY: &str = "com.elixpo.crumb/context";
pub(crate) const TOOLS_LIST_METHOD: &str = "_crumb/tools/list";
pub(crate) const TOOLS_SET_METHOD: &str = "_crumb/tools/set";
pub(crate) const TOOLS_CAPABILITY: &str = "com.elixpo.crumb/tools";
pub(crate) const EDIT_METHOD: &str = "_crumb/conversation/rewind";
pub(crate) const EDIT_CAPABILITY: &str = "com.elixpo.crumb/edit-message";
/// Advertises `restoreFiles` on [`EDIT_METHOD`].
pub(crate) const REWIND_CODE_CAPABILITY: &str = "com.elixpo.crumb/rewind-code";
pub(crate) const FORK_METHOD: &str = "_crumb/conversation/fork";
pub(crate) const FORK_CAPABILITY: &str = "com.elixpo.crumb/fork";

pub(crate) fn handles(method: &str) -> bool {
    method == COMPACT_METHOD
        || method == CONTEXT_METHOD
        || method == TOOLS_LIST_METHOD
        || method == TOOLS_SET_METHOD
        || method == EDIT_METHOD
        || method == FORK_METHOD
        || method.starts_with(MCP_PREFIX)
        || method.starts_with(SESSIONS_PREFIX)
}

/// The sent `messages` of `_crumb/conversation/rewind`, oldest first.
pub(crate) fn sent_messages(params: &Value) -> Result<Vec<String>, (i64, String)> {
    params
        .get("messages")
        .and_then(Value::as_array)
        .and_then(|messages| {
            messages
                .iter()
                .map(|message| message.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()
        })
        .filter(|messages| !messages.is_empty())
        .ok_or_else(|| (INVALID_PARAMS, "missing `messages`".to_owned()))
}

/// The sent `messages` of `_crumb/conversation/fork`, oldest first; none
/// when the list is missing or empty.
pub(crate) fn fork_messages(params: &Value) -> Result<Vec<String>, (i64, String)> {
    match params.get("messages") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(messages)) if messages.is_empty() => Ok(Vec::new()),
        Some(_) => sent_messages(params),
    }
}

/// The `restoreFiles` flag of `_crumb/conversation/rewind`.
pub(crate) fn restore_files(params: &Value) -> Result<bool, (i64, String)> {
    match params.get("restoreFiles") {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(restore)) => Ok(*restore),
        Some(_) => Err((INVALID_PARAMS, "restoreFiles must be a boolean".to_owned())),
    }
}

/// The `disabled` names of `_crumb/tools/set`.
pub(crate) fn disabled_names(
    params: &Value,
) -> Result<std::collections::BTreeSet<String>, (i64, String)> {
    params
        .get("disabled")
        .and_then(Value::as_array)
        .and_then(|names| {
            names
                .iter()
                .map(|name| name.as_str().map(str::to_owned))
                .collect()
        })
        .ok_or_else(|| (INVALID_PARAMS, "missing `disabled` names".to_owned()))
}

/// Answers a `_crumb/session/*` request for the sessions saved under `cwd`.
pub(crate) fn session_request(method: &str, params: &Value) -> Result<Value, (i64, String)> {
    let cwd = string_param(params, "cwd")?;
    let workspace = std::fs::canonicalize(cwd)
        .map_err(|error| (INVALID_PARAMS, format!("unknown folder: {error}")))?;
    let root = crate::agent_runtime::session_root(&workspace);
    let failed = |error: anyhow::Error| (INTERNAL_ERROR, format!("{error:#}"));
    match method {
        "_crumb/session/list" => {
            let sessions = crumb_agent::list_sessions(&root)
                .map_err(failed)?
                .into_iter()
                .filter(|session| session.turns > 0)
                .map(|session| {
                    let id = session.id.as_str();
                    let title = session.label.clone().or_else(|| {
                        crate::session_resume::load_conversation(&root.join(id))
                            .and_then(|saved| request_title(&saved.turns.first()?.user))
                    });
                    json!({
                        "sessionId": id,
                        "title": title,
                        "updatedAt": iso_timestamp(session.last_event_at_ms),
                        "archived": session.archived,
                    })
                })
                .collect::<Vec<_>>();
            Ok(json!({"sessions": sessions}))
        }
        "_crumb/session/rename" => {
            let id = string_param(params, "sessionId")?;
            let title = string_param(params, "title")?;
            crumb_agent::set_session_label(&root, &id, &title).map_err(failed)?;
            Ok(json!({}))
        }
        "_crumb/session/archive" => {
            let id = string_param(params, "sessionId")?;
            let archived = params
                .get("archived")
                .and_then(Value::as_bool)
                .ok_or_else(|| (INVALID_PARAMS, "missing `archived`".to_owned()))?;
            crumb_agent::set_session_archived(&root, &id, archived).map_err(failed)?;
            Ok(json!({}))
        }
        other => Err((METHOD_NOT_FOUND, format!("method not found: {other}"))),
    }
}

/// Whether the editor can show the agent's questions.
pub(crate) fn can_ask(params: &Value) -> bool {
    params
        .get("clientCapabilities")
        .and_then(|capabilities| capabilities.get("_meta"))
        .and_then(|meta| meta.get(ASK_CAPABILITY))
        == Some(&Value::Bool(true))
}

pub(crate) fn question_params(session: &str, question: &UserQuestion) -> Value {
    let mut params = one_question(question);
    params["sessionId"] = Value::from(session);
    if !question.more.is_empty() {
        params["questions"] = question.tabs().map(one_question).collect();
    }
    params
}

fn one_question(question: &UserQuestion) -> Value {
    json!({
        "header": question.header,
        "placeholder": question.placeholder,
        "prompt": question.prompt,
        "kind": match question.kind {
            QuestionKind::Single => "single",
            QuestionKind::Multiple => "multiple",
            QuestionKind::Text => "text",
        },
        "options": question
            .options
            .iter()
            .map(|option| {
                json!({
                    "label": option.label,
                    "description": option.description,
                    "recommended": option.recommended,
                })
            })
            .collect::<Vec<_>>(),
        "allowOther": question.allow_other,
    })
}

/// The editor's answer; only offered labels count as a selection.
pub(crate) fn question_answer(result: Option<&Value>, question: &UserQuestion) -> QuestionAnswer {
    if question.more.is_empty() {
        return one_answer(result, question);
    }
    let Some(listed) = result
        .and_then(|result| result.get("answers"))
        .and_then(Value::as_array)
    else {
        return QuestionAnswer::Dismissed;
    };
    QuestionAnswer::Each(
        question
            .tabs()
            .enumerate()
            .map(|(index, tab)| one_answer(listed.get(index), tab))
            .collect(),
    )
}

fn one_answer(result: Option<&Value>, question: &UserQuestion) -> QuestionAnswer {
    let Some(result) = result else {
        return QuestionAnswer::Dismissed;
    };
    let text = result
        .get("text")
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
        .filter(|_| question.kind == QuestionKind::Text || question.allow_other);
    if let Some(text) = text
        && question.kind != QuestionKind::Multiple
    {
        return QuestionAnswer::Text(text.to_owned());
    }
    let mut selected = result
        .get("selected")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|label| question.options.iter().any(|option| option.label == *label))
        .map(str::to_owned)
        .collect::<Vec<_>>();
    if question.kind == QuestionKind::Single {
        selected.truncate(1);
    }
    if let Some(text) = text {
        if selected.is_empty() {
            return QuestionAnswer::Text(text.to_owned());
        }
        selected.push(text.to_owned());
    }
    if selected.is_empty() {
        QuestionAnswer::Dismissed
    } else {
        QuestionAnswer::Selected(selected)
    }
}

/// Answers a `_crumb/mcp/*` request for the session's workspace.
pub(crate) fn mcp_request(
    method: &str,
    params: &Value,
    workspace: &Path,
) -> Result<Value, (i64, String)> {
    let config = crate::read_agent_config(workspace)
        .map_err(|error| (INTERNAL_ERROR, format!("{error:#}")))?;
    let (startable, held) =
        crate::unsandboxed_scripts::startable_mcp_servers(&config.mcp_servers, workspace);
    let limits = StdioMcpLimits::default();
    match method {
        "_crumb/mcp/resources" => {
            let (resources, mut problems) =
                crumb_mcp::list_stdio_resources(&startable, workspace, limits);
            problems.extend(held);
            Ok(json!({
                "resources": resources
                    .iter()
                    .map(|resource| json!({
                        "server": resource.server_id,
                        "uri": resource.uri,
                        "name": resource.name,
                        "description": resource.description,
                        "mimeType": resource.mime_type,
                    }))
                    .collect::<Vec<_>>(),
                "problems": problems
                    .iter()
                    .map(|problem| json!({"server": problem.server_id, "message": problem.message}))
                    .collect::<Vec<_>>(),
            }))
        }
        "_crumb/mcp/read" => {
            let id = string_param(params, "server")?;
            let uri = string_param(params, "uri")?;
            let server = startable
                .iter()
                .find(|server| server.id == id)
                .ok_or_else(|| (INVALID_PARAMS, format!("MCP server `{id}` cannot start")))?;
            let text = crumb_mcp::read_stdio_resource(server, workspace, &uri, limits)
                .map_err(|error| (INTERNAL_ERROR, format!("{error:#}")))?;
            Ok(json!({"server": id, "uri": uri, "text": text}))
        }
        other => Err((METHOD_NOT_FOUND, format!("method not found: {other}"))),
    }
}

#[cfg(test)]
mod tests {
    use crumb_agent::{QuestionAnswer, QuestionKind, QuestionOption, UserQuestion};
    use serde_json::json;

    use super::question_answer;

    #[test]
    fn only_offered_labels_and_allowed_text_answer_a_question() {
        let question = UserQuestion {
            prompt: "Which?".to_owned(),
            kind: QuestionKind::Single,
            options: vec![QuestionOption {
                label: "a".to_owned(),
                description: None,
                recommended: false,
            }],
            allow_other: false,
            header: None,
            placeholder: None,
            more: Vec::new(),
        };
        let answer = |result| question_answer(Some(&result), &question);
        assert_eq!(
            answer(json!({"selected": ["a"]})),
            QuestionAnswer::Selected(vec!["a".to_owned()])
        );
        assert_eq!(
            answer(json!({"selected": ["b"]})),
            QuestionAnswer::Dismissed
        );
        assert_eq!(answer(json!({"text": "b"})), QuestionAnswer::Dismissed);
        assert_eq!(question_answer(None, &question), QuestionAnswer::Dismissed);
    }
}
