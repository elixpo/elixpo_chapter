//! Background sub-agents over ACP.
//!
//! - `initialize` advertises `agentCapabilities._meta["com.elixpo.crumb/delegation"]`.
//!   An editor that sets `clientCapabilities._meta["com.elixpo.crumb/delegation"]`
//!   to `true` also gets turns the agent starts itself: when a sub-agent
//!   reports to an idle session, `_crumb/turn_started {sessionId, reason:
//!   "agent_report"}` is sent, the turn streams as usual `session/update`s,
//!   and `_crumb/turn_finished {sessionId, stopReason}` (or `{sessionId,
//!   error}`) ends it. Without it, waiting reports reach the next prompt.
//! - `_crumb/agent_started {sessionId, agent}` when a sub-agent is started;
//!   `agent` is `{id, title, brief, status, activity, tokens, model,
//!   elapsedMs, write, files}`.
//! - `_crumb/agent_report {sessionId, report}` when one finishes; `report`
//!   is `{id, title, status, report, firstLine, tokens, model, elapsedMs,
//!   changedFiles}` with the full report text.
//! - The `tool_call_update` that finishes a `delegate`, `message_agent`,
//!   `stop_agent` or `spawn_agents` call carries
//!   `_meta["com.elixpo.crumb/agents"]`: `[{id, title, brief, status,
//!   activity, tokens, model, elapsedMs}]` for the agents it started.

use std::io::Write;
use std::sync::mpsc::Receiver;
use std::time::Instant;

use anyhow::Result;
use crumb_harness::DelegationNotice;
use crumb_harness_dsh::HarnessActivity;
use serde_json::{Value, json};

use super::{AcpBackend, AcpServer, Incoming};

pub(super) const CAPABILITY: &str = "com.elixpo.crumb/delegation";
pub(super) const AGENT_STARTED: &str = "_crumb/agent_started";
pub(super) const AGENT_REPORT: &str = "_crumb/agent_report";
pub(super) const TURN_STARTED: &str = "_crumb/turn_started";
pub(super) const TURN_FINISHED: &str = "_crumb/turn_finished";
/// Tool calls whose finish lists the agents they started.
const DELEGATING_TOOLS: [&str; 5] = [
    "delegate",
    "message_agent",
    "stop_agent",
    "continue_agent",
    "spawn_agents",
];

/// Advertises delegation; `true` when the editor shows agent-started turns.
pub(super) fn advertise(result: &mut Value, params: &Value) -> bool {
    result["agentCapabilities"]["_meta"][CAPABILITY] = Value::Bool(true);
    params.pointer("/clientCapabilities/_meta/com.elixpo.crumb~1delegation")
        == Some(&Value::Bool(true))
}

/// One session's notices as `(method, params)`.
pub(super) fn notices(session: &str, notices: Vec<DelegationNotice>) -> Vec<(&'static str, Value)> {
    notices
        .into_iter()
        .map(|notice| match notice {
            DelegationNotice::Started(status) => (
                AGENT_STARTED,
                json!({"sessionId": session, "agent": status.to_json()}),
            ),
            DelegationNotice::Finished(report) => (
                AGENT_REPORT,
                json!({"sessionId": session, "report": report.to_json()}),
            ),
        })
        .collect()
}

/// Agents started after `since` belong to the next delegating call that
/// finishes.
pub(super) struct DelegatingCalls {
    since: Instant,
}

impl Default for DelegatingCalls {
    fn default() -> Self {
        Self {
            since: Instant::now(),
        }
    }
}

impl<B: AcpBackend, W: Write> AcpServer<B, W> {
    /// Sends `_crumb/agent_started` and `_crumb/agent_report`.
    pub(super) fn notify_agents(&mut self) -> Result<()> {
        for (method, params) in self.backend.agent_notices() {
            self.send(&json!({"jsonrpc": "2.0", "method": method, "params": params}))?;
        }
        Ok(())
    }

    /// Adds `_meta["com.elixpo.crumb/agents"]` to the update that finishes
    /// a delegating tool call.
    pub(super) fn mark_delegating(
        &self,
        session: &str,
        activity: &HarnessActivity,
        calls: &mut DelegatingCalls,
        update: &mut Value,
    ) {
        let HarnessActivity::ToolFinished { name, .. } = activity else {
            return;
        };
        if !DELEGATING_TOOLS.contains(&name.as_str()) {
            return;
        }
        let agents = self.backend.agents_since(session, calls.since);
        calls.since = Instant::now();
        if !agents.is_empty() {
            update["_meta"][crate::delegation::AGENTS_META] = Value::Array(agents);
        }
    }

    /// Runs the follow-up turn for an idle session whose sub-agents
    /// reported, when the editor shows such turns.
    pub(super) fn wake_idle_session(&mut self, incoming: &Receiver<Incoming>) -> Result<()> {
        if !self.auto_wake {
            return Ok(());
        }
        let Some((session, prompt)) = self.backend.take_wake() else {
            return Ok(());
        };
        let started = json!({"sessionId": session, "reason": "agent_report"});
        let record = crate::next_prompt::TurnRecord::new(prompt.clone());
        let finished = match self.backend.start_turn(&session, prompt) {
            Ok(turn) => {
                self.send_turn_notice(TURN_STARTED, &started)?;
                match self.drive_turn(&session, turn, record, incoming)? {
                    Ok(result) => {
                        json!({"sessionId": session, "stopReason": result["stopReason"]})
                    }
                    Err((_, message)) => json!({"sessionId": session, "error": message}),
                }
            }
            Err(error) => json!({"sessionId": session, "error": format!("{error:#}")}),
        };
        self.send_turn_notice(TURN_FINISHED, &finished)
    }

    fn send_turn_notice(&mut self, method: &str, params: &Value) -> Result<()> {
        self.send(&json!({"jsonrpc": "2.0", "method": method, "params": params}))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{advertise, notices};

    #[test]
    fn delegation_is_advertised_and_auto_wake_is_opt_in() {
        let mut result = json!({});
        assert!(!advertise(&mut result, &json!({})));
        assert_eq!(
            result["agentCapabilities"]["_meta"]["com.elixpo.crumb/delegation"],
            true
        );
        let opted = json!({"clientCapabilities": {"_meta": {"com.elixpo.crumb/delegation": true}}});
        assert!(advertise(&mut json!({}), &opted));
        assert_eq!(notices("s1", Vec::new()), Vec::new());
    }
}
