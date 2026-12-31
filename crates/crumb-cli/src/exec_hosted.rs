//! `crumb exec` options for a launcher that drives the turn: approvals,
//! questions and cancel over stdin (`--input-format stream-json`), and the
//! time and output limits (`--max-seconds`, `--max-output-tokens`).
//!
//! With none of these options, `crumb exec` runs exactly as before: the
//! turn has no approval prompt and no `ask_user`, and this module is not
//! used. With them, the turn runs on a worker thread and this module's
//! [`Driver`] writes its events, answers its approvals and questions from
//! stdin, and stops it at a limit.
//!
//! stdin can only answer what Crumb asked. It cannot change the approval
//! mode, and `allow_session` lasts only as long as this process.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, TryRecvError};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use crumb_agent::{
    AgentConfig, CancellationToken, PendingApproval, PendingQuestion, QuestionAnswer, QuestionKind,
    RiskClass, UserQuestion,
};
use crumb_harness_dsh::{HarnessActivity, RunResult};
use serde_json::{Value, json};

use crate::agent_runtime::{AgentRuntime, AgentTurnTask, TurnSpawn};
use crate::{
    EXEC_USAGE, ExecOutcome, ExecOutput, ExecProgress, ExecRequest, MAX_STREAM_DETAIL_CHARS,
    stream_safe_text, write_stream_event,
};

/// How long an approval or question waits for its answer by default.
pub(crate) const DEFAULT_APPROVAL_TIMEOUT_SECS: u64 = 300;
/// How often the driver checks stdin, limits and timeouts while idle.
const POLL: Duration = Duration::from_millis(20);
const ACTIVITY_CAPACITY: usize = 64;
/// The longest question prompt a `question` event carries, in characters.
const MAX_QUESTION_CHARS: usize = 2_000;
/// The longest answer passed back to the model, in bytes.
const MAX_ANSWER_BYTES: usize = 2_000;
/// A longer stdin line is malformed.
const MAX_INPUT_LINE_BYTES: usize = 64 * 1024;

/// `crumb exec` options that take a value and live in [`ExecHosting`].
pub(crate) const VALUE_OPTIONS: &[&str] = &[
    "--input-format",
    "--approval-timeout",
    "--max-seconds",
    "--max-output-tokens",
    "--state-dir",
];

/// The hosted-mode options of one `crumb exec`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct ExecHosting {
    /// `--input-format stream-json`: read approvals, answers and cancel
    /// from stdin, and offer `ask_user`.
    pub(crate) stdin_input: bool,
    /// `--approval-timeout <secs>`.
    pub(crate) approval_timeout: Option<u64>,
    /// `--max-seconds <n>`: wall time for the turn.
    pub(crate) max_seconds: Option<u64>,
    /// `--max-output-tokens <n>`: output tokens for the whole turn.
    pub(crate) max_output_tokens: Option<u64>,
    /// `--state-dir <dir>`: hosted mode (see [`crate::hosted`]).
    pub(crate) state_dir: Option<PathBuf>,
    /// `--allow-unconfined`: run shell tools even without an OS sandbox.
    pub(crate) allow_unconfined: bool,
    /// `--allow-remote-mcp` or `--trust-workspace-config`: which commands
    /// from the workspace's config hosted mode still starts.
    pub(crate) workspace_trust: crate::hosted::WorkspaceTrust,
}

impl ExecHosting {
    /// Applies a hosted-mode switch (an option without a value). Returns
    /// false when `flag` is not one.
    pub(crate) fn set_switch(&mut self, flag: &str) -> bool {
        use crate::hosted::WorkspaceTrust;
        match flag {
            "--allow-unconfined" => self.allow_unconfined = true,
            "--allow-remote-mcp" => {
                self.workspace_trust = self.workspace_trust.max(WorkspaceTrust::RemoteMcp);
            }
            "--trust-workspace-config" => self.workspace_trust = WorkspaceTrust::Full,
            _ => return false,
        }
        true
    }

    /// Applies one value option from [`VALUE_OPTIONS`].
    pub(crate) fn set(&mut self, option: &str, value: &str) -> Result<()> {
        match option {
            "--input-format" => {
                self.stdin_input = match value {
                    "stream-json" => true,
                    "text" => false,
                    _ => bail!("--input-format expects stream-json; {EXEC_USAGE}"),
                };
            }
            "--approval-timeout" => self.approval_timeout = Some(positive(option, value)?),
            "--max-seconds" => self.max_seconds = Some(positive(option, value)?),
            "--max-output-tokens" => self.max_output_tokens = Some(positive(option, value)?),
            "--state-dir" => self.state_dir = Some(PathBuf::from(value)),
            _ => bail!("unknown exec option `{option}`; {EXEC_USAGE}"),
        }
        Ok(())
    }

    /// Checks options that only make sense together.
    pub(crate) fn validate(&self, output: ExecOutput) -> Result<()> {
        if self.stdin_input && output != ExecOutput::StreamJson {
            bail!("--input-format stream-json needs --stream-json; {EXEC_USAGE}");
        }
        Ok(())
    }

    fn approval_timeout(&self) -> Duration {
        Duration::from_secs(
            self.approval_timeout
                .unwrap_or(DEFAULT_APPROVAL_TIMEOUT_SECS),
        )
    }

    /// Whether the turn needs the [`Driver`]. Without these options it runs
    /// on the calling thread exactly as before.
    pub(crate) fn needs_driver(&self) -> bool {
        self.stdin_input || self.max_seconds.is_some() || self.max_output_tokens.is_some()
    }
}

fn positive(option: &str, value: &str) -> Result<u64> {
    value
        .parse::<u64>()
        .ok()
        .filter(|number| *number > 0)
        .with_context(|| format!("{option} expects a positive number; {EXEC_USAGE}"))
}

/// Caps each model response at `limit` output tokens, so one response
/// cannot run far past `--max-output-tokens` before the turn stops.
pub(crate) fn cap_output_tokens(config: &mut AgentConfig, limit: u64) {
    let Some(route) = crate::selected_text_route(config).cloned() else {
        return;
    };
    let Some(provider) = config.providers.get_mut(&route.provider) else {
        return;
    };
    let fallback = provider.default_max_output_tokens;
    if let Some(model) = provider
        .models
        .iter_mut()
        .find(|model| model.id == route.model)
    {
        let current = model.max_output_tokens.or(fallback).unwrap_or(limit);
        model.max_output_tokens = Some(current.min(limit));
    } else {
        provider.default_max_output_tokens = Some(fallback.unwrap_or(limit).min(limit));
    }
}

/// The answer so far and the turn's token use, kept while a `crumb exec`
/// turn runs, so a turn stopped at a limit can still report them.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct TurnTally {
    /// The answer's text so far.
    pub(crate) partial_text: String,
    /// Tokens the provider reported so far this turn.
    pub(crate) input_tokens: u64,
    pub(crate) output_tokens: u64,
    /// Characters of model output since the provider last reported usage.
    unreported_chars: usize,
    /// Set when the driver stopped the turn at `--max-seconds` or
    /// `--max-output-tokens`.
    pub(crate) limit_reached: bool,
}

impl TurnTally {
    pub(crate) fn track(&mut self, event: &HarnessActivity) {
        match event {
            HarnessActivity::ResponseDelta { text } => {
                self.partial_text.push_str(text);
                self.unreported_chars = self.unreported_chars.saturating_add(text.len());
            }
            HarnessActivity::ReasoningDelta { text } => {
                self.unreported_chars = self.unreported_chars.saturating_add(text.len());
            }
            // The draft is being rewritten against tool results.
            HarnessActivity::ResponseRevised => self.partial_text.clear(),
            HarnessActivity::ResponseCorrected { text } => self.partial_text.clone_from(text),
            HarnessActivity::Usage {
                input_tokens,
                output_tokens,
            } => {
                self.input_tokens = self.input_tokens.saturating_add(*input_tokens);
                self.output_tokens = self.output_tokens.saturating_add(*output_tokens);
                self.unreported_chars = 0;
            }
            _ => {}
        }
    }

    /// Output tokens so far: what the provider reported, plus about one
    /// token per four characters written since its last report.
    pub(crate) fn output_tokens_estimate(&self) -> u64 {
        let unreported = u64::try_from(self.unreported_chars / 4).unwrap_or(u64::MAX);
        self.output_tokens.saturating_add(unreported)
    }
}

/// One stdin message from the launcher.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum InputMessage {
    Approval {
        id: String,
        decision: Decision,
    },
    Answer {
        id: String,
        answer: Value,
    },
    Cancel,
    /// A line that is not one of the messages above.
    Malformed,
    /// stdin ended or failed.
    Closed,
}

/// The launcher's answer to an `approval_required`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Decision {
    AllowOnce,
    /// Allow this call, and later calls of the same tool in this process.
    AllowSession,
    Deny,
}

/// Parses one stdin line. Blank lines are skipped (`None`).
pub(crate) fn parse_input_line(line: &str) -> Option<InputMessage> {
    let line = line.trim();
    if line.is_empty() {
        return None;
    }
    if line.len() > MAX_INPUT_LINE_BYTES {
        return Some(InputMessage::Malformed);
    }
    let Ok(Value::Object(message)) = serde_json::from_str::<Value>(line) else {
        return Some(InputMessage::Malformed);
    };
    let id = message
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned);
    let kind = message.get("type").and_then(Value::as_str);
    Some(match (kind, id) {
        (Some("cancel"), _) => InputMessage::Cancel,
        (Some("approval"), Some(id)) => {
            let decision = match message.get("decision").and_then(Value::as_str) {
                Some("allow_once") => Decision::AllowOnce,
                Some("allow_session") => Decision::AllowSession,
                Some("deny") => Decision::Deny,
                _ => return Some(InputMessage::Malformed),
            };
            InputMessage::Approval { id, decision }
        }
        (Some("answer"), Some(id)) => InputMessage::Answer {
            id,
            answer: message.get("answer").cloned().unwrap_or(Value::Null),
        },
        _ => InputMessage::Malformed,
    })
}

/// Reads stdin messages on their own thread, ending with `Closed`.
pub(crate) fn spawn_input_reader(reader: impl BufRead + Send + 'static) -> Receiver<InputMessage> {
    let (sender, receiver) = mpsc::channel();
    // Without the thread the sender is dropped, which the driver reads as
    // a closed stdin.
    let _ = std::thread::Builder::new()
        .name("crumb-exec-input".to_owned())
        .spawn(move || {
            let mut reader = reader;
            let mut line = Vec::new();
            loop {
                line.clear();
                let message = match reader.read_until(b'\n', &mut line) {
                    Ok(0) | Err(_) => InputMessage::Closed,
                    Ok(_) => match std::str::from_utf8(&line) {
                        Ok(text) => match parse_input_line(text) {
                            Some(message) => message,
                            None => continue,
                        },
                        Err(_) => InputMessage::Malformed,
                    },
                };
                let closed = message == InputMessage::Closed;
                if sender.send(message).is_err() || closed {
                    return;
                }
            }
        });
    receiver
}

/// What the driver reads from a running turn.
pub(crate) trait TurnChannels {
    fn activity(&self, timeout: Duration) -> Result<HarnessActivity, RecvTimeoutError>;
    fn approval(&self) -> Option<PendingApproval>;
    fn question(&self) -> Option<PendingQuestion>;
}

impl TurnChannels for AgentTurnTask {
    fn activity(&self, timeout: Duration) -> Result<HarnessActivity, RecvTimeoutError> {
        self.recv_timeout(timeout)
    }

    fn approval(&self) -> Option<PendingApproval> {
        self.recv_approval_timeout(Duration::ZERO).ok()
    }

    fn question(&self) -> Option<PendingQuestion> {
        self.recv_question_timeout(Duration::ZERO).ok()
    }
}

/// Runs a `crumb exec` turn on a worker thread under a [`Driver`].
pub(crate) fn run_driven_turn(
    runtime: AgentRuntime,
    exec: &ExecRequest,
    config: AgentConfig,
    workspace: &Path,
    cancellation: &CancellationToken,
    progress: &mut ExecProgress,
    writer: &mut dyn Write,
) -> Result<RunResult> {
    let hosting = &exec.hosting;
    // StdinLock is not Send, so the reader thread needs its own buffer.
    #[allow(unknown_lints, clippy::bufreader_stdin)]
    let input = hosting
        .stdin_input
        .then(|| spawn_input_reader(io::BufReader::new(io::stdin())));
    let task = runtime.spawn_turn_with(
        exec.request.clone(),
        config,
        workspace.to_path_buf(),
        ACTIVITY_CAPACITY,
        TurnSpawn {
            cancellation: cancellation.clone(),
            interactive: hosting.stdin_input,
        },
    )?;
    let mut driver = Driver::new(hosting, input, cancellation.clone());
    driver.run(&task, progress, writer);
    let (runtime, result) = task.finish()?;
    if progress.session_id.is_none() {
        progress.session_id = runtime.active_session_id().map(str::to_owned);
    }
    match driver.failure {
        Some(error) => Err(error),
        None => result,
    }
}

/// The `result` of a turn stopped at `--max-seconds` or
/// `--max-output-tokens`: the text so far, `finish_reason` and `outcome`
/// `limit`. The command still succeeds, as a turn the harness ends at its
/// step limit does.
pub(crate) fn report_limit(
    output: ExecOutput,
    progress: &mut ExecProgress,
    writer: &mut dyn Write,
) -> Result<()> {
    let response = crumb_ui::visible_agent_text(&progress.tally.partial_text);
    if progress.streamed {
        progress.end_line(writer)?;
        return Ok(());
    }
    let mut summary = json!({
        "session_id": progress.session_id,
        "response": response,
        "finish_reason": "limit",
        "outcome": ExecOutcome::Limit.as_str(),
        "usage": {
            "input_tokens": progress.tally.input_tokens,
            "cached_input_tokens": 0,
            "output_tokens": progress.tally.output_tokens,
            "context_tokens": 0,
        }
    });
    match output {
        ExecOutput::Text => writeln!(writer, "{response}")?,
        ExecOutput::Json => {
            serde_json::to_writer(&mut *writer, &summary)?;
            writeln!(writer)?;
        }
        ExecOutput::StreamJson => {
            summary["type"] = Value::from("result");
            write_stream_event(writer, &summary)?;
        }
    }
    Ok(())
}

/// Drives one running turn: writes its events, puts its approvals and
/// questions to the launcher, and stops it at a limit.
pub(crate) struct Driver {
    input: Option<Receiver<InputMessage>>,
    input_closed: bool,
    timeout: Duration,
    deadline: Option<Instant>,
    max_output_tokens: Option<u64>,
    cancellation: CancellationToken,
    approvals: BTreeMap<String, (PendingApproval, Instant)>,
    questions: BTreeMap<String, (PendingQuestion, Instant)>,
    asked_questions: u64,
    /// Tools the launcher allowed for the rest of this process.
    session_tools: BTreeSet<String>,
    /// Tool calls started and not yet finished, as `(id, name)`.
    open_tools: Vec<(String, String)>,
    /// The first write failure; the turn is cancelled when it happens.
    pub(crate) failure: Option<anyhow::Error>,
}

impl Driver {
    pub(crate) fn new(
        hosting: &ExecHosting,
        input: Option<Receiver<InputMessage>>,
        cancellation: CancellationToken,
    ) -> Self {
        Self {
            input,
            input_closed: false,
            timeout: hosting.approval_timeout(),
            deadline: hosting
                .max_seconds
                .map(|seconds| Instant::now() + Duration::from_secs(seconds)),
            max_output_tokens: hosting.max_output_tokens,
            cancellation,
            approvals: BTreeMap::new(),
            questions: BTreeMap::new(),
            asked_questions: 0,
            session_tools: BTreeSet::new(),
            open_tools: Vec::new(),
            failure: None,
        }
    }

    /// Runs until the turn's worker has finished and its last event is
    /// written. Never returns early, so the worker is never left blocked.
    pub(crate) fn run(
        &mut self,
        turn: &impl TurnChannels,
        progress: &mut ExecProgress,
        writer: &mut dyn Write,
    ) {
        loop {
            match turn.activity(POLL) {
                Ok(activity) => self.on_activity(&activity, progress, writer),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
            while let Some(pending) = turn.approval() {
                self.drain_activities(turn, progress, writer);
                self.on_approval(pending, writer);
            }
            while let Some(question) = turn.question() {
                self.on_question(question, writer);
            }
            self.poll_input();
            self.expire(Instant::now());
            self.check_limits(progress);
        }
        self.deny_all();
    }

    fn drain_activities(
        &mut self,
        turn: &impl TurnChannels,
        progress: &mut ExecProgress,
        writer: &mut dyn Write,
    ) {
        while let Ok(activity) = turn.activity(Duration::ZERO) {
            self.on_activity(&activity, progress, writer);
        }
    }

    fn on_activity(
        &mut self,
        activity: &HarnessActivity,
        progress: &mut ExecProgress,
        writer: &mut dyn Write,
    ) {
        match activity {
            HarnessActivity::ToolStarted {
                id: Some(id), name, ..
            } => self.open_tools.push((id.clone(), name.clone())),
            HarnessActivity::ToolFinished { id: Some(id), .. } => {
                self.open_tools.retain(|(open, _)| open != id);
            }
            _ => {}
        }
        self.write(writer, |writer| progress.handle(activity, writer));
        self.check_limits(progress);
    }

    fn write(
        &mut self,
        writer: &mut dyn Write,
        line: impl FnOnce(&mut dyn Write) -> io::Result<()>,
    ) {
        if self.failure.is_some() {
            return;
        }
        if let Err(error) = line(writer) {
            self.failure = Some(error.into());
            self.cancellation.cancel();
        }
    }

    /// The id of the newest unfinished call of `tool`. Calls in a round
    /// run one at a time, so that is the call asking for approval.
    fn tool_id_for(&self, tool: &str) -> Option<&str> {
        self.open_tools
            .iter()
            .rev()
            .find(|(_, name)| name == tool)
            .map(|(id, _)| id.as_str())
    }

    fn on_approval(&mut self, pending: PendingApproval, writer: &mut dyn Write) {
        let request = pending.request();
        if self.session_tools.contains(&request.tool) && !crate::one_shot_approval(request.risk) {
            let _ = pending.allow_once();
            return;
        }
        if self.input.is_none() || self.input_closed || self.cancellation.is_cancelled() {
            let _ = pending.deny();
            return;
        }
        let id = format!("approval-{}", pending.id());
        let event = approval_event(
            &id,
            self.tool_id_for(&request.tool),
            &request.tool,
            request.risk,
            pending.arguments(),
        );
        self.write(writer, |writer| write_stream_event(writer, &event));
        self.approvals
            .insert(id, (pending, Instant::now() + self.timeout));
    }

    fn on_question(&mut self, pending: PendingQuestion, writer: &mut dyn Write) {
        if self.input.is_none() || self.input_closed || self.cancellation.is_cancelled() {
            pending.answer(QuestionAnswer::Dismissed);
            return;
        }
        self.asked_questions += 1;
        let id = format!("question-{}", self.asked_questions);
        let Some(event) = question_event(&id, &pending.question) else {
            pending.answer(QuestionAnswer::Dismissed);
            return;
        };
        self.write(writer, |writer| write_stream_event(writer, &event));
        self.questions
            .insert(id, (pending, Instant::now() + self.timeout));
    }

    fn poll_input(&mut self) {
        let Some(input) = &self.input else {
            return;
        };
        if self.input_closed {
            return;
        }
        let mut messages = Vec::new();
        loop {
            match input.try_recv() {
                Ok(message) => {
                    let closed = message == InputMessage::Closed;
                    messages.push(message);
                    if closed {
                        break;
                    }
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    messages.push(InputMessage::Closed);
                    break;
                }
            }
        }
        for message in messages {
            self.on_input(message);
        }
    }

    /// Applies one stdin message. It can only answer what is waiting.
    pub(crate) fn on_input(&mut self, message: InputMessage) {
        match message {
            InputMessage::Approval { id, decision } => match self.approvals.remove(&id) {
                Some((pending, _)) => self.decide(pending, decision),
                None => warn(&format!(
                    "ignored an approval for `{}`, which is not waiting",
                    shown(&id)
                )),
            },
            InputMessage::Answer { id, answer } => match self.questions.remove(&id) {
                Some((pending, _)) => {
                    let answer = question_answer(&pending.question, &answer);
                    pending.answer(answer);
                }
                None => warn(&format!(
                    "ignored an answer for `{}`, which is not waiting",
                    shown(&id)
                )),
            },
            InputMessage::Cancel => {
                self.cancellation.cancel();
                self.deny_all();
            }
            InputMessage::Malformed => {
                warn("a stdin line is not a valid message; denying what is waiting");
                self.deny_all();
            }
            InputMessage::Closed => {
                self.input_closed = true;
                self.deny_all();
            }
        }
    }

    fn decide(&mut self, pending: PendingApproval, decision: Decision) {
        let _ = match decision {
            Decision::AllowOnce => pending.allow_once(),
            Decision::AllowSession => {
                // Outward writes and peer messages are approved one call at
                // a time, whatever the answer says.
                if !crate::one_shot_approval(pending.request().risk) {
                    self.session_tools.insert(pending.request().tool.clone());
                }
                pending.allow_once()
            }
            Decision::Deny => pending.deny(),
        };
    }

    /// Denies every waiting approval and dismisses every waiting question.
    fn deny_all(&mut self) {
        for (_, (pending, _)) in std::mem::take(&mut self.approvals) {
            let _ = pending.deny();
        }
        for (_, (pending, _)) in std::mem::take(&mut self.questions) {
            pending.answer(QuestionAnswer::Dismissed);
        }
    }

    /// Denies approvals and dismisses questions that waited too long.
    fn expire(&mut self, now: Instant) {
        let late: Vec<String> = self
            .approvals
            .iter()
            .filter(|(_, (_, deadline))| *deadline <= now)
            .map(|(id, _)| id.clone())
            .collect();
        for id in late {
            if let Some((pending, _)) = self.approvals.remove(&id) {
                warn(&format!("no answer for {id} in time; denied"));
                let _ = pending.deny();
            }
        }
        let late: Vec<String> = self
            .questions
            .iter()
            .filter(|(_, (_, deadline))| *deadline <= now)
            .map(|(id, _)| id.clone())
            .collect();
        for id in late {
            if let Some((pending, _)) = self.questions.remove(&id) {
                warn(&format!("no answer for {id} in time; dismissed"));
                pending.answer(QuestionAnswer::Dismissed);
            }
        }
    }

    /// Stops the turn once it reaches `--max-seconds` or
    /// `--max-output-tokens`, keeping the text written so far.
    pub(crate) fn check_limits(&mut self, progress: &mut ExecProgress) {
        if progress.tally.limit_reached {
            return;
        }
        let over_time = self
            .deadline
            .is_some_and(|deadline| Instant::now() >= deadline);
        let over_tokens = self
            .max_output_tokens
            .is_some_and(|limit| progress.tally.output_tokens_estimate() >= limit);
        if over_time || over_tokens {
            progress.tally.limit_reached = true;
            self.cancellation.cancel();
            self.deny_all();
        }
    }
}

fn warn(message: &str) {
    eprintln!("crumb exec: {message}");
}

/// A launcher-supplied id, safe to print on one line.
fn shown(id: &str) -> String {
    id.chars()
        .filter(|character| !character.is_control())
        .take(64)
        .collect()
}

/// The `approval_required` event. `detail` names what the call would do,
/// from fixed argument fields only, and passes through the secret scanner.
pub(crate) fn approval_event(
    id: &str,
    tool_id: Option<&str>,
    tool: &str,
    risk: RiskClass,
    arguments: &Value,
) -> Value {
    let mut event = json!({
        "type": "approval_required",
        "id": id,
        "name": tool,
        "risk": serde_json::to_value(risk).unwrap_or(Value::Null),
        "title": approval_title(tool, risk),
    });
    if let Some(tool_id) = tool_id {
        event["tool_id"] = Value::from(tool_id);
    }
    if let Some(detail) = approval_detail(tool, arguments) {
        event["detail"] = Value::from(detail);
    }
    event
}

fn approval_title(tool: &str, risk: RiskClass) -> String {
    let title = match tool {
        "run_shell" => "Run a command",
        "run_shell_outside_sandbox" => "Run a command outside the sandbox",
        "start_background" => "Start a background command",
        "run_disposable" => "Run a script",
        "write_file" | "edit_file" => "Change a file",
        "web_fetch" => "Fetch a web page",
        "web_search" => "Search the web",
        "github_write" => "Post to GitHub",
        _ if tool.starts_with("mcp__") => "Use an MCP tool",
        _ => match risk {
            RiskClass::NetworkAccess => "Use the network",
            RiskClass::WriteWorkspace => "Change the workspace",
            RiskClass::ProcessExecution => "Run a program",
            RiskClass::OutwardWrite => "Post as you",
            _ => return format!("Use {tool}"),
        },
    };
    title.to_owned()
}

fn approval_detail(tool: &str, arguments: &Value) -> Option<String> {
    let field = match tool {
        "run_shell" | "run_shell_outside_sandbox" | "start_background" => "command",
        "write_file" | "edit_file" | "read_file" => "path",
        "web_search" => "query",
        "web_fetch" => "url",
        "send_background_input" => "text",
        "github_write" | "github_issue" => "target",
        "github" => "repo",
        _ => return None,
    };
    let raw = arguments.get(field)?.as_str()?;
    stream_safe_text(raw, MAX_STREAM_DETAIL_CHARS)
}

/// The `question` event for an `ask_user` call, or `None` when the prompt
/// cannot be shown (the secret scanner flagged it).
pub(crate) fn question_event(id: &str, question: &UserQuestion) -> Option<Value> {
    let prompt = stream_safe_text(&question.prompt, MAX_QUESTION_CHARS)?;
    let options: Vec<Value> = question
        .options
        .iter()
        .filter_map(|option| {
            let label = stream_safe_text(&option.label, MAX_STREAM_DETAIL_CHARS)?;
            let mut shown = json!({"label": label});
            if option.recommended {
                shown["recommended"] = Value::from(true);
            }
            if let Some(description) = option
                .description
                .as_deref()
                .and_then(|text| stream_safe_text(text, MAX_STREAM_DETAIL_CHARS))
            {
                shown["description"] = Value::from(description);
            }
            Some(shown)
        })
        .collect();
    let kind = match question.kind {
        QuestionKind::Single => "single",
        QuestionKind::Multiple => "multiple",
        QuestionKind::Text => "text",
    };
    let mut event = json!({
        "type": "question",
        "id": id,
        "prompt": prompt,
        "kind": kind,
        "allow_other": question.allow_other,
    });
    if !options.is_empty() {
        event["options"] = Value::from(options);
    }
    if let Some(placeholder) = question
        .placeholder
        .as_deref()
        .and_then(|text| stream_safe_text(text, MAX_STREAM_DETAIL_CHARS))
    {
        event["placeholder"] = Value::from(placeholder);
    }
    if !question.more.is_empty() {
        // Every tab must be showable, or none of them is shown.
        let more = question
            .more
            .iter()
            .map(|tab| question_event(id, tab))
            .collect::<Option<Vec<_>>>()?;
        event["more"] = Value::from(more);
    }
    Some(event)
}

/// Turns an `answer` message into the answer `ask_user` returns: a string
/// that names an option selects it, another string is a typed answer, an
/// array of strings selects several, and anything else dismisses.
pub(crate) fn question_answer(question: &UserQuestion, answer: &Value) -> QuestionAnswer {
    if question.more.is_empty() {
        return one_answer(question, answer);
    }
    // Tabbed questions take an array with one answer per question.
    let Some(listed) = answer.as_array() else {
        return QuestionAnswer::Dismissed;
    };
    QuestionAnswer::Each(
        question
            .tabs()
            .enumerate()
            .map(|(index, tab)| one_answer(tab, listed.get(index).unwrap_or(&Value::Null)))
            .collect(),
    )
}

fn one_answer(question: &UserQuestion, answer: &Value) -> QuestionAnswer {
    match answer {
        Value::String(text) => {
            let text = bounded(text);
            if text.trim().is_empty() {
                QuestionAnswer::Dismissed
            } else if question.options.iter().any(|option| option.label == text) {
                QuestionAnswer::Selected(vec![text])
            } else {
                QuestionAnswer::Text(text)
            }
        }
        Value::Array(items) => {
            let labels: Vec<String> = items
                .iter()
                .filter_map(Value::as_str)
                .map(bounded)
                .filter(|label| !label.trim().is_empty())
                .collect();
            if labels.is_empty() {
                QuestionAnswer::Dismissed
            } else {
                QuestionAnswer::Selected(labels)
            }
        }
        _ => QuestionAnswer::Dismissed,
    }
}

fn bounded(text: &str) -> String {
    if text.len() <= MAX_ANSWER_BYTES {
        return text.to_owned();
    }
    let mut end = MAX_ANSWER_BYTES;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_owned()
}
