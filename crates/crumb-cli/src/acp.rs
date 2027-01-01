//! `crumb acp`: Crumb as an Agent Client Protocol (v1) agent over stdio.
//!
//! Editors such as Zed start `crumb acp` and speak newline-delimited
//! JSON-RPC 2.0 on its stdin and stdout. Each prompt runs one Crumb turn; its
//! text, reasoning and tool calls stream back as `session/update`
//! notifications, approvals become `session/request_permission` requests to
//! the editor, and `session/cancel` cancels the turn. Crumb's file edits
//! carry a `diff` so the editor can show them, before approval when one is
//! needed and once they are done. Sessions offer Crumb's permission modes
//! (the terminal's Shift+Tab modes) as ACP session modes, and the mode, text
//! model and reasoning effort as session config options. The agent's task
//! list is sent as the session's `plan`, and the workspace's custom commands
//! are offered as `/` commands that expand as they do in the terminal.
//! stdout carries protocol messages only; diagnostics go to stderr.
//!
//! The protocol loop is written against [`AcpBackend`] so that it can be
//! tested without a model; [`RuntimeBackend`] runs real Crumb turns.

mod agents;
pub(crate) mod diff;
pub(crate) mod discord;
mod extras;
mod lifecycle;
pub(crate) mod memory;
mod retry;
pub(crate) mod running;

pub(crate) use lifecycle::parse_parent_pid;

use std::collections::{BTreeMap, VecDeque};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, TryRecvError};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine as _;
use crumb_agent::session_models::SessionModels;
use crumb_agent::{
    AgentConfig, ApprovalMode, ApprovalRequest, Modality, PendingApproval, PendingQuestion,
    PermissionMode, QuestionAnswer, RiskClass,
};
use crumb_harness::ConversationSnapshot;
use crumb_harness_dsh::HarnessActivity;
use serde_json::{Map, Value, json};

use crate::agent_runtime::{AgentRuntime, AgentTurnTask, ToolSet};
use crate::session_steps::Step;

mod rewind;

/// The ACP major version this agent speaks.
pub(crate) const PROTOCOL_VERSION: u64 = 1;

const PARSE_ERROR: i64 = -32700;
const INVALID_REQUEST: i64 = -32600;
const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;
const INTERNAL_ERROR: i64 = -32603;

/// How often a running turn checks for editor messages between events.
const TURN_POLL: Duration = Duration::from_millis(25);
/// How often an idle connection checks for Discord draft changes.
const IDLE_POLL: Duration = Duration::from_millis(250);

const ALLOW_ONCE: &str = "allow-once";
const ALLOW_ALWAYS: &str = "allow-always";
const REJECT_ONCE: &str = "reject-once";

/// One JSON-RPC message read from the editor.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Incoming {
    Request {
        id: Value,
        method: String,
        params: Value,
    },
    Notification {
        method: String,
        params: Value,
    },
    Response {
        id: Value,
        result: Option<Value>,
    },
    /// A line that is not a valid JSON-RPC message; the error is answered.
    Invalid(Value),
    /// The editor is gone: its input ended or its process exited.
    Hangup,
}

pub(crate) fn parse_incoming(line: &str) -> Incoming {
    let Ok(message) = serde_json::from_str::<Value>(line) else {
        return Incoming::Invalid(error_response(&Value::Null, PARSE_ERROR, "parse error"));
    };
    let id = message.get("id").cloned();
    match (message.get("method").and_then(Value::as_str), id) {
        (Some(method), Some(id)) => Incoming::Request {
            id,
            method: method.to_owned(),
            params: message.get("params").cloned().unwrap_or(Value::Null),
        },
        (Some(method), None) => Incoming::Notification {
            method: method.to_owned(),
            params: message.get("params").cloned().unwrap_or(Value::Null),
        },
        (None, Some(id)) if message.get("result").is_some() || message.get("error").is_some() => {
            Incoming::Response {
                id,
                result: message.get("result").cloned(),
            }
        }
        (None, id) => Incoming::Invalid(error_response(
            &id.unwrap_or(Value::Null),
            INVALID_REQUEST,
            "invalid request",
        )),
    }
}

fn error_response(id: &Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

/// The editor's answer to a permission request, as one of Crumb's own
/// approval decisions.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum PermissionChoice {
    /// Run this one call.
    AllowOnce,
    /// Run it and stop asking for this tool, as the terminal's `a` key does.
    AllowAlways,
    Reject,
}

/// A tool approval waiting for the editor's answer. Dropping it denies.
pub(crate) struct ApprovalPrompt {
    pub tool: String,
    pub arguments: Value,
    /// Whether Crumb can remember an "always allow" for this tool; only then
    /// is the editor offered that option.
    pub always: bool,
    decide: Option<Box<dyn FnOnce(PermissionChoice) + Send>>,
}

impl ApprovalPrompt {
    pub(crate) fn new(
        tool: impl Into<String>,
        arguments: Value,
        decide: impl FnOnce(PermissionChoice) + Send + 'static,
    ) -> Self {
        Self {
            tool: tool.into(),
            arguments,
            always: false,
            decide: Some(Box::new(decide)),
        }
    }

    /// Offers "always allow" too.
    pub(crate) fn allowing_always(mut self) -> Self {
        self.always = true;
        self
    }

    fn resolve(mut self, choice: PermissionChoice) {
        if let Some(decide) = self.decide.take() {
            decide(choice);
        }
    }
}

impl Drop for ApprovalPrompt {
    fn drop(&mut self) {
        if let Some(decide) = self.decide.take() {
            decide(PermissionChoice::Reject);
        }
    }
}

/// What a running turn produced since it was last polled.
pub(crate) enum TurnSignal {
    Activity(HarnessActivity),
    Approval(ApprovalPrompt),
    Question(PendingQuestion),
    Idle,
    Finished,
}

/// How a turn ended.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum TurnEnd {
    Stop(&'static str),
    Error(String),
}

pub(crate) trait AcpTurn {
    fn poll(&mut self, timeout: Duration) -> TurnSignal;
    fn cancel(&self);
    /// Adds a message to the turn without interrupting it.
    fn steer(&self, _message: &str) -> Result<()> {
        bail!("this turn does not accept messages")
    }
    /// The most context this turn's model may hold, when known.
    fn context_window(&self) -> Option<u64> {
        None
    }
}

/// A session listed by `session/list`.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ListedSession {
    pub id: String,
    pub cwd: PathBuf,
    pub title: Option<String>,
    /// When the session last did something, in Unix milliseconds.
    pub updated_at_ms: Option<u64>,
}

/// The session setting shown as the ACP session mode.
const MODE_SETTING: &str = "mode";
const APPROVALS_SETTING: &str = "permissions";
const MODEL_SETTING: &str = "model";
const EFFORT_SETTING: &str = "effort";
const CONTEXT_SETTING: &str = "context";
const TOOLS_SETTING: &str = "tools";
const SANDBOX_SETTING: &str = "sandbox";

/// Adds a message to the running turn.
const STEER_METHOD: &str = "_crumb/steer";
const STEER_CAPABILITY: &str = "com.elixpo.crumb/steer";

/// One value a session setting can take.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct SettingChoice {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    /// Extra display data, sent as the choice's `_meta`.
    pub meta: Option<Value>,
}

/// A session setting the editor can change, sent as an ACP `select` config
/// option. The one with id [`MODE_SETTING`] is also sent as the session modes.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct SessionSetting {
    pub id: &'static str,
    pub name: &'static str,
    /// The ACP option category: `mode`, `model` or `thought_level`.
    pub category: &'static str,
    pub current: String,
    pub choices: Vec<SettingChoice>,
}

pub(crate) trait AcpBackend {
    type Turn: AcpTurn;
    fn new_session(&mut self, cwd: &Path) -> Result<String>;
    /// Makes every write, command and MCP call of an open session reach the
    /// editor, ignoring the workspace's saved grants and approval mode.
    fn ask_every_time(&mut self, session: &str) -> Result<()>;
    fn resume_session(&mut self, session: &str, cwd: &Path) -> Result<()>;
    fn close_session(&mut self, session: &str) -> Result<()>;
    fn list_sessions(&self, cwd: Option<&Path>) -> Result<Vec<ListedSession>>;
    /// The redacted conversation saved for an open session, which
    /// `session/load` replays to the editor.
    fn saved_conversation(&self, session: &str) -> Option<ConversationSnapshot>;
    /// The step log saved for an open session; `session/load` replays each
    /// turn's steps between its message and its answer.
    fn saved_steps(&self, _session: &str) -> Vec<Step> {
        Vec::new()
    }
    /// The workspace a session's tools run in, for edit paths and diffs.
    fn session_cwd(&self, session: &str) -> Option<PathBuf>;
    /// The settings the editor can change for a session; empty when there
    /// are none.
    fn session_settings(&self, session: &str) -> Result<Vec<SessionSetting>>;
    /// Changes one setting to one of the choices it offers. The server checks
    /// that the value was offered before calling this.
    fn set_session_setting(&mut self, session: &str, setting: &str, value: &str) -> Result<()>;
    /// What fills the context, and what the session has used.
    fn context_report(&self, _session: &str) -> Result<Value> {
        bail!("this agent cannot describe its context")
    }
    /// The tools a session can be offered, as `[{name, description, enabled}]`.
    fn session_tools(&self, _session: &str) -> Result<Value> {
        bail!("this agent cannot list its tools")
    }
    fn set_disabled_tools(
        &mut self,
        _session: &str,
        _names: std::collections::BTreeSet<String>,
    ) -> Result<()> {
        bail!("this agent cannot switch tools off")
    }
    fn start_turn(&mut self, session: &str, prompt: String) -> Result<Self::Turn>;
    /// Whether a prompt may carry images and audio.
    fn prompt_inputs(&self) -> (bool, bool) {
        (false, false)
    }
    /// Refuses a session that cannot send images or audio at all.
    fn accepts_media(&self, _session: &str) -> Result<()> {
        Ok(())
    }
    fn finish_turn(&mut self, session: &str, turn: Self::Turn, cancelled: bool) -> TurnEnd;
    /// How the session's last turn checked its work, once, for the turn's
    /// `_meta` (see [`crate::verification`]).
    fn take_verification(&mut self, _session: &str) -> Option<Value> {
        None
    }
    /// Summarises earlier turns now, as `/compact` does: `{message}`, with
    /// `tokensBefore`, `tokensAfter` and `summary` when known.
    fn compact(&mut self, _session: &str, _focus: Option<&str>) -> Result<Value> {
        bail!("this agent cannot compact a conversation")
    }
    /// Drops the turns from the first of these sent messages on. With
    /// `restore_files` it first puts back the files Crumb's write tools
    /// changed in those turns and returns what it did.
    fn drop_messages(
        &mut self,
        _session: &str,
        _sent: &[String],
        _restore_files: bool,
    ) -> Result<Option<Value>> {
        bail!("this agent cannot edit a sent message")
    }
    /// Context used and available, in estimated tokens, between turns.
    fn context_usage(&self, _session: &str) -> Option<(u64, u64)> {
        None
    }
    /// The prompt cache the session's latest turn wrote, as the
    /// `_meta["com.elixpo.crumb/cache"]` of its usage updates.
    fn prompt_cache(&self, _session: &str) -> Option<Value> {
        None
    }
    /// What this connection's sessions are running, for `_crumb/running`.
    fn running(&self) -> crate::running::RunningBoard {
        crate::running::RunningBoard::default()
    }
    /// This connection's sessions: `_crumb/stop` stops only their items.
    fn session_ids(&self) -> Vec<String> {
        Vec::new()
    }
    /// The owner's pending Discord drafts, when a Discord bot is configured.
    fn discord_drafts(&mut self) -> Option<&mut dyn discord::DraftStore> {
        None
    }
    /// The user's likely next prompt after a finished turn, if any.
    fn next_prompt(
        &mut self,
        _session: &str,
        _record: &crate::next_prompt::TurnRecord,
    ) -> Option<crate::next_prompt::Suggestion> {
        None
    }
    /// Sub-agent starts and reports not yet sent, as `(method, params)`.
    fn agent_notices(&mut self) -> Vec<(&'static str, Value)> {
        Vec::new()
    }
    /// An idle session with sub-agent reports waiting, and the prompt that
    /// hands them to its main agent.
    fn take_wake(&mut self) -> Option<(String, String)> {
        None
    }
    /// `_meta["com.elixpo.crumb/agents"]` entries for helpers and
    /// sub-agents a session started since `since`.
    fn agents_since(&self, _session: &str, _since: std::time::Instant) -> Vec<Value> {
        Vec::new()
    }
}

/// The protocol side of `crumb acp`: one editor connection.
// Independent per-connection flags, not states of one machine.
#[allow(clippy::struct_excessive_bools)]
pub(crate) struct AcpServer<B: AcpBackend, W: Write> {
    backend: B,
    out: W,
    next_request: u64,
    running: running::RunningWatch,
    /// Whether `initialize` advertised Discord drafts, so changes are sent.
    discord_notify: bool,
    /// Whether the editor can show the agent's questions.
    can_ask: bool,
    /// Next-prompt suggestions still being made, by session.
    late: Vec<(String, crate::next_prompt::Pending)>,
    /// Whether the editor shows turns the agent starts itself, when a
    /// sub-agent reports to an idle session.
    auto_wake: bool,
    /// The editor is gone; the server stops once the current turn ends.
    hung_up: bool,
}

impl<B: AcpBackend, W: Write> AcpServer<B, W> {
    pub(crate) fn new(backend: B, out: W) -> Self {
        Self {
            backend,
            out,
            next_request: 0,
            running: running::RunningWatch::default(),
            discord_notify: false,
            can_ask: false,
            late: Vec::new(),
            auto_wake: false,
            hung_up: false,
        }
    }

    /// Serves messages until the editor closes the connection or its
    /// process ends. A running turn is cancelled first.
    pub(crate) fn run(&mut self, incoming: &Receiver<Incoming>) -> Result<()> {
        loop {
            // Wakes for whichever of the running view and the Discord drafts
            // polls more often.
            match incoming.recv_timeout(IDLE_POLL.min(running::INTERVAL)) {
                Ok(message) => self.handle(message, incoming)?,
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Ok(()),
            }
            if self.hung_up {
                return Ok(());
            }
            self.notify_running()?;
            self.notify_discord_drafts()?;
            self.notify_next_prompts()?;
            self.notify_agents()?;
            self.wake_idle_session(incoming)?;
        }
    }

    fn handle(&mut self, message: Incoming, incoming: &Receiver<Incoming>) -> Result<()> {
        match message {
            Incoming::Request { id, method, params } => {
                if method == "session/prompt" {
                    return self.prompt(&id, &params, incoming);
                }
                self.answer(&id, &method, &params)
            }
            Incoming::Invalid(error) => self.send(&error),
            Incoming::Hangup => {
                self.hung_up = true;
                Ok(())
            }
            // Notifications outside a turn (a late cancel) and stray
            // responses need no answer.
            Incoming::Notification { .. } | Incoming::Response { .. } => Ok(()),
        }
    }

    fn initialize(&mut self, params: &Value) -> Value {
        let mut result = rewind::advertise(initialize_result(params));
        let (image, audio) = self.backend.prompt_inputs();
        let capabilities = &mut result["agentCapabilities"]["promptCapabilities"];
        capabilities["image"] = Value::Bool(image);
        capabilities["audio"] = Value::Bool(audio);
        let supported = self.backend.discord_drafts().is_some();
        self.discord_notify = discord::advertise(&mut result, supported);
        result["agentCapabilities"]["_meta"][memory::CAPABILITY] = Value::Bool(true);
        result["agentCapabilities"]["_meta"][STEER_CAPABILITY] = Value::Bool(true);
        result["agentCapabilities"]["_meta"][extras::COMPACT_CAPABILITY] = Value::Bool(true);
        result["agentCapabilities"]["_meta"][extras::MCP_CAPABILITY] = Value::Bool(true);
        result["agentCapabilities"]["_meta"][extras::SESSIONS_CAPABILITY] = Value::Bool(true);
        result["agentCapabilities"]["_meta"][extras::CONTEXT_CAPABILITY] = Value::Bool(true);
        result["agentCapabilities"]["_meta"][extras::TOOLS_CAPABILITY] = Value::Bool(true);
        result["agentCapabilities"]["_meta"][extras::EDIT_CAPABILITY] = Value::Bool(true);
        result["agentCapabilities"]["_meta"][extras::REWIND_CODE_CAPABILITY] = Value::Bool(true);
        result["agentCapabilities"]["_meta"][extras::FORK_CAPABILITY] = Value::Bool(true);
        self.can_ask = extras::can_ask(params);
        self.auto_wake = agents::advertise(&mut result, params);
        crate::provider_retry::listen(retry::advertise(&mut result, params));
        result
    }

    fn request(&mut self, method: &str, params: &Value) -> Result<Value, (i64, String)> {
        if let Some(reply) = self
            .running_request(method, params)
            .or_else(|| retry::request(method))
        {
            return reply;
        }
        match method {
            "initialize" => Ok(self.initialize(params)),
            "authenticate" => authenticate(params),
            STEER_METHOD => Err((INVALID_REQUEST, "no prompt is running".to_owned())),
            "session/new" => {
                let cwd = cwd_param(params)?;
                warn_unused_mcp_servers(params);
                let session = self
                    .backend
                    .new_session(&cwd)
                    .map_err(|error| internal(&error))?;
                if params
                    .get("_meta")
                    .and_then(|meta| meta.get(running::ASK_EVERY_TIME))
                    == Some(&Value::Bool(true))
                {
                    self.backend
                        .ask_every_time(&session)
                        .map_err(|error| internal(&error))?;
                }
                let mut result = self.session_setup(&session);
                result.insert("sessionId".to_owned(), Value::from(session));
                Ok(Value::Object(result))
            }
            "session/resume" => {
                let session = session_param(params)?;
                let cwd = cwd_param(params)?;
                warn_unused_mcp_servers(params);
                self.backend
                    .resume_session(&session, &cwd)
                    .map_err(|error| open_error(&error))?;
                Ok(Value::Object(self.session_setup(&session)))
            }
            "session/load" => {
                let session = session_param(params)?;
                let cwd = cwd_param(params)?;
                warn_unused_mcp_servers(params);
                self.backend
                    .resume_session(&session, &cwd)
                    .map_err(|error| open_error(&error))?;
                self.replay_history(&session)
                    .map_err(|error| internal(&error))?;
                // A loaded session offers the same modes and options as a
                // resumed one.
                Ok(Value::Object(self.session_setup(&session)))
            }
            "session/close" => {
                let session = session_param(params)?;
                self.backend
                    .close_session(&session)
                    .map_err(|error| internal(&error))?;
                Ok(json!({}))
            }
            "session/list" => {
                let cwd = params.get("cwd").and_then(Value::as_str).map(PathBuf::from);
                let sessions = self
                    .backend
                    .list_sessions(cwd.as_deref())
                    .map_err(|error| internal(&error))?;
                Ok(json!({"sessions": sessions.iter().map(session_info).collect::<Vec<_>>()}))
            }
            "session/set_mode" => {
                let session = session_param(params)?;
                let mode = string_param(params, "modeId")?;
                self.change_setting(&session, MODE_SETTING, &mode)?;
                Ok(json!({}))
            }
            "session/set_config_option" => {
                let session = session_param(params)?;
                let setting = string_param(params, "configId")?;
                let value = string_param(params, "value")?;
                let settings = self.change_setting(&session, &setting, &value)?;
                Ok(json!({"configOptions": config_options(&settings)}))
            }
            extension if rewind::handles(extension) => {
                rewind::request(extension, params, |session| {
                    self.backend.session_cwd(session)
                })
            }
            extension if extension.starts_with(discord::METHOD_PREFIX) => {
                self.discord_request(extension, params)
            }
            extension if extension.starts_with(memory::METHOD_PREFIX) => {
                self.memory_request(extension, params)
            }
            extension if extras::handles(extension) => self.extras_request(extension, params),
            other => Err((METHOD_NOT_FOUND, format!("method not found: {other}"))),
        }
    }

    fn extras_request(&mut self, method: &str, params: &Value) -> Result<Value, (i64, String)> {
        if method.starts_with(extras::SESSIONS_PREFIX) {
            return extras::session_request(method, params);
        }
        let session = session_param(params)?;
        if method == extras::COMPACT_METHOD {
            let focus = params
                .get("focus")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|focus| !focus.is_empty());
            return self
                .backend
                .compact(&session, focus)
                .map_err(|error| internal(&error));
        }
        if method == extras::EDIT_METHOD {
            let sent = extras::sent_messages(params)?;
            let restore = extras::restore_files(params)?;
            let files = self
                .backend
                .drop_messages(&session, &sent, restore)
                .map_err(|error| internal(&error))?;
            return Ok(files.map_or_else(|| json!({}), |files| json!({"files": files})));
        }
        if method == extras::FORK_METHOD {
            let after = extras::fork_messages(params)?;
            let cwd = self
                .backend
                .session_cwd(&session)
                .ok_or_else(|| (INVALID_PARAMS, format!("unknown session `{session}`")))?;
            let forked = crate::fork::messages_back(&cwd, &session, &after)
                .and_then(|back| crate::fork::fork_session(&cwd, &session, back))
                .map_err(|error| internal(&error))?;
            return Ok(json!({"sessionId": forked}));
        }
        if method == extras::CONTEXT_METHOD {
            return self
                .backend
                .context_report(&session)
                .map_err(|error| internal(&error));
        }
        if method == extras::TOOLS_LIST_METHOD {
            let tools = self
                .backend
                .session_tools(&session)
                .map_err(|error| internal(&error))?;
            return Ok(json!({"tools": tools}));
        }
        if method == extras::TOOLS_SET_METHOD {
            let names = extras::disabled_names(params)?;
            self.backend
                .set_disabled_tools(&session, names)
                .map_err(|error| internal(&error))?;
            return Ok(json!({}));
        }
        let cwd = self
            .backend
            .session_cwd(&session)
            .ok_or_else(|| (INVALID_PARAMS, "unknown session".to_owned()))?;
        extras::mcp_request(method, params, &cwd)
    }

    /// The modes and config options a new or resumed session starts with.
    /// A session still opens when its settings cannot be read.
    fn session_setup(&self, session: &str) -> Map<String, Value> {
        let mut setup = Map::new();
        match self.backend.session_settings(session) {
            Ok(settings) if !settings.is_empty() => {
                if let Some(modes) = modes_state(&settings) {
                    setup.insert("modes".to_owned(), modes);
                }
                setup.insert("configOptions".to_owned(), config_options(&settings));
            }
            Ok(_) => {}
            Err(error) => eprintln!("crumb acp: session settings are unavailable: {error:#}"),
        }
        setup
    }

    /// Changes a setting the editor picked and returns all settings after
    /// the change. Only a value the session offers is accepted, so the
    /// editor cannot reach anything the user could not pick in the terminal.
    fn change_setting(
        &mut self,
        session: &str,
        setting: &str,
        value: &str,
    ) -> Result<Vec<SessionSetting>, (i64, String)> {
        let settings = self
            .backend
            .session_settings(session)
            .map_err(|error| (INVALID_PARAMS, format!("{error:#}")))?;
        let offered = settings
            .iter()
            .find(|offered| offered.id == setting)
            .ok_or_else(|| (INVALID_PARAMS, format!("unknown setting `{setting}`")))?;
        if !offered.choices.iter().any(|choice| choice.id == value) {
            return Err((
                INVALID_PARAMS,
                format!("`{value}` is not a choice for `{setting}`"),
            ));
        }
        self.backend
            .set_session_setting(session, setting, value)
            .map_err(|error| internal(&error))?;
        self.backend
            .session_settings(session)
            .map_err(|error| internal(&error))
    }

    /// Answers a request; a session that opened also gets its commands.
    fn answer(&mut self, id: &Value, method: &str, params: &Value) -> Result<()> {
        let reply = self.request(method, params);
        let opened = match &reply {
            Ok(result) if matches!(method, "session/new" | "session/resume" | "session/load") => {
                result
                    .get("sessionId")
                    .or_else(|| params.get("sessionId"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            }
            _ => None,
        };
        self.reply(id, reply)?;
        if (method == extras::COMPACT_METHOD || method == "session/set_config_option")
            && let Ok(session) = session_param(params)
        {
            self.notify_context(&session)?;
        }
        if let Some(session) = opened {
            self.announce_commands(&session)?;
            self.notify_context(&session)?;
        }
        Ok(())
    }

    fn notify_context(&mut self, session: &str) -> Result<()> {
        match self.backend.context_usage(session) {
            Some((used, size)) => {
                let cache = self.backend.prompt_cache(session);
                self.update(session, &usage_update(used, size, cache))
            }
            None => Ok(()),
        }
    }

    /// Answers a `_crumb/discord/*` request, or "method not found" when no
    /// Discord bot is configured.
    fn discord_request(&mut self, method: &str, params: &Value) -> Result<Value, (i64, String)> {
        match self.backend.discord_drafts() {
            Some(store) => discord::request(store, method, params),
            None => Err((METHOD_NOT_FOUND, format!("method not found: {method}"))),
        }
    }

    /// Answers a `_crumb/memory/*` request for an open session's project.
    fn memory_request(&self, method: &str, params: &Value) -> Result<Value, (i64, String)> {
        let session = session_param(params)?;
        let cwd = self
            .backend
            .session_cwd(&session)
            .ok_or_else(|| (INVALID_PARAMS, "unknown session".to_owned()))?;
        let store =
            crumb_memory::store::EntryStore::discover().map_err(|error| internal(&error))?;
        let project = crumb_memory::store::ProjectId::for_workspace(&cwd);
        memory::request(&store, &project, method, params)
    }

    /// Sends next-prompt suggestions that arrived after their turn ended, as
    /// an empty `agent_message_chunk` carrying the `_meta`; late ones are
    /// dropped.
    fn notify_next_prompts(&mut self) -> Result<()> {
        use crate::next_prompt::Poll;
        let mut ready = Vec::new();
        self.late.retain(|(session, pending)| match pending.poll() {
            Poll::Waiting => true,
            Poll::Ready(text) => {
                ready.push((session.clone(), text));
                false
            }
            Poll::Gone => false,
        });
        for (session, text) in ready {
            self.update(&session, &crate::next_prompt::late_update(&text))?;
        }
        Ok(())
    }

    /// Ends a turn, with the next-prompt suggestion when it is ready.
    fn end_turn(
        &mut self,
        session: &str,
        turn: B::Turn,
        cancelled: bool,
        record: &crate::next_prompt::TurnRecord,
    ) -> Result<Value, (i64, String)> {
        use crate::next_prompt::Suggestion;
        match self.backend.finish_turn(session, turn, cancelled) {
            TurnEnd::Stop(reason) => {
                let mut result = stop_reply(reason, self.backend.take_verification(session));
                if reason == "end_turn" {
                    match self.backend.next_prompt(session, record) {
                        Some(Suggestion::Ready(text)) => {
                            if let Value::Object(extra) = crate::next_prompt::meta(&text) {
                                for (key, value) in extra {
                                    result["_meta"][key] = value;
                                }
                            }
                        }
                        Some(Suggestion::Later(pending)) => {
                            self.late.push((session.to_owned(), pending));
                        }
                        None => {}
                    }
                }
                Ok(result)
            }
            TurnEnd::Error(message) => Err((INTERNAL_ERROR, message)),
        }
    }

    /// Tells the editor when the pending Discord drafts changed.
    fn notify_discord_drafts(&mut self) -> Result<()> {
        let changed = self.discord_notify
            && self
                .backend
                .discord_drafts()
                .is_some_and(discord::DraftStore::take_changed);
        if changed {
            self.send(&discord::changed_notification())?;
        }
        Ok(())
    }

    /// Tells the editor which `/` commands work in a session's prompts: the
    /// workspace's custom commands. Terminal-only commands are not listed.
    fn announce_commands(&mut self, session: &str) -> Result<()> {
        let Some(cwd) = self.backend.session_cwd(session) else {
            return Ok(());
        };
        let commands = available_commands(&crate::custom_commands::load(&cwd).commands);
        self.update(
            session,
            &json!({"sessionUpdate": "available_commands_update", "availableCommands": commands}),
        )
    }

    /// A prompt that starts with a custom command becomes the command's
    /// expanded prompt, as in the terminal; any other text is unchanged.
    fn expand_command(&self, session: &str, text: String) -> Result<String, (i64, String)> {
        let Some(cwd) = self.backend.session_cwd(session) else {
            return Ok(text);
        };
        match crate::custom_commands::expand_input(&text, &cwd) {
            Ok(expanded) => Ok(expanded.unwrap_or(text)),
            Err(error) => Err((INVALID_PARAMS, format!("{error:#}"))),
        }
    }

    /// Turns a prompt's blocks into a request, keeping its images and audio
    /// in the workspace, and starts the turn.
    fn start_prompt(
        &mut self,
        session: &str,
        params: &Value,
    ) -> Result<(B::Turn, String), (i64, String)> {
        let invalid = |error: anyhow::Error| (INVALID_PARAMS, format!("{error:#}"));
        let (text, media) = prompt_text(params.get("prompt").unwrap_or(&Value::Null))?;
        let mut text = self.expand_command(session, text)?;
        if !media.is_empty() {
            let cwd = self
                .backend
                .session_cwd(session)
                .ok_or_else(|| (INVALID_PARAMS, format!("unknown session `{session}`")))?;
            self.backend.accepts_media(session).map_err(invalid)?;
            for data in &media {
                let (_, reference) = crate::media::save(&cwd, data).map_err(invalid)?;
                crate::media::append_reference(&mut text, &reference);
            }
        }
        let turn = self
            .backend
            .start_turn(session, text.clone())
            .map_err(invalid)?;
        Ok((turn, text))
    }

    fn prompt(&mut self, id: &Value, params: &Value, incoming: &Receiver<Incoming>) -> Result<()> {
        let started = session_param(params).and_then(|session| {
            let (turn, request) = self.start_prompt(&session, params)?;
            Ok((session, turn, request))
        });
        let (session, turn, request) = match started {
            Ok(started) => started,
            Err(error) => return self.reply(id, Err(error)),
        };
        // A new prompt makes the last turn's suggestion moot.
        self.late.retain(|(waiting, _)| *waiting != session);
        let record = crate::next_prompt::TurnRecord::new(request);
        let reply = self.drive_turn(&session, turn, record, incoming)?;
        self.reply(id, reply)
    }

    /// Streams one turn to the editor until it ends and returns the
    /// `session/prompt` reply.
    fn drive_turn(
        &mut self,
        session: &str,
        mut turn: B::Turn,
        mut record: crate::next_prompt::TurnRecord,
        incoming: &Receiver<Incoming>,
    ) -> Result<Result<Value, (i64, String)>> {
        let session = session.to_owned();
        let mut tools = ToolCalls::new(self.backend.session_cwd(&session));
        let mut delegating = agents::DelegatingCalls::default();
        let mut approvals: BTreeMap<u64, ApprovalPrompt> = BTreeMap::new();
        let mut questions: BTreeMap<u64, PendingQuestion> = BTreeMap::new();
        let mut cancelled = false;
        loop {
            loop {
                let message = match incoming.try_recv() {
                    Ok(Incoming::Hangup) | Err(TryRecvError::Disconnected) => {
                        // The editor went away: stop the turn, deny what waits.
                        self.hung_up = true;
                        if !cancelled {
                            cancelled = true;
                            turn.cancel();
                            approvals.clear();
                            questions.clear();
                        }
                        break;
                    }
                    Ok(message) => message,
                    Err(TryRecvError::Empty) => break,
                };
                if matches!(&message, Incoming::Notification { method, params }
                    if method == "session/cancel"
                        && params.get("sessionId").and_then(Value::as_str) == Some(session.as_str()))
                {
                    cancelled = true;
                    turn.cancel();
                    approvals.clear();
                    questions.clear();
                } else {
                    self.turn_message(message, &session, &turn, &mut approvals, &mut questions)?;
                }
            }
            self.notify_running()?;
            self.notify_discord_drafts()?;
            self.notify_agents()?;
            self.notify_retries(&session)?;
            match turn.poll(TURN_POLL) {
                TurnSignal::Activity(activity) => {
                    record.observe(&activity);
                    if let HarnessActivity::Usage {
                        input_tokens,
                        output_tokens,
                    } = &activity
                        && let Some(size) = turn.context_window()
                    {
                        let used = input_tokens.saturating_add(*output_tokens);
                        self.update(&session, &usage_update(used, size, None))?;
                    }
                    for mut update in tools.updates(&activity) {
                        self.mark_delegating(&session, &activity, &mut delegating, &mut update);
                        self.update(&session, &update)?;
                    }
                }
                TurnSignal::Approval(prompt) => {
                    if cancelled {
                        prompt.resolve(PermissionChoice::Reject);
                        continue;
                    }
                    let request = self.ask_permission(&session, &mut tools, &prompt)?;
                    approvals.insert(request, prompt);
                }
                TurnSignal::Question(pending) => {
                    if cancelled || !self.can_ask {
                        pending.answer(QuestionAnswer::Dismissed);
                        continue;
                    }
                    let request = self.next_request;
                    self.next_request += 1;
                    self.send(&json!({
                        "jsonrpc": "2.0",
                        "id": request,
                        "method": extras::ASK_METHOD,
                        "params": extras::question_params(&session, &pending.question),
                    }))?;
                    questions.insert(request, pending);
                }
                TurnSignal::Idle => {}
                TurnSignal::Finished => break,
            }
        }
        drop(approvals);
        drop(questions);
        crate::provider_retry::clear();
        let reply = self.end_turn(&session, turn, cancelled, &record);
        self.notify_context(&session)?;
        Ok(reply)
    }

    /// Handles what the editor sends while a turn runs, other than a cancel.
    fn turn_message(
        &mut self,
        message: Incoming,
        session: &str,
        turn: &B::Turn,
        approvals: &mut BTreeMap<u64, ApprovalPrompt>,
        questions: &mut BTreeMap<u64, PendingQuestion>,
    ) -> Result<()> {
        match message {
            Incoming::Response { id, result } => {
                if let Some(prompt) = id.as_u64().and_then(|id| approvals.remove(&id)) {
                    let choice = permission_choice(result.as_ref(), prompt.always);
                    prompt.resolve(choice);
                } else if let Some(pending) = id.as_u64().and_then(|id| questions.remove(&id)) {
                    let answer = extras::question_answer(result.as_ref(), &pending.question);
                    pending.answer(answer);
                }
            }
            Incoming::Request { id, method, .. } if method == "session/prompt" => {
                self.reply(
                    &id,
                    Err((
                        INVALID_REQUEST,
                        "a prompt is already running; wait for it or cancel it".to_owned(),
                    )),
                )?;
            }
            Incoming::Request { id, method, params } if method == STEER_METHOD => {
                let reply = steer(turn, session, &params);
                self.reply(&id, reply)?;
            }
            Incoming::Request { id, method, params } => {
                self.answer(&id, &method, &params)?;
            }
            Incoming::Invalid(error) => self.send(&error)?,
            Incoming::Notification { .. } | Incoming::Hangup => {}
        }
        Ok(())
    }

    /// Asks the editor about one tool call and returns the request's id. An
    /// edit is first shown as a pending tool call with its diff.
    fn ask_permission(
        &mut self,
        session: &str,
        tools: &mut ToolCalls,
        prompt: &ApprovalPrompt,
    ) -> Result<u64> {
        let (tool_call, announce) = tools.permission_call(&prompt.tool, &prompt.arguments);
        if let Some(update) = announce {
            self.update(session, &update)?;
        }
        let request = self.next_request;
        self.next_request += 1;
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": request,
            "method": "session/request_permission",
            "params": {
                "sessionId": session,
                "toolCall": tool_call,
                "options": permission_options(prompt.always),
            },
        }))?;
        Ok(request)
    }

    /// Replays a loaded session's saved conversation before `session/load`
    /// answers, as the protocol asks.
    fn replay_history(&mut self, session: &str) -> Result<()> {
        let Some(saved) = self.backend.saved_conversation(session) else {
            return Ok(());
        };
        let steps = crate::session_steps::steps_by_turn(self.backend.saved_steps(session), &saved);
        let cwd = self.backend.session_cwd(session);
        for update in history_updates(&saved, &steps, cwd.as_deref()) {
            self.update(session, &update)?;
        }
        Ok(())
    }

    fn update(&mut self, session: &str, update: &Value) -> Result<()> {
        self.send(&json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {"sessionId": session, "update": update},
        }))
    }

    fn reply(&mut self, id: &Value, reply: Result<Value, (i64, String)>) -> Result<()> {
        match reply {
            Ok(result) => self.send(&json!({"jsonrpc": "2.0", "id": id, "result": result})),
            Err((code, message)) => {
                let mut error = error_response(id, code, &message);
                if code == lifecycle::SESSION_BUSY {
                    error["error"]["data"] = lifecycle::busy_data(busy_pid(&message));
                }
                self.send(&error)
            }
        }
    }

    fn send(&mut self, message: &Value) -> Result<()> {
        let written = self.write_line(message);
        // Once the editor is gone its pipe may be closed. The turn must
        // still wind down and save, so a failed write no longer stops it.
        if self.hung_up {
            return Ok(());
        }
        written
    }

    fn write_line(&mut self, message: &Value) -> Result<()> {
        serde_json::to_writer(&mut self.out, message)?;
        self.out.write_all(b"\n")?;
        self.out.flush()?;
        Ok(())
    }
}

/// A `usage_update`, with the prompt-cache countdown in its `_meta` when
/// the session has one.
fn usage_update(used: u64, size: u64, cache: Option<Value>) -> Value {
    let mut update = json!({"sessionUpdate": "usage_update", "used": used, "size": size});
    if let Some(cache) = cache {
        update["_meta"][crate::cache_timer::ACP_META_KEY] = cache;
    }
    update
}

/// `_crumb/steer`: only a plain message joins a running turn, as in the terminal.
fn steer(turn: &impl AcpTurn, session: &str, params: &Value) -> Result<Value, (i64, String)> {
    if session_param(params)? != session {
        return Err((INVALID_PARAMS, "that session is not running".to_owned()));
    }
    let text = string_param(params, "text")?;
    if !crate::joins_running_turn(&text) {
        return Err((
            INVALID_PARAMS,
            "commands and file references cannot join a running turn; queue them".to_owned(),
        ));
    }
    turn.steer(&text)
        .map(|()| json!({}))
        .map_err(|error| internal(&error))
}

/// One entry of a `session/list` result.
fn session_info(session: &ListedSession) -> Value {
    let mut info = json!({
        "sessionId": session.id,
        "cwd": session.cwd.display().to_string(),
    });
    if let Some(title) = &session.title {
        info["title"] = Value::from(title.as_str());
    }
    if let Some(updated) = session.updated_at_ms.and_then(iso_timestamp) {
        info["updatedAt"] = Value::from(updated);
    }
    info
}

/// An ISO 8601 UTC time for Unix milliseconds.
fn iso_timestamp(ms: u64) -> Option<String> {
    i64::try_from(ms)
        .ok()
        .and_then(chrono::DateTime::from_timestamp_millis)
        .map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

/// The longest title made from a session's first request.
const TITLE_CHARS: usize = 80;

/// A title for a session without a label: the first non-empty line of its
/// first request, shortened.
fn request_title(request: &str) -> Option<String> {
    let line = request
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    if line.chars().count() <= TITLE_CHARS {
        return Some(line.to_owned());
    }
    let mut title: String = line.chars().take(TITLE_CHARS - 1).collect();
    title.push('…');
    Some(title)
}

/// `_crumb/compact`'s answer: the notice, the context estimate before and
/// after (left out when unknown) and the summary that replaced the turns.
fn compacted_json(message: &str, before: u64, after: u64, summary: Option<String>) -> Value {
    let mut result = json!({"message": message});
    if before > 0 {
        result["tokensBefore"] = Value::from(before);
        result["tokensAfter"] = Value::from(after);
    }
    if let Some(summary) = summary.filter(|text| !text.trim().is_empty()) {
        result["summary"] = Value::from(summary);
    }
    result
}

/// The `session/update`s that replay a saved conversation for
/// `session/load`: the summary of compacted turns first, then each exchange
/// as a user message, its saved steps (`steps`, one list for each turn) as
/// finished tool calls, and an agent message. Only saved (redacted) text is
/// replayed; reasoning and plans are not.
fn history_updates(
    saved: &ConversationSnapshot,
    steps: &[Vec<Step>],
    cwd: Option<&Path>,
) -> Vec<Value> {
    let mut updates = Vec::new();
    if let Some(summary) = saved
        .summary
        .as_deref()
        .filter(|text| !text.trim().is_empty())
    {
        updates.push(chunk(
            "agent_message_chunk",
            &format!("Summary of earlier turns:\n\n{summary}"),
        ));
    }
    for (index, turn) in saved.turns.iter().enumerate() {
        if !turn.user.trim().is_empty() {
            updates.push(chunk("user_message_chunk", &turn.user));
        }
        // `replay-` ids never meet the live `call-N` ones.
        for (number, step) in steps.get(index).into_iter().flatten().enumerate() {
            updates.push(replayed_step(
                step,
                &format!("replay-{index}-{number}"),
                cwd,
            ));
        }
        if !turn.assistant.trim().is_empty() {
            updates.push(chunk("agent_message_chunk", &turn.assistant));
        }
    }
    updates
}

/// A finished step of a saved turn as one `tool_call`, shaped like the live
/// call: title, kind, outcome, description, output preview and the files it
/// changed.
fn replayed_step(step: &Step, id: &str, cwd: Option<&Path>) -> Value {
    let title = step
        .detail
        .as_deref()
        .filter(|detail| !detail.is_empty())
        .map_or_else(
            || step.tool.clone(),
            |detail| format!("{}: {detail}", step.tool),
        );
    let mut update = json!({
        "sessionUpdate": "tool_call",
        "toolCallId": id,
        "title": title,
        "kind": step.kind,
        "status": if step.success { "completed" } else { "failed" },
    });
    if let Some(description) = &step.description {
        let mut meta = Map::new();
        meta.insert(DESCRIPTION_META.to_owned(), json!(description));
        update["_meta"] = Value::Object(meta);
    }
    if let Some(output) = &step.output {
        update["content"] =
            json!([{"type": "content", "content": {"type": "text", "text": output}}]);
    }
    if !step.files.is_empty() {
        let locations = step
            .files
            .iter()
            .map(|file| {
                let path = cwd.map_or_else(
                    || file.path.clone(),
                    |cwd| cwd.join(&file.path).display().to_string(),
                );
                json!({"path": path})
            })
            .collect::<Vec<_>>();
        update["locations"] = Value::Array(locations);
    }
    update
}

/// A failed `session/load` or `session/resume`: [`lifecycle::SESSION_BUSY`]
/// when another Crumb process has the session open.
fn open_error(error: &anyhow::Error) -> (i64, String) {
    match error.downcast_ref::<lifecycle::SessionBusy>() {
        Some(busy) => (lifecycle::SESSION_BUSY, busy.to_string()),
        None => internal(error),
    }
}

/// The process id in a [`lifecycle::SessionBusy`] message.
fn busy_pid(message: &str) -> Option<u32> {
    let (_, rest) = message.rsplit_once("(pid ")?;
    lifecycle::parse_parent_pid(rest.strip_suffix(')')?)
}

fn internal(error: &anyhow::Error) -> (i64, String) {
    (INTERNAL_ERROR, format!("{error:#}"))
}

fn session_param(params: &Value) -> Result<String, (i64, String)> {
    params
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|session| !session.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| (INVALID_PARAMS, "sessionId is required".to_owned()))
}

fn string_param(params: &Value, key: &str) -> Result<String, (i64, String)> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| (INVALID_PARAMS, format!("{key} is required")))
}

/// A `session/prompt` result, with the turn's verification in `_meta`.
fn stop_reply(reason: &str, verification: Option<Value>) -> Value {
    let mut reply = json!({"stopReason": reason});
    if let Some(verification) = verification {
        reply["_meta"][crate::verification::ACP_META_KEY] = verification;
    }
    reply
}

/// What a session's recorded tokens cost on the bundled models, summed over
/// every model its turns used; `None` when none of them is priced.
fn catalog_session_cost(
    config: &crumb_agent::AgentConfig,
    cwd: &std::path::Path,
    session: &str,
) -> Option<f64> {
    let workspace = std::fs::canonicalize(cwd).ok()?;
    let root = crate::agent_runtime::session_root(&workspace);
    let usage = crumb_agent::usage::session_usage(&root, session).ok()?;
    usage
        .iter()
        .filter_map(|((provider, model), totals)| {
            crate::model_catalog::token_cost(
                config,
                provider,
                model,
                (
                    totals.input_tokens,
                    totals.cached_input_tokens,
                    totals.output_tokens,
                ),
            )
        })
        .reduce(|total, cost| total + cost)
}

/// A choice as an ACP mode (`id`) or config option value (`value`).
fn choice_json(choice: &SettingChoice, id_key: &str) -> Value {
    let mut entry = Map::new();
    entry.insert(id_key.to_owned(), Value::from(choice.id.as_str()));
    entry.insert("name".to_owned(), Value::from(choice.name.as_str()));
    if let Some(description) = &choice.description {
        entry.insert("description".to_owned(), Value::from(description.as_str()));
    }
    if let Some(meta) = &choice.meta {
        entry.insert("_meta".to_owned(), meta.clone());
    }
    Value::Object(entry)
}

/// The stable ACP session modes, from the mode setting.
fn modes_state(settings: &[SessionSetting]) -> Option<Value> {
    let mode = settings.iter().find(|setting| setting.id == MODE_SETTING)?;
    Some(json!({
        "currentModeId": mode.current,
        "availableModes": mode
            .choices
            .iter()
            .map(|choice| choice_json(choice, "id"))
            .collect::<Vec<_>>(),
    }))
}

/// Every setting as an ACP `select` config option.
fn config_options(settings: &[SessionSetting]) -> Value {
    Value::Array(
        settings
            .iter()
            .map(|setting| {
                json!({
                    "id": setting.id,
                    "name": setting.name,
                    "category": setting.category,
                    "type": "select",
                    "currentValue": setting.current,
                    "options": setting
                        .choices
                        .iter()
                        .map(|choice| choice_json(choice, "value"))
                        .collect::<Vec<_>>(),
                })
            })
            .collect(),
    )
}

fn cwd_param(params: &Value) -> Result<PathBuf, (i64, String)> {
    let cwd = params
        .get("cwd")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .ok_or_else(|| (INVALID_PARAMS, "cwd is required".to_owned()))?;
    if !cwd.is_absolute() {
        return Err((INVALID_PARAMS, "cwd must be an absolute path".to_owned()));
    }
    Ok(cwd)
}

/// Crumb loads MCP servers from the project's `.crumb/agent.json`, not from
/// the editor, so servers an editor offers are not connected; say so instead
/// of dropping them silently.
fn warn_unused_mcp_servers(params: &Value) {
    if let Some(servers) = params.get("mcpServers").and_then(Value::as_array)
        && !servers.is_empty()
    {
        eprintln!(
            "crumb acp: {} MCP server(s) from the editor are not connected; \
             add them to the project's .crumb/agent.json instead",
            servers.len()
        );
    }
}

/// The options of a permission request. "Always allow" is offered only when
/// Crumb can remember it for the tool.
fn permission_options(always: bool) -> Value {
    let mut options = vec![json!({"optionId": ALLOW_ONCE, "name": "Allow", "kind": "allow_once"})];
    if always {
        options.push(json!({
            "optionId": ALLOW_ALWAYS,
            "name": "Always allow",
            "kind": "allow_always",
        }));
    }
    options.push(json!({"optionId": REJECT_ONCE, "name": "Reject", "kind": "reject_once"}));
    Value::Array(options)
}

/// The editor's answer. Anything but an option that was offered for this
/// request (a cancelled prompt, an unknown id, "always" when it was not
/// offered) rejects, so the editor cannot grant more than the user chose.
fn permission_choice(result: Option<&Value>, always: bool) -> PermissionChoice {
    let Some(outcome) = result.and_then(|result| result.get("outcome")) else {
        return PermissionChoice::Reject;
    };
    if outcome.get("outcome").and_then(Value::as_str) != Some("selected") {
        return PermissionChoice::Reject;
    }
    match outcome.get("optionId").and_then(Value::as_str) {
        Some(ALLOW_ONCE) => PermissionChoice::AllowOnce,
        Some(ALLOW_ALWAYS) if always => PermissionChoice::AllowAlways,
        _ => PermissionChoice::Reject,
    }
}

/// Whether the editor can run an agent's sign-in in a terminal: the stable
/// `auth.terminal` capability, or the earlier `_meta["terminal-auth"]`.
fn supports_terminal_auth(params: &Value) -> bool {
    let capabilities = params.get("clientCapabilities").unwrap_or(&Value::Null);
    capabilities.pointer("/auth/terminal") == Some(&Value::Bool(true))
        || capabilities.pointer("/_meta/terminal-auth") == Some(&Value::Bool(true))
}

/// Sign-in that Crumb runs itself when the editor calls `authenticate`: it
/// opens the browser for the crumb.elixpo device flow. Works in any editor,
/// so it is always offered.
const BROWSER_LOGIN_ID: &str = "crumb-browser";

fn browser_login_method() -> Value {
    json!({
        "id": BROWSER_LOGIN_ID,
        "name": "Sign in with your browser",
        "description": "Opens crumb.elixpo in your browser to sign in; Pollinations is picked up from your account",
        "type": "agent",
    })
}

/// Runs the browser sign-in for the agent method. Progress goes to stderr:
/// stdout carries the protocol. Other methods are completed by the editor
/// (the terminal method runs `crumb auth login` itself), so there is nothing
/// left to do for them.
fn authenticate(params: &Value) -> Result<Value, (i64, String)> {
    if params.get("methodId").and_then(Value::as_str) != Some(BROWSER_LOGIN_ID) {
        return Ok(json!({}));
    }
    crate::sign_in(&mut std::io::stderr())
        .map(|()| json!({}))
        .map_err(|error| internal(&error))
}

/// `crumb auth login`, run by the editor in a terminal. It exits 0 once the
/// crumb.elixpo account is connected.
fn terminal_login_method() -> Value {
    let args = ["auth", "login"];
    let command = std::env::current_exe()
        .ok()
        .map_or_else(|| "crumb".to_owned(), |path| path.display().to_string());
    json!({
        "id": "crumb-login",
        "name": "Sign in to crumb.elixpo",
        "description": "Connect your crumb.elixpo account in a terminal to use Pollinations models",
        "type": "terminal",
        "args": args,
        "env": {},
        "_meta": {"terminal-auth": {"command": command, "args": args, "label": "crumb auth login"}},
    })
}

pub(crate) fn initialize_result(params: &Value) -> Value {
    let mut auth_methods = vec![browser_login_method()];
    if supports_terminal_auth(params) {
        auth_methods.push(terminal_login_method());
    }
    json!({
        "protocolVersion": PROTOCOL_VERSION,
        "agentCapabilities": {
            "loadSession": true,
            "promptCapabilities": {"image": false, "audio": false, "embeddedContext": true},
            "mcpCapabilities": {"http": false, "sse": false},
            "sessionCapabilities": {"resume": {}, "list": {}, "close": {}},
            "_meta": running::capability_meta(),
        },
        "agentInfo": {"name": "crumb", "title": "Crumb", "version": env!("CARGO_PKG_VERSION")},
        "authMethods": auth_methods,
    })
}

/// A prompt's flattened text, and the bytes of its images and audio.
type Prompt = (String, Vec<Vec<u8>>);

/// Flattens a prompt's content blocks into one Crumb request.
pub(crate) fn prompt_text(blocks: &Value) -> Result<Prompt, (i64, String)> {
    let blocks = blocks
        .as_array()
        .ok_or_else(|| (INVALID_PARAMS, "prompt must be an array".to_owned()))?;
    let mut parts = Vec::new();
    let mut media = Vec::new();
    for block in blocks {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(text) = block.get("text").and_then(Value::as_str) {
                    parts.push(text.to_owned());
                }
            }
            Some("resource_link") => {
                let uri = block.get("uri").and_then(Value::as_str).unwrap_or_default();
                let name = block.get("name").and_then(Value::as_str).unwrap_or(uri);
                parts.push(format!("[{name}]({uri})"));
            }
            Some("resource") => {
                let resource = block.get("resource").unwrap_or(&Value::Null);
                let uri = resource
                    .get("uri")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let Some(text) = resource.get("text").and_then(Value::as_str) else {
                    return Err((
                        INVALID_PARAMS,
                        format!("binary resource `{uri}` is not supported"),
                    ));
                };
                parts.push(format!("<context uri=\"{uri}\">\n{text}\n</context>"));
            }
            Some(kind @ ("image" | "audio")) => {
                let kind = if kind == "image" {
                    Modality::Image
                } else {
                    Modality::Audio
                };
                media.push(media_block(block, kind)?);
            }
            Some(other) => {
                return Err((
                    INVALID_PARAMS,
                    format!("`{other}` content is not supported"),
                ));
            }
            None => return Err((INVALID_PARAMS, "content block has no type".to_owned())),
        }
    }
    let text = parts.join("\n\n");
    if text.trim().is_empty() && media.is_empty() {
        return Err((INVALID_PARAMS, "prompt is empty".to_owned()));
    }
    Ok((text, media))
}

/// The bytes of an `image` or `audio` block: bounded, and of the kind it says.
fn media_block(block: &Value, kind: Modality) -> Result<Vec<u8>, (i64, String)> {
    let invalid = |message: &str| (INVALID_PARAMS, message.to_owned());
    let data = block
        .get("data")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if data.len() > crate::media::MAX_ATTACHMENT_BYTES / 3 * 4 + 4 {
        return Err(invalid("attachment is too large"));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| invalid("attachment data is not base64"))?;
    if crate::media::sniff(&bytes).is_none_or(|(.., found)| found != kind) {
        return Err(invalid(
            "attachment is not a supported file of its content block's type",
        ));
    }
    Ok(bytes)
}

/// ACP's `availableCommands` for Crumb's custom commands. A command with
/// an empty prompt cannot run, so it is left out.
pub(crate) fn available_commands(commands: &[crate::custom_commands::CustomCommand]) -> Value {
    commands
        .iter()
        .filter(|command| !command.body.is_empty())
        .map(|command| {
            let mut entry = json!({
                "name": command.name,
                "description": command.description.as_deref().unwrap_or("Custom prompt"),
            });
            if let Some(hint) = &command.argument_hint {
                entry["input"] = json!({"hint": hint});
            }
            entry
        })
        .collect()
}

/// The ACP `plan` for an `update_tasks` result. The harness reports the
/// tool's text only, so the list is read back from the checklist that
/// `crumb_agent::render_tasks` writes: a `Tasks N/M done` line, then one
/// marked line per task. Anything else, such as an error, gives no plan.
pub(crate) fn plan_update(tool: &str, output: &str) -> Option<Value> {
    if tool != crumb_agent::UPDATE_TASKS {
        return None;
    }
    let mut lines = output.lines();
    let total = lines
        .next()?
        .strip_prefix("Tasks ")?
        .strip_suffix(" done")?
        .split_once('/')?
        .1
        .parse::<usize>()
        .ok()?;
    let mut entries: Vec<(&str, String)> = Vec::new();
    // A user hook's note follows a blank line.
    for line in lines.take_while(|line| !line.is_empty()) {
        if let Some(entry) = plan_entry(line) {
            entries.push(entry);
        } else {
            // A task written over several lines.
            let (_, content) = entries.last_mut()?;
            content.push('\n');
            content.push_str(line);
        }
    }
    (entries.len() == total).then(|| {
        let entries = entries
            .into_iter()
            .map(|(status, content)| {
                json!({"content": content, "priority": "medium", "status": status})
            })
            .collect::<Vec<_>>();
        json!({"sessionUpdate": "plan", "entries": entries})
    })
}

/// One checklist line as an ACP status and content. ACP has no blocked
/// state, so a blocked task stays pending and says it is blocked.
fn plan_entry(line: &str) -> Option<(&'static str, String)> {
    let text = line.get(4..)?;
    let (status, prefix) = match line.get(..4)? {
        "[x] " => ("completed", ""),
        "[~] " => ("in_progress", ""),
        "[ ] " => ("pending", ""),
        "[!] " => ("pending", "Blocked: "),
        _ => return None,
    };
    Some((status, format!("{prefix}{text}")))
}

/// Gives Crumb's tool events the call ids ACP needs, pairing each finish
/// with the earliest open call of the same tool.
#[derive(Default)]
pub(crate) struct ToolCalls {
    /// The session's workspace: edit paths are relative to it.
    cwd: Option<PathBuf>,
    next: u64,
    open: VecDeque<(String, String)>,
    /// Calls announced by a permission request before the tool started.
    announced: VecDeque<(String, String)>,
    /// Recently finished calls: Crumb reports a tool's output after its
    /// finish, so the output still needs the call's id.
    finished: VecDeque<(String, String)>,
}

/// How many finished calls stay addressable for late output.
const FINISHED_CALLS: usize = 32;

impl ToolCalls {
    pub(crate) fn new(cwd: Option<PathBuf>) -> Self {
        Self {
            cwd,
            ..Self::default()
        }
    }

    fn new_id(&mut self) -> String {
        self.next += 1;
        format!("call-{}", self.next)
    }

    fn take(queue: &mut VecDeque<(String, String)>, name: &str) -> Option<String> {
        let index = queue.iter().position(|(tool, _)| tool == name)?;
        queue.remove(index).map(|(_, id)| id)
    }

    fn open_id(&self, name: &str) -> Option<&str> {
        self.open
            .iter()
            .find(|(tool, _)| tool == name)
            .map(|(_, id)| id.as_str())
    }

    /// The call that output belongs to: an open call of that tool, or else
    /// the one that finished most recently.
    fn output_id(&self, name: &str) -> Option<&str> {
        self.open_id(name).or_else(|| {
            self.finished
                .iter()
                .rev()
                .find(|(tool, _)| tool == name)
                .map(|(_, id)| id.as_str())
        })
    }

    /// The most recent call of one of Crumb's edit tools, open or finished.
    fn edit_id(&self) -> Option<&str> {
        let is_edit = |(tool, _): &&(String, String)| diff::is_edit_tool(tool);
        self.open
            .iter()
            .rev()
            .find(is_edit)
            .or_else(|| self.finished.iter().rev().find(is_edit))
            .map(|(_, id)| id.as_str())
    }

    /// The `toolCall` of a permission request and, for an edit, the
    /// `session/update` that shows the pending call with its diff first.
    pub(crate) fn permission_call(
        &mut self,
        name: &str,
        arguments: &Value,
    ) -> (Value, Option<Value>) {
        let (id, known) = if let Some(id) = self.open_id(name) {
            (id.to_owned(), true)
        } else {
            let id = self.new_id();
            self.announced.push_back((name.to_owned(), id.clone()));
            (id, false)
        };
        let title = arguments
            .get("request")
            .and_then(Value::as_str)
            .filter(|_| name == crumb_agent::OUTSIDE_ACCESS)
            .unwrap_or(name);
        let mut call = json!({
            "toolCallId": id,
            "title": title,
            "kind": tool_kind(name),
            "status": "pending",
            "rawInput": arguments,
        });
        if !diff::is_edit_tool(name) {
            return (call, None);
        }
        if let Some(fields) = self
            .cwd
            .as_deref()
            .and_then(|cwd| diff::proposed(cwd, name, arguments))
        {
            merge(&mut call, fields);
        }
        let mut update = call.clone();
        update["sessionUpdate"] = Value::from(if known {
            "tool_call_update"
        } else {
            "tool_call"
        });
        (call, Some(update))
    }

    /// Output of a call; a finished edit also shows its diff from the
    /// checkpoint the output names.
    fn output(&self, name: &str, content: &str) -> Option<Value> {
        let id = self.output_id(name)?;
        let text = json!({"type": "content", "content": {"type": "text", "text": content}});
        let mut update = json!({"sessionUpdate": "tool_call_update", "toolCallId": id});
        let edit = diff::is_edit_tool(name)
            .then(|| diff::completed(self.cwd.as_deref()?, content))
            .flatten();
        match edit {
            Some(mut fields) => {
                let mut blocks = match fields.remove("content") {
                    Some(Value::Array(blocks)) => blocks,
                    _ => Vec::new(),
                };
                blocks.push(text);
                fields.insert("content".to_owned(), Value::Array(blocks));
                merge(&mut update, fields);
            }
            None => update["content"] = json!([text]),
        }
        Some(update)
    }

    /// A changed file's absolute path, for the editor's `locations`.
    fn location(&self, path: &str) -> String {
        self.cwd.as_deref().map_or_else(
            || path.to_owned(),
            |cwd| cwd.join(path).display().to_string(),
        )
    }

    /// The `session/update` payloads for one Crumb activity.
    pub(crate) fn updates(&mut self, activity: &HarnessActivity) -> Vec<Value> {
        match activity {
            HarnessActivity::ResponseDelta { text } => vec![chunk("agent_message_chunk", text)],
            HarnessActivity::ReasoningDelta { text } => vec![chunk("agent_thought_chunk", text)],
            HarnessActivity::Notice { text } => {
                vec![chunk("agent_message_chunk", &format!("{text}\n\n"))]
            }
            HarnessActivity::ResponseRevised => {
                // The break separates the drafts in clients that ignore `_meta`.
                let mut update = chunk("agent_message_chunk", "\n\n");
                update["_meta"] = json!({"crumb": {"revised": true}});
                vec![update]
            }
            HarnessActivity::ResponseCorrected { text } => {
                // Crumb's editors replace the answer with `corrected`; others
                // see the labelled text after it.
                let mut revised = chunk("agent_message_chunk", "\n\n");
                revised["_meta"] = json!({"crumb": {"revised": true}});
                let mut corrected = chunk(
                    "agent_message_chunk",
                    &format!("**Corrected answer:**\n\n{text}"),
                );
                corrected["_meta"] = json!({"crumb": {"corrected": text}});
                vec![revised, corrected]
            }
            HarnessActivity::ToolStarted {
                name,
                detail,
                description,
                ..
            } => {
                let (id, kind) = match Self::take(&mut self.announced, name) {
                    Some(id) => (id, "tool_call_update"),
                    None => (self.new_id(), "tool_call"),
                };
                self.open.push_back((name.clone(), id.clone()));
                let title = detail
                    .as_deref()
                    .filter(|detail| !detail.is_empty())
                    .map_or_else(|| name.clone(), |detail| format!("{name}: {detail}"));
                let mut update = json!({
                    "sessionUpdate": kind,
                    "toolCallId": id,
                    "title": title,
                    "kind": tool_kind(name),
                    "status": "in_progress",
                });
                if let Some(description) = description {
                    let mut meta = serde_json::Map::new();
                    meta.insert(DESCRIPTION_META.to_owned(), json!(description));
                    update["_meta"] = Value::Object(meta);
                }
                vec![update]
            }
            HarnessActivity::ToolOutput {
                name,
                content: Some(content),
                ..
            } => {
                let mut updates: Vec<Value> = self.output(name, content).into_iter().collect();
                updates.extend(plan_update(name, content));
                updates
            }
            // Crumb reports the change after the edit's finish and output.
            HarnessActivity::FileChanged { path, .. } => self
                .edit_id()
                .map(|id| {
                    vec![json!({
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": id,
                        "locations": [{"path": self.location(path)}],
                    })]
                })
                .unwrap_or_default(),
            HarnessActivity::ToolFinished {
                name,
                success,
                detail,
                ..
            } => Self::take(&mut self.open, name)
                .map(|id| {
                    if self.finished.len() == FINISHED_CALLS {
                        self.finished.pop_front();
                    }
                    self.finished.push_back((name.clone(), id.clone()));
                    let mut update = json!({
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": id,
                        "status": if *success { "completed" } else { "failed" },
                    });
                    if name == "read_file"
                        && *success
                        && let Some(detail) = detail
                    {
                        update["_meta"] = json!({"crumb": {"detail": detail}});
                    }
                    vec![update]
                })
                .unwrap_or_default(),
            _ => Vec::new(),
        }
    }
}

fn merge(target: &mut Value, fields: Map<String, Value>) {
    if let Value::Object(target) = target {
        target.extend(fields);
    }
}

fn chunk(kind: &str, text: &str) -> Value {
    json!({"sessionUpdate": kind, "content": {"type": "text", "text": text}})
}

/// ACP's tool kind for a Crumb tool name, used by editors to pick an icon.
/// The `_meta` key for a step's description, in the model's words.
const DESCRIPTION_META: &str = "com.elixpo.crumb/description";

pub(crate) fn tool_kind(name: &str) -> &'static str {
    let name = name.to_ascii_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| name.contains(word));
    if has(&["search", "grep", "find", "glob"]) {
        "search"
    } else if has(&["read", "list", "view", "inspect"]) {
        "read"
    } else if has(&["delete", "remove"]) {
        "delete"
    } else if has(&["move", "rename"]) {
        "move"
    } else if has(&["write", "edit", "patch", "apply", "create"]) {
        "edit"
    } else if has(&["command", "shell", "exec", "run", "bash"]) {
        "execute"
    } else if has(&["fetch", "web", "http"]) {
        "fetch"
    } else if has(&["think", "plan"]) {
        "think"
    } else {
        "other"
    }
}

/// Reads newline-delimited messages from `input` on a separate thread, so a
/// cancel or a permission answer arrives while a turn is running. The end of
/// `input`, or a read error, sends [`Incoming::Hangup`].
pub(crate) fn spawn_reader(input: impl BufRead + Send + 'static, sender: Sender<Incoming>) {
    std::thread::spawn(move || {
        for line in input.lines() {
            let Ok(line) = line else { break };
            if line.trim().is_empty() {
                continue;
            }
            if sender.send(parse_incoming(&line)).is_err() {
                return;
            }
        }
        let _ = sender.send(Incoming::Hangup);
    });
}

/// Real Crumb turns: one runtime per ACP session.
pub(crate) struct RuntimeBackend {
    approvals: Option<ApprovalMode>,
    sessions: BTreeMap<String, Session>,
    /// What this process writes into the lock of each session it opens.
    owner: lifecycle::LockOwner,
}

struct Session {
    cwd: PathBuf,
    config: AgentConfig,
    runtime: Option<AgentRuntime>,
    /// The session's permission mode. Like a terminal session, every
    /// session starts in `default`, and only the editor's user changes it.
    mode: PermissionMode,
    /// The level the editor's user picked for this session; never saved.
    approvals: Option<ApprovalMode>,
    /// The editor limits this session's edits, so it must see each of them.
    ask_every_time: bool,
    /// A smaller context limit the editor's user picked; never saved.
    context: Option<u64>,
    /// The tools the editor's user left on for this session; never saved.
    tools: ToolSet,
    /// Tools the editor's user switched off by name; never saved.
    disabled_tools: std::collections::BTreeSet<String>,
    /// The editor's user turned command confinement on or off; never saved.
    sandbox: Option<bool>,
    /// The runtime's helpers and commands, readable while a turn has it.
    map: crate::agent_runtime::AgentMapSource,
    /// Where model changes reach the running turn.
    live: crumb_harness::LiveSettings,
    /// A model or effort picked mid-turn, saved when the turn ends.
    picked: Option<SessionModels>,
    /// The running turn's context window, for the editor's meter.
    window: Arc<AtomicU64>,
    /// Keeps other Crumb processes off this session while it is open here.
    lock: Option<lifecycle::SessionLock>,
}

impl Session {
    /// Takes a model or effort pick. While a turn has the runtime, the pick
    /// reaches that turn and is saved when it ends.
    fn pick_model(&mut self, mutate: impl FnOnce(&mut AgentConfig) -> Result<()>) -> Result<()> {
        if let Some(runtime) = self.runtime.as_mut() {
            crate::change_session_models(&self.cwd, runtime, mutate)?;
            return Ok(());
        }
        let mut config = self.config.clone();
        mutate(&mut config)?;
        config.validate()?;
        self.apply_live(&config)?;
        self.picked = Some(SessionModels::of(&config));
        self.config = config;
        Ok(())
    }

    /// Moves the running turn to `config`'s model, under the picked limit.
    fn apply_live(&self, config: &AgentConfig) -> Result<()> {
        let mut config = config.clone();
        if let Some(limit) = self.context {
            config.limits.max_context_tokens = config.limits.max_context_tokens.min(limit);
        }
        crate::agent_runtime::change_live_route(&self.live, &config)?;
        self.window.store(
            context_window(&config).unwrap_or_default(),
            Ordering::Relaxed,
        );
        Ok(())
    }
}

pub(crate) struct RuntimeTurn {
    task: AgentTurnTask,
    cwd: PathBuf,
    steering: (usize, usize),
    window: Arc<AtomicU64>,
}

impl RuntimeBackend {
    pub(crate) fn new(approvals: Option<ApprovalMode>, parent_pid: Option<u32>) -> Self {
        Self {
            approvals,
            sessions: BTreeMap::new(),
            owner: lifecycle::LockOwner::current(parent_pid),
        }
    }

    /// Locks `session` in `cwd` for this process, waiting up to `wait` for
    /// another one to let go of it.
    fn lock(
        &self,
        cwd: &Path,
        session: &str,
        wait: Duration,
    ) -> Result<Option<lifecycle::SessionLock>> {
        let root = crate::agent_runtime::session_root(cwd);
        let Some(folder) = lifecycle::session_folder(&root, session) else {
            return Ok(None);
        };
        Ok(lifecycle::lock_session(&folder, &self.owner, wait)?)
    }

    fn open(&self, cwd: &Path) -> Result<(PathBuf, AgentConfig, AgentRuntime)> {
        let cwd = std::fs::canonicalize(cwd)
            .with_context(|| format!("workspace `{}` is not available", cwd.display()))?;
        let mut config = crate::read_agent_config(&cwd)?;
        if let Some(mode) = self.approvals {
            config.permissions.mode = mode;
        }
        let runtime = crate::exec_runtime(&cwd)?;
        runtime.set_memory_surface(crumb_memory::store::Surface::Vscode);
        Ok((cwd, config, runtime))
    }
}

impl AcpBackend for RuntimeBackend {
    type Turn = RuntimeTurn;

    fn prompt_inputs(&self) -> (bool, bool) {
        crate::current_process_dir()
            .and_then(|cwd| crate::read_agent_config(&cwd))
            .map_or((false, false), |config| {
                crate::media::prompt_inputs(&config)
            })
    }

    fn accepts_media(&self, session: &str) -> Result<()> {
        let open = self
            .sessions
            .get(session)
            .ok_or_else(|| anyhow!("unknown session `{session}`"))?;
        crate::media::require_native(&open.config)
    }

    fn new_session(&mut self, cwd: &Path) -> Result<String> {
        let (cwd, config, mut runtime) = self.open(cwd)?;
        let session = runtime
            .prepare_local_job(config.mode, &cwd)?
            .as_str()
            .to_owned();
        let lock = self.lock(&cwd, &session, Duration::ZERO)?;
        self.sessions.insert(
            session.clone(),
            Session {
                cwd,
                config,
                map: runtime.agent_map(String::new()),
                runtime: Some(runtime),
                mode: PermissionMode::Default,
                approvals: None,
                ask_every_time: false,
                context: None,
                tools: ToolSet::default(),
                disabled_tools: std::collections::BTreeSet::new(),
                sandbox: None,
                live: crumb_harness::LiveSettings::default(),
                picked: None,
                window: Arc::default(),
                lock,
            },
        );
        Ok(session)
    }

    fn ask_every_time(&mut self, session: &str) -> Result<()> {
        self.sessions
            .get_mut(session)
            .ok_or_else(|| anyhow!("unknown session `{session}`"))?
            .ask_every_time = true;
        Ok(())
    }

    fn resume_session(&mut self, session: &str, cwd: &Path) -> Result<()> {
        let (cwd, config, mut runtime) = self.open(cwd)?;
        // A session already open here keeps its lock: a second lock from
        // this same process would conflict with the first.
        let held = self
            .sessions
            .get_mut(session)
            .filter(|open| open.cwd == cwd)
            .and_then(|open| open.lock.take());
        let lock = match held {
            Some(lock) => Some(lock),
            None => self.lock(&cwd, session, lifecycle::LOCK_WAIT)?,
        };
        if let Err(error) = runtime.resume(&cwd, session) {
            if let Some(open) = self.sessions.get_mut(session)
                && open.cwd == cwd
            {
                open.lock = lock;
            }
            return Err(error).with_context(|| format!("session `{session}` could not be resumed"));
        }
        self.sessions.insert(
            session.to_owned(),
            Session {
                cwd,
                config,
                map: runtime.agent_map(String::new()),
                runtime: Some(runtime),
                mode: PermissionMode::Default,
                approvals: None,
                ask_every_time: false,
                context: None,
                tools: ToolSet::default(),
                disabled_tools: std::collections::BTreeSet::new(),
                sandbox: None,
                live: crumb_harness::LiveSettings::default(),
                picked: None,
                window: Arc::default(),
                lock,
            },
        );
        Ok(())
    }

    fn close_session(&mut self, session: &str) -> Result<()> {
        match self.sessions.get(session) {
            Some(open) if open.runtime.is_none() => bail!("session `{session}` is running a turn"),
            Some(_) => {
                self.sessions.remove(session);
                Ok(())
            }
            None => bail!("unknown session `{session}`"),
        }
    }

    fn list_sessions(&self, cwd: Option<&Path>) -> Result<Vec<ListedSession>> {
        let workspace = match cwd {
            Some(cwd) => cwd.to_path_buf(),
            None => crate::current_process_dir()?,
        };
        let workspace = std::fs::canonicalize(&workspace).unwrap_or(workspace);
        let root = crate::agent_runtime::session_root(&workspace);
        if !root.exists() {
            return Ok(Vec::new());
        }
        let mut sessions = crumb_agent::list_sessions(&root)?;
        sessions.retain(|session| !session.archived && session.turns > 0);
        sessions.sort_by_key(|session| std::cmp::Reverse(session.last_event_at_ms));
        Ok(sessions
            .into_iter()
            .map(|session| {
                let id = session.id.as_str().to_owned();
                // Unlabelled sessions are titled by their first request.
                let title = session.label.or_else(|| {
                    crate::session_resume::load_conversation(&root.join(&id))
                        .and_then(|saved| request_title(&saved.turns.first()?.user))
                });
                ListedSession {
                    id,
                    cwd: session.workspace,
                    title,
                    updated_at_ms: Some(session.last_event_at_ms),
                }
            })
            .collect())
    }

    fn saved_conversation(&self, session: &str) -> Option<ConversationSnapshot> {
        let open = self.sessions.get(session)?;
        crate::session_resume::load_conversation(
            &crate::agent_runtime::session_root(&open.cwd).join(session),
        )
    }

    fn saved_steps(&self, session: &str) -> Vec<Step> {
        self.sessions.get(session).map_or_else(Vec::new, |open| {
            crate::session_steps::load(&crate::agent_runtime::session_root(&open.cwd).join(session))
        })
    }

    fn session_cwd(&self, session: &str) -> Option<PathBuf> {
        self.sessions.get(session).map(|open| open.cwd.clone())
    }

    fn session_tools(&self, session: &str) -> Result<Value> {
        let open = self
            .sessions
            .get(session)
            .ok_or_else(|| anyhow!("unknown session `{session}`"))?;
        let runtime = open
            .runtime
            .as_ref()
            .ok_or_else(|| anyhow!("wait for the current turn to finish"))?;
        let mut config = crate::read_agent_config(&open.cwd)?;
        if let Some(models) = runtime.session_models(&open.cwd) {
            let _ = models.apply(&mut config);
        }
        if !matches!(config.harness, Some(crumb_agent::HarnessConfig::Native)) {
            bail!("choosing tools needs the native harness");
        }
        Ok(runtime
            .offered_tools(&open.cwd, &config)?
            .into_iter()
            .map(|(name, description)| {
                let enabled = !open.disabled_tools.contains(&name);
                json!({"name": name, "description": description, "enabled": enabled})
            })
            .collect())
    }

    fn set_disabled_tools(
        &mut self,
        session: &str,
        names: std::collections::BTreeSet<String>,
    ) -> Result<()> {
        self.sessions
            .get_mut(session)
            .ok_or_else(|| anyhow!("unknown session `{session}`"))?
            .disabled_tools = names;
        Ok(())
    }

    fn session_settings(&self, session: &str) -> Result<Vec<SessionSetting>> {
        let open = self
            .sessions
            .get(session)
            .ok_or_else(|| anyhow!("unknown session `{session}`"))?;
        let mut settings = vec![mode_setting(open.mode)];
        // The model and effort belong to this session; without a readable
        // config only the mode is offered.
        if let Ok(mut config) = crate::read_agent_config(&open.cwd) {
            if let Some(models) = open.runtime.as_ref().map_or_else(
                || Some(SessionModels::of(&open.config)),
                |runtime| runtime.session_models(&open.cwd).cloned(),
            ) {
                let _ = models.apply(&mut config);
            }
            settings.extend(model_setting(&config));
            settings.extend(effort_setting(&config));
            settings.extend(context_setting(&config, open.context));
            // A level fixed by the launcher or a limited session is not offered.
            if self.approvals.is_none() && !open.ask_every_time {
                let current = open.approvals.unwrap_or(config.permissions.mode);
                config.permissions.sandbox = open.sandbox.unwrap_or(config.permissions.sandbox);
                config.permissions.mode = ApprovalMode::SensitiveOnly;
                let unconfined = crate::unconfined_auto_warning(&config).is_some();
                settings.push(approvals_setting(current, unconfined));
                if crumb_tools::sandbox_available() {
                    settings.push(sandbox_setting(config.permissions.sandbox));
                }
            }
            if matches!(config.harness, Some(crumb_agent::HarnessConfig::Native)) {
                settings.push(tools_setting(open.tools));
            }
        }
        Ok(settings)
    }

    fn set_session_setting(&mut self, session: &str, setting: &str, value: &str) -> Result<()> {
        let open = self
            .sessions
            .get_mut(session)
            .ok_or_else(|| anyhow!("unknown session `{session}`"))?;
        match setting {
            MODE_SETTING => {
                let mode = PermissionMode::parse(value)
                    .ok_or_else(|| anyhow!("unknown permission mode `{value}`"))?;
                open.mode = mode;
                // A running turn reads the mode on every approval, as it does
                // when Shift+Tab is pressed during a terminal turn.
                if open.runtime.is_none() {
                    crate::permission_mode::set(mode);
                }
            }
            APPROVALS_SETTING => {
                let level = crate::parse_approval_flag(value)
                    .ok_or_else(|| anyhow!("unknown permission level `{value}`"))?;
                open.approvals = Some(level);
                // A running turn reads the level on every tool call.
                if open.runtime.is_none() {
                    crate::approval_level::set(Some(level));
                }
            }
            MODEL_SETTING => open.pick_model(|config| select_model(config, value))?,
            CONTEXT_SETTING => {
                open.context = value.parse().ok();
                if open.runtime.is_none() {
                    open.apply_live(&open.config)?;
                }
            }
            SANDBOX_SETTING => {
                open.sandbox = Some(value == "on");
            }
            TOOLS_SETTING => {
                open.tools =
                    ToolSet::parse(value).ok_or_else(|| anyhow!("unknown tool set `{value}`"))?;
            }
            EFFORT_SETTING => {
                let effort = (value != DEFAULT_EFFORT).then_some(value);
                open.pick_model(|config| crate::apply_reasoning_effort(config, effort))?;
            }
            other => bail!("unknown setting `{other}`"),
        }
        Ok(())
    }

    fn start_turn(&mut self, session: &str, prompt: String) -> Result<RuntimeTurn> {
        let approvals = self.approvals;
        let open = self
            .sessions
            .get_mut(session)
            .ok_or_else(|| anyhow!("unknown session `{session}`"))?;
        // Pick up permissions remembered since the session opened, such as
        // an "always allow" chosen in the editor.
        if let Ok(mut config) = crate::read_agent_config(&open.cwd) {
            if let Some(mode) = approvals.or(open.approvals) {
                config.permissions.mode = mode;
            }
            if let Some(sandbox) = open.sandbox.filter(|_| approvals.is_none()) {
                config.permissions.sandbox = sandbox;
            }
            open.config = config;
        }
        if open.ask_every_time {
            let permissions = &mut open.config.permissions;
            permissions.mode = ApprovalMode::AlwaysAsk;
            permissions.allow_workspace_tools.clear();
            permissions.allow_execution_tools.clear();
            permissions.allow_mcp_tools.clear();
        }
        let mut runtime = open
            .runtime
            .take()
            .ok_or_else(|| anyhow!("session `{session}` is already running a turn"))?;
        if let Some(models) = runtime.session_models(&open.cwd) {
            // A removed provider is reported by the turn itself.
            let _ = models.apply(&mut open.config);
        }
        let capacity = usize::try_from(open.config.limits.max_activity_events)
            .unwrap_or(usize::MAX)
            .max(1);
        // Pick up a Pollinations connection made on the website after signing in.
        if crate::selected_text_route(&open.config)
            .is_some_and(|route| route.provider == "pollinations")
            && let Some(message) =
                crate::pollinations_access_message(&crate::ensure_pollinations(&open.config))
        {
            open.runtime = Some(runtime);
            return Err(anyhow!(message));
        }
        if let Err(error) = runtime.prepare_local_job(open.config.mode, &open.cwd) {
            open.runtime = Some(runtime);
            return Err(error);
        }
        // One turn runs at a time, so the process-wide mode is this session's.
        crate::permission_mode::set(open.mode);
        crate::approval_level::set(None);
        runtime.set_tool_set(open.tools);
        runtime.set_disabled_tools(open.disabled_tools.clone());
        let mut config = open.config.clone();
        if let Some(limit) = open.context {
            config.limits.max_context_tokens = config.limits.max_context_tokens.min(limit);
        }
        let steering = (
            usize::try_from(config.limits.max_steering_messages).unwrap_or(usize::MAX),
            usize::try_from(config.limits.max_steering_bytes).unwrap_or(usize::MAX),
        );
        let window = Arc::new(AtomicU64::new(context_window(&config).unwrap_or_default()));
        let task = runtime.spawn_turn(prompt, config, open.cwd.clone(), capacity)?;
        open.live = task.live_settings();
        open.window = Arc::clone(&window);
        open.picked = None;
        Ok(RuntimeTurn {
            task,
            cwd: open.cwd.clone(),
            steering,
            window,
        })
    }

    fn next_prompt(
        &mut self,
        session: &str,
        record: &crate::next_prompt::TurnRecord,
    ) -> Option<crate::next_prompt::Suggestion> {
        let open = self.sessions.get(session)?;
        crate::next_prompt::suggest(
            &open.config,
            record.request(),
            record.answer(),
            &record.facts,
            &open.cwd,
        )
    }

    fn finish_turn(&mut self, session: &str, turn: RuntimeTurn, cancelled: bool) -> TurnEnd {
        let (mut runtime, result) = match turn.task.finish() {
            Ok(finished) => finished,
            Err(error) => return TurnEnd::Error(format!("{error:#}")),
        };
        if let Some(open) = self.sessions.get_mut(session) {
            if let Some(models) = open.picked.take()
                && let Err(error) = runtime.set_session_models(&open.cwd, models)
            {
                eprintln!("crumb acp: the model choice was not saved: {error:#}");
            }
            open.runtime = Some(runtime);
        }
        turn_end(result.map(|result| result.finish_reason), cancelled)
    }

    fn take_verification(&mut self, session: &str) -> Option<Value> {
        let runtime = self.sessions.get_mut(session)?.runtime.as_mut()?;
        Some(runtime.take_verification()?.to_json())
    }

    fn drop_messages(
        &mut self,
        session: &str,
        sent: &[String],
        restore_files: bool,
    ) -> Result<Option<Value>> {
        let open = self
            .sessions
            .get_mut(session)
            .ok_or_else(|| anyhow!("unknown session `{session}`"))?;
        let runtime = open
            .runtime
            .as_mut()
            .ok_or_else(|| anyhow!("wait for the current turn to finish before editing"))?;
        let saved = runtime.rewind_messages(&open.cwd);
        let back = crate::rewind::turns_since(&saved, sent)
            .ok_or_else(|| anyhow!("Crumb no longer holds that message, so it cannot be edited"))?;
        // Files first: cutting the conversation changes which checkpoints
        // count as the newest messages.
        let files = if restore_files {
            let folder = runtime
                .rewind_session_folder(&open.cwd)
                .context("no active agent session")?;
            Some(crate::rewind::restore_files(&open.cwd, &folder, back)?)
        } else {
            None
        };
        runtime.rewind_conversation(&open.cwd, back)?;
        Ok(files)
    }

    fn compact(&mut self, session: &str, focus: Option<&str>) -> Result<Value> {
        let open = self
            .sessions
            .get_mut(session)
            .ok_or_else(|| anyhow!("unknown session `{session}`"))?;
        let runtime = open
            .runtime
            .as_mut()
            .ok_or_else(|| anyhow!("wait for the current turn to finish before compacting"))?;
        let mut config = crate::read_agent_config(&open.cwd)?;
        if let Some(models) = runtime.session_models(&open.cwd) {
            let _ = models.apply(&mut config);
        }
        if let Some(reason) = runtime.run_pre_compact_hooks(&config, &open.cwd, focus, false) {
            bail!("compaction cancelled by a pre_compact hook: {reason}");
        }
        let before = runtime.token_usage().0;
        let Some(notice) = runtime.compact_now(&config, &open.cwd, focus) else {
            return Ok(json!({"message": "Nothing was compacted."}));
        };
        Ok(compacted_json(
            &notice.text(),
            before,
            runtime.token_usage().0,
            runtime.conversation_summary(),
        ))
    }

    fn context_usage(&self, session: &str) -> Option<(u64, u64)> {
        let open = self.sessions.get(session)?;
        let runtime = open.runtime.as_ref()?;
        let mut config = crate::read_agent_config(&open.cwd).ok()?;
        if let Some(models) = runtime.session_models(&open.cwd) {
            let _ = models.apply(&mut config);
        }
        let window = context_window(&config)?;
        let size = open.context.map_or(window, |limit| window.min(limit));
        Some((runtime.token_usage().0, size))
    }

    fn prompt_cache(&self, session: &str) -> Option<Value> {
        let window = self
            .sessions
            .get(session)?
            .runtime
            .as_ref()?
            .cache_window()?;
        Some(window.acp_meta())
    }

    fn context_report(&self, session: &str) -> Result<Value> {
        let (used, size) = self
            .context_usage(session)
            .ok_or_else(|| anyhow!("context use is not known yet"))?;
        let open = self
            .sessions
            .get(session)
            .ok_or_else(|| anyhow!("unknown session `{session}`"))?;
        let runtime = open
            .runtime
            .as_ref()
            .ok_or_else(|| anyhow!("wait for the current turn to finish"))?;
        let mut config = crate::read_agent_config(&open.cwd)?;
        if let Some(models) = runtime.session_models(&open.cwd) {
            let _ = models.apply(&mut config);
        }
        let rows = runtime
            .last_request()
            .map_or_else(Vec::new, |last| crate::context_breakdown::rows(last, used));
        let rows = rows
            .into_iter()
            .map(|(source, tokens)| {
                json!({"label": source.label(), "system": source.is_system(), "tokens": tokens})
            })
            .collect::<Vec<_>>();
        let (input, cached, output) = runtime.provider_token_usage();
        let route = crate::selected_text_route(&config);
        let model = route.map(|route| format!("{}/{}", route.provider, route.model));
        let cost = catalog_session_cost(&config, &open.cwd, session).or_else(|| {
            route
                .and_then(|route| config.providers.get(&route.provider))
                .and_then(|provider| {
                    crate::usage_cost::split(&provider.pricing, input, cached, output)
                })
                .map(crate::usage_cost::CostSplit::total)
        });
        let last = runtime.last_request();
        let counts = last.map(|last| {
            let (tools, calls, references) = last.counts();
            json!({"tools": tools, "calls": calls, "references": references})
        });
        let largest = last
            .map(crate::context_breakdown::largest_items)
            .unwrap_or_default()
            .into_iter()
            .map(|(label, tokens)| json!({"label": label, "tokens": tokens}))
            .collect::<Vec<_>>();
        Ok(json!({
            "used": used,
            "size": size,
            "reserved": AgentRuntime::reserved_output_tokens(&config),
            "rows": rows,
            "tokens": {"input": input, "cached": cached, "output": output},
            "cost": cost,
            "model": model,
            "compactions": runtime.token_usage().2,
            "counts": counts,
            "largest": largest,
        }))
    }

    fn running(&self) -> crate::running::RunningBoard {
        let mut board = crate::running::RunningBoard::default();
        for open in self.sessions.values() {
            for source in open.map.running_sources() {
                board.register(source);
            }
        }
        let workspaces = self
            .sessions
            .values()
            .map(|open| open.cwd.clone())
            .collect::<std::collections::BTreeSet<_>>();
        for workspace in workspaces {
            board.register(std::sync::Arc::new(crate::running::LocalJobSource::new(
                workspace,
            )));
        }
        board
    }

    fn session_ids(&self) -> Vec<String> {
        self.sessions.keys().cloned().collect()
    }

    fn agent_notices(&mut self) -> Vec<(&'static str, Value)> {
        self.sessions
            .iter()
            .flat_map(|(session, open)| {
                agents::notices(session, open.map.delegation().take_notices())
            })
            .collect()
    }

    fn take_wake(&mut self) -> Option<(String, String)> {
        let (session, open) = self
            .sessions
            .iter()
            .find(|(_, open)| open.runtime.is_some() && open.map.delegation().has_reports())?;
        let reports = open.map.delegation().take_reports();
        Some((
            session.clone(),
            crate::delegation::follow_up_request(&reports),
        ))
    }

    fn agents_since(&self, session: &str, since: std::time::Instant) -> Vec<Value> {
        self.sessions
            .get(session)
            .map(|open| open.map.agents_since(since))
            .unwrap_or_default()
    }
}

/// The effort value meaning "the provider's default".
const DEFAULT_EFFORT: &str = "default";
/// The context value meaning "no extra limit".
const DEFAULT_CONTEXT: &str = "default";
const CONTEXT_STEPS: [u64; 4] = [32_000, 64_000, 128_000, 200_000];
/// Model setting values that select a model pack rather than one model.
const PACK_PREFIX: &str = "pack:";

fn choice(id: &str, name: &str, description: Option<&str>) -> SettingChoice {
    SettingChoice {
        id: id.to_owned(),
        name: name.to_owned(),
        description: description.map(str::to_owned),
        meta: None,
    }
}

/// Crumb's permission modes, in the order Shift+Tab cycles them.
fn mode_setting(current: PermissionMode) -> SessionSetting {
    SessionSetting {
        id: MODE_SETTING,
        name: "Mode",
        category: "mode",
        current: current.id().to_owned(),
        choices: PermissionMode::ALL
            .into_iter()
            .map(|mode| {
                let name = match mode {
                    PermissionMode::Default => "Default",
                    PermissionMode::AcceptEdits => "Accept edits",
                    PermissionMode::Plan => "Plan",
                    PermissionMode::Auto => "Auto",
                };
                choice(mode.id(), name, Some(mode.description()))
            })
            .collect(),
    }
}

/// The permission level, under the names the terminal uses.
fn approvals_setting(current: ApprovalMode, unconfined: bool) -> SessionSetting {
    let auto = if unconfined {
        "Asks only before risky actions; no sandbox here, commands run unconfined"
    } else {
        "Works on its own and asks only before risky actions"
    };
    let levels = [
        (
            ApprovalMode::AlwaysAsk,
            "always-ask",
            "Ask first",
            "Asks before every write, command and network call",
        ),
        (
            ApprovalMode::SensitiveOnly,
            "sensitive-only",
            "Ask if risky",
            auto,
        ),
        (
            ApprovalMode::Auto,
            "auto",
            "Auto",
            "A reviewer model and fixed rules clear safe actions; the rest ask you",
        ),
        (
            ApprovalMode::FullAccess,
            "full-access",
            "Unrestricted",
            "Never asks and turns the sandbox off",
        ),
    ];
    SessionSetting {
        id: APPROVALS_SETTING,
        name: "Permissions",
        category: "_permissions",
        current: levels
            .iter()
            .find(|level| level.0 == current)
            .map_or("always-ask", |level| level.1)
            .to_owned(),
        choices: levels
            .iter()
            .map(|(_, id, name, description)| choice(id, name, Some(description)))
            .collect(),
    }
}

/// Whether agent commands are confined, outside Unrestricted.
fn sandbox_setting(on: bool) -> SessionSetting {
    SessionSetting {
        id: SANDBOX_SETTING,
        name: "Sandbox",
        category: "_sandbox",
        current: if on { "on" } else { "off" }.to_owned(),
        choices: vec![
            choice(
                "on",
                "Sandbox on",
                Some("Commands write only in the workspace and cannot read credential folders"),
            ),
            choice(
                "off",
                "Sandbox off",
                Some("Commands can read and write what you can"),
            ),
        ],
    }
}

/// The text model: the configured model packs, then each configured model
/// that can call tools, as `pack:<id>` and `<provider>/<model>`. The current
/// selection is always offered.
fn model_setting(config: &AgentConfig) -> Option<SessionSetting> {
    let route = crate::selected_text_route(config)?;
    let current = match &config.active_model_pack {
        Some(pack) if config.model_packs.contains_key(pack) => format!("{PACK_PREFIX}{pack}"),
        _ => format!("{}/{}", route.provider, route.model),
    };
    let builtin = crate::default_config();
    let default_pack = builtin.active_model_pack.as_deref();
    let default_route = crate::selected_text_route(&builtin);
    let mut choices: Vec<SettingChoice> = config
        .model_packs
        .iter()
        .map(|(id, pack)| SettingChoice {
            meta: Some(json!({"pack": true, "default": default_pack == Some(id.as_str())})),
            ..choice(
                &format!("{PACK_PREFIX}{id}"),
                &format!("{} pack", pack.label),
                Some(crate::model_pack_summary(id)),
            )
        })
        .collect();
    for (provider_id, provider) in &config.providers {
        for model in &provider.models {
            let id = format!("{provider_id}/{}", model.id);
            if model.tool_calling || id == current {
                let name = model.display_name.as_deref().unwrap_or(&model.id);
                let default = default_pack.is_none()
                    && default_route.is_some_and(|route| {
                        route.provider == *provider_id && route.model == model.id
                    });
                choices.push(SettingChoice {
                    meta: Some(crate::model_catalog::model_meta(
                        config,
                        provider_id,
                        model,
                        default,
                    )),
                    ..choice(&id, name, Some(provider.display_name.as_str()))
                });
            }
        }
    }
    if !choices.iter().any(|offered| offered.id == current) {
        choices.push(choice(&current, &current, None));
    }
    Some(SessionSetting {
        id: MODEL_SETTING,
        name: "Model",
        category: "model",
        current,
        choices,
    })
}

/// Which of the model's tools stay on; choosing only ever takes tools away.
fn tools_setting(current: ToolSet) -> SessionSetting {
    SessionSetting {
        id: TOOLS_SETTING,
        name: "Tools",
        category: "_tools",
        current: current.id().to_owned(),
        choices: vec![
            choice(
                "all",
                "All tools",
                Some("Everything your permissions allow"),
            ),
            choice(
                "no-shell",
                "No shell",
                Some("No commands or programs, local MCP servers included"),
            ),
            choice(
                "read-only",
                "Read only",
                Some("Only reads the workspace: no edits, commands or network"),
            ),
        ],
    }
}

/// The reasoning effort, offered only when the selected model has levels.
fn effort_setting(config: &AgentConfig) -> Option<SessionSetting> {
    let route = crate::selected_text_route(config)?;
    let model = config
        .providers
        .get(&route.provider)?
        .models
        .iter()
        .find(|model| model.id == route.model)?;
    if model.reasoning_efforts.is_empty() {
        return None;
    }
    let current = config
        .reasoning_effort_for(route)
        .unwrap_or(DEFAULT_EFFORT)
        .to_owned();
    let mut choices = vec![choice(
        DEFAULT_EFFORT,
        "Default",
        Some("the provider's default"),
    )];
    for effort in model.reasoning_efforts.keys() {
        choices.push(choice(effort, crate::effort_display_name(effort), None));
    }
    if !choices.iter().any(|offered| offered.id == current) {
        choices.push(choice(&current, crate::effort_display_name(&current), None));
    }
    Some(SessionSetting {
        id: EFFORT_SETTING,
        name: "Effort",
        category: "thought_level",
        current,
        choices,
    })
}

fn context_window(config: &AgentConfig) -> Option<u64> {
    let route = crate::selected_text_route(config)?;
    Some(crate::agent_runtime::context_token_budget(config, route))
}

/// Context limits at or below what the config and model already allow.
fn context_setting(config: &AgentConfig, picked: Option<u64>) -> Option<SessionSetting> {
    let window = context_window(config)?;
    let label = |tokens: u64| format!("{}K", tokens / 1000);
    let mut choices = vec![choice(
        DEFAULT_CONTEXT,
        &label(window),
        Some("everything the model and your config allow"),
    )];
    choices.extend(
        CONTEXT_STEPS
            .into_iter()
            .filter(|step| *step < window)
            .map(|step| choice(&step.to_string(), &label(step), None)),
    );
    let current = picked
        .filter(|limit| *limit < window)
        .map_or_else(|| DEFAULT_CONTEXT.to_owned(), |limit| limit.to_string());
    (choices.len() > 1).then_some(SessionSetting {
        id: CONTEXT_SETTING,
        name: "Context",
        category: "_context",
        current,
        choices,
    })
}

/// Selects a model pack or one model, through the same config update as
/// `/pack use` and `/model use`, so the terminal sees the same choice.
fn select_model(config: &mut AgentConfig, value: &str) -> Result<()> {
    if let Some(pack) = value.strip_prefix(PACK_PREFIX) {
        crate::apply_model_pack(config, pack)
    } else {
        let (provider, model) = value
            .split_once('/')
            .ok_or_else(|| anyhow!("model `{value}` is not `<provider>/<model>`"))?;
        crate::select_text_model(config, provider, model)
    }
}

/// The ACP stop reason for a finished Crumb turn.
pub(crate) fn turn_end(result: Result<Option<String>>, cancelled: bool) -> TurnEnd {
    if cancelled {
        return TurnEnd::Stop("cancelled");
    }
    match result {
        Ok(reason) => TurnEnd::Stop(match reason.as_deref() {
            Some("length" | "max_tokens" | "max_output_tokens") => "max_tokens",
            Some("max_turns" | "max_tool_rounds" | "max_turn_requests") => "max_turn_requests",
            Some("refusal" | "content_filter") => "refusal",
            Some("cancelled") => "cancelled",
            _ => "end_turn",
        }),
        Err(error) => TurnEnd::Error(format!("{error:#}")),
    }
}

impl AcpTurn for RuntimeTurn {
    fn poll(&mut self, timeout: Duration) -> TurnSignal {
        if let Ok(pending) = self.task.recv_approval_timeout(Duration::ZERO) {
            return TurnSignal::Approval(approval_prompt(pending, self.cwd.clone()));
        }
        if let Ok(question) = self.task.recv_question_timeout(Duration::ZERO) {
            return TurnSignal::Question(question);
        }
        match self.task.recv_timeout(timeout) {
            Ok(activity) => TurnSignal::Activity(activity),
            Err(RecvTimeoutError::Timeout) if !self.task.is_finished() => TurnSignal::Idle,
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => TurnSignal::Finished,
        }
    }

    fn cancel(&self) {
        self.task.cancel();
    }

    fn steer(&self, message: &str) -> Result<()> {
        let (messages, bytes) = self.steering;
        self.task.add_message(message, messages, bytes)
    }

    fn context_window(&self) -> Option<u64> {
        Some(self.window.load(Ordering::Relaxed)).filter(|window| *window > 0)
    }
}

/// Whether Crumb can remember "always allow" for a request, matching the
/// terminal's approval prompt: never for peer communication, and only for
/// the risks its permission lists cover.
fn can_always_allow(request: &ApprovalRequest) -> bool {
    request.risk != RiskClass::PeerCommunication
        && (request.tool.starts_with("mcp__")
            || matches!(
                request.risk,
                RiskClass::NetworkAccess | RiskClass::WriteWorkspace | RiskClass::ProcessExecution
            ))
}

/// Maps the editor's answer onto Crumb's approval decisions. "Always allow"
/// is stored in Crumb's own permissions, which stay the authority for
/// later calls; the editor never decides them itself.
fn approval_prompt(pending: PendingApproval, cwd: PathBuf) -> ApprovalPrompt {
    let request = pending.request().clone();
    let arguments = pending.arguments().clone();
    let always = can_always_allow(&request);
    let prompt = ApprovalPrompt::new(request.tool.clone(), arguments, move |choice| {
        let _ = match choice {
            PermissionChoice::AllowAlways => {
                if let Err(error) = crate::persist_tool_permission(&cwd, &request) {
                    eprintln!("crumb acp: could not remember the permission: {error:#}");
                }
                pending.allow_once()
            }
            PermissionChoice::AllowOnce => pending.allow_once(),
            PermissionChoice::Reject => pending.deny(),
        };
    });
    if always {
        prompt.allowing_always()
    } else {
        prompt
    }
}

/// `crumb acp`: serves one editor connection on stdin and stdout.
/// `parent_pid` (else [`lifecycle::PARENT_PID_ENV`]) is the editor's
/// process; the server stops when it ends, as when standard input does.
pub(crate) fn serve(approvals: Option<ApprovalMode>, parent_pid: Option<u32>) -> Result<()> {
    let (sender, incoming) = std::sync::mpsc::channel();
    // StdinLock is not Send, so the reader thread needs its own buffer.
    #[allow(unknown_lints, clippy::bufreader_stdin)]
    let stdin = std::io::BufReader::new(std::io::stdin());
    spawn_reader(stdin, sender.clone());
    let parent_pid = parent_pid.or_else(lifecycle::parent_from_env);
    if let Some(pid) = parent_pid {
        lifecycle::watch_parent(pid, sender);
    } else {
        drop(sender);
    }
    let mut server = AcpServer::new(
        RuntimeBackend::new(approvals, parent_pid),
        std::io::stdout(),
    );
    let outcome = server.run(&incoming);
    // Dropping the server releases every session lock before the process
    // exits.
    drop(server);
    outcome
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::{Sender, channel};
    use std::sync::{Arc, Mutex};
    use std::thread::JoinHandle;

    use super::*;

    /// A scripted turn: plays back its signals, then finishes, or idles
    /// until cancelled when `until_cancelled` is set.
    struct ScriptedTurn {
        script: VecDeque<TurnSignal>,
        until_cancelled: bool,
        cancelled: Arc<Mutex<bool>>,
    }

    impl AcpTurn for ScriptedTurn {
        fn poll(&mut self, _timeout: Duration) -> TurnSignal {
            if let Some(signal) = self.script.pop_front() {
                return signal;
            }
            if self.until_cancelled && !*self.cancelled.lock().unwrap() {
                std::thread::sleep(Duration::from_millis(1));
                return TurnSignal::Idle;
            }
            TurnSignal::Finished
        }

        fn cancel(&self) {
            *self.cancelled.lock().unwrap() = true;
        }
    }

    #[derive(Default)]
    struct FakeBackend {
        scripts: VecDeque<(VecDeque<TurnSignal>, bool)>,
        prompts: Arc<Mutex<Vec<String>>>,
        sessions: usize,
        cancelled: Arc<Mutex<bool>>,
        cwd: Option<PathBuf>,
        saved: Option<ConversationSnapshot>,
        /// The current mode and model when the backend offers settings.
        settings: Option<(String, String)>,
        board: crate::running::RunningBoard,
        session_ids: Vec<String>,
        drafts: Option<FakeDrafts>,
        /// Next-prompt suggestions handed out after turns, in order.
        suggestions: VecDeque<crate::next_prompt::Suggestion>,
        /// The request, answer and facts each suggestion was asked for.
        records: Arc<Mutex<Vec<SeenTurn>>>,
        /// Sub-agent notices, sent once.
        notices: Vec<(&'static str, Value)>,
        /// A wake-up for an idle session, taken once.
        wake: Option<(String, String)>,
        /// What a delegating call's `_meta` lists.
        agents: Vec<Value>,
    }

    /// The request, answer and facts of a turn, as a suggestion saw them.
    type SeenTurn = (String, String, crate::next_prompt::TurnFacts);

    fn fake_setting(
        id: &'static str,
        category: &'static str,
        current: &str,
        choices: &[&str],
    ) -> SessionSetting {
        SessionSetting {
            id,
            name: id,
            category,
            current: current.to_owned(),
            choices: choices
                .iter()
                .map(|value| SettingChoice {
                    id: (*value).to_owned(),
                    name: (*value).to_owned(),
                    description: None,
                    meta: None,
                })
                .collect(),
        }
    }

    /// Pending Discord drafts; the owner's decisions are recorded.
    #[derive(Clone, Default)]
    struct FakeDrafts {
        pending: Arc<Mutex<Vec<discord::DiscordDraft>>>,
        decisions: Arc<Mutex<Vec<String>>>,
        changed: Arc<AtomicBool>,
    }

    impl FakeDrafts {
        fn with(drafts: Vec<discord::DiscordDraft>) -> Self {
            let store = Self::default();
            *store.pending.lock().unwrap() = drafts;
            store
        }

        fn decide(&self, id: &str, decision: String) -> Result<()> {
            let mut pending = self.pending.lock().unwrap();
            let before = pending.len();
            pending.retain(|draft| draft.id != id);
            if pending.len() == before {
                bail!("no pending draft `{id}`");
            }
            self.decisions.lock().unwrap().push(decision);
            self.changed.store(true, Ordering::SeqCst);
            Ok(())
        }
    }

    impl discord::DraftStore for FakeDrafts {
        fn list(&self) -> Result<Vec<discord::DiscordDraft>> {
            Ok(self.pending.lock().unwrap().clone())
        }

        fn approve(&mut self, id: &str) -> Result<()> {
            self.decide(id, format!("approve {id}"))
        }

        fn edit_and_post(&mut self, id: &str, text: &str) -> Result<()> {
            self.decide(id, format!("edit {id}: {text}"))
        }

        fn reject(&mut self, id: &str) -> Result<()> {
            self.decide(id, format!("reject {id}"))
        }

        fn take_changed(&mut self) -> bool {
            self.changed.swap(false, Ordering::SeqCst)
        }
    }

    #[test]
    fn turn_ends_carry_the_verification_in_meta() {
        assert_eq!(
            super::stop_reply("end_turn", None),
            json!({"stopReason": "end_turn"})
        );
        let verification = json!({
            "status": "passed",
            "checks": [{"command": "cargo check", "ok": true}],
            "screenshots": [],
        });
        let reply = super::stop_reply("end_turn", Some(verification.clone()));
        assert_eq!(reply["stopReason"], "end_turn");
        assert_eq!(
            reply["_meta"]["com.elixpo.crumb/verification"],
            verification
        );
    }

    fn draft(id: &str, text: &str, link: Option<&str>) -> discord::DiscordDraft {
        discord::DiscordDraft {
            id: id.to_owned(),
            server: "Crumb".to_owned(),
            channel: "general".to_owned(),
            author: "ana".to_owned(),
            text: text.to_owned(),
            expires_at_ms: 1_766_400_000_000,
            link: link.map(str::to_owned),
        }
    }

    impl AcpBackend for FakeBackend {
        type Turn = ScriptedTurn;

        fn new_session(&mut self, _cwd: &Path) -> Result<String> {
            self.sessions += 1;
            Ok(format!("s{}", self.sessions))
        }

        fn ask_every_time(&mut self, _session: &str) -> Result<()> {
            Ok(())
        }

        fn resume_session(&mut self, session: &str, _cwd: &Path) -> Result<()> {
            if session == "missing" {
                bail!("no such session");
            }
            if session == "busy" {
                return Err(lifecycle::SessionBusy { pid: Some(4242) }.into());
            }
            Ok(())
        }

        fn close_session(&mut self, _session: &str) -> Result<()> {
            Ok(())
        }

        fn list_sessions(&self, _cwd: Option<&Path>) -> Result<Vec<ListedSession>> {
            Ok(vec![ListedSession {
                id: "s1".to_owned(),
                cwd: PathBuf::from("/work"),
                title: Some("fix tests".to_owned()),
                updated_at_ms: Some(1_700_000_000_000),
            }])
        }

        fn saved_conversation(&self, _session: &str) -> Option<ConversationSnapshot> {
            self.saved.clone()
        }

        fn session_cwd(&self, _session: &str) -> Option<PathBuf> {
            self.cwd.clone()
        }

        fn session_settings(&self, _session: &str) -> Result<Vec<SessionSetting>> {
            let Some((mode, model)) = &self.settings else {
                return Ok(Vec::new());
            };
            Ok(vec![
                fake_setting(MODE_SETTING, "mode", mode, &["default", "plan"]),
                fake_setting(MODEL_SETTING, "model", model, &["a", "b"]),
            ])
        }

        fn set_session_setting(
            &mut self,
            _session: &str,
            setting: &str,
            value: &str,
        ) -> Result<()> {
            let Some((mode, model)) = &mut self.settings else {
                bail!("no settings");
            };
            if setting == MODE_SETTING {
                value.clone_into(mode);
            } else {
                value.clone_into(model);
            }
            Ok(())
        }

        fn start_turn(&mut self, _session: &str, prompt: String) -> Result<ScriptedTurn> {
            self.prompts.lock().unwrap().push(prompt);
            let (script, until_cancelled) = self.scripts.pop_front().unwrap_or_default();
            Ok(ScriptedTurn {
                script,
                until_cancelled,
                cancelled: Arc::clone(&self.cancelled),
            })
        }

        fn finish_turn(&mut self, _session: &str, _turn: ScriptedTurn, cancelled: bool) -> TurnEnd {
            turn_end(Ok(None), cancelled)
        }

        fn next_prompt(
            &mut self,
            _session: &str,
            record: &crate::next_prompt::TurnRecord,
        ) -> Option<crate::next_prompt::Suggestion> {
            self.records.lock().unwrap().push((
                record.request().to_owned(),
                record.answer().to_owned(),
                record.facts.clone(),
            ));
            self.suggestions.pop_front()
        }

        fn running(&self) -> crate::running::RunningBoard {
            self.board.clone()
        }

        fn session_ids(&self) -> Vec<String> {
            self.session_ids.clone()
        }

        fn discord_drafts(&mut self) -> Option<&mut dyn discord::DraftStore> {
            self.drafts
                .as_mut()
                .map(|drafts| drafts as &mut dyn discord::DraftStore)
        }

        fn agent_notices(&mut self) -> Vec<(&'static str, Value)> {
            std::mem::take(&mut self.notices)
        }

        fn take_wake(&mut self) -> Option<(String, String)> {
            self.wake.take()
        }

        fn agents_since(&self, _session: &str, _since: std::time::Instant) -> Vec<Value> {
            self.agents.clone()
        }
    }

    /// Server output, one JSON message per written line.
    struct Lines(Sender<Value>, Vec<u8>);

    impl Write for Lines {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.1.extend_from_slice(bytes);
            while let Some(end) = self.1.iter().position(|byte| *byte == b'\n') {
                let line: Vec<u8> = self.1.drain(..=end).collect();
                let _ = self.0.send(serde_json::from_slice(&line).unwrap());
            }
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// A fake editor talking to a server running on its own thread.
    struct Editor {
        to_server: Option<Sender<Incoming>>,
        from_server: Receiver<Value>,
        server: Option<JoinHandle<()>>,
    }

    impl Editor {
        fn start(backend: FakeBackend) -> Self {
            let (to_server, incoming) = channel();
            let (sender, from_server) = channel();
            let server = std::thread::spawn(move || {
                AcpServer::new(backend, Lines(sender, Vec::new()))
                    .run(&incoming)
                    .unwrap();
            });
            Self {
                to_server: Some(to_server),
                from_server,
                server: Some(server),
            }
        }

        fn send(&self, message: Incoming) {
            self.to_server.as_ref().unwrap().send(message).unwrap();
        }

        fn request(&self, id: u64, method: &str, params: Value) {
            self.send(Incoming::Request {
                id: Value::from(id),
                method: method.to_owned(),
                params,
            });
        }

        fn next(&self) -> Value {
            self.from_server
                .recv_timeout(Duration::from_secs(5))
                .expect("the server answers")
        }

        /// Reads messages until the response to request `id`.
        fn until_response(&self, id: u64) -> Vec<Value> {
            let mut seen = Vec::new();
            loop {
                let message = self.next();
                let done = message.get("method").is_none() && message["id"] == id;
                seen.push(message);
                if done {
                    return seen;
                }
            }
        }

        fn close(mut self) {
            self.to_server.take();
            self.server.take().unwrap().join().unwrap();
        }

        /// Drops the channel after the server has already stopped.
        fn close_channel(mut self) {
            self.to_server.take();
        }
    }

    /// An absolute workspace path on this platform (`/work` has no drive
    /// letter on Windows, so it is not absolute there).
    fn work_dir() -> String {
        std::env::temp_dir().join("work").display().to_string()
    }

    fn text_prompt(session: &str, text: &str) -> Value {
        json!({"sessionId": session, "prompt": [{"type": "text", "text": text}]})
    }

    fn script(signals: Vec<TurnSignal>, until_cancelled: bool) -> FakeBackend {
        FakeBackend {
            scripts: VecDeque::from([(VecDeque::from(signals), until_cancelled)]),
            ..FakeBackend::default()
        }
    }

    #[test]
    fn messages_are_classified_as_requests_notifications_and_responses() {
        assert!(matches!(
            parse_incoming(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#),
            Incoming::Request { method, .. } if method == "initialize"
        ));
        assert!(matches!(
            parse_incoming(r#"{"jsonrpc":"2.0","method":"session/cancel","params":{}}"#),
            Incoming::Notification { method, .. } if method == "session/cancel"
        ));
        assert!(matches!(
            parse_incoming(r#"{"jsonrpc":"2.0","id":0,"result":{}}"#),
            Incoming::Response { .. }
        ));
        let Incoming::Invalid(error) = parse_incoming("not json") else {
            panic!("expected a parse error");
        };
        assert_eq!(error["error"]["code"], PARSE_ERROR);
        let Incoming::Invalid(error) = parse_incoming(r#"{"jsonrpc":"2.0","id":4}"#) else {
            panic!("expected an invalid request");
        };
        assert_eq!(error["id"], 4);
        assert_eq!(error["error"]["code"], INVALID_REQUEST);
    }

    #[test]
    fn initialize_offers_v1_with_resume_list_and_close() {
        let editor = Editor::start(FakeBackend::default());
        editor.request(0, "initialize", json!({"protocolVersion": 1}));
        let result = editor.next()["result"].clone();
        editor.close();
        assert_eq!(result["protocolVersion"], 1);
        assert_eq!(result["agentInfo"]["name"], "crumb");
        assert_eq!(
            result["agentCapabilities"]["sessionCapabilities"],
            json!({"resume": {}, "list": {}, "close": {}})
        );
        assert_eq!(result["agentCapabilities"]["loadSession"], true);
        // Browser sign-in works in every editor, so it is always offered.
        assert_eq!(result["authMethods"], json!([browser_login_method()]));
    }

    #[test]
    fn terminal_sign_in_is_offered_only_to_editors_that_can_run_it() {
        for capabilities in [
            json!({"auth": {"terminal": true}}),
            json!({"_meta": {"terminal-auth": true}}),
        ] {
            let result = initialize_result(&json!({"clientCapabilities": capabilities}));
            assert_eq!(result["authMethods"][0]["type"], "agent");
            let method = &result["authMethods"][1];
            assert_eq!(method["type"], "terminal");
            assert_eq!(method["args"], json!(["auth", "login"]));
            assert_eq!(
                method["_meta"]["terminal-auth"]["args"],
                json!(["auth", "login"])
            );
        }
        let result =
            initialize_result(&json!({"clientCapabilities": {"auth": {"terminal": false}}}));
        assert_eq!(result["authMethods"], json!([browser_login_method()]));
    }

    #[test]
    fn a_prompt_streams_text_and_tools_then_ends_the_turn() {
        let backend = script(
            vec![
                TurnSignal::Activity(HarnessActivity::ReasoningDelta {
                    text: "look first".to_owned(),
                }),
                TurnSignal::Activity(HarnessActivity::ToolStarted {
                    name: "read_file".to_owned(),
                    detail: Some("src/lib.rs".to_owned()),
                    id: None,
                    description: None,
                }),
                TurnSignal::Activity(HarnessActivity::ToolOutput {
                    name: "read_file".to_owned(),
                    bytes: Some(5),
                    content: Some("hello".to_owned()),
                    id: None,
                }),
                TurnSignal::Activity(HarnessActivity::ToolFinished {
                    name: "read_file".to_owned(),
                    success: true,
                    id: None,
                    detail: None,
                    sources: Vec::new(),
                }),
                TurnSignal::Activity(HarnessActivity::ResponseDelta {
                    text: "done".to_owned(),
                }),
            ],
            false,
        );
        let prompts = Arc::clone(&backend.prompts);
        let editor = Editor::start(backend);
        editor.request(
            0,
            "session/new",
            json!({"cwd": work_dir(), "mcpServers": []}),
        );
        assert_eq!(editor.next()["result"]["sessionId"], "s1");
        editor.request(1, "session/prompt", text_prompt("s1", "read lib.rs"));
        let out = editor.until_response(1);
        editor.close();
        assert_eq!(*prompts.lock().unwrap(), ["read lib.rs"]);
        let updates: Vec<&Value> = out[..out.len() - 1]
            .iter()
            .map(|line| {
                assert_eq!(line["method"], "session/update");
                assert_eq!(line["params"]["sessionId"], "s1");
                &line["params"]["update"]
            })
            .collect();
        assert_eq!(updates[0]["sessionUpdate"], "agent_thought_chunk");
        assert_eq!(updates[1]["sessionUpdate"], "tool_call");
        assert_eq!(updates[1]["title"], "read_file: src/lib.rs");
        assert_eq!(updates[1]["kind"], "read");
        let id = updates[1]["toolCallId"].clone();
        assert_eq!(updates[2]["toolCallId"], id);
        assert_eq!(updates[2]["content"][0]["content"]["text"], "hello");
        assert_eq!(updates[3]["toolCallId"], id);
        assert_eq!(updates[3]["status"], "completed");
        assert_eq!(updates[4]["content"]["text"], "done");
        assert_eq!(out.last().unwrap()["result"]["stopReason"], "end_turn");
    }

    fn answered_turn(suggestion: crate::next_prompt::Suggestion) -> FakeBackend {
        let mut backend = script(
            vec![
                TurnSignal::Activity(HarnessActivity::FileChanged {
                    path: "src/lib.rs".to_owned(),
                    additions: 2,
                    deletions: 1,
                }),
                TurnSignal::Activity(HarnessActivity::ResponseDelta {
                    text: "Fixed the parser.".to_owned(),
                }),
            ],
            false,
        );
        backend.suggestions.push_back(suggestion);
        backend
    }

    #[test]
    fn a_ready_next_prompt_rides_on_the_prompt_response() {
        let backend = answered_turn(crate::next_prompt::Suggestion::Ready(
            "Run the tests".to_owned(),
        ));
        let records = Arc::clone(&backend.records);
        let editor = Editor::start(backend);
        editor.request(
            0,
            "session/new",
            json!({"cwd": work_dir(), "mcpServers": []}),
        );
        editor.next();
        editor.request(1, "session/prompt", text_prompt("s1", "fix the parser"));
        let out = editor.until_response(1);
        editor.close();
        let result = &out.last().unwrap()["result"];
        assert_eq!(result["stopReason"], "end_turn");
        assert_eq!(
            result["_meta"][crate::next_prompt::META_KEY],
            "Run the tests"
        );
        let records = records.lock().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].0, "fix the parser");
        assert_eq!(records[0].1, "Fixed the parser.");
        assert_eq!(records[0].2.changed_files, ["src/lib.rs"]);
    }

    #[test]
    fn a_late_next_prompt_follows_as_an_empty_message_chunk() {
        let pending = crate::next_prompt::Pending::spawn(Duration::from_secs(5), || {
            std::thread::sleep(Duration::from_millis(50));
            Some("Commit these changes".to_owned())
        })
        .expect("thread");
        let backend = answered_turn(crate::next_prompt::Suggestion::Later(pending));
        let editor = Editor::start(backend);
        editor.request(
            0,
            "session/new",
            json!({"cwd": work_dir(), "mcpServers": []}),
        );
        editor.next();
        editor.request(1, "session/prompt", text_prompt("s1", "fix the parser"));
        let out = editor.until_response(1);
        assert!(out.last().unwrap()["result"].get("_meta").is_none());
        let late = loop {
            let message = editor.next();
            if message["params"]["update"]["_meta"].is_object() {
                break message;
            }
        };
        editor.close();
        assert_eq!(late["method"], "session/update");
        assert_eq!(late["params"]["sessionId"], "s1");
        let update = &late["params"]["update"];
        assert_eq!(update["sessionUpdate"], "agent_message_chunk");
        assert_eq!(update["content"]["text"], "");
        assert_eq!(
            update["_meta"][crate::next_prompt::META_KEY],
            "Commit these changes"
        );
    }

    #[test]
    fn a_cancelled_turn_asks_for_no_next_prompt() {
        let mut backend = script(Vec::new(), true);
        backend
            .suggestions
            .push_back(crate::next_prompt::Suggestion::Ready(
                "Run the tests".to_owned(),
            ));
        let records = Arc::clone(&backend.records);
        let editor = Editor::start(backend);
        editor.request(
            0,
            "session/new",
            json!({"cwd": work_dir(), "mcpServers": []}),
        );
        editor.next();
        editor.request(1, "session/prompt", text_prompt("s1", "go"));
        editor.send(Incoming::Notification {
            method: "session/cancel".to_owned(),
            params: json!({"sessionId": "s1"}),
        });
        let out = editor.until_response(1);
        editor.close();
        let result = &out.last().unwrap()["result"];
        assert_eq!(result["stopReason"], "cancelled");
        assert!(result.get("_meta").is_none());
        assert_eq!(records.lock().unwrap().len(), 0);
    }

    fn approval_turn(allow: bool) -> (Value, Option<PermissionChoice>) {
        let decision = Arc::new(Mutex::new(None));
        let recorded = Arc::clone(&decision);
        let backend = script(
            vec![TurnSignal::Approval(ApprovalPrompt::new(
                "run_command",
                json!({"command": "cargo test"}),
                move |choice| *recorded.lock().unwrap() = Some(choice),
            ))],
            true,
        );
        let editor = Editor::start(backend);
        editor.request(1, "session/prompt", text_prompt("s1", "test"));
        let asked = editor.next();
        let option = if allow { ALLOW_ONCE } else { REJECT_ONCE };
        editor.send(Incoming::Response {
            id: asked["id"].clone(),
            result: Some(json!({"outcome": {"outcome": "selected", "optionId": option}})),
        });
        // Wait until the decision lands, then end the turn.
        for _ in 0..500 {
            if decision.lock().unwrap().is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        editor.send(Incoming::Notification {
            method: "session/cancel".to_owned(),
            params: json!({"sessionId": "s1"}),
        });
        editor.until_response(1);
        editor.close();
        let decided = *decision.lock().unwrap();
        (asked, decided)
    }

    #[test]
    fn an_approval_waits_for_the_editors_answer() {
        let (asked, decided) = approval_turn(true);
        assert_eq!(asked["method"], "session/request_permission");
        assert_eq!(asked["params"]["sessionId"], "s1");
        assert_eq!(asked["params"]["toolCall"]["kind"], "execute");
        assert_eq!(
            asked["params"]["toolCall"]["rawInput"]["command"],
            "cargo test"
        );
        // Running a command is not an edit: no diff and no tool call first.
        assert!(asked["params"]["toolCall"].get("content").is_none());
        assert_eq!(decided, Some(PermissionChoice::AllowOnce));
        let (_, decided) = approval_turn(false);
        assert_eq!(decided, Some(PermissionChoice::Reject));
    }

    #[test]
    fn unanswered_or_cancelled_approvals_deny() {
        let cancelled = json!({"outcome": {"outcome": "cancelled"}});
        assert_eq!(
            permission_choice(Some(&cancelled), true),
            PermissionChoice::Reject
        );
        assert_eq!(permission_choice(None, true), PermissionChoice::Reject);
        let decision = Arc::new(Mutex::new(None));
        let recorded = Arc::clone(&decision);
        let backend = script(
            vec![TurnSignal::Approval(ApprovalPrompt::new(
                "run_command",
                json!({}),
                move |choice| *recorded.lock().unwrap() = Some(choice),
            ))],
            true,
        );
        let editor = Editor::start(backend);
        editor.request(1, "session/prompt", text_prompt("s1", "test"));
        assert_eq!(editor.next()["method"], "session/request_permission");
        editor.send(Incoming::Notification {
            method: "session/cancel".to_owned(),
            params: json!({"sessionId": "s1"}),
        });
        let out = editor.until_response(1);
        editor.close();
        assert_eq!(out.last().unwrap()["result"]["stopReason"], "cancelled");
        assert_eq!(*decision.lock().unwrap(), Some(PermissionChoice::Reject));
    }

    #[test]
    fn closing_the_connection_cancels_a_running_turn() {
        let cancelled = Arc::new(Mutex::new(false));
        let backend = FakeBackend {
            scripts: VecDeque::from([(VecDeque::new(), true)]),
            cancelled: Arc::clone(&cancelled),
            ..FakeBackend::default()
        };
        let editor = Editor::start(backend);
        editor.request(1, "session/prompt", text_prompt("s1", "long task"));
        editor.close();
        assert!(*cancelled.lock().unwrap());
    }

    #[test]
    fn a_hangup_stops_the_server_while_the_channel_stays_open() {
        let mut editor = Editor::start(FakeBackend::default());
        editor.send(Incoming::Hangup);
        // The sender is still held, as the parent watch and reader hold it.
        editor.server.take().unwrap().join().unwrap();
        editor.close_channel();
    }

    #[test]
    fn a_hangup_cancels_a_running_turn_and_stops_the_server() {
        let cancelled = Arc::new(Mutex::new(false));
        let backend = FakeBackend {
            scripts: VecDeque::from([(VecDeque::new(), true)]),
            cancelled: Arc::clone(&cancelled),
            ..FakeBackend::default()
        };
        let mut editor = Editor::start(backend);
        editor.request(1, "session/prompt", text_prompt("s1", "long task"));
        editor.send(Incoming::Hangup);
        let out = editor.until_response(1);
        assert_eq!(out.last().unwrap()["result"]["stopReason"], "cancelled");
        editor.server.take().unwrap().join().unwrap();
        editor.close_channel();
        assert!(*cancelled.lock().unwrap());
    }

    #[test]
    fn the_end_of_input_is_a_hangup() {
        let (sender, incoming) = channel();
        let input = std::io::Cursor::new(b"{\"jsonrpc\":\"2.0\",\"method\":\"x\"}\n\n".to_vec());
        spawn_reader(input, sender);
        let first = incoming.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(matches!(first, Incoming::Notification { .. }));
        let last = incoming.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(last, Incoming::Hangup);
    }

    #[test]
    fn a_session_open_elsewhere_is_refused_with_its_own_code() {
        let editor = Editor::start(FakeBackend::default());
        for (id, method) in [(1, "session/load"), (2, "session/resume")] {
            editor.request(
                id,
                method,
                json!({"sessionId": "busy", "cwd": work_dir(), "mcpServers": []}),
            );
            let refused = editor.until_response(id);
            let error = &refused.last().unwrap()["error"];
            assert_eq!(error["code"], lifecycle::SESSION_BUSY);
            assert_eq!(
                error["message"],
                "session is open in another Crumb process (pid 4242)"
            );
            assert_eq!(
                error["data"]["_meta"][lifecycle::ERROR_META],
                "session_busy"
            );
            assert_eq!(error["data"]["_meta"]["pid"], 4242);
        }
        editor.close();
        assert_eq!(busy_pid("session is open in another Crumb process"), None);
    }

    #[test]
    fn a_second_prompt_during_a_turn_is_refused() {
        let editor = Editor::start(script(Vec::new(), true));
        editor.request(1, "session/prompt", text_prompt("s1", "first"));
        editor.request(2, "session/prompt", text_prompt("s1", "second"));
        let refused = editor.next();
        assert_eq!(refused["id"], 2);
        assert_eq!(refused["error"]["code"], INVALID_REQUEST);
        editor.send(Incoming::Notification {
            method: "session/cancel".to_owned(),
            params: json!({"sessionId": "s1"}),
        });
        let out = editor.until_response(1);
        editor.close();
        assert_eq!(out.last().unwrap()["result"]["stopReason"], "cancelled");
    }

    #[test]
    fn sessions_resume_list_and_reject_bad_parameters() {
        let editor = Editor::start(FakeBackend::default());
        let calls = [
            (
                "session/resume",
                json!({"sessionId": "s9", "cwd": work_dir()}),
            ),
            (
                "session/resume",
                json!({"sessionId": "missing", "cwd": work_dir()}),
            ),
            ("session/list", json!({})),
            ("session/new", json!({"cwd": "relative"})),
            ("session/load", json!({})),
            ("session/prompt", json!({"sessionId": "s1", "prompt": []})),
        ];
        let out: Vec<Value> = calls
            .into_iter()
            .zip(1_u64..)
            .map(|((method, params), id)| {
                editor.request(id, method, params);
                editor.next()
            })
            .collect();
        editor.close();
        assert_eq!(out[0]["result"], json!({}));
        assert_eq!(out[1]["error"]["code"], INTERNAL_ERROR);
        assert_eq!(out[2]["result"]["sessions"][0]["title"], "fix tests");
        assert_eq!(
            out[2]["result"]["sessions"][0]["updatedAt"],
            "2023-11-14T22:13:20Z"
        );
        assert_eq!(out[3]["error"]["code"], INVALID_PARAMS);
        // `session/load` exists, so a request without a session id is
        // refused as invalid rather than unknown.
        assert_eq!(out[4]["error"]["code"], INVALID_PARAMS);
        assert_eq!(out[5]["error"]["code"], INVALID_PARAMS);
    }

    #[test]
    fn loading_a_session_replays_its_conversation_before_answering() {
        let saved = ConversationSnapshot {
            turns: vec![
                crumb_harness::SavedTurn {
                    user: "fix the tests".to_owned(),
                    assistant: "Fixed two assertions.".to_owned(),
                },
                crumb_harness::SavedTurn {
                    user: "now run them".to_owned(),
                    assistant: String::new(),
                },
            ],
            summary: Some("Set up the project.".to_owned()),
            ..ConversationSnapshot::default()
        };
        let editor = Editor::start(FakeBackend {
            saved: Some(saved),
            ..FakeBackend::default()
        });
        editor.request(
            1,
            "session/load",
            json!({"sessionId": "s1", "cwd": work_dir(), "mcpServers": []}),
        );
        let out = editor.until_response(1);
        editor.request(2, "session/load", json!({"sessionId": "missing"}));
        let refused = editor.next();
        editor.close();
        let replayed: Vec<(&str, &str)> = out[..out.len() - 1]
            .iter()
            .map(|message| {
                assert_eq!(message["method"], "session/update");
                assert_eq!(message["params"]["sessionId"], "s1");
                let update = &message["params"]["update"];
                (
                    update["sessionUpdate"].as_str().unwrap(),
                    update["content"]["text"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            replayed,
            [
                (
                    "agent_message_chunk",
                    "Summary of earlier turns:\n\nSet up the project."
                ),
                ("user_message_chunk", "fix the tests"),
                ("agent_message_chunk", "Fixed two assertions."),
                ("user_message_chunk", "now run them"),
            ]
        );
        assert_eq!(out.last().unwrap()["result"], json!({}));
        assert_eq!(refused["error"]["code"], INVALID_PARAMS);
    }

    fn saved_step(tool: &str, detail: &str, success: bool) -> Step {
        Step {
            turn: 0,
            key: String::new(),
            tool: tool.to_owned(),
            detail: Some(detail.to_owned()),
            description: None,
            kind: tool_kind(tool).to_owned(),
            success,
            started_ms: 0,
            ended_ms: 0,
            files: Vec::new(),
            output: None,
            outcome: None,
        }
    }

    #[test]
    fn loading_replays_each_turns_steps_between_its_message_and_answer() {
        let saved = ConversationSnapshot {
            turns: ["fix the tests", "run them"]
                .into_iter()
                .map(|user| crumb_harness::SavedTurn {
                    user: user.to_owned(),
                    assistant: format!("done: {user}"),
                })
                .collect(),
            ..ConversationSnapshot::default()
        };
        let mut failed = saved_step("run_shell", "cargo test", false);
        failed.description = Some("Run the tests".to_owned());
        failed.output = Some("error: 2 failed\nexit 1".to_owned());
        let mut edit = saved_step("edit_file", "src/lib.rs", true);
        edit.files.push(crate::session_steps::FileChange {
            path: "src/lib.rs".to_owned(),
            additions: 3,
            deletions: 1,
        });
        let steps = vec![
            vec![failed, edit],
            vec![saved_step("run_shell", "cargo test", true)],
        ];
        let work = Path::new("/work");
        let updates = history_updates(&saved, &steps, Some(work));
        let shape = updates
            .iter()
            .map(|update| {
                (
                    update["sessionUpdate"].as_str().unwrap(),
                    update["toolCallId"].as_str().unwrap_or_default(),
                )
            })
            .collect::<Vec<_>>();
        assert_eq!(
            shape,
            [
                ("user_message_chunk", ""),
                ("tool_call", "replay-0-0"),
                ("tool_call", "replay-0-1"),
                ("agent_message_chunk", ""),
                ("user_message_chunk", ""),
                ("tool_call", "replay-1-0"),
                ("agent_message_chunk", ""),
            ]
        );
        let failed = &updates[1];
        assert_eq!(failed["title"], "run_shell: cargo test");
        assert_eq!(failed["kind"], "execute");
        assert_eq!(failed["status"], "failed");
        assert_eq!(failed["_meta"][DESCRIPTION_META], "Run the tests");
        assert_eq!(
            failed["content"][0]["content"]["text"],
            "error: 2 failed\nexit 1"
        );
        let edit = &updates[2];
        assert_eq!(edit["status"], "completed");
        assert_eq!(edit["kind"], "edit");
        assert_eq!(
            edit["locations"],
            json!([{"path": work.join("src/lib.rs").display().to_string()}])
        );
        assert_eq!(updates[3]["content"]["text"], "done: fix the tests");
        // Without a step log the turns replay as messages only.
        assert_eq!(history_updates(&saved, &[], None).len(), 4);
    }

    #[test]
    fn untitled_sessions_are_named_by_their_first_request() {
        assert_eq!(
            request_title("\n  fix the flaky test  \nmore detail").as_deref(),
            Some("fix the flaky test")
        );
        assert_eq!(request_title(" \n "), None);
        let long = request_title(&"x".repeat(200)).unwrap();
        assert_eq!(long.chars().count(), TITLE_CHARS);
        assert!(long.ends_with('…'));
    }

    #[test]
    fn sessions_offer_modes_and_config_options_the_editor_can_change() {
        let editor = Editor::start(FakeBackend {
            settings: Some(("default".to_owned(), "a".to_owned())),
            ..FakeBackend::default()
        });
        let calls = [
            ("session/new", json!({"cwd": work_dir()})),
            (
                "session/set_mode",
                json!({"sessionId": "s1", "modeId": "plan"}),
            ),
            (
                "session/set_config_option",
                json!({"sessionId": "s1", "configId": "model", "value": "b"}),
            ),
            (
                "session/set_mode",
                json!({"sessionId": "s1", "modeId": "full-access"}),
            ),
            (
                "session/set_config_option",
                json!({"sessionId": "s1", "configId": "speed", "value": "fast"}),
            ),
            ("session/set_mode", json!({"sessionId": "s1"})),
            (
                "session/resume",
                json!({"sessionId": "s1", "cwd": work_dir()}),
            ),
        ];
        let out: Vec<Value> = calls
            .into_iter()
            .zip(1_u64..)
            .map(|((method, params), id)| {
                editor.request(id, method, params);
                editor.next()
            })
            .collect();
        editor.close();
        let created = &out[0]["result"];
        assert_eq!(created["sessionId"], "s1");
        assert_eq!(
            created["modes"],
            json!({
                "currentModeId": "default",
                "availableModes": [
                    {"id": "default", "name": "default"},
                    {"id": "plan", "name": "plan"},
                ],
            })
        );
        assert_eq!(created["configOptions"][0]["category"], "mode");
        assert_eq!(created["configOptions"][1]["type"], "select");
        assert_eq!(created["configOptions"][1]["currentValue"], "a");
        assert_eq!(
            created["configOptions"][1]["options"][1],
            json!({"value": "b", "name": "b"})
        );
        assert_eq!(out[1]["result"], json!({}));
        // Setting an option answers with every option's current value.
        let options = &out[2]["result"]["configOptions"];
        assert_eq!(options[0]["currentValue"], "plan");
        assert_eq!(options[1]["currentValue"], "b");
        // Only offered values and settings are accepted.
        for refused in &out[3..6] {
            assert_eq!(refused["error"]["code"], INVALID_PARAMS);
        }
        assert_eq!(out[6]["result"]["modes"]["currentModeId"], "plan");
    }

    #[test]
    fn prompt_blocks_become_one_request() {
        let (text, _) = prompt_text(&json!([
            {"type": "text", "text": "explain this"},
            {"type": "resource_link", "name": "lib.rs", "uri": "file:///w/lib.rs"},
            {"type": "resource", "resource": {"uri": "file:///w/a.rs", "text": "fn a() {}"}},
        ]))
        .unwrap();
        assert_eq!(
            text,
            "explain this\n\n[lib.rs](file:///w/lib.rs)\n\n\
             <context uri=\"file:///w/a.rs\">\nfn a() {}\n</context>"
        );
        assert!(
            prompt_text(&json!([{"type": "image", "data": "", "mimeType": "image/png"}])).is_err()
        );
        // PNG bytes, sent once as what they are and once as audio.
        let png = "iVBORw0KGgo=";
        let (_, media) = prompt_text(&json!([{"type": "image", "data": png}])).unwrap();
        assert_eq!(media, [b"\x89PNG\r\n\x1a\n"]);
        assert!(prompt_text(&json!([{"type": "audio", "data": png}])).is_err());
        assert!(prompt_text(&json!([{"type": "text", "text": "  "}])).is_err());
    }

    #[test]
    fn a_correction_replaces_the_answer_in_crumb_editors() {
        let mut tools = ToolCalls::default();
        let updates = tools.updates(&HarnessActivity::ResponseCorrected {
            text: "Fixed.".to_owned(),
        });
        assert_eq!(updates.len(), 2);
        assert_eq!(updates[0]["_meta"]["crumb"]["revised"], true);
        assert_eq!(updates[1]["_meta"]["crumb"]["corrected"], "Fixed.");
        assert_eq!(
            updates[1]["content"]["text"],
            "**Corrected answer:**\n\nFixed."
        );
    }

    #[test]
    fn a_command_step_carries_its_description() {
        let mut tools = ToolCalls::default();
        let started = tools.updates(&HarnessActivity::ToolStarted {
            name: "run_shell".to_owned(),
            detail: Some("cargo test".to_owned()),
            id: None,
            description: Some("Run the unit tests".to_owned()),
        });
        assert_eq!(started[0]["title"], "run_shell: cargo test");
        assert_eq!(
            started[0]["_meta"][super::DESCRIPTION_META],
            "Run the unit tests"
        );
        let plain = tools.updates(&HarnessActivity::ToolStarted {
            name: "run_shell".to_owned(),
            detail: Some("ls".to_owned()),
            id: None,
            description: None,
        });
        assert!(plain[0].get("_meta").is_none());
    }

    #[test]
    fn approval_before_start_keeps_one_call_id() {
        let mut tools = ToolCalls::default();
        let (asked, announce) = tools.permission_call("run_command", &json!({}));
        assert!(announce.is_none());
        let started = tools.updates(&HarnessActivity::ToolStarted {
            name: "run_command".to_owned(),
            detail: None,
            id: None,
            description: None,
        });
        assert_eq!(started[0]["sessionUpdate"], "tool_call_update");
        assert_eq!(started[0]["toolCallId"], asked["toolCallId"]);
        let finished = tools.updates(&HarnessActivity::ToolFinished {
            name: "run_command".to_owned(),
            success: false,
            id: None,
            detail: None,
            sources: Vec::new(),
        });
        assert_eq!(finished[0]["toolCallId"], asked["toolCallId"]);
        assert_eq!(finished[0]["status"], "failed");
        // Crumb reports output after the finish; it still reaches the call.
        let output = tools.updates(&HarnessActivity::ToolOutput {
            name: "run_shell".to_owned(),
            bytes: Some(7),
            content: Some("acp-ok\n".to_owned()),
            id: None,
        });
        assert!(output.is_empty(), "no run_shell call was made");
        tools.updates(&HarnessActivity::ToolStarted {
            name: "run_shell".to_owned(),
            detail: None,
            id: None,
            description: None,
        });
        let shell = tools.updates(&HarnessActivity::ToolFinished {
            name: "run_shell".to_owned(),
            success: true,
            id: None,
            detail: None,
            sources: Vec::new(),
        });
        let output = tools.updates(&HarnessActivity::ToolOutput {
            name: "run_shell".to_owned(),
            bytes: Some(7),
            content: Some("acp-ok\n".to_owned()),
            id: None,
        });
        assert_eq!(output[0]["toolCallId"], shell[0]["toolCallId"]);
        assert_eq!(output[0]["content"][0]["content"]["text"], "acp-ok\n");
    }

    #[test]
    fn stop_reasons_and_tool_kinds() {
        assert_eq!(turn_end(Ok(None), false), TurnEnd::Stop("end_turn"));
        assert_eq!(
            turn_end(Ok(Some("length".to_owned())), false),
            TurnEnd::Stop("max_tokens")
        );
        assert_eq!(
            turn_end(Err(anyhow!("boom")), true),
            TurnEnd::Stop("cancelled")
        );
        assert_eq!(
            turn_end(Err(anyhow!("provider failed")), false),
            TurnEnd::Error("provider failed".to_owned())
        );
        assert_eq!(tool_kind("web_fetch"), "fetch");
        assert_eq!(tool_kind("run_command"), "execute");
        assert_eq!(tool_kind("write_file"), "edit");
        assert_eq!(tool_kind("notebook_edit"), "edit");
        assert_eq!(tool_kind("read_file"), "read");
    }

    fn selected(option: &str) -> Value {
        json!({"outcome": {"outcome": "selected", "optionId": option}})
    }

    #[test]
    fn the_editor_cannot_pick_an_option_it_was_not_offered() {
        let always = selected(ALLOW_ALWAYS);
        assert_eq!(
            permission_choice(Some(&always), true),
            PermissionChoice::AllowAlways
        );
        assert_eq!(
            permission_choice(Some(&always), false),
            PermissionChoice::Reject
        );
        assert_eq!(
            permission_choice(Some(&selected("allow-everything")), true),
            PermissionChoice::Reject
        );
        assert_eq!(
            permission_options(false),
            json!([
                {"optionId": "allow-once", "name": "Allow", "kind": "allow_once"},
                {"optionId": "reject-once", "name": "Reject", "kind": "reject_once"},
            ])
        );
        assert_eq!(permission_options(true)[1]["kind"], "allow_always");
        let request = |tool: &str, risk| ApprovalRequest {
            tool: tool.to_owned(),
            risk,
            arguments_digest: String::new(),
        };
        assert!(can_always_allow(&request(
            "write_file",
            RiskClass::WriteWorkspace
        )));
        assert!(!can_always_allow(&request(
            "mcp__peer__send",
            RiskClass::PeerCommunication
        )));
        assert!(!can_always_allow(&request("reset", RiskClass::Destructive)));
    }

    #[test]
    fn an_edit_waiting_for_approval_shows_its_diff_first() {
        let workspace = tempfile::tempdir().unwrap();
        let cwd = std::fs::canonicalize(workspace.path()).unwrap();
        std::fs::write(cwd.join("lib.rs"), "fn a() {}\n").unwrap();
        let decision = Arc::new(Mutex::new(None));
        let recorded = Arc::clone(&decision);
        let arguments = json!({"path": "lib.rs", "old_text": "a()", "new_text": "b()"});
        let backend = FakeBackend {
            cwd: Some(cwd.clone()),
            ..script(
                vec![TurnSignal::Approval(
                    ApprovalPrompt::new("edit_file", arguments.clone(), move |choice| {
                        *recorded.lock().unwrap() = Some(choice);
                    })
                    .allowing_always(),
                )],
                true,
            )
        };
        let editor = Editor::start(backend);
        editor.request(1, "session/prompt", text_prompt("s1", "rename a"));
        let shown = editor.next();
        let asked = editor.next();
        editor.send(Incoming::Response {
            id: asked["id"].clone(),
            result: Some(selected(ALLOW_ALWAYS)),
        });
        for _ in 0..500 {
            if decision.lock().unwrap().is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        editor.send(Incoming::Notification {
            method: "session/cancel".to_owned(),
            params: json!({"sessionId": "s1"}),
        });
        editor.until_response(1);
        editor.close();
        let path = cwd.join("lib.rs").display().to_string();
        let diff = json!([{
            "type": "diff",
            "path": path,
            "oldText": "fn a() {}\n",
            "newText": "fn b() {}\n",
        }]);
        assert_eq!(shown["method"], "session/update");
        assert_eq!(
            shown["params"]["update"],
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call-1",
                "title": "edit_file",
                "kind": "edit",
                "status": "pending",
                "rawInput": arguments,
                "locations": [{"path": path}],
                "content": diff,
            })
        );
        assert_eq!(asked["method"], "session/request_permission");
        let call = &asked["params"]["toolCall"];
        assert_eq!(call["toolCallId"], "call-1");
        assert_eq!(call["content"], diff);
        assert_eq!(
            asked["params"]["options"],
            json!([
                {"optionId": "allow-once", "name": "Allow", "kind": "allow_once"},
                {"optionId": "allow-always", "name": "Always allow", "kind": "allow_always"},
                {"optionId": "reject-once", "name": "Reject", "kind": "reject_once"},
            ])
        );
        assert_eq!(
            *decision.lock().unwrap(),
            Some(PermissionChoice::AllowAlways)
        );
    }

    #[test]
    fn task_list_changes_become_full_plans() {
        let tasks = vec![
            crumb_agent::Task {
                content: "Read the failing test".to_owned(),
                status: crumb_agent::TaskStatus::Completed,
                note: None,
            },
            crumb_agent::Task {
                content: "Fix the parser".to_owned(),
                status: crumb_agent::TaskStatus::InProgress,
                note: None,
            },
            crumb_agent::Task {
                content: "Run the suite".to_owned(),
                status: crumb_agent::TaskStatus::Pending,
                note: None,
            },
            crumb_agent::Task {
                content: "Deploy".to_owned(),
                status: crumb_agent::TaskStatus::Blocked,
                note: Some("needs credentials".to_owned()),
            },
        ];
        // A user hook's note after the list is not a task.
        let output = format!(
            "{}\n\nUser hook: checked",
            crumb_agent::render_tasks(&tasks)
        );
        let mut tools = ToolCalls::default();
        tools.updates(&HarnessActivity::ToolStarted {
            name: crumb_agent::UPDATE_TASKS.to_owned(),
            detail: None,
            id: None,
            description: None,
        });
        tools.updates(&HarnessActivity::ToolFinished {
            name: crumb_agent::UPDATE_TASKS.to_owned(),
            success: true,
            id: None,
            detail: None,
            sources: Vec::new(),
        });
        let updates = tools.updates(&HarnessActivity::ToolOutput {
            name: crumb_agent::UPDATE_TASKS.to_owned(),
            bytes: None,
            content: Some(output),
            id: None,
        });
        assert_eq!(updates[0]["sessionUpdate"], "tool_call_update");
        let entry = |content: &str, status: &str| json!({"content": content, "priority": "medium", "status": status});
        assert_eq!(
            updates[1],
            json!({"sessionUpdate": "plan", "entries": [
                entry("Read the failing test", "completed"),
                entry("Fix the parser", "in_progress"),
                entry("Run the suite", "pending"),
                entry("Blocked: Deploy (needs credentials)", "pending"),
            ]})
        );
        // An emptied list clears the editor's plan.
        assert_eq!(
            plan_update(crumb_agent::UPDATE_TASKS, &crumb_agent::render_tasks(&[])),
            Some(json!({"sessionUpdate": "plan", "entries": []}))
        );
        // Errors, other tools and truncated lists give no plan.
        assert!(plan_update(crumb_agent::UPDATE_TASKS, "keep the list to 40 tasks").is_none());
        assert!(plan_update("read_file", "Tasks 0/0 done").is_none());
        assert!(plan_update(crumb_agent::UPDATE_TASKS, "Tasks 0/2 done\n[ ] one").is_none());
    }

    #[test]
    fn custom_commands_are_offered_and_expanded() {
        let workspace = tempfile::tempdir().unwrap();
        let cwd = std::fs::canonicalize(workspace.path()).unwrap();
        let commands = cwd.join(".crumb/commands");
        std::fs::create_dir_all(commands.join("git")).unwrap();
        std::fs::write(
            commands.join("acp-explain.md"),
            "---\ndescription: Explain a file\nargument-hint: <path>\n---\nExplain $1 simply.\n",
        )
        .unwrap();
        std::fs::write(
            commands.join("git/acp-commit.md"),
            "Write a commit message.",
        )
        .unwrap();
        std::fs::write(commands.join("acp-empty.md"), "").unwrap();
        let backend = FakeBackend {
            cwd: Some(cwd.clone()),
            ..FakeBackend::default()
        };
        let prompts = Arc::clone(&backend.prompts);
        let editor = Editor::start(backend);
        let cwd_text = cwd.display().to_string();
        editor.request(0, "session/new", json!({"cwd": cwd_text, "mcpServers": []}));
        assert_eq!(editor.next()["result"]["sessionId"], "s1");
        let offered = editor.next();
        editor.request(
            1,
            "session/resume",
            json!({"sessionId": "s7", "cwd": cwd_text}),
        );
        assert_eq!(editor.next()["result"], json!({}));
        let resumed = editor.next();
        editor.request(
            2,
            "session/prompt",
            text_prompt("s1", "/acp-explain src/lib.rs"),
        );
        editor.until_response(2);
        editor.request(3, "session/prompt", text_prompt("s1", "/vim"));
        editor.until_response(3);
        editor.close();
        assert_eq!(offered["method"], "session/update");
        assert_eq!(offered["params"]["sessionId"], "s1");
        assert_eq!(resumed["params"]["sessionId"], "s7");
        let update = &offered["params"]["update"];
        assert_eq!(update["sessionUpdate"], "available_commands_update");
        assert_eq!(resumed["params"]["update"], *update);
        let listed = update["availableCommands"].as_array().unwrap();
        let find = |name: &str| listed.iter().find(|command| command["name"] == name);
        assert_eq!(
            find("acp-explain"),
            Some(&json!({
                "name": "acp-explain",
                "description": "Explain a file",
                "input": {"hint": "<path>"},
            }))
        );
        assert_eq!(
            find("git:acp-commit"),
            Some(&json!({"name": "git:acp-commit", "description": "Custom prompt"}))
        );
        // An empty command cannot run; terminal commands such as /vim are
        // not offered.
        assert!(find("acp-empty").is_none());
        assert!(find("vim").is_none());
        assert_eq!(
            *prompts.lock().unwrap(),
            ["Explain src/lib.rs simply.", "/vim"]
        );
    }

    #[test]
    fn a_finished_edit_shows_its_diff_and_absolute_location() {
        let workspace = tempfile::tempdir().unwrap();
        let cwd = std::fs::canonicalize(workspace.path()).unwrap();
        std::fs::write(cwd.join("notes.txt"), "new\n").unwrap();
        let checkpoint = crumb_tools::CheckpointStore::new(&cwd, 1024)
            .unwrap()
            .record_edit(Path::new("notes.txt"), Some(b"old\n"), b"new\n")
            .unwrap();
        let output = format!(
            "wrote 4 bytes to notes.txt (+1 -1)\ncheckpoint: {}",
            checkpoint.id
        );
        let mut tools = ToolCalls::new(Some(cwd.clone()));
        let started = tools.updates(&HarnessActivity::ToolStarted {
            name: "write_file".to_owned(),
            detail: Some("notes.txt".to_owned()),
            id: None,
            description: None,
        });
        assert_eq!(started[0]["sessionUpdate"], "tool_call");
        assert_eq!(started[0]["kind"], "edit");
        tools.updates(&HarnessActivity::ToolFinished {
            name: "write_file".to_owned(),
            success: true,
            id: None,
            detail: None,
            sources: Vec::new(),
        });
        let shown = tools.updates(&HarnessActivity::ToolOutput {
            name: "write_file".to_owned(),
            bytes: None,
            content: Some(output.clone()),
            id: None,
        });
        let path = cwd.join("notes.txt").display().to_string();
        assert_eq!(
            shown,
            [json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call-1",
                "locations": [{"path": path}],
                "content": [
                    {"type": "diff", "path": path, "oldText": "old\n", "newText": "new\n"},
                    {"type": "content", "content": {"type": "text", "text": output}},
                ],
            })]
        );
        let changed = tools.updates(&HarnessActivity::FileChanged {
            path: "notes.txt".to_owned(),
            additions: 1,
            deletions: 1,
        });
        assert_eq!(changed[0]["toolCallId"], "call-1");
        assert_eq!(changed[0]["locations"], json!([{"path": path}]));
    }

    #[test]
    fn editors_fork_a_conversation_and_ask_for_files_back() {
        let (_dir, workspace) = crate::fork::tests::source();
        let editor = Editor::start(FakeBackend {
            cwd: Some(workspace.clone()),
            ..FakeBackend::default()
        });
        editor.request(0, "initialize", json!({"protocolVersion": 1}));
        let meta = editor.next()["result"]["agentCapabilities"]["_meta"].clone();
        assert_eq!(meta["com.elixpo.crumb/fork"], true);
        assert_eq!(meta["com.elixpo.crumb/rewind-code"], true);
        editor.request(
            1,
            "_crumb/conversation/fork",
            json!({"sessionId": "src", "messages": ["three"]}),
        );
        let forked = editor.next()["result"]["sessionId"].clone();
        let forked = forked.as_str().expect("new session id").to_owned();
        let root = crate::agent_runtime::session_root(&workspace);
        assert_eq!(
            crate::fork::tests::users(&root.join(&forked)),
            ["one", "two"]
        );
        assert_eq!(
            crate::fork::tests::users(&root.join("src")),
            ["one", "two", "three"]
        );
        editor.request(2, "_crumb/conversation/fork", json!({"sessionId": "src"}));
        let whole = editor.next()["result"]["sessionId"].clone();
        assert_eq!(
            crate::fork::tests::users(&root.join(whole.as_str().expect("id"))).len(),
            3
        );
        editor.request(
            3,
            "_crumb/conversation/rewind",
            json!({"sessionId": "src", "messages": ["three"], "restoreFiles": "yes"}),
        );
        let refused = editor.next();
        editor.close();
        assert_eq!(refused["error"]["code"], INVALID_PARAMS);
    }

    #[test]
    fn editors_list_preview_and_rewind_checkpoints() {
        let fixture = crate::rewind::api::tests::fixture();
        let read = || std::fs::read_to_string(fixture.workspace.join("a.txt")).unwrap();
        let editor = Editor::start(FakeBackend {
            cwd: Some(fixture.workspace.clone()),
            ..FakeBackend::default()
        });
        editor.request(0, "initialize", json!({"protocolVersion": 1}));
        let result = editor.next()["result"].clone();
        assert_eq!(
            result["agentCapabilities"]["_meta"]["com.elixpo.crumb/rewind"],
            true
        );
        editor.request(1, "_crumb/checkpoints", json!({"sessionId": "s1"}));
        let listed = editor.next()["result"].clone();
        assert_eq!(listed["checkpoints"][0]["id"], "t-00000001");
        assert_eq!(listed["checkpoints"][1]["files"][1]["path"], "new.txt");

        // The user edits a file Crumb changed: the preview shows it and a
        // plain rewind is refused without touching anything.
        std::fs::write(fixture.workspace.join("a.txt"), "mine\n").unwrap();
        let target = json!({"sessionId": "s1", "checkpointId": "t-00000001"});
        editor.request(2, "_crumb/rewind/preview", target.clone());
        let preview = editor.next()["result"].clone();
        assert_eq!(preview["conflicts"], true);
        assert_eq!(preview["files"][0]["action"], "conflict");
        assert_eq!(preview["files"][0]["current"], "mine\n");
        editor.request(3, "_crumb/rewind", target);
        assert_eq!(editor.next()["error"]["code"], rewind::CONFLICT);
        assert_eq!(read(), "mine\n");
        assert!(fixture.workspace.join("new.txt").exists());

        editor.request(
            4,
            "_crumb/rewind",
            json!({"sessionId": "s1", "checkpointId": "t-00000001", "force": "yes"}),
        );
        assert_eq!(editor.next()["error"]["code"], INVALID_PARAMS);
        editor.request(5, "_crumb/rewind", json!({"sessionId": "s1"}));
        assert_eq!(editor.next()["error"]["code"], INVALID_PARAMS);
        editor.request(
            6,
            "_crumb/rewind",
            json!({"sessionId": "s1", "checkpointId": "t-00000001", "force": true}),
        );
        let done = editor.next()["result"].clone();
        editor.close();
        assert_eq!(done["overwritten"], json!(["a.txt"]));
        assert_eq!(done["removed"], json!(["new.txt"]));
        assert_eq!(read(), "original\n");
        assert!(!fixture.workspace.join("new.txt").exists());
    }

    #[test]
    fn rewind_needs_a_session_open_on_the_connection() {
        let editor = Editor::start(FakeBackend::default());
        editor.request(0, "_crumb/checkpoints", json!({"sessionId": "s1"}));
        let reply = editor.next();
        editor.close();
        assert_eq!(reply["error"]["code"], INVALID_PARAMS);
    }

    /// A backend whose sessions `s1` run one helper, and whose board also
    /// shows an item of another connection's session `s9`.
    fn running_backend() -> (FakeBackend, Arc<crate::running::tests::FakeSource>) {
        use crate::running::RunningStatus;
        use crate::running::tests::{fake, item};
        let source = fake(vec![
            item("agent:mine", RunningStatus::Running, Some("s1")),
            item(
                "agent:theirs",
                RunningStatus::WaitingForApproval,
                Some("s9"),
            ),
        ]);
        let mut board = crate::running::RunningBoard::default();
        board.register(Arc::clone(&source) as Arc<dyn crate::running::RunningSource>);
        let backend = FakeBackend {
            board,
            session_ids: vec!["s1".to_owned()],
            ..FakeBackend::default()
        };
        (backend, source)
    }

    #[test]
    fn initialize_advertises_the_running_extension() {
        let result = initialize_result(&json!({"protocolVersion": 1}));
        let running = &result["agentCapabilities"]["_meta"]["com.elixpo.crumb/running"];
        assert_eq!(running["version"], 1);
        assert_eq!(
            running["methods"],
            json!([
                "_crumb/running",
                "_crumb/stop",
                "_crumb/running_output",
                "_crumb/background"
            ])
        );
        assert_eq!(running["notifications"], json!(["_crumb/running_changed"]));
    }

    #[test]
    fn the_running_view_lists_items_and_stops_only_this_connections_own() {
        let (backend, source) = running_backend();
        let editor = Editor::start(backend);
        editor.request(1, "_crumb/running", json!({}));
        let result = editor.next()["result"].clone();
        assert_eq!(result["active"], 2);
        assert_eq!(result["items"][0]["id"], "agent:theirs", "approvals first");
        assert_eq!(result["items"][0]["status"], "waiting_for_approval");
        assert_eq!(result["items"][1]["sessionId"], "s1");

        editor.request(2, "_crumb/stop", json!({"id": "agent:theirs"}));
        let refused = editor.next();
        assert_eq!(refused["error"]["code"], INVALID_PARAMS);
        assert!(
            refused["error"]["message"]
                .as_str()
                .unwrap()
                .contains("not started by this connection"),
            "{refused}"
        );
        editor.request(3, "_crumb/stop", json!({}));
        assert_eq!(editor.next()["error"]["code"], INVALID_PARAMS);

        editor.request(5, "_crumb/running_output", json!({"id": "agent:theirs"}));
        assert_eq!(editor.next()["result"]["text"], "output of agent:theirs");
        editor.request(6, "_crumb/running_output", json!({"id": "agent:gone"}));
        assert_eq!(editor.next()["error"]["code"], INVALID_PARAMS);

        editor.request(4, "_crumb/stop", json!({"id": "agent:mine"}));
        assert_eq!(editor.next()["result"], json!({}));
        assert_eq!(*source.stopped.lock().unwrap(), ["agent:mine"]);

        // The stop changed the snapshot, so a change notification follows.
        let changed = editor.next();
        assert_eq!(changed["method"], "_crumb/running_changed");
        let mine = changed["params"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == "agent:mine")
            .unwrap()
            .clone();
        assert_eq!(mine["status"], "cancelled");
        assert_eq!(changed["params"]["active"], 1);
        editor.close();
    }

    #[test]
    fn only_this_connections_foreground_commands_move_to_the_background() {
        use crate::running::tests::{fake, shell_item};
        let source = fake(vec![
            shell_item("shell:s1:1", "s1"),
            shell_item("shell:s9:1", "s9"),
        ]);
        let mut board = crate::running::RunningBoard::default();
        board.register(Arc::clone(&source) as Arc<dyn crate::running::RunningSource>);
        let backend = FakeBackend {
            board,
            session_ids: vec!["s1".to_owned()],
            ..FakeBackend::default()
        };
        let editor = Editor::start(backend);
        editor.request(1, "_crumb/background", json!({"id": "shell:s9:1"}));
        assert_eq!(editor.next()["error"]["code"], INVALID_PARAMS);
        editor.request(2, "_crumb/background", json!({}));
        assert_eq!(editor.next()["error"]["code"], INVALID_PARAMS);
        editor.request(3, "_crumb/background", json!({"id": "shell:s1:1"}));
        assert_eq!(editor.next()["result"], json!({}));
        assert_eq!(*source.backgrounded.lock().unwrap(), ["shell:s1:1"]);
        editor.close();
    }

    #[test]
    fn changes_are_announced_only_after_the_client_asks() {
        let (backend, source) = running_backend();
        let editor = Editor::start(backend);
        source.items.lock().unwrap()[0].activity = "Editing".to_owned();
        // Unsubscribed: the next message is the answer to this request.
        editor.request(1, "session/list", json!({}));
        assert_eq!(editor.next()["id"], 1);
        std::thread::sleep(running::INTERVAL + Duration::from_millis(100));
        editor.request(2, "_crumb/running", json!({}));
        assert_eq!(editor.next()["id"], 2);
        source.items.lock().unwrap()[0].activity = "Testing".to_owned();
        let changed = editor.next();
        assert_eq!(changed["method"], "_crumb/running_changed");
        editor.close();
    }

    #[test]
    fn discord_drafts_are_advertised_only_with_a_draft_store() {
        let editor = Editor::start(FakeBackend::default());
        editor.request(0, "initialize", json!({"protocolVersion": 1}));
        let result = editor.next()["result"].clone();
        editor.request(1, "_crumb/discord/drafts", json!({}));
        let error = editor.next()["error"]["code"].clone();
        editor.close();
        assert_eq!(
            result["agentCapabilities"]["_meta"][discord::CAPABILITY],
            false
        );
        assert_eq!(error, METHOD_NOT_FOUND);

        let editor = Editor::start(FakeBackend {
            drafts: Some(FakeDrafts::default()),
            ..FakeBackend::default()
        });
        editor.request(0, "initialize", json!({"protocolVersion": 1}));
        let result = editor.next()["result"].clone();
        editor.close();
        assert_eq!(
            result["agentCapabilities"]["_meta"][discord::CAPABILITY],
            true
        );
    }

    #[test]
    fn discord_drafts_are_listed_approved_edited_and_rejected() {
        let store = FakeDrafts::with(vec![
            draft(
                "d1",
                "Sure, see the docs.",
                Some("https://discord.com/channels/1/2/3"),
            ),
            draft("d2", "\nFirst line\nsecond line", None),
            draft("d3", "no thanks", None),
        ]);
        let decisions = Arc::clone(&store.decisions);
        let editor = Editor::start(FakeBackend {
            drafts: Some(store),
            ..FakeBackend::default()
        });
        editor.request(0, "_crumb/discord/drafts", json!({}));
        let listed = editor.next()["result"]["drafts"].clone();
        editor.request(1, "_crumb/discord/approve", json!({"id": "d1"}));
        let approved = editor.next();
        editor.request(2, "_crumb/discord/edit", json!({"id": "d2", "text": "  "}));
        let blank = editor.next();
        editor.request(
            3,
            "_crumb/discord/edit",
            json!({"id": "d2", "text": "Better"}),
        );
        let edited = editor.next();
        editor.request(4, "_crumb/discord/reject", json!({"id": "d3"}));
        let rejected = editor.next();
        editor.request(5, "_crumb/discord/approve", json!({"id": "d1"}));
        let again = editor.next();
        editor.request(6, "_crumb/discord/unknown", json!({}));
        let unknown = editor.next();
        editor.close();
        assert_eq!(
            listed[0],
            json!({
                "id": "d1", "server": "Crumb", "channel": "general", "author": "ana",
                "preview": "Sure, see the docs.", "text": "Sure, see the docs.",
                "expiresAt": 1_766_400_000_000_u64,
                "link": "https://discord.com/channels/1/2/3",
            })
        );
        assert_eq!(listed[1]["preview"], "First line");
        assert!(listed[1].get("link").is_none());
        assert_eq!(approved["result"], json!({}));
        assert_eq!(blank["error"]["code"], INVALID_PARAMS);
        assert_eq!(edited["result"], json!({}));
        assert_eq!(rejected["result"], json!({}));
        // A draft that is already posted cannot be posted twice.
        assert_eq!(again["error"]["code"], INTERNAL_ERROR);
        assert_eq!(unknown["error"]["code"], METHOD_NOT_FOUND);
        assert_eq!(
            *decisions.lock().unwrap(),
            ["approve d1", "edit d2: Better", "reject d3"]
        );
    }

    #[test]
    fn drafts_changed_is_sent_once_the_capability_was_advertised() {
        let store = FakeDrafts::with(vec![draft("d1", "hi", None)]);
        store.changed.store(true, Ordering::SeqCst);
        let editor = Editor::start(FakeBackend {
            drafts: Some(store),
            ..FakeBackend::default()
        });
        // Before `initialize` the change waits.
        std::thread::sleep(IDLE_POLL * 2);
        editor.request(0, "initialize", json!({"protocolVersion": 1}));
        assert_eq!(editor.next()["id"], 0);
        assert_eq!(
            editor.next(),
            json!({"jsonrpc": "2.0", "method": discord::CHANGED, "params": {}})
        );
        // One change, one notification.
        assert!(editor.from_server.recv_timeout(IDLE_POLL * 3).is_err());
        editor.close();
    }

    #[test]
    fn a_report_to_an_idle_session_starts_a_turn_the_editor_opted_into() {
        let mut backend = script(
            vec![TurnSignal::Activity(HarnessActivity::ResponseDelta {
                text: "merged the findings".to_owned(),
            })],
            false,
        );
        backend.notices = vec![(
            agents::AGENT_REPORT,
            json!({"sessionId": "s1", "report": {"id": "d1", "report": "full text"}}),
        )];
        backend.wake = Some(("s1".to_owned(), "Report from sub-agent".to_owned()));
        let prompts = Arc::clone(&backend.prompts);
        let editor = Editor::start(backend);
        editor.request(
            0,
            "initialize",
            json!({"protocolVersion": 1, "clientCapabilities": {"_meta": {"com.elixpo.crumb/delegation": true}}}),
        );
        // Notices may come before the reply; the turn only after it.
        let mut methods = Vec::new();
        loop {
            let message = editor.next();
            if message["id"] == 0 {
                assert_eq!(
                    message["result"]["agentCapabilities"]["_meta"]["com.elixpo.crumb/delegation"],
                    true
                );
                methods.push("initialized".to_owned());
                continue;
            }
            let method = message["method"].as_str().unwrap_or_default().to_owned();
            if method == agents::AGENT_REPORT {
                assert_eq!(message["params"]["report"]["report"], "full text");
            }
            let finished = method == agents::TURN_FINISHED;
            if finished {
                assert_eq!(message["params"]["stopReason"], "end_turn");
            }
            methods.push(method);
            if finished {
                break;
            }
        }
        editor.close();
        let at = |name: &str| methods.iter().position(|method| method == name);
        assert!(at(agents::AGENT_REPORT).is_some(), "{methods:?}");
        assert!(at("initialized") < at(agents::TURN_STARTED), "{methods:?}");
        assert!(
            at(agents::TURN_STARTED) < at("session/update"),
            "{methods:?}"
        );
        assert_eq!(*prompts.lock().unwrap(), ["Report from sub-agent"]);
    }

    #[test]
    fn a_finished_delegate_call_lists_its_agents_in_meta() {
        let mut backend = script(
            vec![
                TurnSignal::Activity(HarnessActivity::ToolStarted {
                    name: "delegate".to_owned(),
                    detail: None,
                    id: None,
                    description: None,
                }),
                TurnSignal::Activity(HarnessActivity::ToolFinished {
                    name: "delegate".to_owned(),
                    success: true,
                    id: None,
                    detail: None,
                    sources: Vec::new(),
                }),
            ],
            false,
        );
        backend.agents = vec![json!({"id": "d1", "title": "Audit", "brief": "Read the parser"})];
        let editor = Editor::start(backend);
        editor.request(
            0,
            "session/new",
            json!({"cwd": work_dir(), "mcpServers": []}),
        );
        assert_eq!(editor.next()["result"]["sessionId"], "s1");
        editor.request(1, "session/prompt", text_prompt("s1", "audit the parser"));
        let out = editor.until_response(1);
        editor.close();
        let finished = out
            .iter()
            .find(|message| message["params"]["update"]["status"] == "completed")
            .expect("the call finishes");
        assert_eq!(
            finished["params"]["update"]["_meta"]["com.elixpo.crumb/agents"][0]["title"],
            "Audit"
        );
    }

    #[test]
    fn usage_updates_carry_the_prompt_cache_in_meta() {
        assert_eq!(
            usage_update(1_200, 200_000, None),
            json!({"sessionUpdate": "usage_update", "used": 1_200, "size": 200_000})
        );
        let cache = json!({
            "expiresAt": "2027-01-01T00:05:00Z",
            "ttlSeconds": 300,
            "estimated": true,
            "cachedTokens": 900,
        });
        let update = usage_update(1_200, 200_000, Some(cache.clone()));
        assert_eq!(update["_meta"]["com.elixpo.crumb/cache"], cache);
        assert_eq!(update["used"], 1_200);
    }

    #[test]
    fn compaction_reports_tokens_and_summary_when_known() {
        let full = compacted_json(
            "Compacted",
            344_000,
            12_000,
            Some("Set up the project.".to_owned()),
        );
        assert_eq!(full["tokensBefore"], 344_000);
        assert_eq!(full["tokensAfter"], 12_000);
        assert_eq!(full["summary"], "Set up the project.");
        let bare = compacted_json("Compacted", 0, 0, Some("  ".to_owned()));
        assert_eq!(bare, json!({"message": "Compacted"}));
    }
}
