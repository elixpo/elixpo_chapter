//! Background sub-agents the main agent hands work to.
//!
//! `delegate` starts a sub-agent and returns at once; `message_agent` queues
//! a message the sub-agent reads at its next step boundary; `stop_agent`
//! stops it; `continue_agent` picks up one that failed, was stopped or lost
//! its process, from the record it keeps on disk (see [`record`]). A finished sub-agent's report goes to the main agent: into the
//! running turn's inbox when a turn runs, otherwise into
//! [`DelegationBoard::take_reports`] and the board's wake call, so the caller
//! can start a follow-up turn without the user prompting again.
//!
//! Sub-agents get the main agent's tools minus the parent-only ones (so they
//! cannot delegate further), and the main agent's approvals: the running
//! turn's broker while one runs, otherwise the non-interactive policy, which
//! denies whatever would need a person. They never get wider permissions.
//! Write sub-agents run one at a time (one-writer rule); read-only ones run
//! in parallel up to the limit.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use crumb_agent::{
    AgentMode, AgentSession, ApprovalBroker, ApprovalDecision, ApprovalRequest, CancellationToken,
    RiskClass, SessionId, SessionJournal, ToolDescriptor, ToolHandler, ToolHost, ToolOutput,
    ToolTransport, TurnInbox, tool_activity_label,
};
use crumb_llm::{LlmProvider, TokenUsage};
use serde_json::{Value, json};

use crate::parallel::PARENT_ONLY_TOOLS;
use crate::{
    Conversation, ConversationSnapshot, EventSink, HarnessEvent, HarnessLimits, HarnessTurn,
    NativeHarness, SubAgentReport, TeamRegistry, ToolHooks, UsageRecorder,
};

mod intake;
pub mod record;
#[cfg(test)]
mod tests;

pub use intake::{Intake, mentioned_paths, triage};
pub use record::{
    DelegateRecord, Redactor, continuable_records, continuation_message, find_record, list_records,
    load_record, save_record,
};

pub const DELEGATE: &str = "delegate";
pub const MESSAGE_AGENT: &str = "message_agent";
pub const STOP_AGENT: &str = "stop_agent";
pub const CONTINUE_AGENT: &str = "continue_agent";
/// Starts every report the main agent receives.
pub const REPORT_PREFIX: &str = "Report from sub-agent";
/// Starts every message the main agent sends a running sub-agent.
pub const PARENT_MESSAGE_PREFIX: &str = "Message from the main agent";

const MIN_BRIEF_BYTES: usize = 120;
const MIN_BRIEF_WORDS: usize = 20;
const MAX_BRIEF_BYTES: usize = 16 * 1024;
const MAX_TITLE_CHARS: usize = 60;
const MAX_FILES: usize = 32;
const MAX_REPORT_BYTES: usize = 32 * 1024;
const PARENT_INBOX_MESSAGES: usize = 16;
const PARENT_INBOX_BYTES: usize = 256 * 1024;
const AGENT_INBOX_MESSAGES: usize = 8;
const AGENT_INBOX_BYTES: usize = 16 * 1024;
/// Share of its token budget after which a sub-agent is told to report.
const BUDGET_WARN_PERCENT: u64 = 80;
const BUDGET_WARNING: &str = "Message from Crumb: your token budget is nearly spent. Stop exploring and write your report now: what you did, what you found, and what is left.";
const SLOT_POLL: Duration = Duration::from_millis(50);
const LOGO: &str = "◇";

/// Ceilings for one session's sub-agents.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DelegationLimits {
    /// Sub-agents working at once; the rest wait in the queue.
    pub max_running: usize,
    /// Sub-agents that may wait for a free slot.
    pub max_queued: usize,
    /// Tokens one sub-agent may spend.
    pub agent_tokens: u64,
    /// Tokens all of the session's sub-agents may spend together.
    pub total_tokens: u64,
}

impl Default for DelegationLimits {
    fn default() -> Self {
        Self {
            max_running: 3,
            max_queued: 8,
            agent_tokens: 400_000,
            total_tokens: 2_000_000,
        }
    }
}

/// Where a sub-agent stands.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DelegateState {
    Queued,
    Working,
    Done,
    Failed,
    Stopped,
}

impl DelegateState {
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Working => "working",
            Self::Done => "done",
            Self::Failed => "failed",
            Self::Stopped => "stopped",
        }
    }

    #[must_use]
    pub const fn is_active(self) -> bool {
        matches!(self, Self::Queued | Self::Working)
    }
}

/// One sub-agent as the user and the main agent see it.
#[derive(Clone, Debug)]
pub struct DelegateStatus {
    /// `d1`, `d2`, … unique within the board.
    pub id: String,
    pub title: String,
    /// The complete brief the main agent sent.
    pub brief: String,
    /// Files or folders it claimed.
    pub files: Vec<String>,
    pub write: bool,
    pub state: DelegateState,
    /// The latest thing it did, such as `Searching · search_code`.
    pub activity: String,
    pub tokens: u64,
    pub model: String,
    /// Files it changed so far.
    pub changed_files: Vec<String>,
    /// Its final report, once it has one.
    pub report: Option<String>,
    /// Its session folder name, where its record and journal are kept.
    pub session: String,
    started: Instant,
    finished: Option<Instant>,
}

impl DelegateStatus {
    #[must_use]
    pub fn elapsed(&self) -> Duration {
        self.finished
            .unwrap_or_else(Instant::now)
            .saturating_duration_since(self.started)
    }

    /// The ACP shape: `{id, title, brief, status, activity, tokens, model,
    /// elapsedMs, write, files}`.
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "title": self.title,
            "brief": self.brief,
            "status": self.state.label(),
            "activity": self.activity,
            "tokens": self.tokens,
            "model": self.model,
            "elapsedMs": millis(self.elapsed()),
            "write": self.write,
            "files": self.files,
            "session": self.session,
            "continuable": matches!(self.state, DelegateState::Failed | DelegateState::Stopped),
        })
    }

    /// Whether it claimed or changed any of `paths`.
    #[must_use]
    pub fn touches(&self, paths: &[String]) -> bool {
        paths.iter().any(|path| {
            self.files
                .iter()
                .chain(&self.changed_files)
                .any(|claim| paths_overlap(claim, path))
        })
    }
}

/// A finished sub-agent's report.
#[derive(Clone, Debug)]
pub struct AgentReport {
    pub id: String,
    pub title: String,
    pub state: DelegateState,
    /// The full report text.
    pub text: String,
    pub tokens: u64,
    pub elapsed: Duration,
    pub model: String,
    pub changed_files: Vec<String>,
}

impl AgentReport {
    /// The report's first non-empty line, for one-line notices.
    #[must_use]
    pub fn first_line(&self) -> &str {
        self.text
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .unwrap_or("(no report text)")
    }

    /// The text the main agent receives.
    #[must_use]
    pub fn message(&self) -> String {
        let changed = if self.changed_files.is_empty() {
            String::new()
        } else {
            format!("\nChanged files: {}", self.changed_files.join(", "))
        };
        format!(
            "{REPORT_PREFIX} \"{}\" ({}, {}, {} tokens, {}s):\n{}{changed}",
            self.title,
            self.id,
            self.state.label(),
            self.tokens,
            self.elapsed.as_secs(),
            self.text.trim_end()
        )
    }

    /// The ACP shape: `{id, title, status, report, firstLine, tokens, model,
    /// elapsedMs, changedFiles}`.
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "title": self.title,
            "status": self.state.label(),
            "report": self.text,
            "firstLine": self.first_line(),
            "tokens": self.tokens,
            "model": self.model,
            "elapsedMs": millis(self.elapsed),
            "changedFiles": self.changed_files,
        })
    }
}

/// Something the user should see about the sub-agents.
#[derive(Clone, Debug)]
pub enum DelegationNotice {
    Started(DelegateStatus),
    Finished(AgentReport),
}

/// What the main agent asks a sub-agent to do.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DelegateRequest {
    pub title: String,
    pub brief: String,
    pub files: Vec<String>,
    pub write: bool,
    /// Tokens it may spend, capped by the per-agent limit.
    pub budget: Option<u64>,
}

impl DelegateRequest {
    /// Reads `delegate`'s arguments.
    ///
    /// # Errors
    ///
    /// Returns an error naming what is missing or malformed.
    pub fn parse(arguments: &Value) -> Result<Self> {
        let text = |key: &str| {
            arguments
                .get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or_default()
                .to_owned()
        };
        let files = match arguments.get("files") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(files)) => files
                .iter()
                .map(|file| {
                    file.as_str()
                        .map(|file| file.trim().to_owned())
                        .context("files must be strings")
                })
                .collect::<Result<Vec<_>>>()?,
            Some(_) => bail!("files must be an array of paths"),
        };
        let write = match arguments.get("access").and_then(Value::as_str) {
            None | Some("read") => false,
            Some("write") => true,
            Some(_) => bail!("access must be read or write"),
        };
        let request = Self {
            title: text("title"),
            brief: text("brief"),
            files,
            write,
            budget: arguments.get("budget_tokens").and_then(Value::as_u64),
        };
        request.validate()?;
        Ok(request)
    }

    /// A brief for a request the user sent while the main agent was busy.
    #[must_use]
    pub fn for_user_request(title: String, request: &str) -> Self {
        Self {
            title,
            brief: format!(
                "The user sent this request while the main agent was busy, and Crumb handed it to you. Complete it end to end with your tools; keep to what it asks and do not touch unrelated files.\n\nRequest:\n{}\n\nReport back: what you did, the files you changed, how you verified it, and anything left for the user.",
                request.trim()
            ),
            files: mentioned_paths(request),
            write: true,
            budget: None,
        }
    }

    fn validate(&self) -> Result<()> {
        let title_chars = self.title.chars().count();
        if title_chars == 0 || title_chars > MAX_TITLE_CHARS {
            bail!("title must be 1 to {MAX_TITLE_CHARS} characters, such as `Audit parser errors`");
        }
        if self.title.chars().any(char::is_control) {
            bail!("title must be one line");
        }
        if self.brief.len() > MAX_BRIEF_BYTES {
            bail!("brief exceeds {MAX_BRIEF_BYTES} bytes; point at files instead of pasting them");
        }
        if self.brief.len() < MIN_BRIEF_BYTES
            || self.brief.split_whitespace().count() < MIN_BRIEF_WORDS
        {
            bail!(
                "brief is too short: the sub-agent sees nothing but the brief, so write a self-contained one of at least {MIN_BRIEF_WORDS} words: the goal, the files or scope, constraints, and what to report back. Do small jobs yourself instead."
            );
        }
        if self.files.len() > MAX_FILES
            || self
                .files
                .iter()
                .any(|file| file.is_empty() || file.chars().any(char::is_control))
        {
            bail!("files must be at most {MAX_FILES} non-empty paths");
        }
        Ok(())
    }
}

/// Settings every sub-agent of a session inherits from the main agent.
#[derive(Clone)]
pub struct DelegationConfig {
    /// A provider of its own, so sub-agents outlive the turn that started them.
    pub provider: Arc<dyn LlmProvider>,
    /// The main agent's policy without the interactive prompt, used while
    /// no main turn runs.
    pub idle_approvals: Arc<dyn ApprovalBroker>,
    pub workspace: PathBuf,
    pub journal_root: PathBuf,
    pub model: String,
    pub max_output_tokens: Option<u32>,
    pub harness_limits: HarnessLimits,
    pub project_instructions: Vec<String>,
    pub trusted_context: Vec<String>,
    /// Live status for the agent map and running view.
    pub registry: Option<TeamRegistry>,
    pub hooks: Option<Arc<dyn ToolHooks>>,
    pub record_usage: Option<UsageRecorder>,
    /// The main session, saved with each sub-agent's record.
    pub parent_session: String,
    /// Removes secrets from a sub-agent's record before it is saved.
    pub redact: Option<Redactor>,
}

struct Runner {
    config: DelegationConfig,
    read_tools: ToolHost,
    write_tools: ToolHost,
}

/// Called when a sub-agent starts or finishes; `true` when a report waits
/// for the main agent.
pub type DelegationWaker = Arc<dyn Fn(bool) + Send + Sync>;

struct Entry {
    status: DelegateStatus,
    inbox: TurnInbox,
    cancel: CancellationToken,
    helper: Option<u64>,
    /// Why it was stopped, when it was.
    stop_reason: Option<&'static str>,
    budget: u64,
}

#[derive(Default)]
struct State {
    next: u64,
    limits: DelegationLimits,
    auto_assign: bool,
    entries: Vec<Entry>,
    pending: Vec<AgentReport>,
    /// Reports pushed into the running turn's inbox, not yet known read.
    in_flight: Vec<AgentReport>,
    notices: VecDeque<DelegationNotice>,
    parent: Option<TurnInbox>,
    approver: Option<Arc<dyn ApprovalBroker>>,
    runner: Option<Arc<Runner>>,
    spent: u64,
}

impl State {
    fn entry_mut(&mut self, id: &str) -> Option<&mut Entry> {
        self.entries.iter_mut().find(|entry| entry.status.id == id)
    }

    fn count(&self, state: DelegateState) -> usize {
        self.entries
            .iter()
            .filter(|entry| entry.status.state == state)
            .count()
    }
}

struct Shared {
    state: Mutex<State>,
    changed: Condvar,
    waker: Mutex<Option<DelegationWaker>>,
}

/// A session's background sub-agents. Cheap to clone; clones share state.
#[derive(Clone)]
pub struct DelegationBoard {
    shared: Arc<Shared>,
}

impl Default for DelegationBoard {
    fn default() -> Self {
        Self::new(DelegationLimits::default())
    }
}

impl DelegationBoard {
    #[must_use]
    pub fn new(limits: DelegationLimits) -> Self {
        Self {
            shared: Arc::new(Shared {
                state: Mutex::new(State {
                    limits,
                    auto_assign: true,
                    ..State::default()
                }),
                changed: Condvar::new(),
                waker: Mutex::new(None),
            }),
        }
    }

    /// Applies the user's limits and auto-assign switch.
    pub fn configure(&self, limits: DelegationLimits, auto_assign: bool) {
        let mut state = self.lock();
        state.limits = limits;
        state.auto_assign = auto_assign;
        drop(state);
        self.shared.changed.notify_all();
    }

    /// Whether requests sent while the main agent is busy may be handed to
    /// sub-agents.
    #[must_use]
    pub fn auto_assign(&self) -> bool {
        self.lock().auto_assign
    }

    pub fn set_waker(&self, waker: DelegationWaker) {
        *self
            .shared
            .waker
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Some(waker);
    }

    /// A main turn started: reports go to `inbox`, and sub-agents ask the
    /// user through `approvals`. Reports already waiting move to `inbox`.
    pub fn attach_parent(&self, inbox: TurnInbox, approvals: Arc<dyn ApprovalBroker>) {
        let mut state = self.lock();
        let pending = std::mem::take(&mut state.pending);
        for report in pending {
            if inbox
                .push(&report.message(), PARENT_INBOX_MESSAGES, PARENT_INBOX_BYTES)
                .is_ok()
            {
                state.in_flight.push(report);
            } else {
                state.pending.push(report);
            }
        }
        state.parent = Some(inbox);
        state.approver = Some(approvals);
    }

    /// The main turn ended: reports wait for [`Self::take_reports`], and
    /// approvals fall back to the non-interactive policy. Reports the turn
    /// never read move back to the waiting ones and wake the caller; other
    /// unread messages stay in the inbox.
    pub fn detach_parent(&self) {
        let mut state = self.lock();
        state.approver = None;
        let in_flight = std::mem::take(&mut state.in_flight);
        let Some(inbox) = state.parent.take() else {
            return;
        };
        let mut returned = false;
        for message in inbox.take() {
            if let Some(report) = in_flight.iter().find(|report| report.message() == message) {
                state.pending.push(report.clone());
                returned = true;
            } else {
                let _ = inbox.push(&message, PARENT_INBOX_MESSAGES, PARENT_INBOX_BYTES);
            }
        }
        drop(state);
        if returned {
            self.wake(true);
        }
    }

    /// Whether a main turn has set up delegation in this session.
    #[must_use]
    pub fn is_ready(&self) -> bool {
        self.lock().runner.is_some()
    }

    #[must_use]
    pub fn snapshot(&self) -> Vec<DelegateStatus> {
        self.lock()
            .entries
            .iter()
            .map(|entry| entry.status.clone())
            .collect()
    }

    #[must_use]
    pub fn status(&self, id: &str) -> Option<DelegateStatus> {
        self.lock()
            .entries
            .iter()
            .find(|entry| entry.status.id == id)
            .map(|entry| entry.status.clone())
    }

    /// Reports no main turn has read yet, oldest first.
    #[must_use]
    pub fn take_reports(&self) -> Vec<AgentReport> {
        std::mem::take(&mut self.lock().pending)
    }

    #[must_use]
    pub fn has_reports(&self) -> bool {
        !self.lock().pending.is_empty()
    }

    /// What the user has not been shown yet, oldest first.
    #[must_use]
    pub fn take_notices(&self) -> Vec<DelegationNotice> {
        self.lock().notices.drain(..).collect()
    }

    /// Tokens all sub-agents have spent.
    #[must_use]
    pub fn spent(&self) -> u64 {
        self.lock().spent
    }

    /// The working or queued sub-agent that claimed or changed any of
    /// `paths`.
    #[must_use]
    pub fn claimant(&self, paths: &[String]) -> Option<DelegateStatus> {
        self.lock()
            .entries
            .iter()
            .find(|entry| entry.status.state.is_active() && entry.status.touches(paths))
            .map(|entry| entry.status.clone())
    }

    /// Starts a sub-agent in the background and returns at once.
    ///
    /// # Errors
    ///
    /// Returns an error when no main turn set up delegation, a limit is
    /// reached, the request overlaps a writer's files, or the worker thread
    /// cannot start.
    pub fn delegate(&self, request: DelegateRequest) -> Result<DelegateStatus> {
        request.validate()?;
        let mut state = self.lock();
        let runner = state
            .runner
            .clone()
            .context("delegation is not ready: no main turn has set it up yet")?;
        if state.spent >= state.limits.total_tokens {
            bail!("the sub-agents' token budget for this session is spent; do the work yourself");
        }
        if state.count(DelegateState::Queued) >= state.limits.max_queued {
            bail!("too many sub-agents are waiting; wait for reports before delegating more");
        }
        if request.write
            && let Some(owner) = state.entries.iter().find(|entry| {
                entry.status.write
                    && entry.status.state.is_active()
                    && entry.status.touches(&request.files)
            })
        {
            bail!(
                "sub-agent \"{}\" ({}) already works on these files; send it the change with message_agent or wait for its report",
                owner.status.title,
                owner.status.id
            );
        }
        state.next += 1;
        let id = format!("d{}", state.next);
        let budget = request
            .budget
            .map_or(state.limits.agent_tokens, |budget| {
                budget.min(state.limits.agent_tokens)
            })
            .max(1);
        let session = session_name(&id);
        let entry = new_entry(&id, &session, request, &runner, budget);
        let status = entry.status.clone();
        let record = new_record(&status, &runner.config.parent_session);
        let job = Job {
            message: brief_message(&status.title, &id, &status.brief, status.write),
            conversation: None,
            record,
            id: id.clone(),
            session,
            title: status.title.clone(),
            write: status.write,
            inbox: entry.inbox.clone(),
            cancel: entry.cancel.clone(),
            helper: entry.helper,
            budget,
        };
        save_quietly(&runner.config, &job.record);
        state.entries.push(entry);
        drop(state);
        self.spawn(job, runner, status)
    }

    /// Continues a sub-agent that failed, was stopped or lost its process,
    /// in its own session: it gets its brief, the steps it took, what it
    /// had written and its finished conversation back. `key` is its id in
    /// this session or its session folder name; `note` is added for it.
    ///
    /// # Errors
    ///
    /// Returns an error when delegation is not ready, no saved sub-agent
    /// matches, it is still running, or a limit is reached.
    pub fn continue_agent(&self, key: &str, note: Option<&str>) -> Result<DelegateStatus> {
        let key = key.trim();
        let mut state = self.lock();
        let runner = state
            .runner
            .clone()
            .context("delegation is not ready: no main turn has set it up yet")?;
        if state.spent >= state.limits.total_tokens {
            bail!("the sub-agents' token budget for this session is spent; do the work yourself");
        }
        let live = state
            .entries
            .iter()
            .find(|entry| entry.status.id == key || entry.status.session == key)
            .map(|entry| (entry.status.clone(), entry.status.state.is_active()));
        if let Some((status, true)) = &live {
            bail!(
                "sub-agent \"{}\" ({}) is still running; send it a message with message_agent instead",
                status.title,
                status.id
            );
        }
        let root = &runner.config.journal_root;
        let saved = match &live {
            Some((status, _)) => record::load_record(root, &status.session),
            None => record::find_record(root, &runner.config.parent_session, key),
        };
        let mut saved = saved.with_context(|| {
            format!("no saved sub-agent `{key}`; /reports lists the ones that can be continued")
        })?;
        let id = continued_id(&mut state, live.as_ref().map(|(status, _)| status), &saved);
        state.entries.retain(|entry| entry.status.id != id);
        let request = DelegateRequest {
            title: saved.title.clone(),
            brief: saved.brief.clone(),
            files: saved.files.clone(),
            write: saved.write,
            budget: None,
        };
        let budget = state.limits.agent_tokens.max(1);
        let mut entry = new_entry(&id, &saved.session, request, &runner, budget);
        entry.status.changed_files.clone_from(&saved.changed_files);
        let status = entry.status.clone();
        saved.id.clone_from(&id);
        "queued".clone_into(&mut saved.status);
        saved.report = None;
        saved.continued = saved.continued.saturating_add(1);
        let job = Job {
            message: record::continuation_message(&saved, note),
            conversation: saved.conversation.clone(),
            record: saved,
            id: id.clone(),
            session: status.session.clone(),
            title: status.title.clone(),
            write: status.write,
            inbox: entry.inbox.clone(),
            cancel: entry.cancel.clone(),
            helper: entry.helper,
            budget,
        };
        save_quietly(&runner.config, &job.record);
        state.entries.push(entry);
        drop(state);
        self.spawn(job, runner, status)
    }

    /// Saved sub-agents of this session that can be continued and are not
    /// running now, newest first. Empty until delegation is ready.
    #[must_use]
    pub fn continuable(&self) -> Vec<DelegateRecord> {
        let state = self.lock();
        let Some(runner) = state.runner.clone() else {
            return Vec::new();
        };
        let active = state
            .entries
            .iter()
            .filter(|entry| entry.status.state.is_active())
            .map(|entry| entry.status.session.clone())
            .collect::<Vec<_>>();
        drop(state);
        record::continuable_records(&runner.config.journal_root, &runner.config.parent_session)
            .into_iter()
            .filter(|saved| !active.contains(&saved.session))
            .collect()
    }

    /// Announces `job` and starts its thread.
    fn spawn(
        &self,
        job: Job,
        runner: Arc<Runner>,
        status: DelegateStatus,
    ) -> Result<DelegateStatus> {
        let id = job.id.clone();
        self.lock()
            .notices
            .push_back(DelegationNotice::Started(status.clone()));
        let board = self.clone();
        let spawned = thread::Builder::new()
            .name(format!("crumb-delegate-{id}"))
            .spawn(move || run_delegate(&board, &runner, &job));
        if let Err(error) = spawned {
            self.update(&id, |entry| entry.status.state = DelegateState::Failed);
            bail!("failed to start the sub-agent: {error}");
        }
        self.wake(false);
        Ok(status)
    }

    /// Queues `message` for sub-agent `id`; it reads it at its next step.
    ///
    /// # Errors
    ///
    /// Returns an error when there is no such sub-agent, it has finished,
    /// or its inbox is full.
    pub fn message(&self, id: &str, message: &str) -> Result<DelegateStatus> {
        let message = message.trim();
        if message.is_empty() {
            bail!("message must not be empty");
        }
        let state = self.lock();
        let entry = state
            .entries
            .iter()
            .find(|entry| entry.status.id == id)
            .with_context(|| format!("no sub-agent `{id}`; see the ids delegate returned"))?;
        if !entry.status.state.is_active() {
            bail!(
                "sub-agent \"{}\" has finished; delegate a new one instead",
                entry.status.title
            );
        }
        entry.inbox.push(
            &format!("{PARENT_MESSAGE_PREFIX}:\n{message}"),
            AGENT_INBOX_MESSAGES,
            AGENT_INBOX_BYTES,
        )?;
        Ok(entry.status.clone())
    }

    /// Stops sub-agent `id`.
    ///
    /// # Errors
    ///
    /// Returns an error when there is no such sub-agent or it has finished.
    pub fn stop(&self, id: &str) -> Result<DelegateStatus> {
        self.stop_with(id, "stopped by the main agent")
    }

    /// Stops every working or queued sub-agent.
    pub fn stop_all(&self) {
        let ids = self
            .snapshot()
            .into_iter()
            .filter(|status| status.state.is_active())
            .map(|status| status.id)
            .collect::<Vec<_>>();
        for id in ids {
            let _ = self.stop_with(&id, "stopped by the user");
        }
    }

    fn stop_with(&self, id: &str, reason: &'static str) -> Result<DelegateStatus> {
        let mut state = self.lock();
        let entry = state
            .entry_mut(id)
            .with_context(|| format!("no sub-agent `{id}`"))?;
        if !entry.status.state.is_active() {
            bail!("sub-agent \"{}\" has already finished", entry.status.title);
        }
        if entry.stop_reason.is_none() {
            entry.stop_reason = Some(reason);
        }
        entry.cancel.cancel();
        let status = entry.status.clone();
        drop(state);
        self.shared.changed.notify_all();
        Ok(status)
    }

    fn set_runner(&self, runner: Runner) {
        self.lock().runner = Some(Arc::new(runner));
    }

    fn approver(&self) -> Option<Arc<dyn ApprovalBroker>> {
        self.lock().approver.clone()
    }

    fn update(&self, id: &str, change: impl FnOnce(&mut Entry)) {
        if let Some(entry) = self.lock().entry_mut(id) {
            change(entry);
        }
    }

    fn wake(&self, reports: bool) {
        let waker = self
            .shared
            .waker
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        if let Some(waker) = waker {
            waker(reports);
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.shared
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Waits until sub-agent `id` may run: a free slot and, for a writer,
    /// no other writer working. `false` when it was stopped first.
    fn wait_for_slot(&self, id: &str, write: bool, cancel: &CancellationToken) -> bool {
        let mut state = self.lock();
        loop {
            if cancel.is_cancelled() {
                return false;
            }
            let working = state.count(DelegateState::Working);
            let writer = state
                .entries
                .iter()
                .any(|entry| entry.status.state == DelegateState::Working && entry.status.write);
            if working < state.limits.max_running && !(write && writer) {
                if let Some(entry) = state.entry_mut(id) {
                    entry.status.state = DelegateState::Working;
                    "Starting".clone_into(&mut entry.status.activity);
                }
                return true;
            }
            state = self
                .shared
                .changed
                .wait_timeout(state, SLOT_POLL)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }

    /// Records `tokens` against sub-agent `id`; `true` when it or the
    /// session ran out of budget.
    fn spend(&self, id: &str, tokens: u64) -> bool {
        let mut state = self.lock();
        state.spent = state.spent.saturating_add(tokens);
        let over_total = state.spent >= state.limits.total_tokens;
        let Some(entry) = state.entry_mut(id) else {
            return over_total;
        };
        entry.status.tokens = entry.status.tokens.saturating_add(tokens);
        over_total || entry.status.tokens >= entry.budget
    }

    fn set_activity(&self, id: &str, label: &str) {
        self.update(id, |entry| label.clone_into(&mut entry.status.activity));
    }

    fn note_changed(&self, id: &str, path: &str) {
        self.update(id, |entry| {
            if !entry.status.changed_files.iter().any(|file| file == path) {
                entry.status.changed_files.push(path.to_owned());
            }
        });
    }

    fn stop_reason(&self, id: &str) -> Option<&'static str> {
        self.lock()
            .entries
            .iter()
            .find(|entry| entry.status.id == id)
            .and_then(|entry| entry.stop_reason)
    }

    /// Records the outcome, delivers the report and tells the caller.
    fn finish(&self, job: &Job, report: &AgentReport) {
        let mut state = self.lock();
        if let Some(entry) = state.entry_mut(&job.id) {
            let status = &mut entry.status;
            status.state = report.state;
            status.report = Some(report.text.clone());
            status.finished = Some(Instant::now());
            status.changed_files.clone_from(&report.changed_files);
            report.state.label().clone_into(&mut status.activity);
        }
        state
            .notices
            .push_back(DelegationNotice::Finished(report.clone()));
        let delivered = state.parent.as_ref().is_some_and(|inbox| {
            inbox
                .push(&report.message(), PARENT_INBOX_MESSAGES, PARENT_INBOX_BYTES)
                .is_ok()
        });
        if delivered {
            state.in_flight.push(report.clone());
        } else {
            state.pending.push(report.clone());
        }
        drop(state);
        self.shared.changed.notify_all();
        self.wake(!delivered);
    }
}

fn new_entry(
    id: &str,
    session: &str,
    request: DelegateRequest,
    runner: &Runner,
    budget: u64,
) -> Entry {
    let cancel = CancellationToken::default();
    let helper = runner.config.registry.as_ref().map(|registry| {
        let helper = registry.begin(&request.title, LOGO, &request.brief, request.write);
        registry.attach(helper, session.to_owned(), cancel.clone());
        registry.update(helper, |status| {
            status.model = Some(runner.config.model.clone());
            status.delegate = Some(id.to_owned());
        });
        registry.record_activity(helper, "Queued");
        helper
    });
    Entry {
        status: DelegateStatus {
            id: id.to_owned(),
            title: request.title,
            brief: request.brief,
            files: request.files,
            write: request.write,
            state: DelegateState::Queued,
            activity: "Queued".to_owned(),
            tokens: 0,
            model: runner.config.model.clone(),
            changed_files: Vec::new(),
            report: None,
            session: session.to_owned(),
            started: Instant::now(),
            finished: None,
        },
        inbox: TurnInbox::default(),
        cancel,
        helper,
        stop_reason: None,
        budget,
    }
}

/// The record saved for a sub-agent that just started.
fn new_record(status: &DelegateStatus, parent_session: &str) -> DelegateRecord {
    DelegateRecord {
        id: status.id.clone(),
        session: status.session.clone(),
        parent_session: parent_session.to_owned(),
        title: status.title.clone(),
        brief: status.brief.clone(),
        files: status.files.clone(),
        write: status.write,
        status: status.state.label().to_owned(),
        activity: status.activity.clone(),
        model: status.model.clone(),
        ..DelegateRecord::default()
    }
}

/// Saves `record` redacted. A failed save never stops the sub-agent.
fn save_quietly(config: &DelegationConfig, record: &DelegateRecord) {
    let _ = record::save_record(
        &config.journal_root,
        &record.redacted(config.redact.as_ref()),
    );
}

/// The id a continued sub-agent gets: its id in this board when it has
/// one, else its saved id when free, else a new one. Ids handed out later
/// never collide with it.
fn continued_id(
    state: &mut State,
    live: Option<&DelegateStatus>,
    saved: &DelegateRecord,
) -> String {
    if let Some(status) = live {
        return status.id.clone();
    }
    let free = !state
        .entries
        .iter()
        .any(|entry| entry.status.id == saved.id);
    let numbered = saved
        .id
        .strip_prefix('d')
        .and_then(|number| number.parse::<u64>().ok());
    if free && let Some(number) = numbered {
        state.next = state.next.max(number);
        return saved.id.clone();
    }
    state.next += 1;
    format!("d{}", state.next)
}

/// A durable, directory-safe session id for sub-agent `id`.
fn session_name(id: &str) -> String {
    let started = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis());
    format!("agent-{}-{started}-{id}", std::process::id())
}

fn millis(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

/// `src` overlaps `src/lib.rs`, and a path overlaps itself.
fn paths_overlap(left: &str, right: &str) -> bool {
    let clean = |path: &str| {
        path.trim()
            .trim_start_matches("./")
            .trim_end_matches('/')
            .to_owned()
    };
    let (left, right) = (clean(left), clean(right));
    if left.is_empty() || right.is_empty() {
        return false;
    }
    left == right
        || right.starts_with(&format!("{left}/"))
        || left.starts_with(&format!("{right}/"))
}

fn bounded(mut text: String, limit: usize) -> String {
    if text.len() > limit {
        let end = text.floor_char_boundary(limit);
        text.truncate(end);
        text.push_str("\n[report truncated]");
    }
    text
}

/// What one sub-agent's thread needs.
struct Job {
    id: String,
    session: String,
    /// Its first message: the brief, or where a continued one stopped.
    message: String,
    /// The finished turns a continued sub-agent had.
    conversation: Option<ConversationSnapshot>,
    /// What is saved on disk as it works.
    record: DelegateRecord,
    title: String,
    write: bool,
    inbox: TurnInbox,
    cancel: CancellationToken,
    helper: Option<u64>,
    budget: u64,
}

fn run_delegate(board: &DelegationBoard, runner: &Runner, job: &Job) {
    let started = Instant::now();
    let helper = job
        .helper
        .and_then(|id| Some((runner.config.registry.clone()?, id)));
    let mut events = DelegateEvents {
        record: job.record.clone(),
        config: runner.config.clone(),
        board: board.clone(),
        id: job.id.clone(),
        helper: helper.clone(),
        inbox: job.inbox.clone(),
        budget: job.budget,
        cancel: job.cancel.clone(),
        warned: false,
        tokens: 0,
        used: TokenUsage::default(),
        reporting: false,
    };
    let (state, text) = run_when_free(board, runner, job, &mut events);
    let report = AgentReport {
        id: job.id.clone(),
        title: job.title.clone(),
        state,
        tokens: events.tokens,
        elapsed: started.elapsed(),
        model: runner.config.model.clone(),
        changed_files: board
            .status(&job.id)
            .map(|status| status.changed_files)
            .unwrap_or_default(),
        text,
    };
    if let Some((registry, id)) = &helper {
        registry.record_report(*id, &report.text);
        registry.record_activity(*id, state.label());
        registry.finish(*id, state != DelegateState::Done);
    }
    state.label().clone_into(&mut events.record.status);
    events.record.report = Some(report.text.clone());
    events
        .record
        .changed_files
        .clone_from(&report.changed_files);
    events.save();
    tell_hooks(runner, job, &report);
    board.finish(job, &report);
}

/// Waits for a slot, runs the turn, and returns how it ended with its
/// report text.
fn run_when_free(
    board: &DelegationBoard,
    runner: &Runner,
    job: &Job,
    events: &mut DelegateEvents,
) -> (DelegateState, String) {
    if !board.wait_for_slot(&job.id, job.write, &job.cancel) {
        return (
            DelegateState::Stopped,
            format!(
                "Stopped before it started: {}.",
                board.stop_reason(&job.id).unwrap_or("stopped")
            ),
        );
    }
    DelegateState::Working
        .label()
        .clone_into(&mut events.record.status);
    events.activity("Reading the brief");
    events.save();
    let outcome = run_turn(board, runner, job, events);
    if let Some(record) = &runner.config.record_usage {
        record(&runner.config.model, events.used);
    }
    let stopped = board.stop_reason(&job.id);
    match outcome {
        Ok(text) if stopped.is_none() => (DelegateState::Done, bounded(text, MAX_REPORT_BYTES)),
        Ok(text) => (
            DelegateState::Stopped,
            bounded(
                format!("Stopped: {}.\n\n{text}", stopped.unwrap_or("stopped")),
                MAX_REPORT_BYTES,
            ),
        ),
        Err(_) if job.cancel.is_cancelled() => (
            DelegateState::Stopped,
            format!(
                "Stopped before it finished: {}. Last step: {}.",
                board.stop_reason(&job.id).unwrap_or("stopped"),
                board
                    .status(&job.id)
                    .map(|status| status.activity)
                    .unwrap_or_default()
            ),
        ),
        Err(error) => (DelegateState::Failed, format!("Failed: {error:#}")),
    }
}

/// Tells the `sub_agent_stop` hooks how a sub-agent ended.
fn tell_hooks(runner: &Runner, job: &Job, report: &AgentReport) {
    if let Some(hooks) = &runner.config.hooks {
        hooks.sub_agent_stopped(&SubAgentReport {
            name: job.title.clone(),
            role: Some("delegate".to_owned()),
            status: match report.state {
                DelegateState::Done => "done",
                DelegateState::Stopped => "cancelled",
                _ => "failed",
            },
            write: job.write,
            tokens: report.tokens,
            duration: report.elapsed,
        });
    }
}

fn run_turn(
    board: &DelegationBoard,
    runner: &Runner,
    job: &Job,
    events: &mut DelegateEvents,
) -> Result<String> {
    let config = &runner.config;
    let session_id = SessionId::new(job.session.clone())?;
    let journal = SessionJournal::open(&config.journal_root, &session_id)?;
    let mut session = AgentSession::start(
        session_id,
        AgentMode::Auto,
        config.workspace.clone(),
        journal,
    )?;
    let tools = if job.write {
        runner.write_tools.clone()
    } else {
        runner.read_tools.clone()
    };
    let approvals: Arc<dyn ApprovalBroker> = Arc::new(BoardApprovals {
        board: board.clone(),
        fallback: Arc::clone(&config.idle_approvals),
        id: job.id.clone(),
        helper: events.helper.clone(),
    });
    let harness = NativeHarness::new(
        Arc::clone(&config.provider),
        tools,
        approvals,
        config.harness_limits,
    )
    .with_inbox(job.inbox.clone());
    let mut conversation = job.conversation.clone().map_or_else(
        || harness.conversation(),
        |saved| Conversation::restore(config.harness_limits.max_history_turns, saved),
    );
    let turn = HarnessTurn {
        model: config.model.clone(),
        user_message: job.message.clone(),
        images: Vec::new(),
        persona: None,
        project_instructions: config.project_instructions.clone(),
        output_style: None,
        static_context: Vec::new(),
        selected_skills: Vec::new(),
        trusted_context: config.trusted_context.clone(),
        max_output_tokens: config.max_output_tokens,
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .context("failed to start the sub-agent runtime")?;
    let outcome = runtime.block_on(harness.run_turn(
        &mut session,
        &mut conversation,
        turn,
        &job.cancel,
        events,
    ));
    events.record.conversation = Some(conversation.snapshot());
    outcome
        .map(|outcome| outcome.text)
        .map_err(anyhow::Error::new)
}

/// The sub-agent's first message: its role, then the brief verbatim.
fn brief_message(title: &str, id: &str, brief: &str, write: bool) -> String {
    let access = if write {
        "You may edit files and run commands. Another writer never runs beside you, but keep to the brief's scope and verify your changes (build or test) before reporting."
    } else {
        "You are read-only: investigate and report; do not request changes."
    };
    format!(
        "You are sub-agent \"{title}\" ({id}), started by Crumb's main agent to work in the background. {access} The main agent may send you messages while you work; follow them. The user does not see your work until you report, so do not ask the user questions. Finish with a complete report: what you did, what you found with concrete paths and evidence, files changed, how you verified it, and anything left open.\n\nBrief from the main agent:\n{brief}"
    )
}

/// Sub-agents ask whoever the main agent asks: the running turn's broker,
/// or the non-interactive policy while the main agent is idle.
struct BoardApprovals {
    board: DelegationBoard,
    fallback: Arc<dyn ApprovalBroker>,
    id: String,
    helper: Option<(TeamRegistry, u64)>,
}

impl ApprovalBroker for BoardApprovals {
    fn decide(
        &self,
        request: &ApprovalRequest,
        arguments: &Value,
        cancellation: &CancellationToken,
    ) -> ApprovalDecision {
        let broker = self
            .board
            .approver()
            .unwrap_or_else(|| Arc::clone(&self.fallback));
        let waiting = format!("Waiting for approval · {}", request.tool);
        self.board.set_activity(&self.id, &waiting);
        if let Some((registry, id)) = &self.helper {
            let tool = request.tool.clone();
            registry.update(*id, |helper| helper.awaiting_approval = Some(tool));
        }
        let decision = broker.decide(request, arguments, cancellation);
        if let Some((registry, id)) = &self.helper {
            registry.update(*id, |helper| helper.awaiting_approval = None);
        }
        decision
    }

    fn denial_message(&self, request: &ApprovalRequest) -> String {
        match self.board.approver() {
            Some(broker) => broker.denial_message(request),
            None => format!(
                "`{}` needs the user's approval, and no one can answer while the main agent is idle. Do not retry it; finish what you can and list this action in your report so the main agent can do it.",
                request.tool
            ),
        }
    }
}

struct DelegateEvents {
    /// Saved at each step, so the sub-agent can be continued.
    record: DelegateRecord,
    config: DelegationConfig,
    board: DelegationBoard,
    id: String,
    helper: Option<(TeamRegistry, u64)>,
    inbox: TurnInbox,
    cancel: CancellationToken,
    budget: u64,
    warned: bool,
    tokens: u64,
    used: TokenUsage,
    reporting: bool,
}

impl DelegateEvents {
    fn save(&self) {
        let mut record = self.record.clone();
        if let Some(status) = self.board.status(&self.id) {
            record.changed_files = status.changed_files;
            record.activity = status.activity;
        }
        record.tokens = record.tokens.saturating_add(self.tokens);
        save_quietly(&self.config, &record);
    }

    /// Keeps the step, the changed file or the text in the record; a step
    /// or a changed file is saved at once.
    fn remember(&mut self, event: &HarnessEvent) {
        match event {
            HarnessEvent::ToolRequested { name, detail, .. } => {
                let step = detail.as_ref().map_or_else(
                    || tool_activity_label(name),
                    |detail| format!("{} · {detail}", tool_activity_label(name)),
                );
                self.record.push_step(step);
                self.save();
            }
            HarnessEvent::ToolFinished {
                name,
                success: false,
                detail,
                ..
            } => {
                let outcome = detail.as_deref().unwrap_or("failed");
                self.record
                    .push_step(format!("{} failed · {outcome}", tool_activity_label(name)));
            }
            HarnessEvent::FileChanged { .. } => self.save(),
            HarnessEvent::TextDelta(text) => self.record.push_partial(text),
            _ => {}
        }
    }

    fn activity(&self, label: &str) {
        self.board.set_activity(&self.id, label);
        if let Some((registry, id)) = &self.helper {
            registry.record_activity(*id, label);
        }
    }

    fn count(&mut self, usage: &TokenUsage) {
        let tokens = usage.input_tokens.saturating_add(usage.output_tokens);
        self.tokens = self.tokens.saturating_add(tokens);
        self.used.input_tokens = self.used.input_tokens.saturating_add(usage.input_tokens);
        self.used.cached_input_tokens = self
            .used
            .cached_input_tokens
            .saturating_add(usage.cached_input_tokens);
        self.used.output_tokens = self.used.output_tokens.saturating_add(usage.output_tokens);
        if let Some((registry, id)) = &self.helper {
            registry.update(*id, |helper| {
                helper.tokens = helper.tokens.saturating_add(tokens);
            });
        }
        let exhausted = self.board.spend(&self.id, tokens);
        if !self.warned
            && self.tokens.saturating_mul(100) >= self.budget.saturating_mul(BUDGET_WARN_PERCENT)
        {
            self.warned = true;
            let _ = self
                .inbox
                .push(BUDGET_WARNING, AGENT_INBOX_MESSAGES, AGENT_INBOX_BYTES);
        }
        if exhausted && !self.cancel.is_cancelled() {
            let _ = self.board.stop_with(&self.id, "its token budget ran out");
        }
    }
}

impl EventSink for DelegateEvents {
    fn emit(&mut self, event: HarnessEvent) {
        if let HarnessEvent::Usage(usage) = &event {
            self.count(usage);
        }
        if let HarnessEvent::FileChanged { path, .. } = &event {
            self.board.note_changed(&self.id, path);
        }
        self.remember(&event);
        let label = match event {
            HarnessEvent::TurnStarted => Some("Thinking".to_owned()),
            HarnessEvent::ToolRequested { name, detail, .. } => Some(detail.map_or_else(
                || tool_activity_label(&name),
                |detail| format!("{} · {detail}", tool_activity_label(&name)),
            )),
            HarnessEvent::ToolProgress { label, .. } => Some(label),
            HarnessEvent::TextDelta(_) if !self.reporting => {
                self.reporting = true;
                Some("Writing its report".to_owned())
            }
            HarnessEvent::FileChanged { path, .. } => Some(format!("Edited {path}")),
            _ => None,
        };
        if let Some(label) = label {
            self.activity(&label);
        }
    }
}

/// Adds `delegate`, `message_agent` and `stop_agent` to `host`, backed by
/// `board`. Sub-agents get `host`'s tools as they are now, without the
/// parent-only ones, so they cannot delegate further.
///
/// # Errors
///
/// Returns an error when the model is empty or a tool is already registered.
pub fn register_delegation_tools(
    host: &mut ToolHost,
    board: &DelegationBoard,
    config: DelegationConfig,
) -> Result<()> {
    if config.model.trim().is_empty() {
        bail!("delegation model must not be empty");
    }
    std::fs::create_dir_all(&config.journal_root).with_context(|| {
        format!(
            "failed to create the sub-agent journal folder `{}`",
            config.journal_root.display()
        )
    })?;
    let read_tools = host.read_only().without(&PARENT_ONLY_TOOLS);
    let write_tools = host.without(&PARENT_ONLY_TOOLS);
    board.set_runner(Runner {
        config,
        read_tools,
        write_tools,
    });
    let limits = board.lock().limits;
    host.register(
        delegate_descriptor(limits),
        Arc::new(DelegateTool(board.clone())),
    )?;
    host.register(message_descriptor(), Arc::new(MessageTool(board.clone())))?;
    host.register(stop_descriptor(), Arc::new(StopTool(board.clone())))?;
    host.register(continue_descriptor(), Arc::new(ContinueTool(board.clone())))
}

struct DelegateTool(DelegationBoard);
struct MessageTool(DelegationBoard);
struct StopTool(DelegationBoard);
struct ContinueTool(DelegationBoard);

impl ToolHandler for ContinueTool {
    fn call(&self, arguments: &Value, _cancellation: &CancellationToken) -> Result<ToolOutput> {
        let id = arguments
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let note = arguments.get("message").and_then(Value::as_str);
        Ok(match self.0.continue_agent(id, note) {
            Ok(status) => ToolOutput {
                text: format!(
                    "Continuing \"{}\" ({}) where it stopped, with its steps and files so far. Its report arrives as a new message when it finishes; do not wait or poll for it.",
                    status.title, status.id
                ),
                structured: Some(json!({"agents": [status.to_json()]})),
                is_error: false,
            },
            Err(error) => ToolOutput::error(format!("{error:#}")),
        })
    }
}

impl ToolHandler for DelegateTool {
    fn call(&self, arguments: &Value, _cancellation: &CancellationToken) -> Result<ToolOutput> {
        let started =
            DelegateRequest::parse(arguments).and_then(|request| self.0.delegate(request));
        Ok(match started {
            Ok(status) => started_output(&status),
            Err(error) => ToolOutput::error(format!("{error:#}")),
        })
    }
}

impl ToolHandler for MessageTool {
    fn call(&self, arguments: &Value, _cancellation: &CancellationToken) -> Result<ToolOutput> {
        let id = arguments
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let message = arguments
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or_default();
        Ok(match self.0.message(id.trim(), message) {
            Ok(status) => ToolOutput {
                text: format!(
                    "Queued for \"{}\" ({}); it reads it at its next step.",
                    status.title, status.id
                ),
                structured: Some(json!({"agents": [status.to_json()]})),
                is_error: false,
            },
            Err(error) => ToolOutput::error(format!("{error:#}")),
        })
    }
}

impl ToolHandler for StopTool {
    fn call(&self, arguments: &Value, _cancellation: &CancellationToken) -> Result<ToolOutput> {
        let id = arguments
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        Ok(match self.0.stop(id.trim()) {
            Ok(status) => ToolOutput {
                text: format!(
                    "Stopping \"{}\" ({}); its partial report follows.",
                    status.title, status.id
                ),
                structured: Some(json!({"agents": [status.to_json()]})),
                is_error: false,
            },
            Err(error) => ToolOutput::error(format!("{error:#}")),
        })
    }
}

/// What `delegate` returns: the agent row and the complete brief, which
/// the terminal shows folded and editors show as the agent's prompt.
fn started_output(status: &DelegateStatus) -> ToolOutput {
    ToolOutput {
        text: format!(
            "Agent \"{}\" ({}) · {}\nPrompt:\n{}\n\nIt runs in the background and its report arrives as a new message when it finishes. Keep working on other parts or end your turn; do not wait or poll for it.",
            status.title,
            status.id,
            status.state.label(),
            status.brief
        ),
        structured: Some(json!({"agents": [status.to_json()]})),
        is_error: false,
    }
}

fn delegate_descriptor(limits: DelegationLimits) -> ToolDescriptor {
    ToolDescriptor {
        name: DELEGATE.to_owned(),
        description: format!(
            "Hand a task to a background sub-agent and keep going: it returns an id at once, and the sub-agent's full report arrives later as a new message, even after your turn ends. Delegate when a request splits into independent parts, or needs a long investigation or a multi-file change, so you stay free for the user. Do small things yourself (a quick question, a lookup, a one-line edit). The sub-agent sees only your brief: make it self-contained, with the goal, the files or folders in scope, constraints, and exactly what to report back. Up to {} run at once and write sub-agents run one at a time; do not edit files a write sub-agent claimed. Steer it with message_agent; stop it with stop_agent. Never wait or poll for a report.",
            limits.max_running
        ),
        input_schema: json!({
            "type": "object",
            "properties": {
                "title": {"type": "string", "minLength": 1, "maxLength": MAX_TITLE_CHARS, "description": "Short title the user sees, such as `Audit parser errors`."},
                "brief": {"type": "string", "minLength": MIN_BRIEF_BYTES, "maxLength": MAX_BRIEF_BYTES, "description": "Complete, explicit instructions: goal, scope and files, constraints, and what to report back."},
                "access": {"type": "string", "enum": ["read", "write"], "description": "read (default) investigates; write may edit files and run commands, with the user's approvals."},
                "files": {"type": "array", "maxItems": MAX_FILES, "items": {"type": "string"}, "description": "Files or folders it works on; a write sub-agent claims them."},
                "budget_tokens": {"type": "integer", "minimum": 1, "maximum": limits.agent_tokens, "description": "Token budget; defaults to the most allowed."}
            },
            "required": ["title", "brief"],
            "additionalProperties": false
        }),
        risk: RiskClass::NetworkAccess,
        transport: ToolTransport::Native,
    }
}

fn message_descriptor() -> ToolDescriptor {
    ToolDescriptor {
        name: MESSAGE_AGENT.to_owned(),
        description: "Send a running sub-agent a message, such as a correction or new detail; it reads it at its next step without stopping.".to_owned(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "The id delegate returned, such as d1."},
                "message": {"type": "string", "minLength": 1, "maxLength": AGENT_INBOX_BYTES}
            },
            "required": ["id", "message"],
            "additionalProperties": false
        }),
        risk: RiskClass::NetworkAccess,
        transport: ToolTransport::Native,
    }
}

fn continue_descriptor() -> ToolDescriptor {
    ToolDescriptor {
        name: CONTINUE_AGENT.to_owned(),
        description: "Continue a sub-agent that failed, was stopped, or was cut off when Crumb or its session ended, instead of delegating the same work again. It resumes in its own session with its brief, the steps it took, the files it changed and what it had written. Use the id from its report or from the list of interrupted sub-agents.".to_owned(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "id": {"type": "string", "minLength": 1, "description": "Its id, such as d1, or its session name."},
                "message": {"type": "string", "maxLength": AGENT_INBOX_BYTES, "description": "Optional extra instructions for the rest of the work."}
            },
            "required": ["id"],
            "additionalProperties": false
        }),
        risk: RiskClass::NetworkAccess,
        transport: ToolTransport::Native,
    }
}

fn stop_descriptor() -> ToolDescriptor {
    ToolDescriptor {
        name: STOP_AGENT.to_owned(),
        description: "Stop a running or queued sub-agent; its partial report still arrives."
            .to_owned(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "The id delegate returned, such as d1."}
            },
            "required": ["id"],
            "additionalProperties": false
        }),
        risk: RiskClass::NetworkAccess,
        transport: ToolTransport::Native,
    }
}
