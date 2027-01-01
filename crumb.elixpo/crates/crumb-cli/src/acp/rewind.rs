//! Checkpoints and rewind for editors, as ACP extension methods (the spec
//! reserves names starting with `_` for them):
//!
//! - `_crumb/checkpoints {sessionId}` → `{sessionId, checkpoints: [{id,
//!   turn, startedAtMs, files: [{path, additions, deletions, restorable,
//!   restored}], additions, deletions, rewound}]}`, oldest first;
//! - `_crumb/rewind/preview {sessionId, checkpointId}` → `{sessionId,
//!   checkpointId, conflicts, files: [{path, action, reason, existsNow,
//!   existsAfter, hidden, current, restored, diff}]}`, changing nothing;
//! - `_crumb/rewind {sessionId, checkpointId, force?}` → `{sessionId,
//!   checkpointId, restored, removed, overwritten, skipped}`.
//!
//! Rewinding to a checkpoint puts the files Crumb's write tools changed in
//! that turn and every later one back as they were before it. When a file
//! changed after Crumb edited it, `_crumb/rewind` is refused with error
//! [`CONFLICT`] unless `force` is true; an editor sets `force` only after
//! showing the preview and getting a second confirmation. The conversation
//! is not changed.
//!
//! These are requests from the editor, so only the user can start a rewind:
//! no agent tool reaches them, and a session whose turn is running refuses.
//! Crumb advertises them in `initialize` as
//! `agentCapabilities._meta["com.elixpo.crumb/rewind"]`.

use std::path::PathBuf;

use serde_json::{Map, Value};

use super::INVALID_PARAMS;
use crate::rewind::api;

/// The `_meta` key in `agentCapabilities` that advertises the methods.
pub(crate) const CAPABILITY: &str = "com.elixpo.crumb/rewind";
pub(crate) const CHECKPOINTS: &str = "_crumb/checkpoints";
pub(crate) const PREVIEW: &str = "_crumb/rewind/preview";
pub(crate) const REWIND: &str = "_crumb/rewind";
/// `{sessionId}`: undoes the newest rewind.
pub(crate) const REDO: &str = "_crumb/rewind/redo";
/// The error code of a rewind refused because files changed after Crumb
/// edited them (JSON-RPC's range for server errors).
pub(crate) const CONFLICT: i64 = -32010;

/// Whether `method` is one of these extension methods.
pub(crate) fn handles(method: &str) -> bool {
    matches!(method, CHECKPOINTS | PREVIEW | REWIND | REDO)
}

/// Adds the capability to an `initialize` result.
pub(crate) fn advertise(mut result: Value) -> Value {
    let capabilities = &mut result["agentCapabilities"];
    if !capabilities.get("_meta").is_some_and(Value::is_object) {
        capabilities["_meta"] = Value::Object(Map::new());
    }
    capabilities["_meta"][CAPABILITY] = Value::Bool(true);
    result
}

/// Answers one request. `session_cwd` gives the workspace of a session
/// open on this connection.
pub(crate) fn request(
    method: &str,
    params: &Value,
    session_cwd: impl FnOnce(&str) -> Option<PathBuf>,
) -> Result<Value, (i64, String)> {
    let session = string_param(params, "sessionId")?;
    let cwd = session_cwd(&session)
        .ok_or_else(|| (INVALID_PARAMS, format!("unknown session `{session}`")))?;
    let answer = match method {
        CHECKPOINTS => api::list(&cwd, &session),
        PREVIEW => api::preview(&cwd, &session, &string_param(params, "checkpointId")?),
        REDO => api::redo(&cwd, &session),
        _ => {
            let checkpoint = string_param(params, "checkpointId")?;
            let force = match params.get("force") {
                None | Some(Value::Null) => false,
                Some(Value::Bool(force)) => *force,
                Some(_) => return Err((INVALID_PARAMS, "force must be a boolean".to_owned())),
            };
            api::rewind(&cwd, &session, &checkpoint, force)
        }
    };
    answer.map_err(|error| {
        let code = if error.downcast_ref::<api::Conflict>().is_some() {
            CONFLICT
        } else {
            INVALID_PARAMS
        };
        (code, format!("{error:#}"))
    })
}

fn string_param(params: &Value, name: &str) -> Result<String, (i64, String)> {
    params
        .get(name)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| (INVALID_PARAMS, format!("{name} is required")))
}
