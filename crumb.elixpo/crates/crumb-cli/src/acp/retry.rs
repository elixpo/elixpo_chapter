//! Provider retries over ACP.
//!
//! - An editor that sets `clientCapabilities._meta["com.elixpo.crumb/retry"]`
//!   to `true` is told about each retry of the main chat request, and the
//!   request gets up to ten attempts with a backoff capped at 30 s (see
//!   [`crate::provider_retry`]). `agentCapabilities._meta` carries the same
//!   key.
//! - `_crumb/retry {sessionId, kind, attempt, maxAttempts, retryInMs,
//!   status, message}` is sent before each wait. `kind` is `offline`,
//!   `server`, `rate_limited` or `timeout`; `attempt` counts from 1 and is
//!   the attempt about to be made; `status` is the HTTP status, or `null`
//!   when no response came. A turn that gets going again simply streams on;
//!   one whose attempts run out ends with the usual `session/prompt` error.
//! - `_crumb/retry_now {sessionId}` ends the current wait at once. It answers
//!   `{}` whether or not a retry is waiting.

use std::io::Write;

use anyhow::Result;
use serde_json::{Value, json};

use super::{AcpBackend, AcpServer};

pub(super) const CAPABILITY: &str = "com.elixpo.crumb/retry";
pub(super) const NOTICE: &str = "_crumb/retry";
pub(super) const RETRY_NOW: &str = "_crumb/retry_now";

/// Advertises retry notices; `true` when the editor wants them.
pub(super) fn advertise(result: &mut Value, params: &Value) -> bool {
    result["agentCapabilities"]["_meta"][CAPABILITY] = Value::Bool(true);
    params.pointer("/clientCapabilities/_meta/com.elixpo.crumb~1retry") == Some(&Value::Bool(true))
}

/// `_crumb/retry_now`, answered outside and during a turn.
pub(super) fn request(method: &str) -> Option<Result<Value, (i64, String)>> {
    (method == RETRY_NOW).then(|| {
        crate::provider_retry::retry_now();
        Ok(json!({}))
    })
}

/// `_crumb/retry`'s params for one queued notice.
fn params(session: &str, mut notice: Value) -> Value {
    notice["sessionId"] = Value::from(session);
    notice
}

impl<B: AcpBackend, W: Write> AcpServer<B, W> {
    /// Sends `_crumb/retry` for each retry since the last call.
    pub(super) fn notify_retries(&mut self, session: &str) -> Result<()> {
        for notice in crate::provider_retry::take() {
            let params = params(session, notice);
            self.send(&json!({"jsonrpc": "2.0", "method": NOTICE, "params": params}))?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{advertise, params, request};

    #[test]
    fn only_an_editor_that_asks_hears_about_retries() {
        let mut result = json!({});
        assert!(!advertise(&mut result, &json!({})));
        assert_eq!(
            result["agentCapabilities"]["_meta"]["com.elixpo.crumb/retry"],
            true
        );
        let asked = json!({"clientCapabilities": {"_meta": {"com.elixpo.crumb/retry": true}}});
        assert!(advertise(&mut json!({}), &asked));
    }

    #[test]
    fn notices_carry_the_session() {
        let sent = params("s1", json!({"kind": "offline", "attempt": 2}));
        assert_eq!(
            sent,
            json!({"kind": "offline", "attempt": 2, "sessionId": "s1"})
        );
        assert!(request("session/new").is_none());
    }
}
