//! The observation log of compression experiments
//! (`CRUMB_EVAL_OBSERVATION_LOG`): one JSON line per tool call, holding the
//! text the model was shown for it and how large it was before and after
//! reduction. Nothing is written unless the variable is set.

use std::fs::OpenOptions;
use std::io::Write as _;
use std::sync::{Mutex, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use crumb_agent::ObservationPolicy;
use crumb_agent::observation::estimated_tokens;
use crumb_core::redact_sensitive_text;
use crumb_llm::ToolCall;
use serde_json::{Value, json};

use super::{ExecutedTool, REPEATED_RESULT};

/// Keeps lines from parallel turns of one process whole.
static WRITER: Mutex<()> = Mutex::new(());

/// Appends the record of one tool call when the policy names a log. A log
/// that cannot be written never stops the turn.
pub(crate) fn record(
    policy: &ObservationPolicy,
    call: &ToolCall,
    result: &ExecutedTool,
    shown: &str,
) {
    let Some(path) = &policy.log else {
        return;
    };
    let line = entry(policy, call, result, shown).to_string();
    let _guard = WRITER.lock().unwrap_or_else(PoisonError::into_inner);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{line}");
    }
}

/// One record. `raw_bytes` is the shell output before its condition applied
/// (the tool output itself for other tools). `observation` is the shown
/// text, with any line the secret scanner flags replaced.
fn entry(policy: &ObservationPolicy, call: &ToolCall, result: &ExecutedTool, shown: &str) -> Value {
    let measured = result
        .structured
        .as_ref()
        .and_then(|structured| structured.get("observation"));
    let raw_bytes = measured
        .and_then(|measured| measured.get("raw_bytes"))
        .and_then(Value::as_u64)
        .map_or(result.content.len(), |bytes| {
            usize::try_from(bytes).unwrap_or(usize::MAX)
        });
    let (redacted, redacted_lines) = redact_sensitive_text(shown);
    let observation = if redacted_lines == 0 {
        shown.to_owned()
    } else {
        redacted
    };
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs());
    json!({
        "time": time,
        "condition": policy.label(),
        "recoverable": policy.recoverable,
        "call_id": call.id,
        "tool": call.name,
        "success": result.success,
        "raw_bytes": raw_bytes,
        "raw_tokens_estimate": estimated_tokens(raw_bytes),
        "tool_output_bytes": result.content.len(),
        "shown_bytes": shown.len(),
        "shown_tokens_estimate": estimated_tokens(shown.len()),
        "repeated": shown == REPEATED_RESULT,
        "shell": measured,
        "redacted_lines": redacted_lines,
        "observation": observation,
    })
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use crumb_agent::Compression;

    use super::*;

    fn call() -> ToolCall {
        ToolCall {
            id: "call_1".to_owned(),
            name: "run_shell".to_owned(),
            arguments: json!({"command": "cargo test"}),
        }
    }

    fn executed(content: &str, structured: Option<Value>) -> ExecutedTool {
        ExecutedTool {
            content: content.to_owned(),
            structured,
            success: false,
            approval_wait: Duration::ZERO,
        }
    }

    #[test]
    fn a_record_carries_sizes_condition_and_the_shown_text() {
        let policy = ObservationPolicy {
            compression: Some(Compression::Truncate),
            recoverable: false,
            ..ObservationPolicy::default()
        };
        let result = executed(
            "exit: 101\nshort",
            Some(json!({"observation": {"raw_bytes": 4000, "kind": "test"}})),
        );
        let value = entry(&policy, &call(), &result, "exit: 101\nshort");
        assert_eq!(value["condition"], "truncate");
        assert_eq!(value["recoverable"], false);
        assert_eq!(value["call_id"], "call_1");
        assert_eq!(value["raw_bytes"], 4000);
        assert_eq!(value["raw_tokens_estimate"], 1000);
        assert_eq!(value["tool_output_bytes"], 15);
        assert_eq!(value["shown_bytes"], 15);
        assert_eq!(value["shell"]["kind"], "test");
        assert_eq!(value["observation"], "exit: 101\nshort");
        assert_eq!(value["repeated"], false);
    }

    #[test]
    fn other_tools_count_their_output_as_raw_and_secrets_stay_out() {
        let shown = "config\nkey ghp_abcdefghijklmnopqrstuvwxyz0123456789\n";
        let value = entry(
            &ObservationPolicy::default(),
            &call(),
            &executed(shown, None),
            shown,
        );
        assert_eq!(value["condition"], "default");
        assert_eq!(value["raw_bytes"], shown.len());
        assert_eq!(value["shell"], Value::Null);
        assert_eq!(value["redacted_lines"], 1);
        let observation = value["observation"].as_str().expect("observation text");
        assert!(!observation.contains("ghp_"));
        assert!(observation.contains("config"));
    }

    #[test]
    fn records_are_appended_as_json_lines() {
        let folder = tempfile::tempdir().expect("log folder");
        let path = folder.path().join("observations.jsonl");
        let policy = ObservationPolicy {
            log: Some(path.clone()),
            ..ObservationPolicy::default()
        };
        let result = executed("ok", None);
        record(&policy, &call(), &result, "ok");
        record(&policy, &call(), &result, "ok");
        let written = std::fs::read_to_string(&path).expect("log written");
        let lines = written.lines().collect::<Vec<_>>();
        assert_eq!(lines.len(), 2);
        for line in lines {
            let value: Value = serde_json::from_str(line).expect("one JSON object per line");
            assert_eq!(value["observation"], "ok");
        }
        record(&ObservationPolicy::default(), &call(), &result, "ok");
        assert_eq!(
            std::fs::read_to_string(&path).expect("log").lines().count(),
            2
        );
    }
}
