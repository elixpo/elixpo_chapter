//! Bounded parallel agents exposed as one native tool.
//!
//! Agents are read-only by default. With `access: "write"` each one may edit
//! files and run commands in its own scope; every such action goes through
//! the parent's approval broker, so the user approves helpers the same way
//! they approve the main agent.
//!
//! In a git repository, and when a [`WriteToolFactory`] is configured, each
//! write helper works in its own git worktree. Its changes are applied to the
//! workspace as soon as it finishes, so siblings cannot overwrite each other;
//! changes that no longer apply are saved as a patch and reported.

use std::fmt::Write as _;
use std::num::NonZeroUsize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use crumb_agent::{
    AgentMode, AgentSession, ApprovalBroker, ApprovalDecision, ApprovalRequest, CancellationToken,
    DenyAllApprovals, OUTSIDE_ACCESS, RiskClass, SessionId, SessionJournal, ToolDescriptor,
    ToolHandler, ToolHost, ToolOutput, ToolTransport, tool_activity_label,
};
use crumb_llm::{LlmProvider, TokenUsage};
use serde_json::{Value, json};

use crate::custom_agents::{CustomAgent, CustomAgentSet, narrow_tools};
use crate::worktree::{HelperWorktree, MergeOutcome};
use crate::{
    EventSink, HarnessError, HarnessEvent, HarnessLimits, HarnessOutcome, HarnessTurn,
    NativeHarness, SubAgentReport, TeamRegistry, ToolHooks,
};

/// Builds the write tool set rooted at a helper's own worktree.
pub type WriteToolFactory = Arc<dyn Fn(&Path) -> Result<ToolHost> + Send + Sync>;

const SPAWN_AGENTS: &str = "spawn_agents";
const PROPOSE_MEMORY: &str = "propose_memory";
const NAMES: [&str; 10] = [
    "Koi", "Nyx", "Rune", "Echo", "Lux", "Mica", "Rook", "Zed", "Ivo", "Pax",
];
const LOGOS: [&str; 4] = ["◆", "●", "▲", "■"];
const HARD_MAX_AGENTS: usize = 10;
/// Helpers running at once unless the request asks for more; the rest queue.
pub const DEFAULT_RUNNING_AGENTS: usize = 4;
/// Tools that stay with the parent: helpers cannot spawn helpers, ask the
/// user directly, edit the parent's task list, or own background jobs.
pub(crate) const PARENT_ONLY_TOOLS: [&str; 15] = [
    SPAWN_AGENTS,
    crate::delegation::DELEGATE,
    crate::delegation::MESSAGE_AGENT,
    crate::delegation::STOP_AGENT,
    crate::delegation::CONTINUE_AGENT,
    // Helpers only get their own review-only version.
    PROPOSE_MEMORY,
    "ask_user",
    "update_tasks",
    "start_background",
    "check_background",
    "stop_background",
    "send_background_input",
    "send_peer_message",
    "share_peer_file",
    "list_peer_agents",
];
const MAX_AGENT_NAME_BYTES: usize = 32;
const MAX_AGENT_LOGO_BYTES: usize = 16;
static NEXT_TEAM: AtomicU64 = AtomicU64::new(1);

/// Hard ceilings for one parallel-analysis request.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ParallelAgentLimits {
    pub max_agents: NonZeroUsize,
    pub max_task_bytes: NonZeroUsize,
    pub max_result_bytes: NonZeroUsize,
}

impl Default for ParallelAgentLimits {
    fn default() -> Self {
        Self {
            max_agents: NonZeroUsize::new(HARD_MAX_AGENTS).expect("constant is non-zero"),
            max_task_bytes: NonZeroUsize::new(8 * 1024).expect("constant is non-zero"),
            max_result_bytes: NonZeroUsize::new(16 * 1024).expect("constant is non-zero"),
        }
    }
}

/// Provider and session settings inherited by read-only subagents.
#[derive(Clone)]
pub struct ParallelAgentConfig {
    pub workspace: PathBuf,
    pub journal_root: PathBuf,
    pub model: String,
    pub max_output_tokens: Option<u32>,
    pub harness_limits: HarnessLimits,
    pub team_limits: ParallelAgentLimits,
    /// The parent's approval broker. Without one, only read-only teams run.
    pub approvals: Option<Arc<dyn ApprovalBroker>>,
    /// Live helper status for the agent map.
    pub registry: Option<TeamRegistry>,
    /// The parent's project instruction files, shared with every helper.
    pub project_instructions: Vec<String>,
    /// Tools for a write helper's worktree. Without it, write helpers share
    /// the workspace.
    pub write_tools_for: Option<WriteToolFactory>,
    /// User-defined agent types the model may pick per assignment.
    pub custom_agents: CustomAgentSet,
    /// The parent's hooks, told when each helper finishes.
    pub hooks: Option<Arc<dyn ToolHooks>>,
    /// Told the model and tokens of each helper's turn.
    pub record_usage: Option<UsageRecorder>,
    /// Gives a helper its own `propose_memory`, when the parent has that tool.
    pub memory_proposals: Option<MemoryProposalRegistrar>,
    /// Told the name of each tool a helper requests, before it runs.
    pub on_tool: Option<ToolObserver>,
}

/// Lets the parent see which tools its helpers use.
pub type ToolObserver = Arc<dyn Fn(&str) + Send + Sync>;

/// Registers a helper's memory proposal tool; entries wait for user review.
pub type MemoryProposalRegistrar = Arc<dyn Fn(&mut ToolHost) -> Result<()> + Send + Sync>;

/// Saves the tokens a model reported.
pub type UsageRecorder = Arc<dyn Fn(&str, TokenUsage) + Send + Sync>;

/// Adds a non-recursive `spawn_agents` tool backed by independent native Harness turns.
///
/// The supplied host is cloned before registration and narrowed to read-only tools,
/// so children cannot mutate the workspace, use network tools, or spawn more agents.
/// The one exception is `memory_proposals`, which only writes to the review queue.
///
/// # Errors
///
/// Returns an error when paths, limits, or model configuration are invalid.
pub fn register_parallel_agent_tool(
    host: &mut ToolHost,
    provider: Arc<dyn LlmProvider>,
    config: ParallelAgentConfig,
) -> Result<()> {
    register_parallel_agent_tool_with_context(host, provider, config, Vec::new())
}

/// [`register_parallel_agent_tool`], with trusted context every helper also
/// receives, such as the parent turn's approved memory.
///
/// # Errors
///
/// As [`register_parallel_agent_tool`].
pub fn register_parallel_agent_tool_with_context(
    host: &mut ToolHost,
    provider: Arc<dyn LlmProvider>,
    config: ParallelAgentConfig,
    shared_context: Vec<String>,
) -> Result<()> {
    if config.team_limits.max_agents.get() > HARD_MAX_AGENTS {
        bail!("parallel agent limit cannot exceed the hard maximum of {HARD_MAX_AGENTS}");
    }
    if config.model.trim().is_empty() {
        bail!("parallel agent model must not be empty");
    }
    let workspace = std::fs::canonicalize(&config.workspace).with_context(|| {
        format!(
            "failed to resolve parallel agent workspace `{}`",
            config.workspace.display()
        )
    })?;
    if !workspace.is_dir() {
        bail!("parallel agent workspace must be a directory");
    }
    std::fs::create_dir_all(&config.journal_root).with_context(|| {
        format!(
            "failed to create parallel agent journal root `{}`",
            config.journal_root.display()
        )
    })?;
    let child_tools = host.read_only();
    let write_tools = host.without(&PARENT_ONLY_TOOLS);
    let known_tools = host
        .tools()
        .map(|descriptor| descriptor.name.clone())
        .chain(std::iter::once(SPAWN_AGENTS.to_owned()))
        .collect();
    let may_propose = host.tools().any(|tool| tool.name == PROPOSE_MEMORY);
    host.register(
        descriptor(config.team_limits, &config.custom_agents.agents),
        Arc::new(ParallelAgentTool {
            provider,
            child_tools,
            write_tools,
            known_tools,
            shared_context,
            config: ParallelAgentConfig {
                workspace,
                memory_proposals: config.memory_proposals.filter(|_| may_propose),
                ..config
            },
        }),
    )
}

struct ParallelAgentTool {
    provider: Arc<dyn LlmProvider>,
    child_tools: ToolHost,
    write_tools: ToolHost,
    /// Every tool name the parent has, for warning about unknown allowlist
    /// entries in custom agent definitions.
    known_tools: std::collections::BTreeSet<String>,
    shared_context: Vec<String>,
    config: ParallelAgentConfig,
}

impl ToolHandler for ParallelAgentTool {
    fn call(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<ToolOutput> {
        self.call_with_progress(arguments, cancellation, &mut |_| {})
    }

    fn call_with_progress(
        &self,
        arguments: &Value,
        cancellation: &CancellationToken,
        progress: &mut dyn FnMut(&str),
    ) -> Result<ToolOutput> {
        match run_team(self, arguments, cancellation, progress) {
            Ok(output) => Ok(output),
            Err(error) if cancellation.is_cancelled() => Err(error),
            Err(error) => Ok(ToolOutput::error(error.to_string())),
        }
    }
}

fn run_team(
    tool: &ParallelAgentTool,
    arguments: &Value,
    cancellation: &CancellationToken,
    progress: &mut dyn FnMut(&str),
) -> Result<ToolOutput> {
    ensure_active(cancellation)?;
    let request = parse_request(
        arguments,
        tool.config.team_limits,
        &tool.config.custom_agents,
    )?;
    let approvals = team_approvals(&tool.config, request.write)?;
    let team = team_id();
    let assignments = request.assignments;
    let mut isolation = if request.write {
        HelperIsolation::prepare(&tool.config, &team, assignments.len(), progress)
    } else {
        HelperIsolation::default()
    };
    let (activity_tx, activity_rx) = mpsc::sync_channel(64);
    let slots = Arc::new(Slots::new(request.parallel));
    let mut workers = Vec::with_capacity(assignments.len());
    let mut notes = Vec::new();
    for (index, assignment) in assignments.iter().cloned().enumerate() {
        let provider = Arc::clone(&tool.provider);
        let mut config = tool.config.clone();
        let (child_tools, warning) = helper_tools(
            tool,
            &isolation,
            index,
            request.write,
            &assignment,
            &mut config,
        )?;
        if let Some(warning) = warning {
            let warning = format!("{} {} · {warning}", assignment.logo, assignment.name);
            progress(&warning);
            notes.push(warning);
        }
        let isolated = isolation.workdir(index).is_some();
        // Stops this helper alone; a cancelled parent turn cancels it too.
        let stop = CancellationToken::default();
        let helper = begin_helper(
            config.registry.as_ref(),
            &assignment,
            request.write,
            (team.as_str(), index),
            &stop,
        );
        if let Some((registry, id)) = &helper {
            registry.update(*id, |status| status.model = Some(config.model.clone()));
        }
        let worker = WorkerSpec {
            team: team.clone(),
            objective: request.objective.clone(),
            assignments: assignments.clone(),
            index,
            role: assignment.agent.as_ref().map(|agent| agent.name.clone()),
            persona: assignment.agent.map(|agent| agent.prompt),
            name: assignment.name,
            logo: assignment.logo,
            task: assignment.task,
            provider,
            tools: child_tools,
            approvals: tracked_approvals(&approvals, helper.as_ref()),
            write: request.write,
            isolated,
            helper,
            config,
            shared_context: tool.shared_context.clone(),
            cancellation: stop.clone(),
            activity: activity_tx.clone(),
        };
        let slots = Arc::clone(&slots);
        workers.push(Some((
            thread::Builder::new()
                .name(format!("crumb-{}", worker.name.to_ascii_lowercase()))
                .spawn(move || {
                    let _slot = slots.acquire(&worker.cancellation);
                    run_worker(worker)
                })
                .context("failed to start parallel agent")?,
            stop,
        )));
    }
    drop(activity_tx);

    let findings = collect_findings(
        workers,
        &activity_rx,
        &mut isolation,
        &tool.config.journal_root,
        &team,
        cancellation,
        progress,
    )?;
    drop(isolation);
    ensure_active(cancellation)?;
    Ok(team_report(
        &team,
        &request.objective,
        &findings,
        &notes,
        tool.config.harness_limits.max_output_bytes.get(),
    ))
}

/// Who decides a team's tool calls. A read-only team may only reach the
/// parent's broker to propose memory or ask for a folder.
fn team_approvals(config: &ParallelAgentConfig, write: bool) -> Result<Arc<dyn ApprovalBroker>> {
    if write {
        return config
            .approvals
            .clone()
            .context("write access needs an approval channel; run a read-only team instead");
    }
    Ok(match &config.approvals {
        Some(parent) => Arc::new(ProposalsOnly(Arc::clone(parent))),
        None => Arc::new(DenyAllApprovals),
    })
}

fn read_helper_may_ask(tool: &str) -> bool {
    tool == PROPOSE_MEMORY || tool == OUTSIDE_ACCESS
}

struct ProposalsOnly(Arc<dyn ApprovalBroker>);

impl ApprovalBroker for ProposalsOnly {
    fn decide(
        &self,
        request: &ApprovalRequest,
        arguments: &Value,
        cancellation: &CancellationToken,
    ) -> ApprovalDecision {
        if read_helper_may_ask(&request.tool) {
            self.0.decide(request, arguments, cancellation)
        } else {
            ApprovalDecision::Deny
        }
    }

    fn denial_message(&self, request: &ApprovalRequest) -> String {
        if read_helper_may_ask(&request.tool) {
            self.0.denial_message(request)
        } else {
            DenyAllApprovals.denial_message(request)
        }
    }
}

/// The tools for helper `index`, narrowed by its custom agent type, with a
/// warning about unknown allowlist entries. Points `config` at the helper's
/// worktree and model.
fn helper_tools(
    tool: &ParallelAgentTool,
    isolation: &HelperIsolation,
    index: usize,
    write: bool,
    assignment: &AgentAssignment,
    config: &mut ParallelAgentConfig,
) -> Result<(ToolHost, Option<String>)> {
    let tools = match isolation.workdir(index) {
        Some(workdir) => {
            config.workspace = workdir.to_path_buf();
            isolation.tools(index, &tool.config)?
        }
        None if write => tool.write_tools.clone(),
        None => tool.child_tools.clone(),
    };
    let (mut tools, warning) = match &assignment.agent {
        Some(agent) => apply_agent_type(agent, &tools, &tool.known_tools, config),
        None => (tools, None),
    };
    // A custom agent's allowlist applies to proposals too.
    let allowed = assignment
        .agent
        .as_ref()
        .and_then(|agent| agent.tools.as_ref())
        .is_none_or(|names| names.iter().any(|name| name == PROPOSE_MEMORY));
    if let Some(register) = &tool.config.memory_proposals
        && allowed
    {
        register(&mut tools)?;
    }
    Ok((tools, warning))
}

/// Applies a custom agent type to one helper: its tool allowlist (which only
/// narrows `tools`) and its model. Returns the helper's tools and a warning
/// about allowlisted names the parent does not have.
fn apply_agent_type(
    agent: &CustomAgent,
    tools: &ToolHost,
    known: &std::collections::BTreeSet<String>,
    config: &mut ParallelAgentConfig,
) -> (ToolHost, Option<String>) {
    if let Some(model) = &agent.model {
        config.model.clone_from(model);
    }
    let Some(allowlist) = &agent.tools else {
        return (tools.clone(), None);
    };
    let (narrowed, unknown) = narrow_tools(tools, allowlist, known);
    let warning = (!unknown.is_empty()).then(|| {
        format!(
            "ignored unknown tools in agent `{}`: {}",
            agent.name,
            unknown.join(", ")
        )
    });
    (narrowed, warning)
}

/// Limits how many of a team's helpers run at once.
struct Slots {
    free: Mutex<usize>,
    released: Condvar,
}

struct Slot<'a>(&'a Slots);

impl Slots {
    fn new(count: usize) -> Self {
        Self {
            free: Mutex::new(count),
            released: Condvar::new(),
        }
    }

    /// Waits for a free slot; a cancelled helper gets `None` and stops at once.
    fn acquire(&self, cancellation: &CancellationToken) -> Option<Slot<'_>> {
        let mut free = self.free.lock().unwrap_or_else(PoisonError::into_inner);
        while *free == 0 {
            if cancellation.is_cancelled() {
                return None;
            }
            free = self
                .released
                .wait_timeout(free, Duration::from_millis(40))
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
        *free -= 1;
        Some(Slot(self))
    }
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        *self.0.free.lock().unwrap_or_else(PoisonError::into_inner) += 1;
        self.0.released.notify_one();
    }
}

/// A running helper's thread and the token that stops it alone.
type Worker = (thread::JoinHandle<Result<Finding>>, CancellationToken);

/// Registers one helper on the agent map with its session id and stop token.
fn begin_helper(
    registry: Option<&TeamRegistry>,
    assignment: &AgentAssignment,
    write: bool,
    (team, index): (&str, usize),
    stop: &CancellationToken,
) -> Option<(TeamRegistry, u64)> {
    let registry = registry?.clone();
    let id = registry.begin(&assignment.name, &assignment.logo, &assignment.task, write);
    registry.attach(id, helper_session_id(team, index), stop.clone());
    Some((registry, id))
}

/// A helper's durable session id. Display names are user-facing Unicode, so
/// the id is generated independently of them.
fn helper_session_id(team: &str, index: usize) -> String {
    format!("agent-{team}-{}", index + 1)
}

/// Marks a helper as waiting while the user decides on one of its actions,
/// so the agent map can point at the pending approval.
struct TrackedApprovals {
    inner: Arc<dyn ApprovalBroker>,
    registry: TeamRegistry,
    id: u64,
}

impl ApprovalBroker for TrackedApprovals {
    fn decide(
        &self,
        request: &crumb_agent::ApprovalRequest,
        arguments: &Value,
        cancellation: &CancellationToken,
    ) -> crumb_agent::ApprovalDecision {
        let tool = request.tool.clone();
        self.registry
            .update(self.id, |helper| helper.awaiting_approval = Some(tool));
        let decision = self.inner.decide(request, arguments, cancellation);
        self.registry
            .update(self.id, |helper| helper.awaiting_approval = None);
        decision
    }
}

fn tracked_approvals(
    approvals: &Arc<dyn ApprovalBroker>,
    helper: Option<&(TeamRegistry, u64)>,
) -> Arc<dyn ApprovalBroker> {
    match helper {
        Some((registry, id)) => Arc::new(TrackedApprovals {
            inner: Arc::clone(approvals),
            registry: registry.clone(),
            id: *id,
        }),
        None => Arc::clone(approvals),
    }
}

/// Waits for the helpers, merging each one's worktree as soon as it finishes,
/// and returns their findings in roster order.
fn collect_findings(
    mut workers: Vec<Option<Worker>>,
    activity_rx: &mpsc::Receiver<String>,
    isolation: &mut HelperIsolation,
    journal_root: &Path,
    team: &str,
    cancellation: &CancellationToken,
    progress: &mut dyn FnMut(&str),
) -> Result<Vec<Finding>> {
    let total = workers.len();
    let mut findings: Vec<Option<Finding>> = workers.iter().map(|_| None).collect();
    let mut reported_active = None;
    loop {
        // Each helper is merged as soon as it finishes, so the parent and
        // later helpers' reports see its changes on the go.
        if cancellation.is_cancelled() {
            for (_, stop) in workers.iter().flatten() {
                stop.cancel();
            }
        }
        for (index, slot) in workers.iter_mut().enumerate() {
            if slot
                .as_ref()
                .is_some_and(|(handle, _)| handle.is_finished())
                && let Some((handle, _)) = slot.take()
            {
                let mut finding = handle
                    .join()
                    .map_err(|_| anyhow::anyhow!("parallel agent worker panicked"))??;
                if !cancellation.is_cancelled()
                    && let Some(outcome) = isolation.merge(index, journal_root, team)
                {
                    progress(&format!(
                        "{} {} · {}",
                        finding.logo,
                        finding.name,
                        outcome.short_label()
                    ));
                    finding.merge = Some(outcome);
                }
                findings[index] = Some(finding);
            }
        }
        let active = workers.iter().filter(|worker| worker.is_some()).count();
        if reported_active != Some(active) {
            progress(&team_progress_label(active, total));
            reported_active = Some(active);
        }
        if active == 0 {
            break;
        }
        match activity_rx.recv_timeout(Duration::from_millis(40)) {
            Ok(label) => progress(&label),
            Err(mpsc::RecvTimeoutError::Timeout | mpsc::RecvTimeoutError::Disconnected) => {}
        }
    }
    while let Ok(label) = activity_rx.try_recv() {
        progress(&label);
    }
    Ok(findings.into_iter().flatten().collect())
}

/// The bounded report the parent reconciles: each agent's finding and the
/// files it changed, plus any `notes` about the team's setup.
fn team_report(
    team: &str,
    objective: &str,
    findings: &[Finding],
    notes: &[String],
    limit: usize,
) -> ToolOutput {
    let reports = findings
        .iter()
        .map(|finding| {
            let changed = match &finding.merge {
                Some(outcome) => format!("\n{}", outcome.summary()),
                None if finding.changed_files.is_empty() => String::new(),
                None => format!("\nchanged files: {}", finding.changed_files.join(", ")),
            };
            format!(
                "{} {} [{}]:\n{}{changed}",
                finding.logo,
                finding.name,
                if finding.failed { "failed" } else { "complete" },
                finding.text
            )
        })
        .collect::<Vec<_>>()
        .join("\n\n");
    let notes = if notes.is_empty() {
        String::new()
    } else {
        format!("\n\nNotes:\n{}", notes.join("\n"))
    };
    let text = bounded_text(
        format!(
            "Team {team} report\nObjective: {objective}\n\n{reports}{notes}\n\nParent action: reconcile agreements, conflicts, and evidence into one final response."
        ),
        limit,
    );
    ToolOutput {
        text,
        structured: Some(json!({
            "team_id": team,
            "objective": objective,
            "status": if findings.iter().any(|finding| finding.failed) { "partial" } else { "complete" },
            "agents": findings.iter().map(|finding| json!({
                "name": finding.name,
                "logo": finding.logo,
                "session_id": finding.session_id,
                "status": if finding.failed { "failed" } else { "complete" },
                "finding": finding.text,
                "changed_files": finding.changed_files,
                "merge": finding.merge.as_ref().map(MergeOutcome::summary),
            })).collect::<Vec<_>>()
        })),
        is_error: findings.iter().any(|finding| finding.failed),
    }
}

struct Finding {
    name: String,
    logo: String,
    session_id: String,
    text: String,
    failed: bool,
    changed_files: Vec<String>,
    /// What happened to the helper's changes when it worked in a worktree.
    merge: Option<MergeOutcome>,
}

/// Worktrees for one write team. Any left over (cancellation, errors) are
/// removed when this is dropped.
#[derive(Default)]
struct HelperIsolation {
    worktrees: Vec<Option<HelperWorktree>>,
    /// The team's folder under the temp directory, removed at the end.
    folder: Option<PathBuf>,
}

impl HelperIsolation {
    /// Creates one worktree per helper when the workspace is a git
    /// repository and a tool factory is configured; otherwise helpers share
    /// the workspace as before.
    fn prepare(
        config: &ParallelAgentConfig,
        team: &str,
        count: usize,
        progress: &mut dyn FnMut(&str),
    ) -> Self {
        let Some(top) = config
            .write_tools_for
            .as_ref()
            .and_then(|_| crate::worktree::repository_top(&config.workspace))
        else {
            return Self::default();
        };
        crate::worktree::prune(&top);
        let parent = std::env::temp_dir().join("crumb-helpers").join(team);
        let mut isolation = Self {
            worktrees: Vec::new(),
            folder: Some(parent.clone()),
        };
        for index in 0..count {
            match HelperWorktree::create(
                &config.workspace,
                &top,
                &parent,
                &format!("agent-{}", index + 1),
            ) {
                Ok(worktree) => isolation.worktrees.push(Some(worktree)),
                Err(error) => {
                    progress(&format!(
                        "Helpers share the workspace (no worktree: {error})"
                    ));
                    return Self::default();
                }
            }
        }
        isolation
    }

    fn workdir(&self, index: usize) -> Option<&Path> {
        self.worktrees
            .get(index)
            .and_then(Option::as_ref)
            .map(|worktree| worktree.workdir.as_path())
    }

    fn tools(&self, index: usize, config: &ParallelAgentConfig) -> Result<ToolHost> {
        let workdir = self.workdir(index).context("helper worktree is missing")?;
        let factory = config
            .write_tools_for
            .as_ref()
            .context("helper tool factory is missing")?;
        Ok(factory(workdir)?.without(&PARENT_ONLY_TOOLS))
    }

    /// Applies helper `index`'s changes to the workspace now.
    fn merge(&mut self, index: usize, journal_root: &Path, team: &str) -> Option<MergeOutcome> {
        let worktree = self.worktrees.get_mut(index)?.take()?;
        let patch = journal_root.join(format!("{team}-agent-{}.patch", index + 1));
        Some(
            worktree
                .merge_into_workspace(&patch)
                .unwrap_or_else(|error| MergeOutcome::Conflict {
                    files: Vec::new(),
                    patch,
                    reason: error.to_string(),
                }),
        )
    }
}

impl Drop for HelperIsolation {
    fn drop(&mut self) {
        for worktree in self.worktrees.iter_mut().filter_map(Option::take) {
            worktree.remove();
        }
        // Only removes the folder once it is empty, never helper work.
        if let Some(folder) = self.folder.take() {
            let _ = std::fs::remove_dir(folder);
        }
    }
}

struct WorkerSpec {
    team: String,
    objective: String,
    assignments: Vec<AgentAssignment>,
    index: usize,
    name: String,
    logo: String,
    task: String,
    /// The custom agent type's name.
    role: Option<String>,
    /// A custom agent type's instructions.
    persona: Option<String>,
    provider: Arc<dyn LlmProvider>,
    tools: ToolHost,
    approvals: Arc<dyn ApprovalBroker>,
    write: bool,
    /// The helper works in its own worktree.
    isolated: bool,
    helper: Option<(TeamRegistry, u64)>,
    config: ParallelAgentConfig,
    shared_context: Vec<String>,
    cancellation: CancellationToken,
    activity: SyncSender<String>,
}

fn run_worker(worker: WorkerSpec) -> Result<Finding> {
    let WorkerSpec {
        team,
        objective,
        assignments,
        index,
        name,
        logo,
        task,
        role,
        persona,
        provider,
        tools,
        approvals,
        write,
        isolated,
        helper,
        config,
        shared_context,
        cancellation,
        activity,
    } = worker;
    let started = std::time::Instant::now();
    publish_activity(&activity, format!("{logo} {name} · Inspecting assignment"));
    let session_id = SessionId::new(helper_session_id(&team, index))?;
    let journal = SessionJournal::open(&config.journal_root, &session_id)?;
    let mut session = AgentSession::start(
        session_id.clone(),
        AgentMode::Auto,
        config.workspace,
        journal,
    )?;
    let harness = NativeHarness::new(provider, tools, approvals, config.harness_limits);
    let mut conversation = harness.conversation();
    let mut events = TeamEvents::new(name.clone(), activity.clone());
    events.helper.clone_from(&helper);
    events.on_tool.clone_from(&config.on_tool);
    let roster = team_roster(&assignments);
    let role_text = helper_role_text(write, isolated);
    let turn = HarnessTurn {
        model: config.model.clone(),
        user_message: format!(
            "You are {logo} {name}, {role_text} Work only on your assignment, avoid duplicating sibling scopes, cite concrete paths or evidence, and flag dependencies, disagreements, or uncertainty for parent synthesis. Do not claim to be the final answer.\n\nShared objective:\n{objective}\n\nTeam assignments:\n{roster}\n\nYour assignment:\n{task}"
        ),
        images: Vec::new(),
        persona,
        project_instructions: config.project_instructions,
        // Helpers report to the parent agent, not to the user.
        output_style: None,
        static_context: Vec::new(),
        selected_skills: Vec::new(),
        trusted_context: shared_context,
        max_output_tokens: config.max_output_tokens,
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .context("failed to start parallel agent runtime")?;
    let outcome = runtime.block_on(harness.run_turn(
        &mut session,
        &mut conversation,
        turn,
        &cancellation,
        &mut events,
    ));
    events.record_usage(config.record_usage.as_ref(), &config.model);
    let (text, failed, state) = helper_result(
        outcome,
        cancellation.is_cancelled(),
        config.team_limits.max_result_bytes.get(),
    );
    publish_activity(&activity, format!("{logo} {name} · {state}"));
    let report = SubAgentReport {
        name: name.clone(),
        role,
        status: helper_status(failed, &cancellation),
        write,
        tokens: events.tokens,
        duration: started.elapsed(),
    };
    finish_helper(helper.as_ref(), config.hooks.as_deref(), &report, &text);
    Ok(Finding {
        name,
        logo,
        session_id: session_id.as_str().to_owned(),
        text,
        failed,
        changed_files: events.changed_files,
        merge: None,
    })
}

/// A helper's report text, whether it failed, and its final activity.
fn helper_result(
    outcome: Result<HarnessOutcome, HarnessError>,
    cancelled: bool,
    max_bytes: usize,
) -> (String, bool, &'static str) {
    match outcome {
        Ok(outcome) => (
            bounded_text(outcome.text, max_bytes),
            false,
            "Reported findings",
        ),
        Err(_) if cancelled => ("stopped before it finished".to_owned(), true, "Stopped"),
        Err(error) => (format!("analysis failed: {error}"), true, "Failed safely"),
    }
}

/// One line per assignment, shown to every helper.
fn team_roster(assignments: &[AgentAssignment]) -> String {
    assignments
        .iter()
        .map(|assignment| {
            format!(
                "- {} {}: {}",
                assignment.logo, assignment.name, assignment.task
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The `sub_agent_stop` status for a helper's outcome.
fn helper_status(failed: bool, cancellation: &CancellationToken) -> &'static str {
    match (failed, cancellation.is_cancelled()) {
        (false, _) => "done",
        (true, true) => "cancelled",
        (true, false) => "failed",
    }
}

/// How a helper is described to itself in its first message.
fn helper_role_text(write: bool, isolated: bool) -> &'static str {
    if write && isolated {
        "a member of a Crumb agent team supervised by the parent Harness. You work in your own copy of the workspace; your file changes are applied to the user's workspace as soon as you finish, so keep to your assignment's scope and leave files a sibling owns alone. Verify your changes (build or test) before reporting. The user approves each action. Report what you changed and how you verified it."
    } else if write {
        "a member of a Crumb agent team supervised by the parent Harness. You may edit files and run commands, but only inside your assignment's scope: never touch files a sibling owns, and verify your changes (build or test) before reporting. The user approves each action. Report what you changed and how you verified it."
    } else {
        "one read-only member of a Crumb agent team supervised by the parent Harness. Do not request mutations."
    }
}

/// Records a helper's report and marks it finished on the agent map, and
/// tells the `sub_agent_stop` hooks how it ended.
fn finish_helper(
    helper: Option<&(TeamRegistry, u64)>,
    hooks: Option<&dyn ToolHooks>,
    report: &SubAgentReport,
    text: &str,
) {
    if let Some((registry, id)) = helper {
        registry.record_report(*id, text);
        registry.finish(*id, report.status != "done");
    }
    if let Some(hooks) = hooks {
        hooks.sub_agent_stopped(report);
    }
}

fn team_id() -> String {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_millis());
    let sequence = NEXT_TEAM.fetch_add(1, Ordering::Relaxed);
    format!("{}-{timestamp}-{sequence}", std::process::id())
}

struct TeamRequest {
    objective: String,
    assignments: Vec<AgentAssignment>,
    write: bool,
    /// How many helpers run at once.
    parallel: usize,
}

#[derive(Clone)]
struct AgentAssignment {
    name: String,
    logo: String,
    task: String,
    /// The custom agent type, when the model picked one.
    agent: Option<CustomAgent>,
}

fn parse_request(
    arguments: &Value,
    limits: ParallelAgentLimits,
    custom: &CustomAgentSet,
) -> Result<TeamRequest> {
    let objective = arguments
        .get("objective")
        .and_then(Value::as_str)
        .unwrap_or("Parallel investigation requested by the parent Harness")
        .trim();
    if objective.is_empty() || objective.len() > limits.max_task_bytes.get() {
        bail!("parallel agent objective is empty or exceeds the byte limit");
    }
    let tasks = arguments
        .get("tasks")
        .and_then(Value::as_array)
        .context("tasks must be an array")?;
    let maximum = limits.max_agents.get().min(HARD_MAX_AGENTS);
    if tasks.is_empty() || tasks.len() > maximum {
        bail!("parallel analysis exceeds the configured agent limit or has no tasks");
    }
    let mut assignments = tasks
        .iter()
        .enumerate()
        .map(|(index, value)| parse_assignment(index, value, limits, custom))
        .collect::<Result<Vec<_>>>()?;
    // One helper is fine for a custom agent type; a generic team needs two.
    if assignments.len() < 2 && assignments.iter().all(|a| a.agent.is_none()) {
        bail!("parallel analysis requires at least two tasks, or one task with an `agent` type");
    }
    default_names_for_agent_types(&mut assignments);
    for assignment in &assignments {
        validate_agent_identity(&assignment.name, &assignment.logo)?;
    }
    let mut names = std::collections::BTreeSet::new();
    if assignments
        .iter()
        .any(|assignment| !names.insert(assignment.name.to_lowercase()))
    {
        bail!("parallel agent names must be unique");
    }
    let write = match arguments.get("access").and_then(Value::as_str) {
        None | Some("read") => false,
        Some("write") => true,
        Some(_) => bail!("access must be read or write"),
    };
    let parallel = match arguments.get("parallel") {
        None => DEFAULT_RUNNING_AGENTS,
        Some(value) => value
            .as_u64()
            .and_then(|count| usize::try_from(count).ok())
            .filter(|count| (1..=HARD_MAX_AGENTS).contains(count))
            .with_context(|| format!("parallel must be 1 to {HARD_MAX_AGENTS}"))?,
    };
    Ok(TeamRequest {
        objective: objective.to_owned(),
        assignments,
        write,
        parallel,
    })
}

fn parse_assignment(
    index: usize,
    value: &Value,
    limits: ParallelAgentLimits,
    custom: &CustomAgentSet,
) -> Result<AgentAssignment> {
    let (name, logo, task, agent) = if let Some(task) = value.as_str() {
        (
            Some(NAMES[index]),
            Some(LOGOS[index % LOGOS.len()]),
            task,
            None,
        )
    } else {
        let object = value
            .as_object()
            .context("each agent must be a task string or an agent object")?;
        let text = |key: &str| -> Result<Option<&str>> {
            match object.get(key) {
                None => Ok(None),
                Some(value) => Ok(Some(
                    value
                        .as_str()
                        .with_context(|| format!("agent {key} must be a string"))?
                        .trim(),
                )),
            }
        };
        let agent = text("agent")?
            .map(|kind| {
                custom.get(kind).cloned().with_context(|| {
                    format!("unknown agent type `{kind}`; see the tool description for the defined types")
                })
            })
            .transpose()?;
        if agent.is_none() && (object.get("name").is_none() || object.get("logo").is_none()) {
            bail!("agent objects need a name and logo unless they set an agent type");
        }
        let task = text("task")?.context("agent task must be a string")?;
        (text("name")?, text("logo")?, task, agent)
    };
    let logo = logo.unwrap_or(LOGOS[index % LOGOS.len()]);
    // A typed helper without a name is named in default_names_for_agent_types.
    let name = name.unwrap_or_default();
    let task = task.trim();
    if task.is_empty() || task.len() > limits.max_task_bytes.get() {
        bail!("parallel agent task is empty or exceeds the byte limit");
    }
    Ok(AgentAssignment {
        name: name.to_owned(),
        logo: logo.to_owned(),
        task: task.to_owned(),
        agent,
    })
}

/// Names unnamed typed helpers after their type: `reviewer`, then
/// `reviewer-2` when that is taken.
fn default_names_for_agent_types(assignments: &mut [AgentAssignment]) {
    for index in 0..assignments.len() {
        if !assignments[index].name.is_empty() {
            continue;
        }
        let Some(kind) = assignments[index]
            .agent
            .as_ref()
            .map(|agent| agent.name.clone())
        else {
            continue;
        };
        let mut candidate = kind.clone();
        let mut suffix = 2;
        while assignments
            .iter()
            .any(|other| other.name.eq_ignore_ascii_case(&candidate))
        {
            candidate = format!("{kind}-{suffix}");
            suffix += 1;
        }
        assignments[index].name = candidate;
    }
}

fn validate_agent_identity(name: &str, logo: &str) -> Result<()> {
    if name.is_empty()
        || name.len() > MAX_AGENT_NAME_BYTES
        || name.chars().any(|character| {
            character.is_control() || matches!(character, '/' | '\\' | ':' | '[' | ']')
        })
    {
        bail!("agent name must be 1-{MAX_AGENT_NAME_BYTES} safe display bytes");
    }
    if logo.is_empty()
        || logo.len() > MAX_AGENT_LOGO_BYTES
        || logo.chars().count() > 4
        || logo.chars().any(char::is_control)
    {
        bail!("agent logo must be 1-4 visible characters");
    }
    Ok(())
}

fn bounded_text(mut text: String, limit: usize) -> String {
    if text.len() <= limit {
        return text;
    }
    let mut boundary = limit;
    while !text.is_char_boundary(boundary) {
        boundary -= 1;
    }
    text.truncate(boundary);
    text
}

fn ensure_active(cancellation: &CancellationToken) -> Result<()> {
    if cancellation.is_cancelled() {
        bail!("tool call cancelled");
    }
    Ok(())
}

struct TeamEvents {
    name: String,
    activity: SyncSender<String>,
    reporting: bool,
    changed_files: Vec<String>,
    helper: Option<(TeamRegistry, u64)>,
    on_tool: Option<ToolObserver>,
    /// Input plus output tokens used so far.
    tokens: u64,
    used: TokenUsage,
}

impl TeamEvents {
    fn new(name: String, activity: SyncSender<String>) -> Self {
        Self {
            name,
            activity,
            reporting: false,
            changed_files: Vec::new(),
            helper: None,
            on_tool: None,
            tokens: 0,
            used: TokenUsage::default(),
        }
    }

    fn record_usage(&self, record: Option<&UsageRecorder>, model: &str) {
        if let Some(record) = record {
            record(model, self.used);
        }
    }
}

impl EventSink for TeamEvents {
    fn emit(&mut self, event: HarnessEvent) {
        if let HarnessEvent::Usage(usage) = &event {
            let tokens = usage.input_tokens.saturating_add(usage.output_tokens);
            self.tokens = self.tokens.saturating_add(tokens);
            let used = &mut self.used;
            used.input_tokens = used.input_tokens.saturating_add(usage.input_tokens);
            used.cached_input_tokens = used
                .cached_input_tokens
                .saturating_add(usage.cached_input_tokens);
            used.output_tokens = used.output_tokens.saturating_add(usage.output_tokens);
            if let Some((registry, id)) = &self.helper {
                registry.update(*id, |helper| {
                    helper.tokens = helper.tokens.saturating_add(tokens);
                });
            }
        }
        if let (HarnessEvent::ToolRequested { name, .. }, Some(on_tool)) = (&event, &self.on_tool) {
            on_tool(name);
        }
        let label = match event {
            HarnessEvent::TurnStarted => Some("Thinking".to_owned()),
            HarnessEvent::ToolRequested { name, detail, .. } => Some(detail.map_or_else(
                || tool_activity_label(&name),
                |detail| format!("{} · {detail}", tool_activity_label(&name)),
            )),
            HarnessEvent::ToolProgress { label, .. } => Some(label),
            HarnessEvent::ToolFinished { name, success, .. } => Some(format!(
                "{} · {}",
                tool_activity_label(&name),
                if success { "done" } else { "failed" }
            )),
            HarnessEvent::TextDelta(_) if !self.reporting => {
                self.reporting = true;
                Some("Reporting findings".to_owned())
            }
            HarnessEvent::FileChanged { path, .. } => {
                if !self.changed_files.contains(&path) {
                    self.changed_files.push(path.clone());
                }
                Some(format!("Edited {path}"))
            }
            HarnessEvent::ToolOutput { .. }
            | HarnessEvent::TextDelta(_)
            | HarnessEvent::ReasoningDelta(_)
            | HarnessEvent::ResponseRevised
            | HarnessEvent::Correction(_)
            | HarnessEvent::Usage(_)
            | HarnessEvent::TurnFinished => None,
        };
        if let Some(label) = label {
            if let Some((registry, id)) = &self.helper {
                registry.record_activity(*id, &label);
            }
            publish_activity(&self.activity, format!("{} · {label}", self.name));
        }
    }
}

const TEAM_PROGRESS_SUFFIX: &str = " parallel agents working";

/// Progress label announcing how many team members are still running.
#[must_use]
pub fn team_progress_label(active: usize, total: usize) -> String {
    format!("{active} of {total}{TEAM_PROGRESS_SUFFIX}")
}

/// Parses a [`team_progress_label`] into `(active, total)`.
#[must_use]
pub fn parse_team_progress(label: &str) -> Option<(usize, usize)> {
    let (active, total) = label
        .strip_suffix(TEAM_PROGRESS_SUFFIX)?
        .split_once(" of ")?;
    Some((active.parse().ok()?, total.parse().ok()?))
}

fn publish_activity(activity: &SyncSender<String>, label: String) {
    let _ = activity.try_send(label);
}

fn descriptor(limits: ParallelAgentLimits, custom: &[CustomAgent]) -> ToolDescriptor {
    let mut description = "Run two to ten named agents toward one objective and get a bounded team report. Four run at once and the rest queue. access read (default) is for parallel investigation; write lets each agent edit files and run commands in its own non-overlapping scope, with every action approved by the user. Read agents have no shell; reading outside this workspace asks the user first. Delegate only when the work splits into large independent parts: each agent costs as much as your own turn. For finding or checking something, search_code yourself.".to_owned();
    let mut agent_object = json!({
        "type": "object",
        "properties": {
            "name": {"type": "string", "minLength": 1, "maxLength": MAX_AGENT_NAME_BYTES},
            "logo": {"type": "string", "minLength": 1, "maxLength": 4},
            "task": {"type": "string", "minLength": 1, "maxLength": limits.max_task_bytes.get()}
        },
        "required": ["name", "logo", "task"],
        "additionalProperties": false
    });
    let mut min_items = 2;
    if !custom.is_empty() {
        description.push_str(" Custom agent types (set `agent` on a task object; one typed task may run alone; its own instructions, tools and model apply):");
        for agent in custom {
            let _ = write!(description, "\n- {}: {}", agent.name, agent.description);
        }
        agent_object["properties"]["agent"] = json!({
            "type": "string",
            "enum": custom.iter().map(|agent| agent.name.as_str()).collect::<Vec<_>>(),
            "description": "A custom agent type; name and logo then default."
        });
        agent_object["required"] = json!(["task"]);
        min_items = 1;
    }
    ToolDescriptor {
        name: SPAWN_AGENTS.to_owned(),
        description,
        input_schema: json!({
            "type": "object",
            "properties": {
                "access": {
                    "type": "string",
                    "enum": ["read", "write"],
                    "description": "read (default) or write; give write agents non-overlapping files or folders."
                },
                "parallel": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": HARD_MAX_AGENTS,
                    "description": "Agents running at once (default 4). Raise it only for light, independent work this machine can carry."
                },
                "objective": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": limits.max_task_bytes.get(),
                    "description": "Shared outcome the parent Harness wants the team to achieve"
                },
                "tasks": {
                    "type": "array",
                    "minItems": min_items,
                    "maxItems": limits.max_agents.get().min(HARD_MAX_AGENTS),
                    "description": "Two to ten independent assignments; use as few as the work needs. Use agent objects when custom terminal names and logos help distinguish roles.",
                    "items": {
                        "oneOf": [
                            {"type": "string", "minLength": 1, "maxLength": limits.max_task_bytes.get()},
                            agent_object
                        ]
                    }
                }
            },
            "required": ["tasks"],
            "additionalProperties": false
        }),
        risk: RiskClass::NetworkAccess,
        transport: ToolTransport::Native,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::num::NonZeroUsize;
    use std::sync::Arc;
    use std::time::Duration;

    use crumb_agent::{AgentMode, CancellationToken, ConfiguredApprovals, ToolHost};
    use crumb_llm::{ChatEvent, EmbeddingResponse, FinishReason, MockProvider, TokenUsage};
    use serde_json::json;

    #[test]
    fn team_progress_labels_round_trip() {
        let label = super::team_progress_label(3, 4);
        assert_eq!(label, "3 of 4 parallel agents working");
        assert_eq!(super::parse_team_progress(&label), Some((3, 4)));
        assert_eq!(
            super::parse_team_progress("Koi · Inspecting assignment"),
            None
        );
    }
    use tempfile::TempDir;

    use super::{
        NAMES, ParallelAgentConfig, ParallelAgentLimits, TeamRequest, parse_request,
        register_parallel_agent_tool,
    };
    use crate::HarnessLimits;

    fn parse(
        arguments: &serde_json::Value,
        limits: ParallelAgentLimits,
    ) -> anyhow::Result<TeamRequest> {
        parse_request(arguments, limits, &crate::CustomAgentSet::default())
    }

    /// Calls `note_write` until a tool result is in the conversation, then answers.
    struct ToolThenAnswer;

    struct Events(std::collections::VecDeque<ChatEvent>);

    impl crumb_llm::ChatStream for Events {
        fn next(&mut self) -> crumb_llm::ProviderFuture<'_, Option<ChatEvent>> {
            Box::pin(std::future::ready(Ok(self.0.pop_front())))
        }
    }

    impl crumb_llm::LlmProvider for ToolThenAnswer {
        fn name(&self) -> &'static str {
            "tool-then-answer"
        }

        fn list_models(&self) -> crumb_llm::ProviderFuture<'_, Vec<crumb_llm::ModelInfo>> {
            Box::pin(std::future::ready(Ok(Vec::new())))
        }

        fn chat_stream(
            &self,
            request: crumb_llm::ChatRequest,
        ) -> crumb_llm::ProviderFuture<'_, Box<dyn crumb_llm::ChatStream>> {
            let answered = request
                .messages
                .iter()
                .any(|message| message.role == crumb_llm::ChatRole::Tool);
            let events = if answered {
                vec![
                    ChatEvent::TextDelta("Wrote the note and checked it.".to_owned()),
                    ChatEvent::Finished(FinishReason::Stop),
                ]
            } else {
                vec![
                    ChatEvent::ToolCall(crumb_llm::ToolCall {
                        id: "call_1".to_owned(),
                        name: "note_write".to_owned(),
                        arguments: json!({}),
                    }),
                    ChatEvent::Finished(FinishReason::ToolCall),
                ]
            };
            Box::pin(std::future::ready(Ok(
                Box::new(Events(events.into())) as Box<dyn crumb_llm::ChatStream>
            )))
        }

        fn embeddings(
            &self,
            _request: crumb_llm::EmbeddingRequest,
        ) -> crumb_llm::ProviderFuture<'_, EmbeddingResponse> {
            Box::pin(std::future::ready(Err(crumb_llm::ProviderError::new(
                crumb_llm::ProviderErrorKind::Other,
                "unused",
                false,
            ))))
        }
    }

    struct NoteWrite(Arc<std::sync::atomic::AtomicUsize>);

    impl crumb_agent::ToolHandler for NoteWrite {
        fn call(
            &self,
            _arguments: &serde_json::Value,
            _cancellation: &CancellationToken,
        ) -> anyhow::Result<crumb_agent::ToolOutput> {
            self.0.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            Ok(crumb_agent::ToolOutput::text("note written"))
        }
    }

    struct CountingApprovals(Arc<std::sync::atomic::AtomicUsize>);

    impl crumb_agent::ApprovalBroker for CountingApprovals {
        fn decide(
            &self,
            _request: &crumb_agent::ApprovalRequest,
            _arguments: &serde_json::Value,
            _cancellation: &CancellationToken,
        ) -> crumb_agent::ApprovalDecision {
            self.0.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            crumb_agent::ApprovalDecision::AllowOnce
        }
    }

    fn write_team(
        approvals: Option<Arc<dyn crumb_agent::ApprovalBroker>>,
        on_tool: Option<super::ToolObserver>,
    ) -> (TempDir, ToolHost, Arc<std::sync::atomic::AtomicUsize>) {
        let workspace = TempDir::new().expect("workspace");
        let writes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mut host = ToolHost::default();
        host.register(
            crumb_agent::ToolDescriptor {
                name: "note_write".to_owned(),
                description: "write a note".to_owned(),
                input_schema: json!({"type": "object"}),
                risk: crumb_agent::RiskClass::WriteWorkspace,
                transport: crumb_agent::ToolTransport::Native,
            },
            Arc::new(NoteWrite(Arc::clone(&writes))),
        )
        .expect("note tool");
        register_parallel_agent_tool(
            &mut host,
            Arc::new(ToolThenAnswer),
            ParallelAgentConfig {
                workspace: workspace.path().to_path_buf(),
                journal_root: workspace.path().join("agents"),
                model: "fixture".to_owned(),
                max_output_tokens: Some(128),
                harness_limits: HarnessLimits {
                    turn_timeout: Duration::from_secs(5),
                    ..HarnessLimits::default()
                },
                team_limits: ParallelAgentLimits::default(),
                approvals,
                registry: None,
                project_instructions: Vec::new(),
                write_tools_for: None,
                custom_agents: crate::CustomAgentSet::default(),
                hooks: None,
                record_usage: None,
                memory_proposals: None,
                on_tool,
            },
        )
        .expect("parallel tool registers");
        (workspace, host, writes)
    }

    #[test]
    fn write_teams_act_through_the_parent_approvals_and_report_it() {
        let approved = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let broker: Arc<dyn crumb_agent::ApprovalBroker> =
            Arc::new(CountingApprovals(Arc::clone(&approved)));
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = Arc::clone(&seen);
        let on_tool: super::ToolObserver = Arc::new(move |name: &str| {
            log.lock().expect("tool lock").push(name.to_owned());
        });
        let (_workspace, host, writes) = write_team(Some(Arc::clone(&broker)), Some(on_tool));
        let parent_approvals =
            ConfiguredApprovals::new(BTreeSet::from(["spawn_agents".to_owned()]));

        let output = host
            .call(
                "spawn_agents",
                &json!({"access": "write", "objective": "write notes", "tasks": ["note a", "note b"]}),
                AgentMode::Auto,
                &parent_approvals,
                &CancellationToken::default(),
            )
            .expect("write team runs");

        assert!(!output.is_error, "{}", output.text);
        assert_eq!(writes.load(std::sync::atomic::Ordering::Relaxed), 2);
        assert_eq!(
            approved.load(std::sync::atomic::Ordering::Relaxed),
            2,
            "each write is approved"
        );
        assert!(output.text.contains("[complete]:"), "{}", output.text);
        // The report carries each helper's answer, not a dump of its tool output.
        assert!(
            output.text.contains("Wrote the note and checked it."),
            "{}",
            output.text
        );
        assert_eq!(*seen.lock().expect("tool lock"), vec!["note_write"; 2]);
    }

    /// Writes `note-<worktree name>.txt` in the root it was built for.
    struct RootNoteWrite(std::path::PathBuf);

    impl crumb_agent::ToolHandler for RootNoteWrite {
        fn call(
            &self,
            _arguments: &serde_json::Value,
            _cancellation: &CancellationToken,
        ) -> anyhow::Result<crumb_agent::ToolOutput> {
            let name = self
                .0
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default();
            std::fs::write(self.0.join(format!("note-{name}.txt")), "note\n")?;
            Ok(crumb_agent::ToolOutput::text("note written"))
        }
    }

    fn git(dir: &std::path::Path, arguments: &[&str]) -> String {
        let output = std::process::Command::new("git")
            .args(arguments)
            .current_dir(dir)
            .output()
            .expect("git runs");
        assert!(output.status.success(), "git {arguments:?} failed");
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    /// Helper team folders this test process left under the temp directory.
    fn team_folders_left() -> usize {
        let prefix = format!("{}-", std::process::id());
        std::fs::read_dir(std::env::temp_dir().join("crumb-helpers")).map_or(0, |entries| {
            entries
                .flatten()
                .filter(|entry| entry.file_name().to_string_lossy().starts_with(&prefix))
                .count()
        })
    }

    #[test]
    fn write_helpers_in_a_repository_get_worktrees_merged_as_they_finish() {
        let workspace = TempDir::new().expect("workspace");
        let journal = TempDir::new().expect("journal");
        let root = std::fs::canonicalize(workspace.path()).expect("canonical");
        git(&root, &["init", "--quiet"]);
        std::fs::write(root.join("README.md"), "seed\n").expect("seed");
        git(&root, &["add", "-A"]);
        git(
            &root,
            &[
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "commit",
                "--quiet",
                "-m",
                "seed",
            ],
        );
        let factory: super::WriteToolFactory = Arc::new(|root: &std::path::Path| {
            let mut host = ToolHost::default();
            host.register(
                crumb_agent::ToolDescriptor {
                    name: "note_write".to_owned(),
                    description: "write a note".to_owned(),
                    input_schema: json!({"type": "object"}),
                    risk: crumb_agent::RiskClass::WriteWorkspace,
                    transport: crumb_agent::ToolTransport::Native,
                },
                Arc::new(RootNoteWrite(root.to_path_buf())),
            )?;
            Ok(host)
        });
        let approved = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mut host = ToolHost::default();
        register_parallel_agent_tool(
            &mut host,
            Arc::new(ToolThenAnswer),
            ParallelAgentConfig {
                workspace: root.clone(),
                journal_root: journal.path().to_path_buf(),
                model: "fixture".to_owned(),
                max_output_tokens: Some(128),
                harness_limits: HarnessLimits {
                    turn_timeout: Duration::from_secs(5),
                    ..HarnessLimits::default()
                },
                team_limits: ParallelAgentLimits::default(),
                approvals: Some(Arc::new(CountingApprovals(Arc::clone(&approved)))),
                registry: None,
                write_tools_for: Some(factory),
                project_instructions: Vec::new(),
                custom_agents: crate::CustomAgentSet::default(),
                hooks: None,
                record_usage: None,
                memory_proposals: None,
                on_tool: None,
            },
        )
        .expect("parallel tool registers");
        let mut progress = Vec::new();

        let output = host
            .call_with_progress(
                "spawn_agents",
                &json!({"access": "write", "objective": "write notes", "tasks": ["note a", "note b"]}),
                AgentMode::Auto,
                &ConfiguredApprovals::new(BTreeSet::from(["spawn_agents".to_owned()])),
                &CancellationToken::default(),
                &mut |label: &str| progress.push(label.to_owned()),
            )
            .expect("write team runs");

        assert!(!output.is_error, "{}", output.text);
        assert!(root.join("note-agent-1.txt").is_file());
        assert!(root.join("note-agent-2.txt").is_file());
        assert_eq!(
            output
                .text
                .matches("changes applied to the workspace")
                .count(),
            2,
            "{}",
            output.text
        );
        assert_eq!(
            progress
                .iter()
                .filter(|label| label.ends_with("Changes applied"))
                .count(),
            2,
            "{progress:?}"
        );
        assert_eq!(approved.load(std::sync::atomic::Ordering::Relaxed), 2);
        assert_eq!(
            git(&root, &["worktree", "list"]).lines().count(),
            1,
            "helper worktrees are removed"
        );
        assert_eq!(team_folders_left(), 0, "the team's temp folder is removed");
    }

    #[test]
    fn read_teams_never_write_and_write_teams_need_an_approval_channel() {
        let (_workspace, host, writes) = write_team(None, None);
        let parent_approvals =
            ConfiguredApprovals::new(BTreeSet::from(["spawn_agents".to_owned()]));
        let refused = host
            .call(
                "spawn_agents",
                &json!({"access": "write", "tasks": ["a", "b"]}),
                AgentMode::Auto,
                &parent_approvals,
                &CancellationToken::default(),
            )
            .expect("tool answers");
        assert!(refused.is_error);
        assert!(refused.text.contains("approval channel"));

        let read = host
            .call(
                "spawn_agents",
                &json!({"tasks": ["a", "b"]}),
                AgentMode::Auto,
                &parent_approvals,
                &CancellationToken::default(),
            )
            .expect("read team runs");
        assert_eq!(
            writes.load(std::sync::atomic::Ordering::Relaxed),
            0,
            "{}",
            read.text
        );
    }

    #[test]
    fn short_names_are_unique_and_terminal_friendly() {
        let unique = NAMES.into_iter().collect::<std::collections::BTreeSet<_>>();
        assert_eq!(unique.len(), NAMES.len());
        assert!(NAMES.iter().all(|name| name.len() <= 4));
    }

    #[test]
    fn task_fanout_is_bounded() {
        let limits = ParallelAgentLimits {
            max_agents: NonZeroUsize::new(2).unwrap(),
            max_task_bytes: NonZeroUsize::new(8).unwrap(),
            max_result_bytes: NonZeroUsize::new(32).unwrap(),
        };
        let request = parse(
            &json!({"objective":"ship it", "tasks":["one", "two"]}),
            limits,
        )
        .expect("bounded team request");
        assert_eq!(request.objective, "ship it");
        // The default objective is longer than this byte limit, so each case names one.
        let with = |tasks: &[&str]| json!({"objective":"ship it", "tasks":tasks});
        assert!(parse(&with(&["one"]), limits).is_err());
        assert!(parse(&with(&["one", "two", "three"]), limits).is_err());
        assert!(parse(&with(&["too long!", "two"]), limits).is_err());

        let permissive = ParallelAgentLimits {
            max_agents: NonZeroUsize::new(8).unwrap(),
            ..limits
        };
        let five = with(&["one", "two", "tri", "four", "five"]);
        assert_eq!(parse(&five, permissive).expect("five tasks").parallel, 4);
        let defaults = ParallelAgentLimits::default();
        let tasks = (0..11).map(|n| n.to_string()).collect::<Vec<_>>();
        assert!(parse(&json!({"tasks": tasks[..10]}), defaults).is_ok());
        assert!(parse(&json!({"tasks": tasks}), defaults).is_err());
        assert!(parse(&json!({"tasks":["a", "b"], "parallel": 11}), defaults).is_err());
    }

    #[test]
    fn a_queued_helper_runs_when_a_slot_frees_or_stops_when_cancelled() {
        let slots = super::Slots::new(1);
        let token = CancellationToken::default();
        let first = slots.acquire(&token);
        assert!(first.is_some());
        let cancelled = CancellationToken::default();
        cancelled.cancel();
        assert!(slots.acquire(&cancelled).is_none());
        drop(first);
        assert!(slots.acquire(&token).is_some());
    }

    #[test]
    fn custom_agent_identities_are_bounded_and_unique() {
        let limits = ParallelAgentLimits::default();
        let request = parse(
            &json!({
                "tasks":[
                    {"name":"UI Scout", "logo":"🖼️", "task":"inspect auth"},
                    {"name":"Builder", "logo":"🛠️", "task":"inspect UI"}
                ]
            }),
            limits,
        )
        .expect("custom identities");
        assert_eq!(request.assignments[0].name, "UI Scout");
        assert_eq!(request.assignments[0].logo, "🖼️");
        assert_eq!(request.assignments[1].name, "Builder");
        assert!(
            parse(
                &json!({"tasks":[
                    {"name":"Scout", "logo":"🔎", "task":"one"},
                    {"name":"scout", "logo":"🛠️", "task":"two"}
                ]}),
                limits
            )
            .is_err()
        );
        assert!(
            parse(
                &json!({"tasks":[
                    {"name":"bad/name", "logo":"🔎", "task":"one"},
                    {"name":"Builder", "logo":"🛠️", "task":"two"}
                ]}),
                limits
            )
            .is_err()
        );
    }

    /// Records every `sub_agent_stop` report.
    #[derive(Default)]
    struct StopRecorder(std::sync::Mutex<Vec<crate::SubAgentReport>>);

    impl StopRecorder {
        /// Asserts that exactly these read-only helpers finished cleanly.
        fn assert_finished(&self, names: &[&str]) {
            let mut stopped = self.0.lock().expect("stop lock").clone();
            stopped.sort_by(|left, right| left.name.cmp(&right.name));
            let stopped_names: Vec<_> = stopped.iter().map(|report| report.name.as_str()).collect();
            assert_eq!(stopped_names, names);
            assert!(
                stopped.iter().all(|report| report.status == "done"
                    && report.role.is_none()
                    && !report.write)
            );
        }
    }

    impl crate::ToolHooks for StopRecorder {
        fn before_tool(
            &self,
            _tool: &str,
            _arguments: &serde_json::Value,
            _cancellation: &CancellationToken,
        ) -> Option<String> {
            None
        }

        fn after_tool(
            &self,
            _tool: &str,
            _arguments: &serde_json::Value,
            _cancellation: &CancellationToken,
        ) -> Option<String> {
            None
        }

        fn turn_finished(&self, _status: crumb_agent::TurnStatus) {}

        fn sub_agent_stopped(&self, report: &crate::SubAgentReport) {
            self.0.lock().expect("stop lock").push(report.clone());
        }
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn registered_tool_runs_named_workers_and_journals_each_one() {
        let stops = Arc::new(StopRecorder::default());
        let hooks: Arc<dyn crate::ToolHooks> = Arc::<StopRecorder>::clone(&stops);
        let workspace = TempDir::new().expect("workspace");
        let journal_root = workspace.path().join("sessions/agents");
        let provider = MockProvider::new(
            Vec::new(),
            vec![
                ChatEvent::TextDelta("evidence".to_owned()),
                ChatEvent::Usage(TokenUsage {
                    input_tokens: 10,
                    cached_input_tokens: 4,
                    output_tokens: 2,
                }),
                ChatEvent::Finished(FinishReason::Stop),
            ],
            EmbeddingResponse {
                vectors: Vec::new(),
                usage: TokenUsage::default(),
            },
        );
        let recorded = Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = Arc::clone(&recorded);
        let record_usage: crate::UsageRecorder = Arc::new(move |model: &str, used: TokenUsage| {
            log.lock().expect("usage lock").push((
                model.to_owned(),
                used.input_tokens,
                used.cached_input_tokens,
                used.output_tokens,
            ));
        });
        let mut host = ToolHost::default();
        register_parallel_agent_tool(
            &mut host,
            Arc::new(provider),
            ParallelAgentConfig {
                workspace: workspace.path().to_path_buf(),
                journal_root: journal_root.clone(),
                model: "fixture".to_owned(),
                max_output_tokens: Some(128),
                harness_limits: HarnessLimits {
                    turn_timeout: Duration::from_secs(2),
                    ..HarnessLimits::default()
                },
                team_limits: ParallelAgentLimits::default(),
                approvals: None,
                registry: None,
                project_instructions: Vec::new(),
                write_tools_for: None,
                custom_agents: crate::CustomAgentSet::default(),
                hooks: Some(hooks),
                record_usage: Some(record_usage),
                memory_proposals: None,
                on_tool: None,
            },
        )
        .expect("parallel tool registers");
        let approvals = ConfiguredApprovals::new(BTreeSet::from(["spawn_agents".to_owned()]));

        let mut progress = Vec::new();
        let output = host
            .call_with_progress(
                "spawn_agents",
                &json!({
                    "objective":"map both surfaces",
                    "tasks":[
                        {"name":"UI Scout", "logo":"🖼️", "task":"inspect one"},
                        {"name":"Builder", "logo":"🛠️", "task":"inspect two"}
                    ]
                }),
                AgentMode::Auto,
                &approvals,
                &CancellationToken::default(),
                &mut |label| progress.push(label.to_owned()),
            )
            .expect("parallel analysis succeeds");

        assert!(!output.is_error);
        assert!(output.text.contains("Objective: map both surfaces"));
        assert!(output.text.contains("🖼️ UI Scout [complete]:\nevidence"));
        assert!(output.text.contains("🛠️ Builder [complete]:\nevidence"));
        assert!(output.text.contains("Parent action: reconcile"));
        assert_eq!(
            output
                .structured
                .as_ref()
                .and_then(|value| value.get("status"))
                .and_then(serde_json::Value::as_str),
            Some("complete")
        );
        assert_eq!(
            output
                .structured
                .as_ref()
                .and_then(|value| value["agents"][0]["logo"].as_str()),
            Some("🖼️")
        );
        assert_eq!(
            std::fs::read_dir(journal_root)
                .expect("journals exist")
                .count(),
            2
        );
        assert!(
            progress
                .iter()
                .any(|label| label == "🖼️ UI Scout · Inspecting assignment")
        );
        assert!(
            progress
                .iter()
                .any(|label| label.starts_with("🛠️ Builder ·"))
        );
        assert_eq!(
            *recorded.lock().expect("usage lock"),
            vec![("fixture".to_owned(), 10, 4, 2); 2]
        );
        stops.assert_finished(&["Builder", "UI Scout"]);
    }

    fn reviewer(tools: Option<Vec<&str>>) -> crate::CustomAgentSet {
        crate::CustomAgentSet {
            agents: vec![crate::CustomAgent {
                name: "reviewer".to_owned(),
                description: "Reviews diffs".to_owned(),
                tools: tools.map(|tools| tools.into_iter().map(str::to_owned).collect()),
                model: Some("big-model".to_owned()),
                prompt: "Be strict.".to_owned(),
                source: std::path::PathBuf::new(),
            }],
            warnings: Vec::new(),
        }
    }

    #[test]
    fn helpers_get_proposals_only_when_their_allowlist_has_them() {
        let workspace = TempDir::new().expect("workspace");
        let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let register: super::MemoryProposalRegistrar = Arc::new(|host: &mut ToolHost| {
            host.register(
                crumb_agent::ToolDescriptor {
                    name: super::PROPOSE_MEMORY.to_owned(),
                    description: "propose".to_owned(),
                    input_schema: json!({"type": "object"}),
                    risk: crumb_agent::RiskClass::WriteWorkspace,
                    transport: crumb_agent::ToolTransport::Native,
                },
                Arc::new(NoteWrite(Arc::default())),
            )
        });
        let tool = super::ParallelAgentTool {
            provider: Arc::new(ToolThenAnswer),
            child_tools: ToolHost::default(),
            write_tools: ToolHost::default(),
            known_tools: BTreeSet::default(),
            shared_context: Vec::new(),
            config: ParallelAgentConfig {
                workspace: workspace.path().to_path_buf(),
                journal_root: workspace.path().join("agents"),
                model: "fixture".to_owned(),
                max_output_tokens: None,
                harness_limits: HarnessLimits::default(),
                team_limits: ParallelAgentLimits::default(),
                approvals: Some(Arc::new(CountingApprovals(Arc::clone(&asked)))),
                registry: None,
                project_instructions: Vec::new(),
                write_tools_for: None,
                custom_agents: reviewer(Some(vec!["read_file"])),
                hooks: None,
                record_usage: None,
                memory_proposals: Some(register),
                on_tool: None,
            },
        };
        let tools_for = |arguments: serde_json::Value| {
            let request = super::parse_request(
                &arguments,
                ParallelAgentLimits::default(),
                &tool.config.custom_agents,
            )
            .expect("request");
            let mut config = tool.config.clone();
            super::helper_tools(
                &tool,
                &super::HelperIsolation::default(),
                0,
                false,
                &request.assignments[0],
                &mut config,
            )
            .expect("tools")
            .0
        };
        assert_eq!(tools_for(json!({"tasks": ["a", "b"]})).tools().count(), 1);
        assert_eq!(
            tools_for(json!({"tasks": [{"agent": "reviewer", "task": "a"}]}))
                .tools()
                .count(),
            0
        );

        let approvals = super::team_approvals(&tool.config, false).expect("broker");
        let decide = |name: &str| {
            approvals.decide(
                &crumb_agent::ApprovalRequest {
                    tool: name.to_owned(),
                    risk: crumb_agent::RiskClass::WriteWorkspace,
                    arguments_digest: String::new(),
                },
                &json!({}),
                &CancellationToken::default(),
            )
        };
        assert_eq!(decide("note_write"), crumb_agent::ApprovalDecision::Deny);
        assert_eq!(
            decide(super::PROPOSE_MEMORY),
            crumb_agent::ApprovalDecision::AllowOnce
        );
        assert_eq!(asked.load(std::sync::atomic::Ordering::Relaxed), 1);
    }

    #[test]
    fn typed_assignments_may_run_alone_and_default_their_names() {
        let limits = ParallelAgentLimits::default();
        let custom = reviewer(None);
        let request = parse_request(
            &json!({"tasks":[{"agent":"Reviewer", "task":"review the diff"}]}),
            limits,
            &custom,
        )
        .expect("one typed task");
        assert_eq!(request.assignments[0].name, "reviewer");
        assert_eq!(
            request.assignments[0]
                .agent
                .as_ref()
                .map(|agent| agent.prompt.as_str()),
            Some("Be strict.")
        );
        let pair = parse_request(
            &json!({"tasks":[{"agent":"reviewer", "task":"a"}, {"agent":"reviewer", "task":"b"}]}),
            limits,
            &custom,
        )
        .expect("two typed tasks");
        assert_eq!(pair.assignments[1].name, "reviewer-2");
        assert!(
            parse_request(
                &json!({"tasks":[{"agent":"ghost", "task":"a"}]}),
                limits,
                &custom
            )
            .is_err()
        );
        assert!(parse_request(&json!({"tasks":["alone"]}), limits, &custom).is_err());
        assert!(parse_request(&json!({"tasks":[{"task":"a"}, "b"]}), limits, &custom).is_err());
    }

    #[test]
    fn descriptor_lists_custom_agent_types() {
        let plain = super::descriptor(ParallelAgentLimits::default(), &[]);
        assert!(plain.input_schema.to_string().contains("\"minItems\":2"));
        let typed = super::descriptor(ParallelAgentLimits::default(), &reviewer(None).agents);
        assert!(typed.description.contains("- reviewer: Reviews diffs"));
        assert_eq!(
            typed.input_schema["properties"]["tasks"]["items"]["oneOf"][1]["properties"]["agent"]["enum"],
            json!(["reviewer"])
        );
    }

    #[test]
    fn agent_types_set_the_model_and_only_narrow_tools() {
        let (workspace, host, _writes) = write_team(None, None);
        let mut config = ParallelAgentConfig {
            workspace: workspace.path().to_path_buf(),
            journal_root: workspace.path().join("agents"),
            model: "parent-model".to_owned(),
            max_output_tokens: None,
            harness_limits: HarnessLimits::default(),
            team_limits: ParallelAgentLimits::default(),
            approvals: None,
            registry: None,
            project_instructions: Vec::new(),
            write_tools_for: None,
            custom_agents: crate::CustomAgentSet::default(),
            hooks: None,
            record_usage: None,
            memory_proposals: None,
            on_tool: None,
        };
        let known = host
            .tools()
            .map(|tool| tool.name.clone())
            .collect::<BTreeSet<_>>();
        let agent = &reviewer(Some(vec!["note_write", "nope"])).agents[0];
        let (tools, warning) =
            super::apply_agent_type(agent, &host.read_only(), &known, &mut config);
        assert_eq!(config.model, "big-model");
        assert_eq!(
            tools.tools().count(),
            0,
            "read helpers never gain note_write"
        );
        assert!(warning.is_some_and(|warning| warning.contains("nope")));
    }

    #[test]
    fn a_typed_write_helper_without_the_tool_cannot_use_it() {
        let approved = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let broker: Arc<dyn crumb_agent::ApprovalBroker> =
            Arc::new(CountingApprovals(Arc::clone(&approved)));
        let workspace = TempDir::new().expect("workspace");
        let writes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mut host = ToolHost::default();
        host.register(
            crumb_agent::ToolDescriptor {
                name: "note_write".to_owned(),
                description: "write a note".to_owned(),
                input_schema: json!({"type": "object"}),
                risk: crumb_agent::RiskClass::WriteWorkspace,
                transport: crumb_agent::ToolTransport::Native,
            },
            Arc::new(NoteWrite(Arc::clone(&writes))),
        )
        .expect("note tool");
        register_parallel_agent_tool(
            &mut host,
            Arc::new(ToolThenAnswer),
            ParallelAgentConfig {
                workspace: workspace.path().to_path_buf(),
                journal_root: workspace.path().join("agents"),
                model: "fixture".to_owned(),
                max_output_tokens: Some(128),
                harness_limits: HarnessLimits {
                    turn_timeout: Duration::from_secs(5),
                    ..HarnessLimits::default()
                },
                team_limits: ParallelAgentLimits::default(),
                approvals: Some(broker),
                registry: None,
                project_instructions: Vec::new(),
                write_tools_for: None,
                custom_agents: reviewer(Some(vec!["read_file", "ghost_tool"])),
                hooks: None,
                record_usage: None,
                memory_proposals: None,
                on_tool: None,
            },
        )
        .expect("parallel tool registers");
        let mut progress = Vec::new();
        let output = host
            .call_with_progress(
                "spawn_agents",
                &json!({"access": "write", "tasks": [{"agent": "reviewer", "task": "note"}]}),
                AgentMode::Auto,
                &ConfiguredApprovals::new(BTreeSet::from(["spawn_agents".to_owned()])),
                &CancellationToken::default(),
                &mut |label| progress.push(label.to_owned()),
            )
            .expect("typed team runs");

        assert_eq!(writes.load(std::sync::atomic::Ordering::Relaxed), 0);
        assert!(output.text.contains("ghost_tool"), "{}", output.text);
        assert!(
            progress
                .iter()
                .any(|label| label.contains("ignored unknown tools"))
        );
    }
}
