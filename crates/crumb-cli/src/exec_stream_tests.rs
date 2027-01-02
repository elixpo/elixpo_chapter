//! The `crumb exec --stream-json` event contract that `chat.elixpo` and other
//! clients read. The golden file lists every event with its exact fields.

use anyhow::anyhow;
use crumb_agent::CancellationToken;
use crumb_harness_dsh::{ActivitySource, HarnessActivity, RunResult};
use serde_json::{Value, json};

use crate::agent_runtime::TurnIdentity;
use crate::{ExecOutput, MAX_STREAM_DETAIL_CHARS, report_exec_turn, stream_event};

const GOLDEN: &str = include_str!("testdata/exec-stream-events.jsonl");

fn identity() -> TurnIdentity {
    TurnIdentity {
        session_id: "session-1".to_owned(),
        model: Some("exec/model-a".to_owned()),
    }
}

fn run_result(finish_reason: &str) -> RunResult {
    RunResult {
        session_id: "session-1".to_owned(),
        final_response: "Fixed.".to_owned(),
        finish_reason: Some(finish_reason.to_owned()),
        input_tokens: 10,
        cached_input_tokens: 2,
        output_tokens: 5,
        context_tokens: 12,
        events: Vec::new(),
        notifications: Vec::new(),
    }
}

fn lines(buffer: &[u8]) -> Vec<Value> {
    let text = std::str::from_utf8(buffer).expect("the stream is UTF-8");
    assert!(text.ends_with('\n'), "every event ends its line");
    text.lines()
        .map(|line| serde_json::from_str(line).expect("each line is one JSON object"))
        .collect()
}

fn tool_started(id: &str, name: &str, detail: &str) -> HarnessActivity {
    HarnessActivity::ToolStarted {
        name: name.to_owned(),
        detail: Some(detail.to_owned()),
        id: Some(id.to_owned()),
        description: None,
    }
}

fn tool_finished(id: &str, name: &str, success: bool, detail: &str) -> HarnessActivity {
    HarnessActivity::ToolFinished {
        name: name.to_owned(),
        success,
        id: Some(id.to_owned()),
        detail: Some(detail.to_owned()),
        sources: Vec::new(),
    }
}

fn tool_output(id: &str, name: &str, content: &str) -> HarnessActivity {
    HarnessActivity::ToolOutput {
        name: name.to_owned(),
        bytes: u64::try_from(content.len()).ok(),
        content: Some(content.to_owned()),
        id: Some(id.to_owned()),
    }
}

fn file_changed(path: &str, additions: u64, deletions: u64) -> HarnessActivity {
    HarnessActivity::FileChanged {
        path: path.to_owned(),
        additions,
        deletions,
    }
}

/// One synthetic turn that produces every event type, including the ones
/// only other harnesses report (`failed`, `cancelled`).
fn every_activity() -> Vec<HarnessActivity> {
    vec![
        HarnessActivity::Progress {
            label: "Connecting MCP servers".to_owned(),
            id: None,
        },
        // Already reported by `started`, so not repeated.
        HarnessActivity::RequestAccepted,
        HarnessActivity::Status {
            state: "running".to_owned(),
        },
        HarnessActivity::ReasoningDelta {
            text: "look first".to_owned(),
        },
        HarnessActivity::ResponseDelta {
            text: "Checking.".to_owned(),
        },
        tool_started("call_1", "web_search", "rust editions"),
        HarnessActivity::Progress {
            label: "Searching the web".to_owned(),
            id: Some("call_1".to_owned()),
        },
        HarnessActivity::ToolFinished {
            name: "web_search".to_owned(),
            success: true,
            id: Some("call_1".to_owned()),
            detail: Some("2 sources".to_owned()),
            sources: vec![
                ActivitySource {
                    title: "Rust".to_owned(),
                    url: "https://www.rust-lang.org/".to_owned(),
                },
                ActivitySource {
                    title: "Leak".to_owned(),
                    url: "https://example.com/?api_key=placeholder-value-not-real".to_owned(),
                },
            ],
        },
        tool_output("call_1", "web_search", "secret answer body"),
        HarnessActivity::ApprovalRequired {
            name: "run_shell".to_owned(),
        },
        tool_started("call_2", "run_shell", "cargo test"),
        tool_finished("call_2", "run_shell", false, "exit 101"),
        tool_output("call_2", "run_shell", "TOKEN=abc"),
        tool_started("call_3", "write_file", "site/index.html"),
        tool_finished("call_3", "write_file", true, "+10 -0"),
        tool_output("call_3", "write_file", "wrote 120 bytes to site/index.html"),
        file_changed("site/index.html", 10, 0),
        file_changed("site/index.html", 2, 1),
        file_changed("art/logo.png", 0, 0),
        file_changed("src/lib.rs", 1, 1),
        HarnessActivity::ResponseRevised,
        HarnessActivity::ResponseCorrected {
            text: "Fixed.".to_owned(),
        },
        HarnessActivity::Usage {
            input_tokens: 10,
            output_tokens: 5,
        },
        HarnessActivity::Completed {
            reason: "stop".to_owned(),
        },
        HarnessActivity::Failed {
            reason: "provider rate limit reached".to_owned(),
        },
        HarnessActivity::Cancelled,
    ]
}

/// Streams a turn that starts, begins one tool call and then ends as `turn`
/// decides.
fn stream_turn(
    turn: impl FnOnce(&CancellationToken) -> anyhow::Result<RunResult>,
) -> (anyhow::Result<()>, Vec<Value>) {
    let mut buffer = Vec::new();
    let outcome = report_exec_turn(
        ExecOutput::StreamJson,
        &mut buffer,
        |cancellation, progress, writer| {
            progress.start(&identity(), writer)?;
            progress.handle(&tool_started("call_9", "read_file", "a.rs"), writer)?;
            turn(cancellation)
        },
    );
    (outcome, lines(&buffer))
}

#[test]
fn every_stream_event_matches_the_golden_file() {
    let mut buffer = Vec::new();
    report_exec_turn(
        ExecOutput::StreamJson,
        &mut buffer,
        |_, progress, writer| {
            progress.start(&identity(), writer)?;
            for activity in every_activity() {
                progress.handle(&activity, writer)?;
            }
            Ok(run_result("stop"))
        },
    )
    .expect("the turn is reported");
    let expected: Vec<Value> = GOLDEN
        .lines()
        .map(|line| serde_json::from_str(line).expect("golden lines are JSON"))
        .collect();
    let events = lines(&buffer);
    for (index, (event, golden)) in events.iter().zip(&expected).enumerate() {
        assert_eq!(
            event,
            golden,
            "event {} differs from the golden file",
            index + 1
        );
    }
    assert_eq!(events.len(), expected.len());
}

#[test]
fn the_stream_never_carries_tool_output_or_secrets() {
    let mut buffer = Vec::new();
    report_exec_turn(
        ExecOutput::StreamJson,
        &mut buffer,
        |_, progress, writer| {
            progress.start(&identity(), writer)?;
            for activity in every_activity() {
                progress.handle(&activity, writer)?;
            }
            Ok(run_result("stop"))
        },
    )
    .expect("the turn is reported");
    let text = String::from_utf8(buffer).expect("UTF-8");
    for leaked in [
        "secret answer body",
        "TOKEN=abc",
        "wrote 120 bytes",
        "api_key",
    ] {
        assert!(!text.contains(leaked), "`{leaked}` reached the stream");
    }
}

#[test]
fn tool_finished_detail_is_bounded_and_redacted() {
    let finished = |detail: &str| {
        stream_event(&HarnessActivity::ToolFinished {
            name: "run_shell".to_owned(),
            success: false,
            id: Some("call_1".to_owned()),
            detail: Some(detail.to_owned()),
            sources: Vec::new(),
        })
    };
    assert_eq!(
        finished("token=placeholder-value-not-real"),
        json!({"type": "tool_finished", "id": "call_1", "name": "run_shell", "success": false})
    );
    let long = finished(&"x".repeat(1000));
    let detail = long["detail"].as_str().expect("a long detail is kept");
    assert_eq!(detail.chars().count(), MAX_STREAM_DETAIL_CHARS);
    assert!(detail.ends_with('…'));
    assert_eq!(finished("exit\n1")["detail"], "exit 1");
}

#[test]
fn events_without_a_tool_id_keep_their_older_fields() {
    assert_eq!(
        stream_event(&HarnessActivity::RequestAccepted),
        json!({"type": "started"})
    );
    assert_eq!(
        stream_event(&HarnessActivity::ToolStarted {
            name: "read_file".to_owned(),
            detail: None,
            id: None,
            description: None,
        }),
        json!({"type": "tool_started", "name": "read_file", "detail": null})
    );
    assert_eq!(
        stream_event(&HarnessActivity::ToolOutput {
            name: "read_file".to_owned(),
            bytes: Some(3),
            content: Some("abc".to_owned()),
            id: None,
        }),
        json!({"type": "tool_output", "name": "read_file", "bytes": 3})
    );
    assert_eq!(
        stream_event(&HarnessActivity::ToolFinished {
            name: "read_file".to_owned(),
            success: true,
            id: None,
            detail: None,
            sources: Vec::new(),
        }),
        json!({"type": "tool_finished", "name": "read_file", "success": true})
    );
    assert_eq!(
        stream_event(&HarnessActivity::Progress {
            label: "Thinking".to_owned(),
            id: None,
        }),
        json!({"type": "progress", "label": "Thinking"})
    );
}

#[test]
fn result_is_the_last_line_after_success_failure_limit_and_cancel() {
    let (outcome, events) = stream_turn(|_| Ok(run_result("stop")));
    outcome.expect("success");
    let last = events.last().expect("events");
    assert_eq!(last["type"], "result");
    assert_eq!(last["outcome"], "completed");
    assert_eq!(last["finish_reason"], "stop");
    assert_eq!(events[0]["type"], "started");

    let (outcome, events) = stream_turn(|_| Ok(run_result("limit")));
    outcome.expect("a limit still answers");
    let last = events.last().expect("events");
    assert_eq!(last["outcome"], "limit");
    assert_eq!(last["finish_reason"], "limit");

    let (outcome, events) = stream_turn(|_| Err(anyhow!("model endpoint returned 502")));
    assert!(outcome.is_err(), "the failure is still returned");
    assert_eq!(
        events.last().expect("events"),
        &json!({
            "type": "result",
            "session_id": "session-1",
            "response": "",
            "finish_reason": null,
            "outcome": "failed",
            "error": "model endpoint returned 502",
            "usage": {
                "input_tokens": 0,
                "cached_input_tokens": 0,
                "output_tokens": 0,
                "context_tokens": 0,
            },
        })
    );

    let (outcome, events) = stream_turn(|cancellation| {
        cancellation.cancel();
        Err(anyhow!("turn cancelled"))
    });
    assert!(outcome.is_err());
    let last = events.last().expect("events");
    assert_eq!(last["type"], "result");
    assert_eq!(last["outcome"], "cancelled");
    assert_eq!(last["session_id"], "session-1");

    let (_, events) = stream_turn(|_| Err(anyhow!("Authorization: Bearer abc.def.ghi")));
    let last = events.last().expect("events");
    assert_eq!(last["outcome"], "failed");
    assert!(
        last.get("error").is_none(),
        "a secret-bearing error is left out"
    );
}

#[test]
fn a_failure_before_the_turn_starts_still_ends_with_result() {
    let mut buffer = Vec::new();
    let outcome = report_exec_turn(ExecOutput::StreamJson, &mut buffer, |_, _, _| {
        Err(anyhow!("agent config is invalid"))
    });
    assert!(outcome.is_err());
    let events = lines(&buffer);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["type"], "result");
    assert_eq!(events[0]["outcome"], "failed");
    assert_eq!(events[0]["session_id"], Value::Null);
}

#[test]
fn only_pages_drawings_and_media_inside_the_workspace_are_shown() {
    let mut buffer = Vec::new();
    report_exec_turn(
        ExecOutput::StreamJson,
        &mut buffer,
        |_, progress, writer| {
            progress.start(&identity(), writer)?;
            for path in ["../outside.html", "/tmp/a.png", "notes.md", "diagram.SVG"] {
                progress.handle(&file_changed(path, 1, 0), writer)?;
            }
            Ok(run_result("stop"))
        },
    )
    .expect("the turn is reported");
    let shown: Vec<Value> = lines(&buffer)
        .into_iter()
        .filter(|event| event["type"] == "artifact" || event["type"] == "asset")
        .collect();
    assert_eq!(
        shown,
        [json!({
            "type": "artifact",
            "path": "diagram.SVG",
            "title": "diagram.SVG",
            "kind": "svg",
            "version": 1,
        })]
    );
}
