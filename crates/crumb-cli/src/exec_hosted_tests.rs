//! `crumb exec` hosted options: the stdin protocol, the limits, and the
//! path a run without them keeps.

use std::ffi::OsString;
use std::io::{self, Write};
use std::num::NonZeroUsize;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::anyhow;
use crumb_agent::{
    ApprovalBroker, ApprovalDecision, ApprovalInbox, ApprovalRequest, CancellationToken,
    InteractiveApprovalBroker, PendingApproval, PendingQuestion, QuestionAnswer, QuestionAsker,
    QuestionInbox, QuestionKind, QuestionOption, RiskClass, UserQuestion, approval_channel,
    question_channel,
};
use crumb_harness_dsh::HarnessActivity;
use serde_json::{Value, json};

use crate::exec_hosted::{
    Decision, Driver, ExecHosting, InputMessage, TurnChannels, approval_event, parse_input_line,
    question_answer, question_event, report_limit, spawn_input_reader,
};
use crate::hosted::WorkspaceTrust;
use crate::{
    ExecCommand, ExecOutput, ExecProgress, ExecRequest, parse_exec_request, report_exec_turn,
};

/// The execution side of a fake turn: it emits activity, asks for
/// approvals and asks questions the way the native harness does.
struct Worker {
    activities: SyncSender<HarnessActivity>,
    broker: InteractiveApprovalBroker,
    asker: QuestionAsker,
    cancellation: CancellationToken,
}

impl Worker {
    fn call(&self, id: &str, tool: &str, risk: RiskClass, arguments: &Value) -> ApprovalDecision {
        self.send(HarnessActivity::ToolStarted {
            name: tool.to_owned(),
            detail: None,
            id: Some(id.to_owned()),
            description: None,
        });
        let request = ApprovalRequest {
            tool: tool.to_owned(),
            risk,
            arguments_digest: format!("digest-{id}"),
        };
        let decision = self.broker.decide(&request, arguments, &self.cancellation);
        self.send(HarnessActivity::ToolFinished {
            name: tool.to_owned(),
            success: decision == ApprovalDecision::AllowOnce,
            id: Some(id.to_owned()),
            detail: None,
            sources: Vec::new(),
        });
        decision
    }

    fn shell(&self, id: &str, command: &str) -> ApprovalDecision {
        self.call(
            id,
            "run_shell",
            RiskClass::ProcessExecution,
            &json!({"command": command}),
        )
    }

    fn send(&self, activity: HarnessActivity) {
        let _ = self.activities.send(activity);
    }

    /// Waits, as a long model round would, until the driver cancels.
    fn wait_for_cancel(&self) -> bool {
        let started = Instant::now();
        while !self.cancellation.is_cancelled() {
            if started.elapsed() > Duration::from_secs(20) {
                return false;
            }
            thread::sleep(Duration::from_millis(5));
        }
        true
    }
}

struct FakeTurn {
    activities: Receiver<HarnessActivity>,
    approvals: ApprovalInbox,
    questions: QuestionInbox,
}

impl TurnChannels for FakeTurn {
    fn activity(&self, timeout: Duration) -> Result<HarnessActivity, RecvTimeoutError> {
        self.activities.recv_timeout(timeout)
    }

    fn approval(&self) -> Option<PendingApproval> {
        self.approvals.recv_timeout(Duration::ZERO).ok()
    }

    fn question(&self) -> Option<PendingQuestion> {
        self.questions.recv_timeout(Duration::ZERO).ok()
    }
}

/// Passes each complete stdout line to the test as JSON.
struct Tap {
    lines: Sender<Value>,
    buffer: Vec<u8>,
}

impl Write for Tap {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.buffer.extend_from_slice(bytes);
        while let Some(end) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = self.buffer.drain(..=end).collect();
            let value = serde_json::from_slice(&line).expect("each line is one JSON object");
            let _ = self.lines.send(value);
        }
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

struct Outcome<T> {
    lines: Vec<Value>,
    worker: T,
    progress: ExecProgress,
    cancelled: bool,
}

fn fake_turn(cancellation: &CancellationToken) -> (Worker, FakeTurn) {
    let (activities, activity_inbox) = mpsc::sync_channel(64);
    let (broker, approvals) = approval_channel(NonZeroUsize::MIN);
    let (asker, questions) = question_channel();
    (
        Worker {
            activities,
            broker,
            asker,
            cancellation: cancellation.clone(),
        },
        FakeTurn {
            activities: activity_inbox,
            approvals,
            questions,
        },
    )
}

/// Runs a fake turn under the driver. `launcher` sees every stdout line as
/// it is written and may answer on stdin, as chat.elixpo does.
fn drive<T: Send + 'static>(
    hosting: ExecHosting,
    worker: impl FnOnce(&Worker) -> T + Send + 'static,
    mut launcher: impl FnMut(&Value, &Sender<InputMessage>),
) -> Outcome<T> {
    let cancellation = CancellationToken::default();
    let (work, turn) = fake_turn(&cancellation);
    let worker = thread::spawn(move || worker(&work));
    let (input_sender, input) = mpsc::channel();
    let (line_sender, lines) = mpsc::channel();
    let driver_cancellation = cancellation.clone();
    let driver = thread::spawn(move || {
        let input = hosting.stdin_input.then_some(input);
        let mut driver = Driver::new(&hosting, input, driver_cancellation);
        let mut progress = ExecProgress::new(ExecOutput::StreamJson);
        let mut tap = Tap {
            lines: line_sender,
            buffer: Vec::new(),
        };
        driver.run(&turn, &mut progress, &mut tap);
        progress
    });
    let mut seen = Vec::new();
    for line in lines {
        launcher(&line, &input_sender);
        seen.push(line);
    }
    let progress = driver.join().expect("the driver does not panic");
    Outcome {
        lines: seen,
        worker: worker.join().expect("the worker does not panic"),
        progress,
        cancelled: cancellation.is_cancelled(),
    }
}

fn stdin_hosting() -> ExecHosting {
    ExecHosting {
        stdin_input: true,
        ..ExecHosting::default()
    }
}

/// Answers every approval request with `decision`.
fn answer_with(decision: Decision) -> impl FnMut(&Value, &Sender<InputMessage>) {
    move |line: &Value, input: &Sender<InputMessage>| {
        if line["type"] == "approval_required" {
            let id = line["id"].as_str().expect("an id").to_owned();
            input
                .send(InputMessage::Approval { id, decision })
                .expect("stdin is open");
        }
    }
}

fn of_type<'a>(lines: &'a [Value], kind: &str) -> Vec<&'a Value> {
    lines.iter().filter(|line| line["type"] == kind).collect()
}

#[test]
fn stdin_lines_parse_into_messages_and_anything_else_is_malformed() {
    assert_eq!(
        parse_input_line(r#"{"type":"approval","id":"approval-1","decision":"allow_once"}"#),
        Some(InputMessage::Approval {
            id: "approval-1".to_owned(),
            decision: Decision::AllowOnce
        })
    );
    assert_eq!(
        parse_input_line(r#"{"type":"approval","id":"a","decision":"allow_session"}"#),
        Some(InputMessage::Approval {
            id: "a".to_owned(),
            decision: Decision::AllowSession
        })
    );
    assert_eq!(
        parse_input_line(r#"{"type":"approval","id":"a","decision":"deny"}"#),
        Some(InputMessage::Approval {
            id: "a".to_owned(),
            decision: Decision::Deny
        })
    );
    assert_eq!(
        parse_input_line(r#"{"type":"answer","id":"question-1","answer":"yes"}"#),
        Some(InputMessage::Answer {
            id: "question-1".to_owned(),
            answer: json!("yes")
        })
    );
    assert_eq!(
        parse_input_line(r#"{"type":"cancel"}"#),
        Some(InputMessage::Cancel)
    );
    assert_eq!(parse_input_line("   "), None);
    for malformed in [
        "not json",
        "[1,2]",
        r#"{"type":"approval","id":"a"}"#,
        r#"{"type":"approval","id":"a","decision":"allow_forever"}"#,
        r#"{"type":"approval","decision":"allow_once"}"#,
        r#"{"type":"approval","id":"","decision":"allow_once"}"#,
        r#"{"type":"mode","mode":"full-access"}"#,
        r#"{"decision":"allow_once"}"#,
    ] {
        assert_eq!(
            parse_input_line(malformed),
            Some(InputMessage::Malformed),
            "{malformed}"
        );
    }
}

#[test]
fn the_stdin_reader_ends_with_closed() {
    let input = io::Cursor::new(
        b"{\"type\":\"cancel\"}\n\n\xff\xfe\n{\"type\":\"approval\",\"id\":\"a\",\"decision\":\"deny\"}"
            .to_vec(),
    );
    let messages: Vec<InputMessage> = spawn_input_reader(input).iter().collect();
    assert_eq!(
        messages,
        vec![
            InputMessage::Cancel,
            InputMessage::Malformed,
            InputMessage::Approval {
                id: "a".to_owned(),
                decision: Decision::Deny
            },
            InputMessage::Closed,
        ]
    );
}

#[test]
fn allow_once_allows_one_call_and_names_it_in_the_event() {
    let outcome = drive(
        stdin_hosting(),
        |worker| {
            vec![
                worker.shell("call-1", "npm test"),
                worker.shell("call-2", "npm run lint"),
            ]
        },
        answer_with(Decision::AllowOnce),
    );
    assert_eq!(
        outcome.worker,
        vec![ApprovalDecision::AllowOnce, ApprovalDecision::AllowOnce]
    );
    let asked = of_type(&outcome.lines, "approval_required");
    assert_eq!(asked.len(), 2, "allow_once does not cover the next call");
    assert_eq!(
        *asked[0],
        json!({
            "type": "approval_required",
            "id": "approval-1",
            "tool_id": "call-1",
            "name": "run_shell",
            "risk": "process_execution",
            "title": "Run a command",
            "detail": "npm test",
        })
    );
    assert_eq!(asked[1]["tool_id"], "call-2");
    // The request comes after its tool_started, and before its tool_finished.
    let position = |kind: &str, id: &str| {
        outcome
            .lines
            .iter()
            .position(|line| line["type"] == kind && (line["id"] == id || line["tool_id"] == id))
            .expect("the event is written")
    };
    assert!(position("tool_started", "call-1") < position("approval_required", "call-1"));
    assert!(position("approval_required", "call-1") < position("tool_finished", "call-1"));
}

#[test]
fn allow_session_covers_later_calls_of_the_tool_in_this_process_only() {
    let outcome = drive(
        stdin_hosting(),
        |worker| {
            vec![
                worker.shell("call-1", "npm test"),
                worker.shell("call-2", "npm run lint"),
                worker.call(
                    "call-3",
                    "github_write",
                    RiskClass::OutwardWrite,
                    &json!({"target": "o/r#1"}),
                ),
                worker.call(
                    "call-4",
                    "github_write",
                    RiskClass::OutwardWrite,
                    &json!({"target": "o/r#2"}),
                ),
            ]
        },
        answer_with(Decision::AllowSession),
    );
    assert_eq!(outcome.worker, vec![ApprovalDecision::AllowOnce; 4]);
    let asked: Vec<&str> = of_type(&outcome.lines, "approval_required")
        .iter()
        .map(|line| line["tool_id"].as_str().expect("a tool id"))
        .collect();
    // The second shell call is covered; posts as the user are always asked.
    assert_eq!(asked, vec!["call-1", "call-3", "call-4"]);
}

#[test]
fn deny_refuses_the_call() {
    let outcome = drive(
        stdin_hosting(),
        |worker| worker.shell("call-1", "rm -rf build"),
        answer_with(Decision::Deny),
    );
    assert_eq!(outcome.worker, ApprovalDecision::Deny);
    assert!(!outcome.cancelled, "a denial does not stop the turn");
}

#[test]
fn an_unanswered_approval_is_denied_at_the_timeout() {
    let hosting = ExecHosting {
        approval_timeout: Some(1),
        ..stdin_hosting()
    };
    let started = Instant::now();
    let outcome = drive(
        hosting,
        |worker| worker.shell("call-1", "npm test"),
        |_, _| {},
    );
    assert_eq!(outcome.worker, ApprovalDecision::Deny);
    let waited = started.elapsed();
    assert!(waited >= Duration::from_secs(1), "{waited:?}");
    assert!(waited < Duration::from_secs(10), "{waited:?}");
}

#[test]
fn a_closed_stdin_denies_what_waits_and_everything_after() {
    let outcome = drive(
        stdin_hosting(),
        |worker| {
            vec![
                worker.shell("call-1", "npm test"),
                worker.shell("call-2", "npm test"),
            ]
        },
        |line, input| {
            if line["type"] == "approval_required" {
                input.send(InputMessage::Closed).expect("stdin channel");
            }
        },
    );
    assert_eq!(outcome.worker, vec![ApprovalDecision::Deny; 2]);
    assert_eq!(
        of_type(&outcome.lines, "approval_required").len(),
        1,
        "nothing is asked once stdin is closed"
    );
}

#[test]
fn an_answer_for_an_id_that_was_not_asked_is_ignored() {
    let hosting = ExecHosting {
        approval_timeout: Some(1),
        ..stdin_hosting()
    };
    let outcome = drive(
        hosting,
        |worker| worker.shell("call-1", "npm test"),
        |line, input| {
            if line["type"] == "approval_required" {
                input
                    .send(InputMessage::Approval {
                        id: "approval-99".to_owned(),
                        decision: Decision::AllowOnce,
                    })
                    .expect("stdin channel");
            }
        },
    );
    // Nothing granted it; the waiting request was denied at its timeout.
    assert_eq!(outcome.worker, ApprovalDecision::Deny);
}

#[test]
fn a_malformed_line_denies_what_waits() {
    let outcome = drive(
        stdin_hosting(),
        |worker| worker.shell("call-1", "npm test"),
        |line, input| {
            if line["type"] == "approval_required" {
                input.send(InputMessage::Malformed).expect("stdin channel");
            }
        },
    );
    assert_eq!(outcome.worker, ApprovalDecision::Deny);
}

#[test]
fn cancel_stops_the_turn_and_result_is_still_the_last_line() {
    let mut buffer = Vec::new();
    let error = report_exec_turn(
        ExecOutput::StreamJson,
        &mut buffer,
        |cancellation, progress, writer| {
            let (work, turn) = fake_turn(cancellation);
            let worker = thread::spawn(move || {
                let decision = work.shell("call-1", "npm test");
                work.wait_for_cancel();
                decision
            });
            let (input_sender, input) = mpsc::channel();
            input_sender
                .send(InputMessage::Cancel)
                .expect("stdin channel");
            let mut driver = Driver::new(&stdin_hosting(), Some(input), cancellation.clone());
            driver.run(&turn, progress, writer);
            assert_eq!(worker.join().expect("worker"), ApprovalDecision::Deny);
            Err(anyhow!("tool call cancelled"))
        },
    )
    .expect_err("a cancelled turn still fails");
    assert!(format!("{error:#}").contains("cancelled"));
    let text = std::str::from_utf8(&buffer).expect("UTF-8");
    let last: Value = serde_json::from_str(text.lines().last().expect("a line")).expect("JSON");
    assert_eq!(last["type"], "result");
    assert_eq!(last["outcome"], "cancelled");
}

fn fixture_question() -> UserQuestion {
    UserQuestion {
        prompt: "Which database?".to_owned(),
        kind: QuestionKind::Single,
        options: vec![
            QuestionOption {
                label: "Postgres".to_owned(),
                description: Some("Already in docker-compose".to_owned()),
                recommended: false,
            },
            QuestionOption {
                label: "SQLite".to_owned(),
                description: None,
                recommended: false,
            },
        ],
        allow_other: true,
        header: None,
        placeholder: None,
        more: Vec::new(),
    }
}

#[test]
fn questions_go_out_as_events_and_answers_come_back() {
    let outcome = drive(
        stdin_hosting(),
        |worker| worker.asker.ask(fixture_question(), &worker.cancellation),
        |line, input| {
            if line["type"] == "question" {
                input
                    .send(InputMessage::Answer {
                        id: line["id"].as_str().expect("an id").to_owned(),
                        answer: json!("SQLite"),
                    })
                    .expect("stdin channel");
            }
        },
    );
    assert_eq!(
        outcome.worker,
        Some(QuestionAnswer::Selected(vec!["SQLite".to_owned()]))
    );
    assert_eq!(
        *of_type(&outcome.lines, "question")[0],
        json!({
            "type": "question",
            "id": "question-1",
            "prompt": "Which database?",
            "kind": "single",
            "allow_other": true,
            "options": [
                {"label": "Postgres", "description": "Already in docker-compose"},
                {"label": "SQLite"},
            ],
        })
    );
}

#[test]
fn answers_map_to_choices_text_or_dismissal() {
    let question = fixture_question();
    assert_eq!(
        question_answer(&question, &json!("Postgres")),
        QuestionAnswer::Selected(vec!["Postgres".to_owned()])
    );
    assert_eq!(
        question_answer(&question, &json!("MySQL, please")),
        QuestionAnswer::Text("MySQL, please".to_owned())
    );
    assert_eq!(
        question_answer(&question, &json!(["Postgres", "SQLite"])),
        QuestionAnswer::Selected(vec!["Postgres".to_owned(), "SQLite".to_owned()])
    );
    for dismissed in [json!(null), json!(""), json!([]), json!({"x": 1}), json!(3)] {
        assert_eq!(
            question_answer(&question, &dismissed),
            QuestionAnswer::Dismissed,
            "{dismissed}"
        );
    }
    let long = "x".repeat(10_000);
    let QuestionAnswer::Text(text) = question_answer(&question, &json!(long)) else {
        panic!("a typed answer");
    };
    assert_eq!(text.len(), 2_000);
}

#[test]
fn a_question_with_a_secret_in_its_prompt_is_not_shown() {
    let mut question = fixture_question();
    question.prompt = "Use token ghp_abcdefghijklmnopqrstuvwxyz0123456789?".to_owned();
    assert!(question_event("question-1", &question).is_none());
}

#[test]
fn approval_detail_never_carries_a_secret() {
    let secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    let event = approval_event(
        "approval-1",
        Some("call-1"),
        "run_shell",
        RiskClass::ProcessExecution,
        &json!({"command": format!("GH_TOKEN={secret} gh pr list")}),
    );
    assert!(!event.to_string().contains(secret), "{event}");
    let event = approval_event(
        "approval-2",
        None,
        "mcp__linear__create_issue",
        RiskClass::NetworkAccess,
        &json!({"title": "x"}),
    );
    assert_eq!(event["title"], "Use an MCP tool");
    assert!(event.get("tool_id").is_none());
    assert!(
        event.get("detail").is_none(),
        "unknown tools carry no detail"
    );
}

fn parse(arguments: &[&str]) -> anyhow::Result<ExecRequest> {
    let arguments: Vec<OsString> = arguments.iter().map(OsString::from).collect();
    match parse_exec_request(&arguments)? {
        Some(ExecCommand::Run(exec)) => Ok(*exec),
        other => Err(anyhow!("not a run: {other:?}")),
    }
}

#[test]
fn without_the_new_flags_exec_keeps_its_direct_path() {
    let exec = parse(&[
        "exec",
        "--stream-json",
        "--approvals",
        "always-ask",
        "--",
        "fix it",
    ])
    .expect("parses");
    assert_eq!(exec.hosting, ExecHosting::default());
    assert!(!exec.hosting.needs_driver());
    assert_eq!(exec.max_steps, None);
    // A driver without stdin input never asks and never offers questions.
    let outcome = drive(
        ExecHosting {
            max_seconds: Some(600),
            ..ExecHosting::default()
        },
        |worker| {
            (
                worker.shell("call-1", "npm test"),
                worker.asker.ask(fixture_question(), &worker.cancellation),
            )
        },
        |_, _| {},
    );
    assert_eq!(
        outcome.worker,
        (ApprovalDecision::Deny, Some(QuestionAnswer::Dismissed))
    );
    assert_eq!(
        of_type(&outcome.lines, "approval_required"),
        Vec::<&Value>::new()
    );
    assert_eq!(of_type(&outcome.lines, "question"), Vec::<&Value>::new());
}

#[test]
fn hosted_flags_parse_in_both_forms_and_reject_bad_values() {
    let exec = parse(&[
        "exec",
        "--stream-json",
        "--input-format",
        "stream-json",
        "--approval-timeout=30",
        "--max-steps",
        "3",
        "--max-seconds=120",
        "--max-output-tokens",
        "4000",
        "--state-dir",
        "/state",
        "--allow-unconfined",
        "--trust-workspace-config",
        "--allow-remote-mcp",
        "--",
        "fix it",
    ])
    .expect("parses");
    assert_eq!(exec.max_steps, Some(3));
    assert_eq!(
        exec.hosting,
        ExecHosting {
            stdin_input: true,
            approval_timeout: Some(30),
            max_seconds: Some(120),
            max_output_tokens: Some(4000),
            state_dir: Some("/state".into()),
            allow_unconfined: true,
            workspace_trust: WorkspaceTrust::Full,
        }
    );
    assert!(exec.hosting.needs_driver());
    assert_eq!(exec.request, "fix it");
    let exec = parse(&["exec", "--allow-remote-mcp", "--", "x"]).expect("parses");
    assert_eq!(exec.hosting.workspace_trust, WorkspaceTrust::RemoteMcp);
    for bad in [
        &["exec", "--input-format", "stream-json", "--", "x"][..],
        &["exec", "--stream-json", "--input-format", "yaml", "--", "x"],
        &["exec", "--max-steps", "0", "--", "x"],
        &["exec", "--max-seconds", "-1", "--", "x"],
        &["exec", "--max-output-tokens", "lots", "--", "x"],
        &["exec", "--approval-timeout", "0", "--", "x"],
        &["exec", "--state-dir"],
    ] {
        assert!(parse(bad).is_err(), "{bad:?}");
    }
}

#[test]
fn max_seconds_stops_the_turn_with_its_text_so_far() {
    let hosting = ExecHosting {
        max_seconds: Some(1),
        ..ExecHosting::default()
    };
    let mut outcome = drive(
        hosting,
        |worker| {
            worker.send(HarnessActivity::ResponseDelta {
                text: "Half of the ".to_owned(),
            });
            worker.send(HarnessActivity::ResponseDelta {
                text: "answer".to_owned(),
            });
            worker.wait_for_cancel()
        },
        |_, _| {},
    );
    assert!(outcome.worker, "the driver cancelled the turn");
    assert!(outcome.progress.tally.limit_reached);
    let mut buffer = Vec::new();
    report_limit(ExecOutput::StreamJson, &mut outcome.progress, &mut buffer).expect("written");
    let result: Value = serde_json::from_slice(&buffer).expect("one JSON line");
    assert_eq!(result["type"], "result");
    assert_eq!(result["outcome"], "limit");
    assert_eq!(result["finish_reason"], "limit");
    assert_eq!(result["response"], "Half of the answer");
}

#[test]
fn max_output_tokens_stops_the_turn_from_reported_and_estimated_use() {
    let hosting = ExecHosting {
        max_output_tokens: Some(40),
        ..ExecHosting::default()
    };
    let outcome = drive(
        hosting,
        |worker| {
            worker.send(HarnessActivity::Usage {
                input_tokens: 100,
                output_tokens: 30,
            });
            // About 12 more tokens, not yet reported by the provider.
            worker.send(HarnessActivity::ResponseDelta {
                text: "x".repeat(48),
            });
            worker.wait_for_cancel()
        },
        |_, _| {},
    );
    assert!(outcome.worker);
    assert!(outcome.progress.tally.limit_reached);
    assert_eq!(outcome.progress.tally.output_tokens, 30);
    assert_eq!(outcome.progress.tally.input_tokens, 100);
}

#[test]
fn a_turn_under_its_limits_is_not_stopped() {
    let hosting = ExecHosting {
        max_seconds: Some(600),
        max_output_tokens: Some(1_000),
        ..ExecHosting::default()
    };
    let outcome = drive(
        hosting,
        |worker| {
            worker.send(HarnessActivity::Usage {
                input_tokens: 10,
                output_tokens: 10,
            });
        },
        |_, _| {},
    );
    assert!(!outcome.progress.tally.limit_reached);
    assert!(!outcome.cancelled);
}

#[test]
fn a_limit_result_succeeds_in_every_output_form() {
    for output in [ExecOutput::Text, ExecOutput::Json, ExecOutput::StreamJson] {
        let mut buffer = Vec::new();
        report_exec_turn(output, &mut buffer, |_, progress, _| {
            progress.tally.track(&HarnessActivity::ResponseDelta {
                text: "partial".to_owned(),
            });
            progress.tally.limit_reached = true;
            Err(anyhow!("tool call cancelled"))
        })
        .expect("a limit is not a failure");
        let text = String::from_utf8(buffer).expect("UTF-8");
        assert!(text.contains("partial"), "{output:?}: {text}");
        if output != ExecOutput::Text {
            let result: Value = serde_json::from_str(text.trim()).expect("JSON");
            assert_eq!(result["outcome"], "limit");
        }
    }
}

#[test]
fn max_steps_lowers_the_configured_step_limit() {
    let exec = parse(&["exec", "--max-steps", "2", "--", "x"]).expect("parses");
    let mut config = crumb_agent::AgentConfig::default();
    crate::apply_exec_overrides(&mut config, &exec, &|_| None).expect("applies");
    assert_eq!(config.limits.max_steps, 2);
}
