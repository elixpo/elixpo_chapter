//! The running view over ACP, as Crumb extensions:
//!
//! - `_crumb/running` (request) returns the connection's
//!   [`RunningSnapshot`](crate::running::RunningSnapshot):
//!   `{"items": [...], "active": n}`.
//! - `_crumb/running_changed` (notification, same params) follows each
//!   change once the client has asked for the snapshot, at most twice a
//!   second. Clients that never ask get none.
//! - `_crumb/stop {"id"}` stops an item one of the connection's sessions
//!   started. A stopped command's item then says who stopped it, how it
//!   ended and its last line.
//! - `_crumb/background {"id"}` moves a foreground `run_shell` command (an
//!   item with `backgroundable: true`) to the background: it keeps running
//!   as a job, and the agent's tool call returns with the job number.
//! - `_crumb/running_output {"id"}` returns `{"text"}`: an item's
//!   transcript or output, secrets redacted, for an item on the
//!   connection's board.
//!
//! `initialize` advertises them under
//! `agentCapabilities._meta["com.elixpo.crumb/running"]`.

use std::io::Write;
use std::time::{Duration, Instant};

use anyhow::Result;
use serde_json::{Map, Value, json};

use super::{AcpBackend, AcpServer, INVALID_PARAMS};
use crate::running::RunningSnapshot;

pub(crate) const CAPABILITY: &str = "com.elixpo.crumb/running";
pub(crate) const RUNNING: &str = "_crumb/running";
pub(crate) const RUNNING_CHANGED: &str = "_crumb/running_changed";
pub(crate) const STOP: &str = "_crumb/stop";
pub(crate) const BACKGROUND: &str = "_crumb/background";
pub(crate) const OUTPUT: &str = "_crumb/running_output";
/// The snapshot is checked, and a change sent, at most this often.
pub(crate) const INTERVAL: Duration = Duration::from_millis(500);

/// `session/new` `_meta` key, and the capability that says it is honoured.
pub(crate) const ASK_EVERY_TIME: &str = "com.elixpo.crumb/ask-every-time";

/// Crumb's extension capabilities for `agentCapabilities._meta`. Other
/// extensions add their own keys to the same map.
pub(crate) fn capability_meta() -> Map<String, Value> {
    let mut meta = Map::new();
    meta.insert(ASK_EVERY_TIME.to_owned(), Value::Bool(true));
    meta.insert(
        CAPABILITY.to_owned(),
        json!({
            "version": 1,
            "methods": [RUNNING, STOP, OUTPUT, BACKGROUND],
            "notifications": [RUNNING_CHANGED],
        }),
    );
    meta
}

fn snapshot_params(snapshot: &RunningSnapshot) -> Value {
    json!({"items": snapshot.items, "active": snapshot.active()})
}

/// When to tell a client its running view changed.
#[derive(Default)]
pub(crate) struct RunningWatch {
    /// The client asked for the snapshot, so it wants changes.
    subscribed: bool,
    sent: Option<RunningSnapshot>,
    checked: Option<Instant>,
}

impl RunningWatch {
    fn fetched(&mut self, snapshot: &RunningSnapshot) {
        self.subscribed = true;
        self.sent = Some(snapshot.clone());
        self.checked = Some(Instant::now());
    }

    /// Checks again at the next chance, as after a stop.
    fn recheck(&mut self) {
        self.checked = None;
    }

    /// The snapshot to send, when the client wants changes, [`INTERVAL`] has
    /// passed since the last check, and something but the clock changed.
    fn due(&mut self, snapshot: impl FnOnce() -> RunningSnapshot) -> Option<RunningSnapshot> {
        if !self.subscribed
            || self
                .checked
                .is_some_and(|checked| checked.elapsed() < INTERVAL)
        {
            return None;
        }
        self.checked = Some(Instant::now());
        let snapshot = snapshot();
        if self
            .sent
            .as_ref()
            .is_some_and(|sent| !snapshot.differs_from(sent))
        {
            return None;
        }
        self.sent = Some(snapshot.clone());
        Some(snapshot)
    }
}

impl<B: AcpBackend, W: Write> AcpServer<B, W> {
    /// Answers `_crumb/running`, `_crumb/stop`, `_crumb/background` and
    /// `_crumb/running_output`; `None` for other methods.
    pub(super) fn running_request(
        &mut self,
        method: &str,
        params: &Value,
    ) -> Option<Result<Value, (i64, String)>> {
        match method {
            RUNNING => {
                let snapshot = self.backend.running().snapshot();
                self.running.fetched(&snapshot);
                Some(Ok(snapshot_params(&snapshot)))
            }
            STOP => Some(self.stop_running(params)),
            BACKGROUND => Some(self.background_running(params)),
            OUTPUT => Some(self.running_output(params)),
            _ => None,
        }
    }

    fn stop_running(&mut self, params: &Value) -> Result<Value, (i64, String)> {
        let id = id_param(params)?;
        self.backend
            .running()
            .stop_owned(id, &self.backend.session_ids())
            .map_err(|error| (INVALID_PARAMS, format!("{error:#}")))?;
        self.running.recheck();
        Ok(json!({}))
    }

    fn background_running(&mut self, params: &Value) -> Result<Value, (i64, String)> {
        let id = id_param(params)?;
        self.backend
            .running()
            .background_owned(id, &self.backend.session_ids())
            .map_err(|error| (INVALID_PARAMS, format!("{error:#}")))?;
        self.running.recheck();
        Ok(json!({}))
    }

    /// Only items on this connection's board are read: its sessions' and its
    /// workspaces' local jobs.
    fn running_output(&self, params: &Value) -> Result<Value, (i64, String)> {
        let id = id_param(params)?;
        self.backend
            .running()
            .output(id)
            .map(|text| json!({"text": text}))
            .ok_or_else(|| (INVALID_PARAMS, format!("nothing running has the id `{id}`")))
    }

    /// Sends `_crumb/running_changed` when it is due.
    pub(super) fn notify_running(&mut self) -> Result<()> {
        let backend = &self.backend;
        let Some(snapshot) = self.running.due(|| backend.running().snapshot()) else {
            return Ok(());
        };
        self.send(&json!({
            "jsonrpc": "2.0",
            "method": RUNNING_CHANGED,
            "params": snapshot_params(&snapshot),
        }))
    }
}

fn id_param(params: &Value) -> Result<&str, (i64, String)> {
    params
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| (INVALID_PARAMS, "id is required".to_owned()))
}

#[cfg(test)]
mod tests {
    use super::RunningWatch;
    use crate::running::RunningSnapshot;
    use crate::running::RunningStatus;
    use crate::running::tests::item;

    #[test]
    fn changes_are_sent_only_when_subscribed_and_at_most_twice_a_second() {
        let first = RunningSnapshot {
            items: vec![item("agent:a", RunningStatus::Running, Some("s1"))],
        };
        let mut changed = first.clone();
        changed.items[0].status = RunningStatus::Done;
        let mut watch = RunningWatch::default();
        assert!(watch.due(|| changed.clone()).is_none(), "not subscribed");
        watch.fetched(&first);
        assert!(watch.due(|| changed.clone()).is_none(), "too soon");
        watch.recheck();
        assert_eq!(watch.due(|| changed.clone()), Some(changed.clone()));
        watch.recheck();
        assert!(watch.due(|| changed.clone()).is_none(), "nothing new");
    }
}
