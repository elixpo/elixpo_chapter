use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crumb_agent::{
    AgentMode, ApprovalBroker, CancellationToken, DenyAllApprovals, RiskClass, ToolDescriptor,
    ToolHandler, ToolHost, ToolOutput, ToolTransport, TurnInbox,
};
use crumb_llm::{
    ChatEvent, ChatRequest, ChatRole, EmbeddingResponse, FinishReason, ProviderError,
    ProviderErrorKind, TokenUsage, ToolCall,
};
use serde_json::{Value, json};
use tempfile::TempDir;

use super::{
    DELEGATE, DelegateRecord, DelegateRequest, DelegateState, DelegationBoard, DelegationConfig,
    DelegationLimits, Intake, REPORT_PREFIX, load_record, mentioned_paths,
    register_delegation_tools, save_record, triage,
};
use crate::HarnessLimits;

type Script = dyn Fn(&ChatRequest) -> Vec<ChatEvent> + Send + Sync;

/// Answers each model request from a closure, which may block to hold a
/// sub-agent in place.
struct Scripted(Box<Script>);

struct Events(VecDeque<ChatEvent>);

impl crumb_llm::ChatStream for Events {
    fn next(&mut self) -> crumb_llm::ProviderFuture<'_, Option<ChatEvent>> {
        Box::pin(std::future::ready(Ok(self.0.pop_front())))
    }
}

impl crumb_llm::LlmProvider for Scripted {
    fn name(&self) -> &'static str {
        "scripted"
    }

    fn list_models(&self) -> crumb_llm::ProviderFuture<'_, Vec<crumb_llm::ModelInfo>> {
        Box::pin(std::future::ready(Ok(Vec::new())))
    }

    fn chat_stream(
        &self,
        request: ChatRequest,
    ) -> crumb_llm::ProviderFuture<'_, Box<dyn crumb_llm::ChatStream>> {
        let events = (self.0)(&request);
        Box::pin(std::future::ready(Ok(
            Box::new(Events(events.into())) as Box<dyn crumb_llm::ChatStream>
        )))
    }

    fn embeddings(
        &self,
        _request: crumb_llm::EmbeddingRequest,
    ) -> crumb_llm::ProviderFuture<'_, EmbeddingResponse> {
        Box::pin(std::future::ready(Err(ProviderError::new(
            ProviderErrorKind::Other,
            "unused",
            false,
        ))))
    }
}

fn answer(text: &str) -> Vec<ChatEvent> {
    vec![
        ChatEvent::TextDelta(text.to_owned()),
        ChatEvent::Finished(FinishReason::Stop),
    ]
}

fn call(name: &str, arguments: Value) -> Vec<ChatEvent> {
    vec![
        ChatEvent::ToolCall(ToolCall {
            id: format!("call_{name}"),
            name: name.to_owned(),
            arguments,
        }),
        ChatEvent::Finished(FinishReason::ToolCall),
    ]
}

fn has_tool_result(request: &ChatRequest) -> bool {
    request
        .messages
        .iter()
        .any(|message| message.role == ChatRole::Tool)
}

fn mentions(request: &ChatRequest, text: &str) -> bool {
    request
        .messages
        .iter()
        .any(|message| message.content.contains(text))
}

/// Opens once; blocked callers wait for it.
#[derive(Clone, Default)]
struct Gate(Arc<AtomicBool>);

impl Gate {
    fn open(&self) {
        self.0.store(true, Ordering::Release);
    }

    fn wait(&self) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !self.0.load(Ordering::Acquire) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

/// A tool that counts its calls and may block on a gate.
struct Probe {
    calls: Arc<AtomicUsize>,
    gate: Option<Gate>,
}

impl ToolHandler for Probe {
    fn call(
        &self,
        _arguments: &Value,
        _cancellation: &CancellationToken,
    ) -> anyhow::Result<ToolOutput> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        if let Some(gate) = &self.gate {
            gate.wait();
        }
        Ok(ToolOutput::text("probe done"))
    }
}

fn probe(host: &mut ToolHost, name: &str, risk: RiskClass, gate: Option<Gate>) -> Arc<AtomicUsize> {
    let calls = Arc::new(AtomicUsize::new(0));
    host.register(
        ToolDescriptor {
            name: name.to_owned(),
            description: format!("{name} probe"),
            input_schema: json!({"type": "object"}),
            risk,
            transport: ToolTransport::Native,
        },
        Arc::new(Probe {
            calls: Arc::clone(&calls),
            gate,
        }),
    )
    .expect("probe registers");
    calls
}

fn setup(
    host: &mut ToolHost,
    limits: DelegationLimits,
    script: Box<Script>,
    idle: Arc<dyn ApprovalBroker>,
) -> (TempDir, DelegationBoard) {
    let workspace = TempDir::new().expect("workspace");
    let board = DelegationBoard::new(limits);
    register_delegation_tools(
        host,
        &board,
        DelegationConfig {
            provider: Arc::new(Scripted(script)),
            idle_approvals: idle,
            workspace: workspace.path().to_path_buf(),
            journal_root: workspace.path().join("agents"),
            model: "fixture".to_owned(),
            max_output_tokens: Some(128),
            harness_limits: HarnessLimits {
                turn_timeout: Duration::from_secs(10),
                ..HarnessLimits::default()
            },
            project_instructions: Vec::new(),
            trusted_context: Vec::new(),
            registry: Some(crate::TeamRegistry::default()),
            hooks: None,
            record_usage: None,
            parent_session: "main-1".to_owned(),
            redact: None,
        },
    )
    .expect("delegation registers");
    (workspace, board)
}

const BRIEF: &str = "Read the parser module and list every error path that loses the line number. Scope: src/parser only; do not edit anything. Report back each path with the function name and a one-line fix suggestion.";

fn request(title: &str) -> DelegateRequest {
    DelegateRequest {
        title: title.to_owned(),
        brief: BRIEF.to_owned(),
        files: Vec::new(),
        write: false,
        budget: None,
    }
}

fn wait_until(what: &str, done: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !done() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn delegate_returns_at_once_and_the_report_wakes_the_idle_parent() {
    let gate = Gate::default();
    let held = gate.clone();
    let mut host = ToolHost::default();
    let (_workspace, board) = setup(
        &mut host,
        DelegationLimits::default(),
        Box::new(move |_| {
            held.wait();
            answer("Found two lossy error paths.")
        }),
        Arc::new(DenyAllApprovals),
    );
    let woken = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&woken);
    board.set_waker(Arc::new(move |reports| {
        if reports {
            count.fetch_add(1, Ordering::SeqCst);
        }
    }));

    let started = Instant::now();
    let output = host
        .call(
            DELEGATE,
            &json!({"title": "Audit parser errors", "brief": BRIEF}),
            AgentMode::Auto,
            &crumb_agent::ConfiguredApprovals::new(std::collections::BTreeSet::from([
                DELEGATE.to_owned()
            ])),
            &CancellationToken::default(),
        )
        .expect("delegate runs");

    assert!(!output.is_error, "{}", output.text);
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "delegate must not block"
    );
    assert!(
        output.text.contains("Agent \"Audit parser errors\" (d1)"),
        "{}",
        output.text
    );
    assert!(output.text.contains(BRIEF), "the full brief is shown");
    assert!(!board.has_reports());
    gate.open();
    wait_until("the report", || board.has_reports());
    let reports = board.take_reports();
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0].state, DelegateState::Done);
    assert!(reports[0].message().starts_with(REPORT_PREFIX));
    assert!(reports[0].text.contains("Found two lossy error paths."));
    assert_eq!(woken.load(Ordering::SeqCst), 1, "the idle parent is woken");
}

#[test]
fn a_report_reaches_the_running_parent_turn_instead_of_waiting() {
    let mut host = ToolHost::default();
    let (_workspace, board) = setup(
        &mut host,
        DelegationLimits::default(),
        Box::new(|_| answer("All clear.")),
        Arc::new(DenyAllApprovals),
    );
    let inbox = TurnInbox::default();
    board.attach_parent(inbox.clone(), Arc::new(DenyAllApprovals));

    board.delegate(request("Check docs")).expect("starts");
    wait_until("the finish", || {
        board
            .status("d1")
            .is_some_and(|status| !status.state.is_active())
    });

    let delivered = inbox.take();
    assert_eq!(delivered.len(), 1);
    assert!(delivered[0].starts_with(REPORT_PREFIX), "{}", delivered[0]);
    assert!(!board.has_reports(), "nothing waits once the turn read it");
    board.detach_parent();
}

#[test]
fn a_steering_message_arrives_at_the_next_step_boundary() {
    let gate = Gate::default();
    let mut host = ToolHost::default();
    let calls = probe(
        &mut host,
        "slow_read",
        RiskClass::ReadOnly,
        Some(gate.clone()),
    );
    let (_workspace, board) = setup(
        &mut host,
        DelegationLimits::default(),
        Box::new(|request| {
            if mentions(request, "STEER-42") {
                answer("Heard STEER-42 and narrowed the scope.")
            } else if has_tool_result(request) {
                answer("No message arrived.")
            } else {
                call("slow_read", json!({}))
            }
        }),
        Arc::new(DenyAllApprovals),
    );

    board.delegate(request("Read slowly")).expect("starts");
    wait_until("the tool call", || calls.load(Ordering::SeqCst) == 1);
    board
        .message("d1", "STEER-42: only look at src/parser/error.rs")
        .expect("queued");
    gate.open();
    wait_until("the report", || board.has_reports());

    let report = &board.take_reports()[0];
    assert!(report.text.contains("Heard STEER-42"), "{}", report.text);
    assert!(
        board.message("d1", "too late").is_err(),
        "a finished agent takes no messages"
    );
}

#[test]
fn the_concurrency_limit_queues_the_rest_and_one_writer_runs_at_a_time() {
    let gate = Gate::default();
    let held = gate.clone();
    let mut host = ToolHost::default();
    let (_workspace, board) = setup(
        &mut host,
        DelegationLimits {
            max_running: 2,
            ..DelegationLimits::default()
        },
        Box::new(move |_| {
            held.wait();
            answer("done")
        }),
        Arc::new(DenyAllApprovals),
    );
    let writer = |title: &str| DelegateRequest {
        write: true,
        ..request(title)
    };

    board.delegate(writer("Writer one")).expect("starts");
    board.delegate(writer("Writer two")).expect("queues");
    board.delegate(request("Reader")).expect("starts");
    wait_until("two working", || {
        board
            .snapshot()
            .iter()
            .filter(|status| status.state == DelegateState::Working)
            .count()
            == 2
    });

    let agents = board.snapshot();
    let count = |write: bool, state: DelegateState| {
        agents
            .iter()
            .filter(|status| status.write == write && status.state == state)
            .count()
    };
    assert_eq!(
        count(true, DelegateState::Working),
        1,
        "one writer at a time"
    );
    assert_eq!(count(true, DelegateState::Queued), 1);
    assert_eq!(count(false, DelegateState::Working), 1);
    gate.open();
    wait_until("all reports", || {
        board
            .snapshot()
            .iter()
            .all(|status| !status.state.is_active())
    });
    assert_eq!(board.take_reports().len(), 3);
}

#[test]
fn a_sub_agent_stops_when_its_token_budget_runs_out() {
    let mut host = ToolHost::default();
    probe(&mut host, "look", RiskClass::ReadOnly, None);
    let (_workspace, board) = setup(
        &mut host,
        DelegationLimits {
            agent_tokens: 1_500,
            ..DelegationLimits::default()
        },
        Box::new(|_| {
            let mut events = vec![ChatEvent::Usage(TokenUsage {
                input_tokens: 900,
                cached_input_tokens: 0,
                output_tokens: 100,
            })];
            events.extend(call("look", json!({})));
            events
        }),
        Arc::new(DenyAllApprovals),
    );

    board.delegate(request("Endless search")).expect("starts");
    wait_until("the stop", || board.has_reports());

    let report = &board.take_reports()[0];
    assert_eq!(report.state, DelegateState::Stopped);
    assert!(report.text.contains("token budget"), "{}", report.text);
    assert!(board.spent() >= 1_500);
}

#[test]
fn sub_agents_cannot_delegate_or_widen_permissions() {
    let mut host = ToolHost::default();
    let writes = probe(&mut host, "note_write", RiskClass::WriteWorkspace, None);
    let seen_tools = Arc::new(Mutex::new(Vec::new()));
    let record = Arc::clone(&seen_tools);
    let (_workspace, board) = setup(
        &mut host,
        DelegationLimits::default(),
        Box::new(move |request| {
            *record.lock().expect("tools") = request
                .tools
                .iter()
                .map(|tool| tool.name.clone())
                .collect::<Vec<_>>();
            if has_tool_result(request) {
                answer("Could not write the note.")
            } else {
                call("note_write", json!({}))
            }
        }),
        // The parent is idle and its policy asks before writes.
        Arc::new(DenyAllApprovals),
    );

    board
        .delegate(DelegateRequest {
            write: true,
            ..request("Write a note")
        })
        .expect("starts");
    wait_until("the report", || board.has_reports());

    assert_eq!(writes.load(Ordering::SeqCst), 0, "the write was denied");
    let tools = seen_tools.lock().expect("tools").clone();
    assert!(tools.contains(&"note_write".to_owned()));
    assert!(!tools.iter().any(|tool| tool == DELEGATE), "{tools:?}");
    assert_eq!(board.snapshot().len(), 1);
}

#[test]
fn briefs_must_be_explicit_and_titled() {
    assert!(DelegateRequest::parse(&json!({"title": "x", "brief": "fix it"})).is_err());
    assert!(DelegateRequest::parse(&json!({"brief": BRIEF})).is_err());
    let parsed = DelegateRequest::parse(
        &json!({"title": "Audit", "brief": BRIEF, "access": "write", "files": ["src/parser"]}),
    )
    .expect("valid");
    assert!(parsed.write);
    assert_eq!(parsed.files, ["src/parser"]);
}

#[test]
fn busy_requests_are_triaged_by_size_wording_and_file_claims() {
    let mut host = ToolHost::default();
    let gate = Gate::default();
    let held = gate.clone();
    let (_workspace, board) = setup(
        &mut host,
        DelegationLimits::default(),
        Box::new(move |_| {
            held.wait();
            answer("done")
        }),
        Arc::new(DenyAllApprovals),
    );
    board
        .delegate(DelegateRequest {
            files: vec!["src/parser".to_owned()],
            ..request("Parser audit")
        })
        .expect("starts");
    let agents = board.snapshot();

    assert_eq!(triage("what does `crumb acp` do?", &agents), Intake::Here);
    assert_eq!(
        triage("also handle the error in src/parser/error.rs", &agents),
        Intake::Steer {
            id: "d1".to_owned(),
            title: "Parser audit".to_owned()
        }
    );
    let large = "Implement a retry policy for the Pollinations client: add exponential backoff with jitter, cap it at five attempts, make it configurable in the provider settings, and add unit tests that cover the timing and the cap.";
    assert!(matches!(triage(large, &agents), Intake::Delegate { .. }));
    let correction = format!("actually {large}");
    assert_eq!(triage(&correction, &agents), Intake::Here);
    assert_eq!(
        mentioned_paths("see `src/lib.rs`, docs/ and https://example.com/x.html"),
        ["src/lib.rs", "docs/"]
    );
    gate.open();
}

#[test]
fn a_report_the_turn_never_read_waits_for_the_next_wake_up() {
    let mut host = ToolHost::default();
    let (_workspace, board) = setup(
        &mut host,
        DelegationLimits::default(),
        Box::new(|_| answer("Late news.")),
        Arc::new(DenyAllApprovals),
    );
    let inbox = TurnInbox::default();
    board.attach_parent(inbox.clone(), Arc::new(DenyAllApprovals));
    inbox
        .push("the user's own follow-up", 4, 1024)
        .expect("steering fits");

    board.delegate(request("Late reporter")).expect("starts");
    wait_until("the finish", || {
        board
            .status("d1")
            .is_some_and(|status| !status.state.is_active())
    });
    board.detach_parent();

    assert!(board.has_reports(), "the unread report waits");
    assert_eq!(inbox.take(), ["the user's own follow-up"]);
}

#[test]
fn a_stopped_sub_agent_is_continued_with_its_steps() {
    let mut host = ToolHost::default();
    probe(&mut host, "look", RiskClass::ReadOnly, None);
    let (workspace, board) = setup(
        &mut host,
        DelegationLimits {
            agent_tokens: 1_500,
            ..DelegationLimits::default()
        },
        Box::new(|request| {
            if mentions(request, "continuing work that stopped") {
                assert!(mentions(request, "finish up"));
                return answer("Finished the audit.");
            }
            let mut events = vec![ChatEvent::Usage(TokenUsage {
                input_tokens: 900,
                cached_input_tokens: 0,
                output_tokens: 100,
            })];
            events.extend(call("look", json!({})));
            events
        }),
        Arc::new(DenyAllApprovals),
    );

    let started = board.delegate(request("Endless search")).expect("starts");
    wait_until("the stop", || board.has_reports());
    assert_eq!(board.take_reports()[0].state, DelegateState::Stopped);
    let root = workspace.path().join("agents");
    let saved = load_record(&root, &started.session).expect("record saved");
    assert_eq!(saved.status, "stopped");
    assert_eq!(saved.parent_session, "main-1");
    assert_ne!(saved.steps.len(), 0, "{saved:?}");
    assert_eq!(board.continuable().len(), 1);

    let continued = board
        .continue_agent("d1", Some("finish up"))
        .expect("continues");
    assert_eq!(continued.id, "d1");
    assert_eq!(continued.session, started.session);
    wait_until("the report", || board.has_reports());
    let report = &board.take_reports()[0];
    assert_eq!(report.state, DelegateState::Done);
    assert!(
        report.text.contains("Finished the audit."),
        "{}",
        report.text
    );
    let saved = load_record(&root, &started.session).expect("record saved");
    assert_eq!(saved.status, "done");
    assert_eq!(saved.continued, 1);
    assert_eq!(board.continuable().len(), 0);
    assert!(board.continue_agent("d9", None).is_err());
}

#[test]
fn a_sub_agent_cut_off_by_its_process_is_continued_in_a_new_board() {
    let mut host = ToolHost::default();
    let (workspace, board) = setup(
        &mut host,
        DelegationLimits::default(),
        Box::new(|request| {
            if mentions(request, "continuing work that stopped") && mentions(request, "- Read") {
                answer("Picked up where it stopped.")
            } else {
                answer("Started over.")
            }
        }),
        Arc::new(DenyAllApprovals),
    );
    let root = workspace.path().join("agents");
    let cut_off = DelegateRecord {
        id: "d7".to_owned(),
        session: "agent-1-1-d7".to_owned(),
        parent_session: "main-1".to_owned(),
        title: "Audit parser".to_owned(),
        brief: BRIEF.to_owned(),
        status: "working".to_owned(),
        steps: vec!["Read · src/parser/mod.rs".to_owned()],
        ..DelegateRecord::default()
    };
    save_record(&root, &cut_off).expect("saved");
    let shown = board.continuable();
    assert_eq!(shown.len(), 1);
    assert_eq!(shown[0].shown_status(), "interrupted");

    let continued = board
        .continue_agent("agent-1-1-d7", None)
        .expect("continues");
    assert_eq!(continued.id, "d7");
    wait_until("the report", || board.has_reports());
    let report = &board.take_reports()[0];
    assert!(
        report.text.contains("Picked up where it stopped."),
        "{}",
        report.text
    );
    let next = board.delegate(request("Another audit")).expect("starts");
    assert_eq!(next.id, "d8", "new ids never reuse a continued one");
}
