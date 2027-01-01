//! The terminal and editor side of background sub-agents.
//!
//! The board itself lives in [`crumb_harness::DelegationBoard`]. This module
//! wakes the idle prompt when a report arrives, runs the follow-up turn
//! (`/reports continue`), shows reports (`/reports`, `/reports <id>`),
//! routes requests sent while the main agent is busy, and builds the agent
//! entries editors receive in `_meta["com.elixpo.crumb/agents"]`.

use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use anyhow::Result;
use crumb_agent::{DelegationSettings, InputRoute, RouteDecision, RouteReason};
use crumb_harness::{
    AgentReport, DelegateRequest, DelegateStatus, DelegationBoard, DelegationLimits,
    DelegationNotice, HelperState, Intake, TeamRegistry, triage,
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

/// Runs `/reports`, `/reports <id>` and `/reports continue`.
pub(crate) fn run(command: &str, context: &mut InputContext<'_>) -> Result<()> {
    let argument = command.strip_prefix(COMMAND).unwrap_or_default().trim();
    let Some(board) = context
        .agent_runtime
        .as_ref()
        .map(|runtime| runtime.delegation().clone())
    else {
        writeln!(
            context.writer,
            "◆ No sub-agents have run in this session yet."
        )?;
        return Ok(());
    };
    match argument {
        "" => list(&board, context.writer),
        "continue" => continue_with_reports(&board, context),
        id => show(&board, id, context.writer),
    }
}

fn list(board: &DelegationBoard, writer: &mut dyn Write) -> Result<()> {
    let agents = board.snapshot();
    if agents.is_empty() {
        writeln!(writer, "◆ No sub-agents have run in this session yet.")?;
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

fn show(board: &DelegationBoard, id: &str, writer: &mut dyn Write) -> Result<()> {
    let Some(agent) = board.status(id) else {
        writeln!(writer, "◆ No sub-agent `{id}`; /reports lists them.")?;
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
    Ok(())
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
                    HelperState::Failed => "failed",
                },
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

    use super::{follow_up_request, is_command, on_break, report_line};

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
}
