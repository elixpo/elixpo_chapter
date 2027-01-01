//! The terminal and editor side of background sub-agents.
//!
//! The board itself lives in [`crumb_harness::DelegationBoard`]. This module
//! wakes the idle prompt when a report arrives, runs the follow-up turn
//! (`/reports continue`), continues a sub-agent that failed, was stopped or
//! was cut off (`/reports continue <id>`, the agent map's `c` key), shows
//! reports (`/reports`, `/reports <id>`),
//! routes requests sent while the main agent is busy, and builds the agent
//! entries editors receive in `_meta["com.elixpo.crumb/agents"]`.

use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use anyhow::Result;
use crumb_agent::{DelegationSettings, InputRoute, RouteDecision, RouteReason};
use crumb_harness::{
    AgentReport, DelegateRecord, DelegateRequest, DelegateStatus, DelegationBoard,
    DelegationLimits, DelegationNotice, HelperState, Intake, TeamRegistry, triage,
};
use serde_json::{Value, json};

use crate::{
    AgentTerminal, InputContext, handle_agent_boundary, load_effective_agent_config,
    prepare_agent_context,
};

/// `/reports` lists sub-agents, `/reports <id>` shows one in full, and
/// `/reports continue` hands waiting reports to the main agent.
pub(crate) const COMMAND: &str = "/reports";
const CONTINUE: &str = "/reports continue";
/// The `_meta` key on a delegating tool call.
pub(crate) const AGENTS_META: &str = "com.elixpo.crumb/agents";

/// A report waits and the prompt should hand it to the main agent.
static REPORTS_WAITING: AtomicBool = AtomicBool::new(false);
static BREAK: OnceLock<Arc<AtomicBool>> = OnceLock::new();

/// The flag that makes the idle prompt return, given to the line editor.
pub(crate) fn break_signal() -> Arc<AtomicBool> {
    Arc::clone(BREAK.get_or_init(Arc::default))
}

fn wake(reports: bool) {
    if reports {
        REPORTS_WAITING.store(true, Ordering::Release);
        break_signal().store(true, Ordering::Release);
    }
}

/// A board that wakes the idle prompt when a report waits.
pub(crate) fn new_board() -> DelegationBoard {
    let board = DelegationBoard::default();
    board.set_waker(Arc::new(wake));
    board
}

pub(crate) fn limits(settings: &DelegationSettings) -> DelegationLimits {
    let count = |value: u32| usize::try_from(value).unwrap_or(usize::MAX).max(1);
    DelegationLimits {
        max_running: count(settings.max_running),
        max_queued: count(settings.max_queued),
        agent_tokens: settings.max_agent_tokens,
        total_tokens: settings.max_total_tokens,
    }
}

/// What the prompt does when it was woken: run the follow-up turn when the
/// user has typed nothing, otherwise keep their text and wait.
pub(crate) fn on_break(buffer: &str) -> Option<&'static str> {
    if buffer.trim().is_empty() && REPORTS_WAITING.swap(false, Ordering::AcqRel) {
        return Some(CONTINUE);
    }
    None
}

/// After a command: wakes the prompt again when a report still waits, and
/// forgets a wake-up whose reports a turn already took.
pub(crate) fn rearm(reports_waiting: bool) {
    REPORTS_WAITING.store(reports_waiting, Ordering::Release);
    if reports_waiting {
        break_signal().store(true, Ordering::Release);
    }
}

pub(crate) fn is_command(command: &str) -> bool {
    command
        .strip_prefix(COMMAND)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with(' '))
}

/// The one-line notice for a finished sub-agent.
pub(crate) fn report_line(report: &AgentReport) -> String {
    format!(
        "◆ Report from \"{}\" · {} · {} tokens · {}s: {} › /reports {}",
        report.title,
        report.state.label(),
        report.tokens,
        report.elapsed.as_secs(),
        clip(report.first_line(), 80),
        report.id
    )
}

/// The agent row and folded prompt for a sub-agent that started.
pub(crate) fn started_lines(status: &DelegateStatus) -> String {
    let mut lines = status.brief.lines();
    let shown = lines.by_ref().take(2).collect::<Vec<_>>().join("\n    ");
    let more = lines.count();
    let more = if more == 0 {
        String::new()
    } else {
        format!("\n    … {more} more lines › /reports {}", status.id)
    };
    format!(
        "● Agent \"{}\" ({}) · {}\n  Prompt:\n    {shown}{more}",
        status.title,
        status.id,
        status.state.label()
    )
}

fn clip(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_owned();
    }
    let mut clipped = text.chars().take(limit).collect::<String>();
    clipped.push('…');
    clipped
}

/// Shows the reports that arrived since the last call. A start is shown
/// where it happens: as `delegate`'s output, or with the routing note.
pub(crate) fn write_notices(board: &DelegationBoard, writer: &mut dyn Write) -> Result<()> {
    for notice in board.take_notices() {
        if let DelegationNotice::Finished(report) = notice {
            writeln!(writer, "{}", report_line(&report))?;
        }
    }
    Ok(())
}

/// Routes a request the user sent while the main agent is busy. `Some`
/// carries the note to show when a sub-agent took it; `None` means the main
/// agent handles it.
pub(crate) fn route_busy_request(board: &DelegationBoard, request: &str) -> Option<String> {
    if !board.auto_assign() || !board.is_ready() {
        return None;
    }
    match triage(request, &board.snapshot()) {
        Intake::Here => None,
        Intake::Steer { id, title } => board
            .message(&id, request)
            .ok()
            .map(|_| format!("→ sent to agent \"{title}\" ({id})")),
        Intake::Delegate { title } => board
            .delegate(DelegateRequest::for_user_request(title, request))
            .ok()
            .map(|status| {
                format!(
                    "→ handed to agent \"{}\" ({})\n{}",
                    status.title,
                    status.id,
                    started_lines(&status)
                )
            }),
    }
}

/// The note for a busy request the main agent keeps.
pub(crate) fn kept_here(board: &DelegationBoard) -> &'static str {
    if board.auto_assign() && board.is_ready() {
        "→ handled here · "
    } else {
        ""
    }
}

/// The main agent's request for reports that arrived while it was idle.
pub(crate) fn follow_up_request(reports: &[AgentReport]) -> String {
    let mut request = String::from(
        "Sub-agents you delegated to have reported while you were idle. Integrate their results: check the claims that matter, finish or delegate what is left, and tell the user the outcome briefly. Do not repeat the reports in full.",
    );
    for report in reports {
        request.push_str("\n\n");
        request.push_str(&report.message());
    }
    request
}

/// Runs `/reports`, `/reports <id>`, `/reports continue` and
/// `/reports continue <id>`.
pub(crate) fn run(command: &str, context: &mut InputContext<'_>) -> Result<()> {
    let argument = command.strip_prefix(COMMAND).unwrap_or_default().trim();
    let Some((board, stopped)) = context.agent_runtime.as_ref().map(|runtime| {
        (
            runtime.delegation().clone(),
            runtime.stopped_sub_agents(context.cwd),
        )
    }) else {
        writeln!(
            context.writer,
            "◆ No sub-agents have run in this session yet."
        )?;
        return Ok(());
    };
    match argument {
        "" => list(&board, &stopped, context.writer),
        "continue" => continue_with_reports(&board, context),
        other => match other.strip_prefix("continue ") {
            Some(key) => continue_stopped(&board, key.trim(), context),
            None => show(&board, &stopped, other, context.writer),
        },
    }
}

/// `✕ d1 "Audit parser" · failed · … › /reports continue d1` lines for
/// sub-agents that stopped before they finished.
pub(crate) fn stopped_lines(records: &[DelegateRecord]) -> Vec<String> {
    if records.is_empty() {
        return Vec::new();
    }
    let mut lines = vec![format!(
        "◆ {} sub-agent{} stopped before finishing; each can pick up where it stopped:",
        records.len(),
        if records.len() == 1 { "" } else { "s" }
    )];
    lines.extend(records.iter().map(|record| {
        let last = if record.activity.is_empty() {
            format!("{} steps", record.steps.len())
        } else {
            clip(&record.activity, 50)
        };
        format!(
            "  ✕ {} \"{}\" · {} · {last} › /reports continue {}",
            record.id,
            record.title,
            record.shown_status(),
            record.id
        )
    }));
    lines
}

/// Continues a stopped sub-agent: at once when this session has set up
/// sub-agents, otherwise through the main agent, which sets them up first.
fn continue_stopped(
    board: &DelegationBoard,
    key: &str,
    context: &mut InputContext<'_>,
) -> Result<()> {
    if board.is_ready() {
        match board.continue_agent(key, None) {
            Ok(status) => writeln!(
                context.writer,
                "● Continuing \"{}\" ({}) where it stopped · its report arrives when it finishes",
                status.title, status.id
            )?,
            Err(error) => writeln!(context.writer, "◆ {error:#}")?,
        }
        return Ok(());
    }
    let config = load_effective_agent_config(context.cwd, context.writer)?;
    let mut decision = RouteDecision {
        route: InputRoute::Agent,
        reason: RouteReason::ExplicitAgentPrefix,
        payload: continue_request(key),
        suggestion: None,
    };
    prepare_agent_context(&mut decision, "", context, &config)?;
    let decision = context.command_context.attach_to(decision, &config);
    let terminal = AgentTerminal::from_input(context);
    handle_agent_boundary(
        &decision,
        &config,
        context.cwd,
        context.agent_runtime,
        context.renderer,
        context.writer,
        &terminal,
    )
}

/// The main agent's request to continue sub-agent `key`.
fn continue_request(key: &str) -> String {
    format!(
        "The user asked to continue the sub-agent `{key}`, which stopped before it finished. Call continue_agent with id `{key}` now, then tell the user in one line that it is running again. Do not redo its work yourself."
    )
}

fn list(board: &DelegationBoard, stopped: &[DelegateRecord], writer: &mut dyn Write) -> Result<()> {
    let agents = board.snapshot();
    if agents.is_empty() && stopped.is_empty() {
        writeln!(writer, "◆ No sub-agents have run in this session yet.")?;
    }
    let live = agents
        .iter()
        .map(|agent| agent.session.as_str())
        .collect::<Vec<_>>();
    let earlier = stopped
        .iter()
        .filter(|record| !live.contains(&record.session.as_str()))
        .cloned()
        .collect::<Vec<_>>();
    for line in stopped_lines(&earlier) {
        writeln!(writer, "{line}")?;
    }
    for agent in agents {
        let first = agent
            .report
            .as_deref()
            .and_then(|report| report.lines().map(str::trim).find(|line| !line.is_empty()))
            .unwrap_or(agent.activity.as_str());
        writeln!(
            writer,
            "{} {} \"{}\" · {} · {} tokens · {}s · {}",
            state_dot(&agent),
            agent.id,
            agent.title,
            agent.state.label(),
            agent.tokens,
            agent.elapsed().as_secs(),
            clip(first, 70)
        )?;
    }
    Ok(())
}

fn state_dot(agent: &DelegateStatus) -> &'static str {
    match agent.state {
        crumb_harness::DelegateState::Queued => "◌",
        crumb_harness::DelegateState::Working => "◐",
        crumb_harness::DelegateState::Done => "●",
        crumb_harness::DelegateState::Failed | crumb_harness::DelegateState::Stopped => "✕",
    }
}

fn show(
    board: &DelegationBoard,
    stopped: &[DelegateRecord],
    id: &str,
    writer: &mut dyn Write,
) -> Result<()> {
    let Some(agent) = board.status(id) else {
        match stopped
            .iter()
            .find(|record| record.id == id || record.session == id)
        {
            Some(record) => writeln!(writer, "{}", record_text(record))?,
            None => writeln!(writer, "◆ No sub-agent `{id}`; /reports lists them.")?,
        }
        return Ok(());
    };
    writeln!(
        writer,
        "{} Agent \"{}\" ({}) · {} · {} · {} tokens · {}s",
        state_dot(&agent),
        agent.title,
        agent.id,
        if agent.write { "write" } else { "read" },
        agent.state.label(),
        agent.tokens,
        agent.elapsed().as_secs()
    )?;
    writeln!(writer, "Prompt:\n{}", agent.brief)?;
    if !agent.files.is_empty() {
        writeln!(writer, "Files: {}", agent.files.join(", "))?;
    }
    match &agent.report {
        Some(report) => writeln!(writer, "\nReport:\n{report}")?,
        None => writeln!(writer, "\nLatest: {}", agent.activity)?,
    }
    if matches!(
        agent.state,
        crumb_harness::DelegateState::Failed | crumb_harness::DelegateState::Stopped
    ) {
        writeln!(
            writer,
            "\n/reports continue {} picks it up where it stopped.",
            agent.id
        )?;
    }
    Ok(())
}

/// A saved sub-agent in full: its brief, steps, changed files, what it was
/// writing and how to continue it.
pub(crate) fn record_text(record: &DelegateRecord) -> String {
    let mut text = format!(
        "✕ Agent \"{}\" ({}) · {} · {} · {} tokens\nSession: {}\nPrompt:\n{}",
        record.title,
        record.id,
        if record.write { "write" } else { "read" },
        record.shown_status(),
        record.tokens,
        record.session,
        record.brief
    );
    if !record.steps.is_empty() {
        text.push_str("\n\nSteps:");
        for step in &record.steps {
            text.push_str("\n  · ");
            text.push_str(step);
        }
    }
    if !record.changed_files.is_empty() {
        text.push_str("\n\nChanged files: ");
        text.push_str(&record.changed_files.join(", "));
    }
    if let Some(report) = &record.report {
        text.push_str("\n\nReport:\n");
        text.push_str(report);
    } else if !record.partial.trim().is_empty() {
        text.push_str("\n\nWriting when it stopped:\n");
        text.push_str(record.partial.trim());
    }
    text.push_str("\n\n/reports continue ");
    text.push_str(&record.id);
    text.push_str(" picks it up where it stopped.");
    text
}

/// Sub-agents saved on disk that stopped before they finished, for the
/// agent map; `c` continues one. Sub-agents still on the board show as
/// helpers, and `c` continues those too once they failed or were stopped.
pub(crate) struct SavedAgentSource {
    board: DelegationBoard,
}

const SAVED_PREFIX: &str = "saved-agent:";

impl SavedAgentSource {
    pub(crate) const fn new(board: DelegationBoard) -> Self {
        Self { board }
    }

    fn saved(&self, session: &str) -> Option<DelegateRecord> {
        self.board
            .continuable()
            .into_iter()
            .find(|record| record.session == session)
    }
}

impl crate::running::RunningSource for SavedAgentSource {
    fn items(&self) -> Vec<crate::running::RunningItem> {
        let known = self
            .board
            .snapshot()
            .into_iter()
            .map(|status| status.session)
            .collect::<Vec<_>>();
        self.board
            .continuable()
            .into_iter()
            .filter(|record| !known.contains(&record.session))
            .map(|record| saved_item(&record))
            .collect()
    }

    fn stop(&self, _id: &str) -> Option<Result<()>> {
        None
    }

    fn output(&self, id: &str) -> Option<String> {
        let session = id.strip_prefix(SAVED_PREFIX)?;
        self.saved(session).map(|record| record_text(&record))
    }

    fn resume(&self, id: &str) -> Option<Result<String>> {
        let session = id
            .strip_prefix(SAVED_PREFIX)
            .or_else(|| id.strip_prefix("agent:"))?;
        let on_board = self
            .board
            .snapshot()
            .into_iter()
            .any(|status| status.session == session);
        if !on_board && self.saved(session).is_none() {
            return None;
        }
        Some(self.board.continue_agent(session, None).map(|status| {
            format!(
                "Continuing \"{}\" ({}) where it stopped",
                status.title, status.id
            )
        }))
    }
}

fn saved_item(record: &DelegateRecord) -> crate::running::RunningItem {
    use crate::running::{RunningItem, RunningKind, RunningStatus};
    RunningItem {
        id: format!("{SAVED_PREFIX}{}", record.session),
        kind: RunningKind::Agent,
        name: format!("◇ {} ({})", record.title, record.id),
        status: if record.status == "failed" {
            RunningStatus::Failed
        } else {
            RunningStatus::Cancelled
        },
        activity: format!("{} · c continues it", record.shown_status()),
        elapsed_ms: 0,
        tokens: Some(record.tokens),
        session_id: Some(record.parent_session.clone()),
        approval: None,
        title: Some(record.title.clone()),
        brief: Some(record.brief.clone()),
        model: Some(record.model.clone()).filter(|model| !model.is_empty()),
        backgroundable: false,
    }
}

/// Hands the waiting reports to the main agent as a new turn.
fn continue_with_reports(board: &DelegationBoard, context: &mut InputContext<'_>) -> Result<()> {
    write_notices(board, context.writer)?;
    let reports = board.take_reports();
    if reports.is_empty() {
        writeln!(context.writer, "◆ No reports are waiting.")?;
        return Ok(());
    }
    let config = load_effective_agent_config(context.cwd, context.writer)?;
    let mut decision = RouteDecision {
        route: InputRoute::Agent,
        reason: RouteReason::ExplicitAgentPrefix,
        payload: follow_up_request(&reports),
        suggestion: None,
    };
    prepare_agent_context(&mut decision, "", context, &config)?;
    let decision = context.command_context.attach_to(decision, &config);
    let terminal = AgentTerminal::from_input(context);
    handle_agent_boundary(
        &decision,
        &config,
        context.cwd,
        context.agent_runtime,
        context.renderer,
        context.writer,
        &terminal,
    )
}

/// `_meta["com.elixpo.crumb/agents"]` entries: helpers and sub-agents
/// registered since `since`, as `{id, title, brief, status, activity,
/// tokens, model, elapsedMs}`.
pub(crate) fn agents_meta(team: &TeamRegistry, since: Instant) -> Vec<Value> {
    team.snapshot()
        .into_iter()
        .filter(|helper| helper.started() >= since)
        .map(|helper| {
            let elapsed_ms = u64::try_from(helper.elapsed().as_millis()).unwrap_or(u64::MAX);
            let id = helper
                .delegate
                .clone()
                .or_else(|| helper.session.clone())
                .unwrap_or_else(|| helper.id.to_string());
            json!({
                "id": id,
                "title": helper.name,
                "brief": helper.task,
                "status": match helper.state {
                    HelperState::Working if helper.activity == "Queued" => "queued",
                    HelperState::Working => "working",
                    HelperState::Done => "done",
                    HelperState::Failed if helper.activity == "stopped" => "stopped",
                    HelperState::Failed => "failed",
                },
                "continuable": helper.delegate.is_some() && helper.state == HelperState::Failed,
                "activity": helper.activity,
                "tokens": helper.tokens,
                "model": helper.model,
                "elapsedMs": elapsed_ms,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use crumb_harness::{AgentReport, DelegateState};

    use crumb_harness::DelegateRecord;

    use super::{
        continue_request, follow_up_request, is_command, on_break, record_text, report_line,
        stopped_lines,
    };

    fn report() -> AgentReport {
        AgentReport {
            id: "d2".to_owned(),
            title: "Audit parser".to_owned(),
            state: DelegateState::Done,
            text: "\nFound two lossy paths.\nDetails follow.".to_owned(),
            tokens: 1_200,
            elapsed: Duration::from_secs(61),
            model: "fixture".to_owned(),
            changed_files: Vec::new(),
        }
    }

    #[test]
    fn a_report_is_one_line_for_the_user_and_full_for_the_agent() {
        let line = report_line(&report());
        assert!(line.starts_with("◆ Report from \"Audit parser\""), "{line}");
        assert!(
            line.contains("Found two lossy paths. › /reports d2"),
            "{line}"
        );
        let request = follow_up_request(&[report()]);
        assert!(request.contains("Details follow."));
        assert!(request.contains("Report from sub-agent \"Audit parser\" (d2, done"));
    }

    #[test]
    fn the_reports_command_and_its_wake_up() {
        assert!(is_command("/reports"));
        assert!(is_command("/reports d1"));
        assert!(!is_command("/reportsx"));
        super::wake(true);
        assert_eq!(on_break("half typed"), None, "the user's text is kept");
        assert_eq!(on_break(""), Some("/reports continue"));
        assert_eq!(on_break(""), None, "one follow-up per wake");
    }

    #[test]
    fn stopped_sub_agents_are_listed_with_how_to_continue_them() {
        let record = DelegateRecord {
            id: "d4".to_owned(),
            session: "agent-1-1-d4".to_owned(),
            title: "Fix lexer".to_owned(),
            brief: "Fix the lexer's line counting.".to_owned(),
            status: "working".to_owned(),
            steps: vec!["Edited file · src/lexer.rs".to_owned()],
            partial: "Half way".to_owned(),
            ..DelegateRecord::default()
        };
        let lines = stopped_lines(std::slice::from_ref(&record));
        assert_eq!(lines.len(), 2);
        assert!(
            lines[1].contains("d4 \"Fix lexer\" · interrupted"),
            "{}",
            lines[1]
        );
        assert!(lines[1].ends_with("/reports continue d4"));
        let text = record_text(&record);
        assert!(text.contains("Edited file · src/lexer.rs"));
        assert!(text.contains("Half way"));
        assert!(continue_request("d4").contains("continue_agent with id `d4`"));
        assert_eq!(stopped_lines(&[]).len(), 0);
    }
}
