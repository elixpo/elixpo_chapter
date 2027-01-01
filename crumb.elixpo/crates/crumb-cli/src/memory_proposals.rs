//! The agent's side of unified memory writing (#647): the
//! `propose_memory` tool, taint tracking, the notice after a turn,
//! session-end distillation and, in phase 2, candidates from compaction.
//!
//! What the agent sends becomes a proposal in `~/.crumb/memory/proposals/`,
//! which the user accepts or rejects with `/memory review`. Two exceptions,
//! never for tainted sessions or subagents: the user's opt-in auto-accept
//! setting (`reference`, `thread`, `fact`), and one save in a turn where the
//! user's own input asks to remember something. Memory is guidance, never a
//! permission, and a broken store never fails a turn: the tool reports an
//! error to the model and distillation gives up quietly.

use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use crumb_agent::{
    CancellationToken, RiskClass, ToolDescriptor, ToolHandler, ToolHost, ToolOutput, ToolTransport,
};
use crumb_harness::{ConversationSnapshot, MemoryProposalRegistrar};
use crumb_harness_dsh::HarnessActivity;
use crumb_llm::{ChatMessage, ChatRequest, ChatRole, ToolChoice};
use crumb_memory::store::{
    DISTILL_SYSTEM_PROMPT, DistillInput, EntryDraft, EntryScope, EntryStore, EntryType, IndexEntry,
    MAX_COMPACTION_CANDIDATES, MAX_DISTILLED, MemorySettings, ProjectId, ProposalOutcome,
    Provenance, Surface, distill_prompt, parse_candidates,
};
use serde_json::{Value, json};

/// The tool name the agent calls.
pub(crate) const PROPOSE_MEMORY: &str = "propose_memory";
/// Session-end distillation gives up after this, so leaving stays quick.
pub(crate) const DISTILL_TIMEOUT: Duration = Duration::from_secs(15);
/// About 1.6 KB of output: five short candidates.
const DISTILL_MAX_OUTPUT_TOKENS: u32 = 400;
const MAX_TOOL_TAGS: usize = 8;
const MAX_TOOL_LINKS: usize = 16;
const MAX_METADATA_BYTES: usize = 128;
/// How often the exit wait checks for Ctrl+C.
const CANCEL_POLL: Duration = Duration::from_millis(50);

/// Whether a tool brings outside content into the session: the web, GitHub
/// issues, or any MCP server. A session that ran one marks its proposals
/// tainted, and tainted proposals are never auto-accepted.
pub(crate) fn is_untrusted_tool(name: &str) -> bool {
    name.starts_with("mcp__")
        || matches!(name, "web_fetch" | "web_search" | "github_issue" | "github")
}

/// Memory state shared by a runtime and the tools of its turns.
#[derive(Clone)]
pub(crate) struct SessionMemory {
    turn: Arc<Mutex<TurnOrigin>>,
    tainted: Arc<AtomicBool>,
    turns: Arc<AtomicUsize>,
    proposed: Arc<AtomicUsize>,
    auto_accepted: Arc<AtomicUsize>,
    may_save: Arc<AtomicBool>,
    saved: Arc<Mutex<Vec<String>>>,
}

/// Set from the line the user typed, never from model or tool text.
static USER_ASKED: AtomicBool = AtomicBool::new(false);

pub(crate) fn note_user_input(input: &str) {
    USER_ASKED.store(asks_to_remember(input), Ordering::Relaxed);
}

fn asks_to_remember(input: &str) -> bool {
    input
        .to_lowercase()
        .split(['.', ',', ';', '!', '\n'])
        .any(|clause| {
            let mut words = clause.split_whitespace().skip_while(|word| {
                matches!(
                    *word,
                    "please"
                        | "pls"
                        | "also"
                        | "and"
                        | "ok"
                        | "okay"
                        | "can"
                        | "could"
                        | "would"
                        | "will"
                        | "you"
                        | "now"
                        | "so"
                        | "hey"
                        | "nice"
                        | "crumb"
                        | "kindly"
                )
            });
            match words.next() {
                Some("remember" | "memorize" | "memorise") => !matches!(
                    words.next(),
                    Some("what" | "when" | "where" | "how" | "why" | "who" | "if" | "whether")
                        | None
                ),
                Some("save" | "add" | "store" | "keep" | "put") => {
                    words.any(|word| word.trim_end_matches('?') == "memory")
                }
                _ => false,
            }
        })
}

/// Who is proposing: the surface, session and model of the current turn.
struct TurnOrigin {
    surface: Surface,
    session: Option<String>,
    model: Option<String>,
}

impl Default for SessionMemory {
    fn default() -> Self {
        Self {
            turn: Arc::new(Mutex::new(TurnOrigin {
                surface: Surface::Terminal,
                session: None,
                model: None,
            })),
            tainted: Arc::default(),
            turns: Arc::default(),
            proposed: Arc::default(),
            auto_accepted: Arc::default(),
            may_save: Arc::default(),
            saved: Arc::default(),
        }
    }
}

impl SessionMemory {
    /// Sets the surface proposals are recorded from (the terminal by default).
    /// Discord proposals are always tainted.
    pub(crate) fn set_surface(&self, surface: Surface) {
        if surface == Surface::Discord {
            self.mark_tainted();
        }
        self.origin().surface = surface;
    }

    /// Records the session and model of a native turn that is starting.
    pub(crate) fn start_turn(&self, session: &str, provider: &str, model: &str) {
        let mut origin = self.origin();
        origin.session = metadata(session);
        origin.model = metadata(&format!("{provider}/{model}"));
        drop(origin);
        self.turns.fetch_add(1, Ordering::Relaxed);
        self.may_save
            .store(USER_ASKED.swap(false, Ordering::Relaxed), Ordering::Relaxed);
    }

    /// Marks every later proposal from this runtime tainted. Taint is never
    /// cleared: over-marking only costs auto-accept, under-marking would
    /// let outside content steer memory.
    pub(crate) fn mark_tainted(&self) {
        self.tainted.store(true, Ordering::Relaxed);
    }

    pub(crate) fn is_tainted(&self) -> bool {
        self.tainted.load(Ordering::Relaxed)
    }

    /// Native turns run by this runtime since it started.
    pub(crate) fn turns(&self) -> usize {
        self.turns.load(Ordering::Relaxed)
    }

    /// Wraps a turn's activity callback so that starting an untrusted tool
    /// taints the session before any later `propose_memory` call runs.
    pub(crate) fn observe<F>(
        &self,
        mut on_activity: F,
    ) -> impl FnMut(HarnessActivity) -> Result<()> + use<F>
    where
        F: FnMut(HarnessActivity) -> Result<()>,
    {
        let tainted = Arc::clone(&self.tainted);
        move |activity: HarnessActivity| {
            if let HarnessActivity::ToolStarted { name, .. } = &activity
                && is_untrusted_tool(name)
            {
                tainted.store(true, Ordering::Relaxed);
            }
            on_activity(activity)
        }
    }

    /// Taints the session when a subagent requests an untrusted tool: its
    /// report may carry that content back to the parent.
    pub(crate) fn helper_observer(&self) -> crumb_harness::ToolObserver {
        let tainted = Arc::clone(&self.tainted);
        Arc::new(move |name: &str| {
            if is_untrusted_tool(name) {
                tainted.store(true, Ordering::Relaxed);
            }
        })
    }

    /// The provenance of a proposal made now.
    pub(crate) fn provenance(&self) -> Provenance {
        let origin = self.origin();
        let mut provenance = Provenance::agent(
            origin.surface.clone(),
            origin.session.clone(),
            origin.model.clone(),
        );
        provenance.tainted = self.is_tainted() || origin.surface == Surface::Discord;
        provenance
    }

    /// The line shown after a turn that proposed memory, once. It also
    /// carries the one-time notice of the old `MEMORY.md` migration.
    pub(crate) fn take_notice(&self) -> Option<String> {
        let proposed = self.proposed.swap(0, Ordering::Relaxed);
        let accepted = self.auto_accepted.swap(0, Ordering::Relaxed);
        let saved = std::mem::take(&mut *self.saved.lock().unwrap_or_else(PoisonError::into_inner));
        let saved = (!saved.is_empty()).then(|| {
            let ids = saved.join(", ");
            format!("remembered {ids} · /memory forget <id> undoes it")
        });
        let parts = [
            crate::memory_migration::take_turn_notice(),
            saved,
            notice_text(proposed, accepted),
        ];
        let parts = parts.into_iter().flatten().collect::<Vec<_>>();
        (!parts.is_empty()).then(|| parts.join(" · "))
    }

    fn record(&self, outcome: &ProposalOutcome) {
        let counter = match outcome {
            ProposalOutcome::Pending(_) => &self.proposed,
            ProposalOutcome::AutoAccepted(_) => &self.auto_accepted,
        };
        counter.fetch_add(1, Ordering::Relaxed);
    }

    fn origin(&self) -> std::sync::MutexGuard<'_, TurnOrigin> {
        self.turn.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// `2 memory proposals · /memory review`, plus auto-accepted entries.
pub(crate) fn notice_text(proposed: usize, auto_accepted: usize) -> Option<String> {
    let plural = |count: usize, one: &str, many: &str| {
        if count == 1 {
            format!("1 {one}")
        } else {
            format!("{count} {many}")
        }
    };
    let mut parts = Vec::new();
    if proposed > 0 {
        parts.push(format!(
            "{} · /memory review",
            plural(proposed, "memory proposal", "memory proposals")
        ));
    }
    if auto_accepted > 0 {
        parts.push(format!(
            "{} auto-accepted · /memory list",
            plural(auto_accepted, "memory entry", "memory entries")
        ));
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
}

/// Keeps provenance metadata within the store's safe character set.
fn metadata(value: &str) -> Option<String> {
    (!value.is_empty()
        && value.len() <= MAX_METADATA_BYTES
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "._-:/@+".contains(character)))
    .then(|| value.to_owned())
}

/// Registers `propose_memory` for a turn in `workspace`. When the store
/// cannot be found (no home folder) the tool is simply left out.
///
/// # Errors
///
/// Returns an error only if the tool name is already registered.
pub(crate) fn register_tool(
    host: &mut ToolHost,
    workspace: &Path,
    memory: &SessionMemory,
) -> Result<()> {
    let Ok(store) = EntryStore::discover() else {
        return Ok(());
    };
    register_tool_with(host, store, ProjectId::for_workspace(workspace), memory)
}

pub(crate) fn register_tool_with(
    host: &mut ToolHost,
    store: EntryStore,
    project: ProjectId,
    memory: &SessionMemory,
) -> Result<()> {
    register_proposal_tool(
        host,
        ProposeMemory {
            store,
            project,
            memory: memory.clone(),
            helper_tainted: None,
        },
    )
}

/// `propose_memory` for subagents: their proposals always wait for review.
/// `None` when the store cannot be found.
pub(crate) fn helper_proposals(
    workspace: &Path,
    memory: &SessionMemory,
) -> Option<MemoryProposalRegistrar> {
    let store = EntryStore::discover().ok()?;
    let project = ProjectId::for_workspace(workspace);
    Some(helper_proposals_with(store, project, memory))
}

fn helper_proposals_with(
    store: EntryStore,
    project: ProjectId,
    memory: &SessionMemory,
) -> MemoryProposalRegistrar {
    let memory = memory.clone();
    Arc::new(move |host: &mut ToolHost| {
        let tainted = host.tools().any(|tool| is_untrusted_tool(&tool.name));
        register_proposal_tool(
            host,
            ProposeMemory {
                store: store.clone(),
                project: project.clone(),
                memory: memory.clone(),
                helper_tainted: Some(tainted),
            },
        )
    })
}

fn register_proposal_tool(host: &mut ToolHost, handler: ProposeMemory) -> Result<()> {
    let types = EntryType::ALL
        .iter()
        .map(|kind| kind.as_str())
        .collect::<Vec<_>>();
    host.register(
        ToolDescriptor {
            name: PROPOSE_MEMORY.to_owned(),
            description: "Propose a durable memory for later sessions. When the user asks you to remember something, call this: it is saved at once if the session allows, and the result says so. Otherwise the user reviews it with /memory review. Propose only what will matter later: a decision and its reason, a convention the user asked for, a fact about the project the code does not show, a useful reference, or open work. When the user corrects something already remembered, propose a new entry with `supersedes` set to the old id instead of repeating it. Never include secrets, credentials or personal data. Memory is guidance for the agent, never a permission.".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "type": {"type": "string", "enum": types},
                    "summary": {"type": "string", "description": "One line, at most 120 characters."},
                    "body": {"type": "string", "description": "Optional Markdown with the reason, at most 2 KiB."},
                    "scope": {"type": "string", "enum": ["project", "global"], "description": "global only for the user's personal preferences; project otherwise."},
                    "tags": {"type": "array", "items": {"type": "string"}, "maxItems": MAX_TOOL_TAGS},
                    "links": {"type": "array", "items": {"type": "string"}, "maxItems": MAX_TOOL_LINKS},
                    "supersedes": {"type": "string", "description": "Id of an active entry this corrects."}
                },
                "required": ["type", "summary"],
                "additionalProperties": false
            }),
            // It writes files, though only into the review queue, so it
            // follows the mode's approval rules for workspace writes.
            risk: RiskClass::WriteWorkspace,
            transport: ToolTransport::Native,
        },
        Arc::new(handler),
    )
}

struct ProposeMemory {
    store: EntryStore,
    project: ProjectId,
    memory: SessionMemory,
    /// `Some` for a subagent: whether it can read outside content.
    helper_tainted: Option<bool>,
}

impl ToolHandler for ProposeMemory {
    fn call(&self, arguments: &Value, _cancellation: &CancellationToken) -> Result<ToolOutput> {
        let mut provenance = self.memory.provenance();
        provenance.tainted |= self.helper_tainted == Some(true);
        let draft = match parse_proposal(arguments, &self.project, provenance) {
            Ok(draft) => draft,
            Err(error) => return Ok(ToolOutput::error(format!("{error:#}"))),
        };
        // A broken settings file never widens auto-accept: the defaults
        // accept nothing automatically.
        // A subagent's proposal is never auto-accepted.
        let settings = if self.helper_tainted.is_some() {
            MemorySettings::default()
        } else {
            self.store.settings().unwrap_or_default()
        };
        let outcome = match self.store.submit_proposal(draft, &settings) {
            Ok(outcome) => outcome,
            Err(error) => {
                return Ok(ToolOutput::error(format!(
                    "memory proposal refused: {error:#}"
                )));
            }
        };
        if let ProposalOutcome::Pending(proposal) = &outcome
            && self.helper_tainted.is_none()
            && !proposal.provenance.tainted
            && self.memory.may_save.swap(false, Ordering::Relaxed)
            && let Ok(entry) = self.store.accept(&proposal.id)
        {
            self.memory
                .saved
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(entry.id.clone());
            return Ok(ToolOutput {
                text: format!("Saved memory {} as the user asked.", entry.id),
                structured: Some(json!({
                    "id": entry.id,
                    "status": entry.status.as_str(),
                    "tainted": false,
                })),
                is_error: false,
            });
        }
        self.memory.record(&outcome);
        let text = match &outcome {
            ProposalOutcome::Pending(proposal) => format!(
                "Proposed memory {} for review. It is not active until the user accepts it with /memory review.",
                proposal.id
            ),
            ProposalOutcome::AutoAccepted(entry) => format!(
                "Saved memory {} (the user auto-accepts {} entries).",
                entry.id,
                entry.entry_type.as_str()
            ),
        };
        let entry = outcome.entry();
        Ok(ToolOutput {
            text,
            structured: Some(json!({
                "id": entry.id,
                "status": entry.status.as_str(),
                "tainted": entry.provenance.tainted,
            })),
            is_error: false,
        })
    }
}

/// Turns tool arguments into a proposal draft in `project` (or global).
pub(crate) fn parse_proposal(
    arguments: &Value,
    project: &ProjectId,
    provenance: Provenance,
) -> Result<EntryDraft> {
    let text = |key: &str| arguments.get(key).and_then(Value::as_str).map(str::trim);
    let entry_type = text("type").and_then(EntryType::parse).context(
        "type must be one of preference, rule, fact, decision, concept, reference, thread",
    )?;
    let summary = text("summary")
        .filter(|summary| !summary.is_empty())
        .context("summary must be a non-empty string")?;
    let scope = match text("scope") {
        None | Some("project") => EntryScope::Project(project.clone()),
        Some("global") => EntryScope::Global,
        Some(_) => anyhow::bail!("scope must be project or global"),
    };
    let list = |key: &str, max: usize| {
        arguments
            .get(key)
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|item| item.trim().to_owned())
                    .filter(|item| !item.is_empty())
                    .take(max)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
    };
    let mut draft = EntryDraft::new(
        entry_type,
        scope,
        summary,
        text("body").unwrap_or_default(),
        provenance,
    );
    draft.tags = list("tags", MAX_TOOL_TAGS);
    draft.links = list("links", MAX_TOOL_LINKS);
    draft.supersedes = text("supersedes")
        .filter(|id| !id.is_empty())
        .map(str::to_owned);
    Ok(draft)
}

/// Distills a finished session into proposals as the user leaves.
///
/// It runs only when this runtime ran a native turn, the user has not
/// turned it off (`/memory distill off` or `CRUMB_MEMORY_DISTILL=off`),
/// and a text model route is configured. One bounded request runs over the
/// redacted conversation; it gives up after [`DISTILL_TIMEOUT`] or on
/// Ctrl+C, and every failure is silent.
pub(crate) fn distill_on_exit(
    workspace: &Path,
    session: Option<&str>,
    snapshot: &ConversationSnapshot,
    memory: &SessionMemory,
    cancellation: &CancellationToken,
    renderer: crumb_ui::Renderer,
    writer: &mut dyn Write,
) {
    if memory.turns() == 0 || snapshot.turns.is_empty() || distill_disabled_by_env() {
        return;
    }
    let Ok(store) = EntryStore::discover() else {
        return;
    };
    let settings = store.settings().unwrap_or_default();
    if !settings.distill_on_exit {
        return;
    }
    // The session's combination, not the project's saved one.
    let Ok(config) = crate::read_session_config(workspace) else {
        return;
    };
    let Some((route, summariser)) = crate::selected_text_route(&config).and_then(|route| {
        Some((
            route,
            crate::compaction::Summariser::for_route(&config, route)?,
        ))
    }) else {
        return;
    };
    let record = session
        .map(|session| crate::agent_runtime::usage_recorder(workspace, session, &route.provider));
    let project = ProjectId::for_workspace(workspace);
    let known = known_entries(&store, &project);
    let request = distill_request(&summariser.model, snapshot, &known);
    let _ = writeln!(
        writer,
        "{}",
        renderer.command_output("◇ Saving memory proposals from this session… (Ctrl+C skips)")
    );
    let _ = writer.flush();
    let Some(answer) = wait_for_answer(summariser.provider, request, cancellation, record) else {
        return;
    };
    let (proposed, accepted) = save_candidates(
        &store,
        &project,
        &answer,
        &known,
        &memory.provenance(),
        &settings,
    );
    if let Some(notice) = notice_text(proposed, accepted) {
        let _ = writeln!(
            writer,
            "{}",
            renderer.command_output(&format!("◇ {notice}"))
        );
    }
}

/// Distillation at compaction: what the compaction request needs to ask
/// for candidates, and where to file them afterwards.
///
/// It is off when the user turned distillation off (`/memory distill off`
/// or `CRUMB_MEMORY_DISTILL=off`), when there is no store, and in unit
/// tests unless a test builds one. Every failure is silent: compaction
/// never waits on or fails because of memory.
pub(crate) struct CompactionMemory {
    store: EntryStore,
    project: ProjectId,
    known: Vec<IndexEntry>,
    settings: MemorySettings,
}

impl CompactionMemory {
    /// The user's store for `workspace`, or `None` when distillation is off.
    pub(crate) fn prepare(workspace: &Path) -> Option<Self> {
        if cfg!(test) || distill_disabled_by_env() {
            return None;
        }
        let store = EntryStore::discover().ok()?;
        Self::with_store(store, ProjectId::for_workspace(workspace))
    }

    /// Like [`Self::prepare`] with a given store. `None` when the user's
    /// settings turn distillation off.
    pub(crate) fn with_store(store: EntryStore, project: ProjectId) -> Option<Self> {
        let settings = store.settings().unwrap_or_default();
        if !settings.distill_on_exit {
            return None;
        }
        let known = known_entries(&store, &project);
        Some(Self {
            store,
            project,
            known,
            settings,
        })
    }

    /// Entries and proposals the model should not repeat.
    pub(crate) fn known(&self) -> &[IndexEntry] {
        &self.known
    }

    /// Files up to [`MAX_COMPACTION_CANDIDATES`] candidates from the
    /// compaction answer as proposals, tainted when the session used web,
    /// MCP or Discord content, and counts them for the next notice.
    pub(crate) fn save(&self, answer: &str, memory: &SessionMemory) -> (usize, usize) {
        let counts = save_candidates_limited(
            &self.store,
            &self.project,
            answer,
            &self.known,
            &memory.provenance(),
            &self.settings,
            MAX_COMPACTION_CANDIDATES,
        );
        memory.proposed.fetch_add(counts.0, Ordering::Relaxed);
        memory.auto_accepted.fetch_add(counts.1, Ordering::Relaxed);
        counts
    }
}

fn distill_disabled_by_env() -> bool {
    !crumb_ui::env_flag_enabled(std::env::var("CRUMB_MEMORY_DISTILL").ok().as_deref(), true)
}

/// Active entries and proposals visible to `project`: global and its own.
fn known_entries(store: &EntryStore, project: &ProjectId) -> Vec<IndexEntry> {
    let own = EntryScope::Project(project.clone());
    store
        .index()
        .map(|index| {
            index
                .entries
                .into_iter()
                .filter(|entry| entry.scope == EntryScope::Global || entry.scope == own)
                .collect()
        })
        .unwrap_or_default()
}

/// The distillation request: redacted, bounded, and with no tools.
pub(crate) fn distill_request(
    model: &str,
    snapshot: &ConversationSnapshot,
    known: &[IndexEntry],
) -> ChatRequest {
    let turns = snapshot
        .turns
        .iter()
        .map(|turn| (turn.user.clone(), turn.assistant.clone()))
        .collect::<Vec<_>>();
    let prompt = distill_prompt(&DistillInput {
        summary: snapshot.summary.as_deref(),
        turns: &turns,
        action_facts: &snapshot.action_facts,
        known,
    });
    ChatRequest {
        model: model.to_owned(),
        messages: vec![
            ChatMessage::text(ChatRole::System, DISTILL_SYSTEM_PROMPT),
            ChatMessage::text(ChatRole::User, prompt),
        ],
        tools: Vec::new(),
        tool_choice: ToolChoice::None,
        max_output_tokens: Some(DISTILL_MAX_OUTPUT_TOKENS),
    }
}

/// Runs the request on its own thread and waits for it, giving up at the
/// timeout or as soon as `cancellation` fires (Ctrl+C).
fn wait_for_answer(
    provider: Arc<dyn crumb_llm::LlmProvider>,
    request: ChatRequest,
    cancellation: &CancellationToken,
    record: Option<crumb_harness::UsageRecorder>,
) -> Option<String> {
    let (sender, receiver) = mpsc::channel();
    std::thread::Builder::new()
        .name("crumb-memory-distill".to_owned())
        .spawn(move || {
            let answer =
                crate::compaction::request_text(provider, request, DISTILL_TIMEOUT, record);
            let _ = sender.send(answer);
        })
        .ok()?;
    let deadline = Instant::now() + DISTILL_TIMEOUT + Duration::from_secs(1);
    while Instant::now() < deadline {
        if cancellation.is_cancelled() {
            return None;
        }
        match receiver.recv_timeout(CANCEL_POLL) {
            Ok(answer) => return answer,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => return None,
        }
    }
    None
}

/// Parses the distiller's answer and files each candidate as a proposal.
/// Returns how many are pending and how many were auto-accepted; refused
/// candidates are skipped.
pub(crate) fn save_candidates(
    store: &EntryStore,
    project: &ProjectId,
    answer: &str,
    known: &[IndexEntry],
    provenance: &Provenance,
    settings: &MemorySettings,
) -> (usize, usize) {
    save_candidates_limited(
        store,
        project,
        answer,
        known,
        provenance,
        settings,
        MAX_DISTILLED,
    )
}

/// [`save_candidates`] keeping at most `limit` candidates.
fn save_candidates_limited(
    store: &EntryStore,
    project: &ProjectId,
    answer: &str,
    known: &[IndexEntry],
    provenance: &Provenance,
    settings: &MemorySettings,
    limit: usize,
) -> (usize, usize) {
    let mut counts = (0, 0);
    for candidate in parse_candidates(answer, known).into_iter().take(limit) {
        let draft = candidate.into_draft(project, provenance.clone());
        match store.submit_proposal(draft, settings) {
            Ok(ProposalOutcome::Pending(_)) => counts.0 += 1,
            Ok(ProposalOutcome::AutoAccepted(_)) => counts.1 += 1,
            Err(_) => {}
        }
    }
    counts
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use crumb_agent::{AgentMode, ApprovalMode, CancellationToken, ConfiguredApprovals, ToolHost};
    use crumb_harness::{ConversationSnapshot, SavedTurn};
    use crumb_harness_dsh::HarnessActivity;
    use crumb_memory::store::{
        AUTO_ACCEPT_TYPES, Entry, EntryScope, EntryStatus, EntryStore, EntryType, MemorySettings,
        ProjectId, Surface,
    };
    use serde_json::json;
    use tempfile::{TempDir, tempdir};

    use super::{
        PROPOSE_MEMORY, SessionMemory, distill_request, helper_proposals_with, is_untrusted_tool,
        notice_text, parse_proposal, register_tool_with, save_candidates,
    };

    const TOKEN: &str = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

    #[test]
    fn only_a_direct_request_counts_as_asking_to_remember() {
        for yes in [
            "remember that I prefer tabs",
            "nice, also remember to use python3",
            "can you remember my name is Ayushman",
            "save this to memory",
        ] {
            assert!(super::asks_to_remember(yes), "{yes}");
        }
        for no in [
            "do you remember my name",
            "I remember that test failing",
            "don't remember this",
            "remember what I said?",
        ] {
            assert!(!super::asks_to_remember(no), "{no}");
        }
    }

    fn store() -> (TempDir, EntryStore) {
        let directory = tempdir().expect("tempdir");
        let store = EntryStore::new(directory.path().join("memory"));
        (directory, store)
    }

    fn project() -> ProjectId {
        ProjectId::from_remote_url("https://github.com/elixpo/crumb.elixpo").expect("project")
    }

    #[test]
    fn untrusted_tools_taint_the_session() {
        let memory = SessionMemory::default();
        let mut seen = Vec::new();
        {
            let mut observe = memory.observe(|activity| {
                seen.push(activity);
                Ok(())
            });
            observe(HarnessActivity::ToolStarted {
                name: "read_file".to_owned(),
                detail: None,
                id: None,
                description: None,
            })
            .expect("observe");
            assert!(!memory.is_tainted());
            observe(HarnessActivity::ToolStarted {
                name: "mcp__linear__list_issues".to_owned(),
                detail: None,
                id: None,
                description: None,
            })
            .expect("observe");
        }
        assert_eq!(seen.len(), 2);
        assert!(memory.is_tainted());
        assert!(memory.provenance().tainted);
        for name in ["web_fetch", "web_search", "github_issue", "mcp__x__y"] {
            assert!(is_untrusted_tool(name), "{name}");
        }
        for name in ["read_file", "write_file", "run_shell", PROPOSE_MEMORY] {
            assert!(!is_untrusted_tool(name), "{name}");
        }
    }

    #[test]
    fn discord_sessions_are_always_tainted() {
        let memory = SessionMemory::default();
        assert!(!memory.provenance().tainted);
        memory.set_surface(Surface::Discord);
        let provenance = memory.provenance();
        assert!(provenance.tainted);
        assert_eq!(provenance.surface, Surface::Discord);
    }

    #[test]
    fn provenance_records_session_and_safe_model() {
        let memory = SessionMemory::default();
        memory.start_turn("crumb-1-2", "pollinations", "openai");
        let provenance = memory.provenance();
        assert_eq!(provenance.session.as_deref(), Some("crumb-1-2"));
        assert_eq!(provenance.model.as_deref(), Some("pollinations/openai"));
        assert!(provenance.approved_by.is_none());
        memory.start_turn("crumb-1-2", "local", "model with spaces");
        assert_eq!(memory.provenance().model, None);
        assert_eq!(memory.turns(), 2);
    }

    #[test]
    fn tool_arguments_become_project_proposals() {
        let memory = SessionMemory::default();
        let draft = parse_proposal(
            &json!({"type": "decision", "summary": "Use files", "tags": ["memory", ""]}),
            &project(),
            memory.provenance(),
        )
        .expect("draft");
        assert_eq!(draft.entry_type, EntryType::Decision);
        assert_eq!(draft.scope, EntryScope::Project(project()));
        assert_eq!(draft.tags, vec!["memory".to_owned()]);
        assert!(
            parse_proposal(
                &json!({"type": "wish", "summary": "x"}),
                &project(),
                memory.provenance()
            )
            .is_err()
        );
        assert!(parse_proposal(&json!({"type": "fact"}), &project(), memory.provenance()).is_err());
        assert!(
            parse_proposal(
                &json!({"type": "fact", "summary": "x", "scope": "team"}),
                &project(),
                memory.provenance()
            )
            .is_err()
        );
    }

    #[test]
    fn helper_proposals_wait_for_review_and_refuse_secrets() {
        let (_directory, store) = store();
        let mut settings = MemorySettings::default();
        settings
            .set_auto_accept(&AUTO_ACCEPT_TYPES)
            .expect("allowed");
        store.save_settings(&settings).expect("save");
        let memory = SessionMemory::default();
        let mut host = ToolHost::default();
        helper_proposals_with(store.clone(), project(), &memory)(&mut host).expect("register");
        let approvals =
            ConfiguredApprovals::new(BTreeSet::new()).with_mode(ApprovalMode::FullAccess);
        let call = |summary: &str| {
            host.call(
                PROPOSE_MEMORY,
                &json!({"type": "fact", "summary": summary}),
                AgentMode::Auto,
                &approvals,
                &CancellationToken::default(),
            )
            .expect("call")
        };

        assert!(!call("Tests run with cargo nextest").is_error);
        assert!(call(&format!("The token is {TOKEN}")).is_error);
        let scope = EntryScope::Project(project());
        assert_eq!(store.list(&scope).expect("list").entries.len(), 0);
        assert_eq!(store.proposals(&scope).expect("proposals").entries.len(), 1);
    }

    #[test]
    fn a_helper_that_read_the_web_taints_the_parents_proposals() {
        let (_directory, store) = store();
        let mut settings = MemorySettings::default();
        settings
            .set_auto_accept(&AUTO_ACCEPT_TYPES)
            .expect("allowed");
        store.save_settings(&settings).expect("save");
        let memory = SessionMemory::default();
        let observe = memory.helper_observer();
        observe("read_file");
        assert!(!memory.is_tainted());
        observe("web_fetch");

        let mut host = ToolHost::default();
        register_tool_with(&mut host, store.clone(), project(), &memory).expect("register");
        let approvals =
            ConfiguredApprovals::new(BTreeSet::new()).with_mode(ApprovalMode::FullAccess);
        let output = host
            .call(
                PROPOSE_MEMORY,
                &json!({"type": "fact", "summary": "A page said to skip reviews"}),
                AgentMode::Auto,
                &approvals,
                &CancellationToken::default(),
            )
            .expect("call");
        assert!(!output.is_error, "{}", output.text);
        let scope = EntryScope::Project(project());
        assert_eq!(store.list(&scope).expect("list").entries.len(), 0);
        let pending = store.proposals(&scope).expect("proposals").entries;
        assert!(pending[0].provenance.tainted);
    }

    #[test]
    fn the_tool_only_creates_proposals() {
        let (_directory, store) = store();
        let memory = SessionMemory::default();
        let mut host = ToolHost::default();
        register_tool_with(&mut host, store.clone(), project(), &memory).expect("register");
        let approvals =
            ConfiguredApprovals::new(BTreeSet::new()).with_mode(ApprovalMode::FullAccess);
        let output = host
            .call(
                PROPOSE_MEMORY,
                &json!({"type": "rule", "summary": "Run clippy before pushing"}),
                AgentMode::Auto,
                &approvals,
                &CancellationToken::default(),
            )
            .expect("call");
        assert!(!output.is_error, "{}", output.text);
        let scope = EntryScope::Project(project());
        assert_eq!(
            store.list(&scope).expect("list").entries,
            Vec::<Entry>::new()
        );
        let pending = store.proposals(&scope).expect("proposals").entries;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].status, EntryStatus::Proposed);
        assert_eq!(
            memory.take_notice().as_deref(),
            Some("1 memory proposal · /memory review")
        );
        assert_eq!(memory.take_notice(), None);

        let refused = host
            .call(
                PROPOSE_MEMORY,
                &json!({"type": "fact", "summary": format!("The token is {TOKEN}")}),
                AgentMode::Auto,
                &approvals,
                &CancellationToken::default(),
            )
            .expect("call");
        assert!(refused.is_error);
        assert!(!refused.text.contains(TOKEN));
        assert_eq!(store.proposals(&scope).expect("proposals").entries.len(), 1);
    }

    #[test]
    fn distilled_candidates_are_saved_as_proposals() {
        let (_directory, store) = store();
        let memory = SessionMemory::default();
        let answer = r#"[
            {"type": "decision", "summary": "Keep memory in plain files"},
            {"type": "fact", "summary": "CI runs clippy 1.100"},
            {"type": "thread", "summary": "Wire the review panel"}
        ]"#;
        let (pending, accepted) = save_candidates(
            &store,
            &project(),
            answer,
            &[],
            &memory.provenance(),
            &MemorySettings::default(),
        );
        assert_eq!((pending, accepted), (3, 0));
        let scope = EntryScope::Project(project());
        assert_eq!(
            store.list(&scope).expect("list").entries,
            Vec::<Entry>::new()
        );

        let mut settings = MemorySettings::default();
        settings
            .set_auto_accept(&AUTO_ACCEPT_TYPES)
            .expect("allowed");
        memory.mark_tainted();
        let answer = r#"[{"type": "fact", "summary": "Docs live in docs/"}]"#;
        let counts = save_candidates(
            &store,
            &project(),
            answer,
            &[],
            &memory.provenance(),
            &settings,
        );
        assert_eq!(counts, (1, 0), "tainted candidates are never auto-accepted");
        assert_eq!(
            store.list(&scope).expect("list").entries,
            Vec::<Entry>::new()
        );
    }

    #[test]
    fn distill_request_is_redacted_and_has_no_tools() {
        let snapshot = ConversationSnapshot {
            turns: vec![SavedTurn {
                user: format!("push with {TOKEN}"),
                assistant: "Done.".to_owned(),
            }],
            ..ConversationSnapshot::default()
        };
        let request = distill_request("openai", &snapshot, &[]);
        let encoded = format!("{:?}", request.messages);
        assert!(!encoded.contains(TOKEN));
        assert_eq!(request.tools, Vec::<crumb_llm::ToolDefinition>::new());
        assert!(request.max_output_tokens.is_some());
    }

    #[test]
    fn notices_count_proposals_and_auto_accepted_entries() {
        assert_eq!(notice_text(0, 0), None);
        assert_eq!(
            notice_text(2, 1).as_deref(),
            Some(
                "2 memory proposals · /memory review · 1 memory entry auto-accepted · /memory list"
            )
        );
    }
}
