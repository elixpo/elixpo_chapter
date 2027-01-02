//! One view of everything Crumb is running: helper agents, background
//! commands, local agent jobs and, later, long-lived services such as the
//! Discord bot.
//!
//! Each kind keeps being tracked where it already is ([`TeamRegistry`],
//! [`BackgroundJobs`], [`JobStore`]); a [`RunningSource`] reads one of them
//! into [`RunningItem`]s with stable ids, and a [`RunningBoard`] joins the
//! sources. The terminal's `/running` panel and the ACP `_crumb/running`
//! method both show a board's [`RunningSnapshot`], so they agree.

use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Result, bail};
use crumb_agent::{JobState, JobStore, JobSummary};
use crumb_harness::{HelperState, HelperStatus, TeamRegistry};
use crumb_tools::{BackgroundJobs, ForegroundShell, JobRecord, JobStatus};
use serde::Serialize;

/// The active session's id and its background commands, shared between an
/// agent runtime and the views that read it while a turn runs.
pub(crate) type SessionJobsSlot = Arc<Mutex<Option<(String, BackgroundJobs)>>>;

/// What an item is.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RunningKind {
    /// A helper agent from `spawn_agents`, including custom agent types.
    Agent,
    /// A shell command the agent started with `start_background`, moved
    /// to the background from `run_shell`, or running in the foreground.
    Command,
    /// A local agent job (`/jobs`, `/background`).
    Job,
    /// A long-lived service. The Discord bot (#603) registers its own
    /// [`RunningSource`] with this kind through [`RunningBoard::register`].
    #[allow(dead_code, reason = "the Discord bot's source (#603) creates these")]
    Service,
}

impl RunningKind {
    pub(crate) const fn label(self) -> &'static str {
        match self {
            Self::Agent => "agent",
            Self::Command => "command",
            Self::Job => "job",
            Self::Service => "service",
        }
    }
}

/// Where an item stands.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RunningStatus {
    Running,
    WaitingForApproval,
    Done,
    Failed,
    Cancelled,
}

impl RunningStatus {
    /// Still going: it can be stopped, and it counts as running.
    pub(crate) const fn is_active(self) -> bool {
        matches!(self, Self::Running | Self::WaitingForApproval)
    }

    pub(crate) const fn label(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::WaitingForApproval => "needs approval",
            Self::Done => "done",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    pub(crate) const fn symbol(self) -> &'static str {
        match self {
            Self::Running => "●",
            Self::WaitingForApproval => "?",
            Self::Done => "✓",
            Self::Failed => "✗",
            Self::Cancelled => "■",
        }
    }

    /// Sort order: what needs the user first, then what is running.
    const fn rank(self) -> u8 {
        match self {
            Self::WaitingForApproval => 0,
            Self::Running => 1,
            Self::Done | Self::Failed | Self::Cancelled => 2,
        }
    }
}

/// One thing Crumb is running, or ran recently.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunningItem {
    /// Stable for the item's lifetime: `agent:<helper session>`,
    /// `command:<session>:<n>`, `job:<job id>`, or `service:<name>`.
    pub id: String,
    pub kind: RunningKind,
    pub name: String,
    pub status: RunningStatus,
    /// The current step or the last activity line.
    pub activity: String,
    pub elapsed_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<u64>,
    /// The session that started it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// The tool it waits on the user to approve.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval: Option<String>,
    /// An agent's title, without its logo.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The complete brief or task an agent was given.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brief: Option<String>,
    /// The model an agent runs on.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// A foreground `run_shell` command that can move to the background.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub backgroundable: bool,
}

/// Everything on a board at one moment, most urgent first.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
pub(crate) struct RunningSnapshot {
    pub items: Vec<RunningItem>,
}

impl RunningSnapshot {
    /// Items still running or waiting for approval.
    pub(crate) fn active(&self) -> usize {
        self.items
            .iter()
            .filter(|item| item.status.is_active())
            .count()
    }

    pub(crate) fn waiting(&self) -> usize {
        self.items
            .iter()
            .filter(|item| item.status == RunningStatus::WaitingForApproval)
            .count()
    }

    /// Whether anything but the clock changed since `previous`.
    pub(crate) fn differs_from(&self, previous: &Self) -> bool {
        self.items.len() != previous.items.len()
            || self.items.iter().zip(&previous.items).any(|(now, before)| {
                RunningItem {
                    elapsed_ms: before.elapsed_ms,
                    ..now.clone()
                } != *before
            })
    }
}

/// Reads one place that tracks running work.
pub(crate) trait RunningSource: Send + Sync {
    fn items(&self) -> Vec<RunningItem>;
    /// Stops item `id`; `None` when this source does not own it.
    fn stop(&self, id: &str) -> Option<Result<()>>;
    /// Item `id`'s transcript or output; `None` when this source does not own it.
    fn output(&self, id: &str) -> Option<String>;
    /// Moves item `id`, a foreground command, to the background; `None`
    /// when this source does not own it.
    fn background(&self, _id: &str) -> Option<Result<()>> {
        None
    }
    /// Continues item `id`, a sub-agent that failed, was stopped or was cut
    /// off, where it stopped. Returns the line to show; `None` when this
    /// source does not own it.
    fn resume(&self, _id: &str) -> Option<Result<String>> {
        None
    }
}

/// The sources one view reads, joined into one snapshot.
#[derive(Clone, Default)]
pub(crate) struct RunningBoard {
    sources: Vec<Arc<dyn RunningSource>>,
}

impl RunningBoard {
    /// Adds a source. Services that live outside an agent runtime, such as
    /// the Discord bot, register here.
    pub(crate) fn register(&mut self, source: Arc<dyn RunningSource>) {
        self.sources.push(source);
    }

    pub(crate) fn snapshot(&self) -> RunningSnapshot {
        let mut items = self
            .sources
            .iter()
            .flat_map(|source| source.items())
            .collect::<Vec<_>>();
        items.sort_by_key(|item| item.status.rank());
        RunningSnapshot { items }
    }

    /// Stops item `id`.
    ///
    /// # Errors
    ///
    /// Returns an error when no source owns `id` or stopping it fails.
    pub(crate) fn stop(&self, id: &str) -> Result<()> {
        self.sources
            .iter()
            .find_map(|source| source.stop(id))
            .unwrap_or_else(|| Err(anyhow::anyhow!("nothing running has the id `{id}`")))
    }

    /// Stops item `id` for a client that owns only `sessions`: items other
    /// sessions or connections started stay out of its reach.
    ///
    /// # Errors
    ///
    /// Returns an error when the item is unknown, belongs to another
    /// session, has finished, or cannot be stopped.
    pub(crate) fn stop_owned(&self, id: &str, sessions: &[String]) -> Result<()> {
        let item = self.owned_item(id, sessions)?;
        if !item.status.is_active() {
            bail!(
                "`{id}` is {}; there is nothing to stop",
                item.status.label()
            );
        }
        self.stop(id)
    }

    /// Moves item `id`, a foreground `run_shell` command, to the
    /// background: it keeps running as a job.
    ///
    /// # Errors
    ///
    /// Returns an error when no source owns `id`, it is not a foreground
    /// command, or it has already finished.
    pub(crate) fn background(&self, id: &str) -> Result<()> {
        self.sources
            .iter()
            .find_map(|source| source.background(id))
            .unwrap_or_else(|| {
                Err(anyhow::anyhow!(
                    "`{id}` is not a running command that can move to the background"
                ))
            })
    }

    /// [`Self::background`] for a client that owns only `sessions`.
    ///
    /// # Errors
    ///
    /// Returns an error when the item is unknown, belongs to another
    /// session, or cannot move to the background.
    pub(crate) fn background_owned(&self, id: &str, sessions: &[String]) -> Result<()> {
        let item = self.owned_item(id, sessions)?;
        if !item.backgroundable {
            bail!("`{id}` is not a foreground command; only those move to the background");
        }
        self.background(id)
    }

    /// Item `id`, when one of `sessions` started it.
    fn owned_item(&self, id: &str, sessions: &[String]) -> Result<RunningItem> {
        let snapshot = self.snapshot();
        let Some(item) = snapshot.items.into_iter().find(|item| item.id == id) else {
            bail!("nothing running has the id `{id}`");
        };
        if !item
            .session_id
            .as_ref()
            .is_some_and(|session| sessions.contains(session))
        {
            bail!("`{id}` was not started by this connection's sessions");
        }
        Ok(item)
    }

    pub(crate) fn output(&self, id: &str) -> Option<String> {
        self.sources.iter().find_map(|source| source.output(id))
    }

    /// Continues item `id`, a sub-agent that stopped before it finished.
    ///
    /// # Errors
    ///
    /// Returns an error when `id` is not a sub-agent that can be continued.
    pub(crate) fn resume(&self, id: &str) -> Result<String> {
        self.sources
            .iter()
            .find_map(|source| source.resume(id))
            .unwrap_or_else(|| {
                Err(anyhow::anyhow!(
                    "only a sub-agent that failed or was stopped can be continued"
                ))
            })
    }
}

/// The terminal's board: the runtime's helpers and background commands,
/// and the workspace's local jobs. (The Discord bot from #603 adds its
/// source here with [`RunningBoard::register`] once it lands.)
pub(crate) fn terminal_board(
    map: Option<&crate::agent_runtime::AgentMapSource>,
    workspace: &Path,
) -> RunningBoard {
    let mut board = RunningBoard::default();
    if let Some(map) = map {
        for source in map.running_sources() {
            board.register(source);
        }
    }
    board.register(Arc::new(LocalJobSource::new(workspace.to_path_buf())));
    board
}

fn active_session(slot: &SessionJobsSlot) -> Option<(String, BackgroundJobs)> {
    slot.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone()
}

fn duration_ms(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, duration_ms)
}

/// A helper's status from what its registry knows.
pub(crate) fn helper_status(
    state: HelperState,
    approval: bool,
    stop_requested: bool,
) -> RunningStatus {
    match state {
        HelperState::Working if approval => RunningStatus::WaitingForApproval,
        HelperState::Working => RunningStatus::Running,
        HelperState::Done => RunningStatus::Done,
        HelperState::Failed if stop_requested => RunningStatus::Cancelled,
        HelperState::Failed => RunningStatus::Failed,
    }
}

/// Helper agents from a runtime's [`TeamRegistry`].
pub(crate) struct HelperSource {
    team: TeamRegistry,
    session: SessionJobsSlot,
}

impl HelperSource {
    pub(crate) fn new(team: TeamRegistry, session: SessionJobsSlot) -> Self {
        Self { team, session }
    }

    fn item_id(helper: &HelperStatus) -> String {
        helper.session.as_ref().map_or_else(
            || format!("agent:{}-{}", std::process::id(), helper.id),
            |session| format!("agent:{session}"),
        )
    }

    fn find(&self, id: &str) -> Option<HelperStatus> {
        if !id.starts_with("agent:") {
            return None;
        }
        self.team
            .snapshot()
            .into_iter()
            .find(|helper| Self::item_id(helper) == id)
    }
}

impl RunningSource for HelperSource {
    fn items(&self) -> Vec<RunningItem> {
        let session = active_session(&self.session).map(|(session, _)| session);
        self.team
            .snapshot()
            .into_iter()
            .map(|helper| RunningItem {
                id: Self::item_id(&helper),
                kind: RunningKind::Agent,
                name: format!("{} {}", helper.logo, helper.name),
                status: helper_status(
                    helper.state,
                    helper.awaiting_approval.is_some(),
                    helper.stop_requested,
                ),
                activity: helper.activity.clone(),
                elapsed_ms: duration_ms(helper.elapsed()),
                tokens: Some(helper.tokens),
                session_id: session.clone(),
                approval: helper.awaiting_approval.clone(),
                title: Some(helper.name.clone()),
                brief: Some(helper.task.clone()),
                model: helper.model.clone(),
                backgroundable: false,
            })
            .collect()
    }

    fn stop(&self, id: &str) -> Option<Result<()>> {
        let helper = self.find(id)?;
        Some(if self.team.stop(helper.id) {
            Ok(())
        } else {
            Err(anyhow::anyhow!("{} has already finished", helper.name))
        })
    }

    fn output(&self, id: &str) -> Option<String> {
        let helper = self.find(id)?;
        let mut text = format!(
            "{} {} · {}\ntask: {}\n{} tokens",
            helper.logo,
            helper.name,
            helper_status(
                helper.state,
                helper.awaiting_approval.is_some(),
                helper.stop_requested
            )
            .label(),
            helper.task,
            helper.tokens
        );
        if let Some(session) = &helper.session {
            let _ = write!(text, "\nsession: {session}");
        }
        if !helper.history.is_empty() {
            text.push_str("\n\nActivity:");
            for line in &helper.history {
                let _ = write!(text, "\n  {line}");
            }
        }
        if let Some(report) = &helper.report {
            let _ = write!(text, "\n\nReport:\n{report}");
        }
        Some(text)
    }
}

/// A background command's status.
pub(crate) fn command_status(status: &JobStatus) -> RunningStatus {
    match status {
        JobStatus::Running => RunningStatus::Running,
        JobStatus::Exited { code: Some(0) } => RunningStatus::Done,
        JobStatus::Exited { .. } => RunningStatus::Failed,
        JobStatus::Stopped { .. } | JobStatus::Interrupted => RunningStatus::Cancelled,
    }
}

/// The active session's `start_background` commands.
pub(crate) struct CommandSource {
    slot: SessionJobsSlot,
}

impl CommandSource {
    pub(crate) fn new(slot: SessionJobsSlot) -> Self {
        Self { slot }
    }

    /// The command number of `id` when it belongs to the active session.
    fn number(&self, id: &str) -> Option<(u32, BackgroundJobs)> {
        let (session, jobs) = active_session(&self.slot)?;
        let number = id
            .strip_prefix("command:")?
            .strip_prefix(session.as_str())?
            .strip_prefix(':')?
            .parse()
            .ok()?;
        Some((number, jobs))
    }

    /// The foreground command number of `id` (`shell:<session>:<n>`) when
    /// it belongs to the active session.
    fn foreground_number(&self, id: &str) -> Option<(u64, BackgroundJobs)> {
        let (session, jobs) = active_session(&self.slot)?;
        let number = id
            .strip_prefix("shell:")?
            .strip_prefix(session.as_str())?
            .strip_prefix(':')?
            .parse()
            .ok()?;
        Some((number, jobs))
    }
}

/// A command shortened to one readable line for notes and lists.
pub(crate) fn short_command(command: &str) -> String {
    const MAX: usize = 60;
    let line = command.lines().next().unwrap_or_default().trim();
    if line.chars().count() <= MAX && !command.trim().contains('\n') {
        return line.to_owned();
    }
    let mut short = line.chars().take(MAX - 1).collect::<String>();
    short.push('…');
    short
}

/// A `run_shell` command running in the foreground of the active turn.
fn foreground_item(session: &str, shell: &ForegroundShell) -> RunningItem {
    RunningItem {
        id: format!("shell:{session}:{}", shell.id),
        kind: RunningKind::Command,
        name: short_command(&shell.command),
        status: RunningStatus::Running,
        activity: "running in the foreground".to_owned(),
        elapsed_ms: duration_ms(shell.elapsed),
        tokens: None,
        session_id: Some(session.to_owned()),
        approval: None,
        title: None,
        brief: None,
        model: None,
        backgroundable: true,
    }
}

fn command_item(session: &str, jobs: &BackgroundJobs, record: JobRecord) -> RunningItem {
    let now = now_ms() / 1000;
    let finished = record.finished_unix.unwrap_or(now);
    let status = command_status(&record.status);
    let activity = match &record.status {
        JobStatus::Running => jobs
            .last_output_line(record.id)
            .unwrap_or_else(|| record.command.clone()),
        JobStatus::Interrupted => "interrupted when Crumb last exited".to_owned(),
        // How it ended: who stopped it or its exit, and its last line.
        _ => ended_activity(&record),
    };
    RunningItem {
        id: format!("command:{session}:{}", record.id),
        kind: RunningKind::Command,
        name: record.label,
        status,
        activity,
        elapsed_ms: finished
            .saturating_sub(record.started_unix)
            .saturating_mul(1000),
        tokens: None,
        session_id: Some(session.to_owned()),
        approval: None,
        title: None,
        brief: None,
        model: None,
        backgroundable: false,
    }
}

/// `stopped by you (signal 9) · last: ready`, for a job that ended.
fn ended_activity(record: &JobRecord) -> String {
    let mut activity = record.status.describe();
    if matches!(record.status, JobStatus::Stopped { .. })
        && let Some(exit) = &record.exit
    {
        let _ = write!(activity, " ({exit})");
    }
    if let Some(last) = record.last_lines.last() {
        let _ = write!(activity, " · last: {last}");
    }
    activity
}

impl RunningSource for CommandSource {
    fn items(&self) -> Vec<RunningItem> {
        let Some((session, jobs)) = active_session(&self.slot) else {
            return Vec::new();
        };
        let mut items = jobs
            .foreground_commands()
            .iter()
            .map(|shell| foreground_item(&session, shell))
            .collect::<Vec<_>>();
        items.extend(
            jobs.records()
                .into_iter()
                .map(|record| command_item(&session, &jobs, record)),
        );
        items
    }

    fn stop(&self, id: &str) -> Option<Result<()>> {
        if self.foreground_number(id).is_some() {
            return Some(Err(anyhow::anyhow!(
                "a foreground command stops with its turn: cancel the turn, or move it to the background first"
            )));
        }
        let (number, jobs) = self.number(id)?;
        Some(jobs.stop_by_user(number).map(|_| ()))
    }

    fn background(&self, id: &str) -> Option<Result<()>> {
        let (number, jobs) = self.foreground_number(id)?;
        Some(if jobs.move_to_background(Some(number)) > 0 {
            Ok(())
        } else {
            Err(anyhow::anyhow!("that command has already finished"))
        })
    }

    fn output(&self, id: &str) -> Option<String> {
        if let Some((number, jobs)) = self.foreground_number(id) {
            let shell = jobs
                .foreground_commands()
                .into_iter()
                .find(|shell| shell.id == number)?;
            return Some(format!(
                "command: {}\nrunning in the foreground for {}\n\nIts output shows when it finishes. Move it to the background to follow it here.",
                shell.command,
                crate::elapsed_label(shell.elapsed)
            ));
        }
        let (number, jobs) = self.number(id)?;
        let record = jobs
            .records()
            .into_iter()
            .find(|record| record.id == number)?;
        let tail = jobs.output_tail(number, 400).unwrap_or_default();
        let status = match record.status {
            JobStatus::Running => "running".to_owned(),
            _ => ended_activity(&record),
        };
        Some(format!(
            "command: {}\n{}\n\n{}",
            record.command,
            status,
            if tail.trim().is_empty() {
                "(no output yet)"
            } else {
                tail.as_str()
            }
        ))
    }
}

/// A local agent job's status.
pub(crate) fn local_job_status(state: &JobState) -> RunningStatus {
    match state {
        JobState::Queued | JobState::Running { .. } | JobState::CancellationRequested { .. } => {
            RunningStatus::Running
        }
        JobState::Completed { .. } => RunningStatus::Done,
        JobState::Failed { .. } => RunningStatus::Failed,
        JobState::Cancelled { .. } => RunningStatus::Cancelled,
    }
}

fn local_job_item(job: &JobSummary) -> RunningItem {
    let (activity, from, to) = match &job.state {
        JobState::Queued => ("queued".to_owned(), job.created_at_ms, now_ms()),
        JobState::Running { started_at_ms, .. } => ("running".to_owned(), *started_at_ms, now_ms()),
        JobState::CancellationRequested { .. } => {
            ("cancelling".to_owned(), job.created_at_ms, now_ms())
        }
        JobState::Completed { finished_at_ms } => {
            ("completed".to_owned(), job.created_at_ms, *finished_at_ms)
        }
        JobState::Failed { finished_at_ms, .. } => {
            ("failed".to_owned(), job.created_at_ms, *finished_at_ms)
        }
        JobState::Cancelled { finished_at_ms } => {
            ("cancelled".to_owned(), job.created_at_ms, *finished_at_ms)
        }
    };
    RunningItem {
        id: format!("job:{}", job.id.as_str()),
        kind: RunningKind::Job,
        name: format!("job {}", job.id.as_str()),
        status: local_job_status(&job.state),
        activity,
        elapsed_ms: to.saturating_sub(from),
        tokens: None,
        // A local job runs its own session; no session of a client owns it.
        session_id: None,
        approval: None,
        title: None,
        brief: None,
        model: None,
        backgroundable: false,
    }
}

/// Local agent jobs in a workspace's `.crumb/jobs`.
pub(crate) struct LocalJobSource {
    store: JobStore,
}

impl LocalJobSource {
    /// Jobs shown at most; the newest come first.
    const LIMIT: usize = 20;

    pub(crate) fn new(workspace: PathBuf) -> Self {
        Self {
            store: JobStore::new(workspace),
        }
    }
}

impl RunningSource for LocalJobSource {
    fn items(&self) -> Vec<RunningItem> {
        self.store
            .list()
            .unwrap_or_default()
            .iter()
            .take(Self::LIMIT)
            .map(local_job_item)
            .collect()
    }

    fn stop(&self, id: &str) -> Option<Result<()>> {
        let job = id.strip_prefix("job:")?;
        Some(self.store.request_cancel(job).map(|_| ()))
    }

    fn output(&self, id: &str) -> Option<String> {
        let job = id.strip_prefix("job:")?;
        Some(match self.store.inspect(job) {
            Ok(summary) => serde_json::to_string_pretty(&summary)
                .unwrap_or_else(|error| format!("could not show job {job}: {error}")),
            Err(error) => format!("could not read job {job}: {error:#}"),
        })
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::sync::{Arc, Mutex};

    use anyhow::Result;
    use crumb_agent::JobState;
    use crumb_harness::HelperState;
    use crumb_tools::JobStatus;

    use super::{
        RunningBoard, RunningItem, RunningKind, RunningSnapshot, RunningSource, RunningStatus,
        command_status, helper_status, local_job_status,
    };

    /// A registry the test controls: its items, and the ids it was asked to stop.
    #[derive(Default)]
    pub(crate) struct FakeSource {
        pub items: Mutex<Vec<RunningItem>>,
        pub stopped: Mutex<Vec<String>>,
        pub backgrounded: Mutex<Vec<String>>,
    }

    impl RunningSource for FakeSource {
        fn items(&self) -> Vec<RunningItem> {
            self.items.lock().unwrap().clone()
        }

        fn stop(&self, id: &str) -> Option<Result<()>> {
            let mut items = self.items.lock().unwrap();
            let item = items.iter_mut().find(|item| item.id == id)?;
            item.status = RunningStatus::Cancelled;
            self.stopped.lock().unwrap().push(id.to_owned());
            Some(Ok(()))
        }

        fn output(&self, id: &str) -> Option<String> {
            self.items
                .lock()
                .unwrap()
                .iter()
                .any(|item| item.id == id)
                .then(|| format!("output of {id}"))
        }

        fn background(&self, id: &str) -> Option<Result<()>> {
            let mut items = self.items.lock().unwrap();
            let index = items
                .iter()
                .position(|item| item.id == id && item.backgroundable)?;
            items.remove(index);
            self.backgrounded.lock().unwrap().push(id.to_owned());
            Some(Ok(()))
        }
    }

    pub(crate) fn item(id: &str, status: RunningStatus, session: Option<&str>) -> RunningItem {
        RunningItem {
            id: id.to_owned(),
            kind: RunningKind::Agent,
            name: format!("◆ {id}"),
            status,
            activity: "Reading · read_file".to_owned(),
            elapsed_ms: 1_500,
            tokens: Some(1_200),
            session_id: session.map(str::to_owned),
            approval: (status == RunningStatus::WaitingForApproval).then(|| "edit_file".to_owned()),
            title: None,
            brief: None,
            model: None,
            backgroundable: false,
        }
    }

    pub(crate) fn fake(items: Vec<RunningItem>) -> Arc<FakeSource> {
        Arc::new(FakeSource {
            items: Mutex::new(items),
            stopped: Mutex::default(),
            backgrounded: Mutex::default(),
        })
    }

    #[test]
    fn a_snapshot_joins_sources_with_what_needs_the_user_first() {
        let helpers = fake(vec![
            item("agent:a", RunningStatus::Done, Some("s1")),
            item("agent:b", RunningStatus::Running, Some("s1")),
        ]);
        let commands = fake(vec![
            item(
                "command:s1:1",
                RunningStatus::WaitingForApproval,
                Some("s1"),
            ),
            item("command:s1:2", RunningStatus::Failed, Some("s1")),
        ]);
        let mut board = RunningBoard::default();
        board.register(helpers);
        board.register(commands);
        let snapshot = board.snapshot();
        let ids = snapshot
            .items
            .iter()
            .map(|item| item.id.as_str())
            .collect::<Vec<_>>();
        assert_eq!(ids, ["command:s1:1", "agent:b", "agent:a", "command:s1:2"]);
        assert_eq!(snapshot.active(), 2);
        assert_eq!(snapshot.waiting(), 1);
        assert_eq!(
            board.output("agent:a").as_deref(),
            Some("output of agent:a")
        );
        assert!(board.output("agent:zzz").is_none());
        let json = serde_json::to_value(&snapshot.items[0]).unwrap();
        assert_eq!(json["status"], "waiting_for_approval");
        assert_eq!(json["kind"], "agent");
        assert_eq!(json["elapsedMs"], 1_500);
        assert_eq!(json["sessionId"], "s1");
        assert_eq!(json["approval"], "edit_file");
    }

    #[test]
    fn only_real_changes_count_as_a_change() {
        let before = RunningSnapshot {
            items: vec![item("agent:a", RunningStatus::Running, None)],
        };
        let mut ticked = before.clone();
        ticked.items[0].elapsed_ms += 500;
        assert!(!ticked.differs_from(&before));
        let mut moved = ticked.clone();
        moved.items[0].activity = "Editing".to_owned();
        assert!(moved.differs_from(&before));
        assert!(RunningSnapshot::default().differs_from(&before));
    }

    #[test]
    fn statuses_follow_each_tracker() {
        assert_eq!(
            helper_status(HelperState::Working, false, false),
            RunningStatus::Running
        );
        assert_eq!(
            helper_status(HelperState::Working, true, false),
            RunningStatus::WaitingForApproval
        );
        assert_eq!(
            helper_status(HelperState::Working, false, true),
            RunningStatus::Running,
            "a helper keeps running until it notices the stop"
        );
        assert_eq!(
            helper_status(HelperState::Done, false, false),
            RunningStatus::Done
        );
        assert_eq!(
            helper_status(HelperState::Failed, false, false),
            RunningStatus::Failed
        );
        assert_eq!(
            helper_status(HelperState::Failed, false, true),
            RunningStatus::Cancelled
        );

        assert_eq!(command_status(&JobStatus::Running), RunningStatus::Running);
        assert_eq!(
            command_status(&JobStatus::Exited { code: Some(0) }),
            RunningStatus::Done
        );
        assert_eq!(
            command_status(&JobStatus::Exited { code: Some(2) }),
            RunningStatus::Failed
        );
        assert_eq!(
            command_status(&JobStatus::Exited { code: None }),
            RunningStatus::Failed
        );
        assert_eq!(
            command_status(&JobStatus::Stopped {
                reason: "x".to_owned(),
                by: None
            }),
            RunningStatus::Cancelled
        );
        assert_eq!(
            command_status(&JobStatus::Interrupted),
            RunningStatus::Cancelled
        );

        assert_eq!(local_job_status(&JobState::Queued), RunningStatus::Running);
        assert_eq!(
            local_job_status(&JobState::CancellationRequested {
                requested_at_ms: 1,
                process_id: 2
            }),
            RunningStatus::Running
        );
        assert_eq!(
            local_job_status(&JobState::Completed { finished_at_ms: 1 }),
            RunningStatus::Done
        );
        assert_eq!(
            local_job_status(&JobState::Failed {
                finished_at_ms: 1,
                error_digest: String::new()
            }),
            RunningStatus::Failed
        );
        assert_eq!(
            local_job_status(&JobState::Cancelled { finished_at_ms: 1 }),
            RunningStatus::Cancelled
        );
        assert!(RunningStatus::WaitingForApproval.is_active());
        assert!(!RunningStatus::Cancelled.is_active());
    }

    #[test]
    fn a_client_can_stop_only_its_own_sessions_items() {
        let source = fake(vec![
            item("agent:mine", RunningStatus::Running, Some("s1")),
            item("agent:theirs", RunningStatus::Running, Some("s9")),
            item("job:local", RunningStatus::Running, None),
            item("agent:done", RunningStatus::Done, Some("s1")),
        ]);
        let mut board = RunningBoard::default();
        board.register(Arc::clone(&source) as Arc<dyn RunningSource>);
        let mine = ["s1".to_owned()];
        board
            .stop_owned("agent:mine", &mine)
            .expect("own item stops");
        let theirs = board.stop_owned("agent:theirs", &mine).unwrap_err();
        assert!(
            theirs
                .to_string()
                .contains("not started by this connection"),
            "{theirs}"
        );
        assert!(board.stop_owned("job:local", &mine).is_err());
        assert!(board.stop_owned("agent:done", &mine).is_err());
        assert!(board.stop_owned("agent:nope", &mine).is_err());
        assert_eq!(*source.stopped.lock().unwrap(), ["agent:mine"]);
        // The terminal owns everything it shows.
        board.stop("agent:theirs").expect("terminal stop");
    }

    /// A foreground `run_shell` command of session `session`.
    pub(crate) fn shell_item(id: &str, session: &str) -> RunningItem {
        RunningItem {
            kind: RunningKind::Command,
            name: "cargo build".to_owned(),
            activity: "running in the foreground".to_owned(),
            tokens: None,
            backgroundable: true,
            ..item(id, RunningStatus::Running, Some(session))
        }
    }

    #[test]
    fn a_client_can_move_only_its_own_foreground_commands_to_the_background() {
        let source = fake(vec![
            shell_item("shell:s1:1", "s1"),
            shell_item("shell:s9:1", "s9"),
            item("agent:mine", RunningStatus::Running, Some("s1")),
        ]);
        let mut board = RunningBoard::default();
        board.register(Arc::clone(&source) as Arc<dyn RunningSource>);
        let json = serde_json::to_value(&board.snapshot().items).unwrap();
        assert_eq!(json[0]["backgroundable"], true);
        assert!(json[2].get("backgroundable").is_none(), "{json}");

        let mine = ["s1".to_owned()];
        board
            .background_owned("shell:s1:1", &mine)
            .expect("own command moves");
        let agent = board.background_owned("agent:mine", &mine).unwrap_err();
        assert!(
            agent.to_string().contains("not a foreground command"),
            "{agent}"
        );
        let theirs = board.background_owned("shell:s9:1", &mine).unwrap_err();
        assert!(
            theirs
                .to_string()
                .contains("not started by this connection"),
            "{theirs}"
        );
        assert!(board.background_owned("shell:s1:1", &mine).is_err(), "gone");
        assert_eq!(*source.backgrounded.lock().unwrap(), ["shell:s1:1"]);
        assert!(board.background("agent:mine").is_err());
    }

    #[test]
    fn commands_are_shortened_to_one_line() {
        assert_eq!(super::short_command("  cargo build  "), "cargo build");
        assert_eq!(super::short_command("make\nmake test"), "make…");
        let long = "x".repeat(80);
        let short = super::short_command(&long);
        assert_eq!(short.chars().count(), 60);
        assert!(short.ends_with('…'));
    }

    #[test]
    fn a_stopped_command_says_who_stopped_it_and_its_last_line() {
        let record = crumb_tools::JobRecord {
            id: 2,
            label: "dev server".to_owned(),
            command: "npm run dev".to_owned(),
            started_unix: 100,
            finished_unix: Some(165),
            status: JobStatus::Stopped {
                reason: "stopped by the user".to_owned(),
                by: Some(crumb_tools::StoppedBy::User),
            },
            log: std::path::PathBuf::from("job-2.log"),
            exit: Some("signal 9".to_owned()),
            last_lines: vec!["compiled".to_owned(), "ready on :3000".to_owned()],
            moved: true,
        };
        assert_eq!(
            super::ended_activity(&record),
            "stopped by you (signal 9) · last: ready on :3000"
        );
        assert_eq!(
            record.status_line(),
            "job 2 · dev server · stopped by you after 1m 05s (signal 9) · last: ready on :3000"
        );
    }

    #[test]
    fn helpers_from_a_real_registry_become_items() {
        let team = crumb_harness::TeamRegistry::default();
        let slot: super::SessionJobsSlot = Arc::default();
        let source = super::HelperSource::new(team, slot);
        assert_eq!(source.items().len(), 0);
        assert!(source.stop("agent:none").is_none());
        assert!(source.stop("command:s:1").is_none());
    }

    #[test]
    fn local_jobs_of_an_empty_workspace_are_none() {
        let workspace = tempfile::tempdir().unwrap();
        let source = super::LocalJobSource::new(workspace.path().to_path_buf());
        assert_eq!(source.items().len(), 0);
        assert!(source.stop("agent:x").is_none());
        assert_eq!(RunningKind::Service.label(), "service");
    }
}
