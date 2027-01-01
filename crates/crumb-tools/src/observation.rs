//! The compression conditions of [`crumb_agent::ObservationPolicy`] as the
//! agent shell applies them to a command's rendered output.
//!
//! Every condition redacts secrets first; the rendered output is already
//! bounded by the shell's capture limit (`limits.max_output_bytes`) and the
//! harness applies its own per-result ceiling afterwards. Those hard caps
//! hold in every condition.

use std::process::Command;
use std::sync::{Arc, OnceLock};

use anyhow::Result;
use crumb_agent::observation::head_tail;
use crumb_agent::{Compression, ObservationPolicy, OutputKind};
use crumb_core::redact_sensitive_text;
use crumb_optimize::OptimizationPipeline;
use serde_json::{Value, json};

use crate::bounded_text;

/// Writes a short summary of long command output for the `summary`
/// condition. It receives redacted text only.
pub trait ObservationSummarizer: Send + Sync {
    /// Names the summarizer.
    fn name(&self) -> &str;

    /// Summarizes `text` (output of a command of `kind`) in at most about
    /// `budget` bytes.
    ///
    /// # Errors
    ///
    /// Returns an error when no summary could be made; the output is then
    /// truncated instead, and the log says so.
    fn summarize(&self, kind: OutputKind, text: &str, budget: usize) -> Result<String>;
}

static SUMMARIZER: OnceLock<Arc<dyn ObservationSummarizer>> = OnceLock::new();

/// Sets the process's summarizer for the `summary` condition. Returns
/// `false` when one was already set.
#[must_use = "a second summarizer is ignored"]
pub fn set_observation_summarizer(summarizer: Arc<dyn ObservationSummarizer>) -> bool {
    SUMMARIZER.set(summarizer).is_ok()
}

pub(crate) fn registered_summarizer() -> Option<&'static dyn ObservationSummarizer> {
    let summarizer = SUMMARIZER.get()?;
    Some(summarizer.as_ref())
}

/// One command's output after its condition was applied.
#[derive(Debug, Eq, PartialEq)]
pub(crate) struct Compressed {
    pub text: String,
    /// How the condition was met when that is not obvious (`summarized`,
    /// `short`, or a fallback).
    pub note: Option<&'static str>,
}

/// Applies `condition` to `text`, the rendered output of one command.
/// `budget` is the shell's hard cap (`limits.max_output_bytes`).
pub(crate) fn compress_output(
    condition: Compression,
    kind: OutputKind,
    text: &str,
    (budget, truncate_bytes): (usize, usize),
    summarizer: Option<&dyn ObservationSummarizer>,
) -> Compressed {
    let plain = |text: String| Compressed { text, note: None };
    match condition {
        // `rtk` already acted through `rtk rewrite` before the command ran.
        Compression::None | Compression::Rtk => plain(bounded_text(redact(text), budget)),
        Compression::Truncate => plain(head_tail(&redact(text), truncate_bytes.min(budget))),
        Compression::Diagnostic => {
            let result =
                OptimizationPipeline::new(Vec::new()).optimize(kind, text.as_bytes(), budget);
            plain(String::from_utf8_lossy(&result.bytes).into_owned())
        }
        Compression::Summary => {
            summarize(kind, &redact(text), truncate_bytes.min(budget), summarizer)
        }
    }
}

fn summarize(
    kind: OutputKind,
    text: &str,
    limit: usize,
    summarizer: Option<&dyn ObservationSummarizer>,
) -> Compressed {
    if text.len() <= limit {
        return Compressed {
            text: text.to_owned(),
            note: Some("short"),
        };
    }
    let Some(summarizer) = summarizer else {
        return Compressed {
            text: head_tail(text, limit),
            note: Some("no_summarizer_truncated"),
        };
    };
    match summarizer.summarize(kind, text, limit) {
        Ok(summary) if !summary.trim().is_empty() => Compressed {
            text: bounded_text(redact(&summary), limit),
            note: Some("summarized"),
        },
        _ => Compressed {
            text: head_tail(text, limit),
            note: Some("summary_failed_truncated"),
        },
    }
}

fn redact(text: &str) -> String {
    redact_sensitive_text(text).0
}

/// Variables that stop RTK from keeping the raw output of a command it
/// filtered (its tee files and recall store), for runs where the raw output
/// must not be recoverable.
pub(crate) const NO_RECOVERY_ENVIRONMENT: [(&str, &str); 2] =
    [("RTK_TEE", "0"), ("RTK_RECALL", "0")];

/// Shown instead of running a command that asks RTK for withheld output.
pub(crate) const RECOVERY_REFUSED: &str = "Not run: raw output recovery (rtk bypass, proxy or recall) is turned off for this run. Work from the output you were shown.";

/// Whether `command` asks RTK for output it withheld: `rtk bypass`,
/// `rtk proxy` or `rtk recall`, anywhere in the command line.
pub(crate) fn recovers_raw_output(command: &str) -> bool {
    let words = command
        .split(|character: char| {
            character.is_whitespace()
                || matches!(
                    character,
                    ';' | '&' | '|' | '(' | ')' | '`' | '"' | '\'' | '$' | '{' | '}'
                )
        })
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>();
    words.windows(2).any(|pair| {
        (pair[0] == "rtk" || pair[0].ends_with("/rtk"))
            && matches!(pair[1], "bypass" | "proxy" | "recall")
    })
}

/// Removes the experiment variables from what an agent command inherits,
/// so a command cannot read where observations are logged.
pub(crate) fn remove_eval_variables(process: &mut Command) {
    for (name, _) in std::env::vars_os() {
        if name
            .to_str()
            .is_some_and(|name| name.starts_with(crumb_agent::observation::EVAL_VARIABLE_PREFIX))
        {
            process.env_remove(name);
        }
    }
}

/// Measurements of one command's output for the observation log.
pub(crate) struct Measured<'a> {
    pub command: &'a str,
    pub kind: OutputKind,
    /// Bytes of the rendered output before the condition applied.
    pub raw_bytes: usize,
    /// Bytes the two streams' capture kept.
    pub stream_bytes: usize,
    /// Whether a stream passed the capture limit or was cut off.
    pub capture_truncated: bool,
    pub note: Option<&'static str>,
}

/// Adds `measured` to the output's structured data for the harness's
/// observation log. The structured data never reaches the model.
pub(crate) fn attach_measurements(
    structured: &mut Option<Value>,
    policy: &ObservationPolicy,
    measured: &Measured<'_>,
    tool_output_bytes: usize,
) {
    let entry = json!({
        "condition": policy.label(),
        "recoverable": policy.recoverable,
        "command": redact(measured.command).trim_end(),
        "kind": format!("{:?}", measured.kind).to_ascii_lowercase(),
        "raw_bytes": measured.raw_bytes,
        "stream_bytes": measured.stream_bytes,
        "capture_truncated": measured.capture_truncated,
        "tool_output_bytes": tool_output_bytes,
        "note": measured.note,
    });
    match structured {
        Some(Value::Object(map)) => {
            map.insert("observation".to_owned(), entry);
        }
        _ => *structured = Some(json!({ "observation": entry })),
    }
}

#[cfg(test)]
mod tests {
    use anyhow::bail;

    use super::*;

    const BUDGETS: (usize, usize) = (1_048_576, 200);

    fn long_output() -> String {
        use std::fmt::Write as _;
        let mut text = String::from("exit: 101\nstderr:\n");
        for line in 0..200 {
            let _ = writeln!(text, "   Compiling crate{line}");
        }
        text.push_str("error[E0308]: mismatched types at src/lib.rs:42\n");
        for line in 0..200 {
            let _ = writeln!(text, "note: filler {line}");
        }
        text
    }

    struct Fixed(&'static str);

    impl ObservationSummarizer for Fixed {
        fn name(&self) -> &'static str {
            "fixed"
        }

        fn summarize(&self, _kind: OutputKind, text: &str, _budget: usize) -> Result<String> {
            if self.0.is_empty() {
                bail!("no summary");
            }
            assert!(!text.contains("ghp_"), "the summarizer sees redacted text");
            Ok(self.0.to_owned())
        }
    }

    #[test]
    fn none_and_rtk_only_redact() {
        let text = "exit: 0\nstdout:\nusing ghp_abcdefghijklmnopqrstuvwxyz0123456789\nok\n";
        for condition in [Compression::None, Compression::Rtk] {
            let out = compress_output(condition, OutputKind::Generic, text, BUDGETS, None);
            assert!(!out.text.contains("ghp_"));
            assert!(out.text.contains("ok"));
            assert_eq!(out.note, None);
        }
        let long = long_output();
        let out = compress_output(Compression::None, OutputKind::Cargo, &long, BUDGETS, None);
        assert_eq!(out.text, long);
        let capped = compress_output(Compression::None, OutputKind::Cargo, &long, (100, 50), None);
        assert_eq!(capped.text.len(), 100);
    }

    #[test]
    fn truncate_keeps_head_and_tail_and_drops_the_middle() {
        let long = long_output();
        let out = compress_output(
            Compression::Truncate,
            OutputKind::Cargo,
            &long,
            BUDGETS,
            None,
        );
        assert!(out.text.len() <= 200);
        assert!(out.text.starts_with("exit: 101"));
        assert!(out.text.ends_with("filler 199\n"));
        assert!(
            !out.text.contains("E0308"),
            "plain truncation may lose the error"
        );
        let short = compress_output(
            Compression::Truncate,
            OutputKind::Cargo,
            "exit: 0\n",
            BUDGETS,
            None,
        );
        assert_eq!(short.text, "exit: 0\n");
    }

    #[test]
    fn diagnostic_uses_crumbs_filter_without_rtk() {
        let text = "exit: 1\nsame\nsame\nsame\nerror: boom\n";
        let out = compress_output(
            Compression::Diagnostic,
            OutputKind::Generic,
            text,
            BUDGETS,
            None,
        );
        assert_eq!(out.text, "exit: 1\nsame\nerror: boom\n");
    }

    #[test]
    fn summary_summarizes_long_output_and_falls_back_to_truncation() {
        let long = long_output();
        let summarized = compress_output(
            Compression::Summary,
            OutputKind::Cargo,
            &long,
            BUDGETS,
            Some(&Fixed("E0308 at src/lib.rs:42")),
        );
        assert_eq!(summarized.text, "E0308 at src/lib.rs:42\n");
        assert_eq!(summarized.note, Some("summarized"));
        let missing = compress_output(
            Compression::Summary,
            OutputKind::Cargo,
            &long,
            BUDGETS,
            None,
        );
        assert_eq!(missing.note, Some("no_summarizer_truncated"));
        assert!(missing.text.len() <= 200);
        let failed = compress_output(
            Compression::Summary,
            OutputKind::Cargo,
            &long,
            BUDGETS,
            Some(&Fixed("")),
        );
        assert_eq!(failed.note, Some("summary_failed_truncated"));
        let short = compress_output(
            Compression::Summary,
            OutputKind::Cargo,
            "exit: 0\n",
            BUDGETS,
            Some(&Fixed("x")),
        );
        assert_eq!(
            (short.text.as_str(), short.note),
            ("exit: 0\n", Some("short"))
        );
    }

    #[test]
    fn recovery_commands_are_recognised() {
        for command in [
            "rtk bypass cargo test",
            "rtk proxy git log",
            "cd x && rtk recall abc123",
            "/usr/local/bin/rtk recall --full abc",
            "echo $(rtk bypass ls)",
        ] {
            assert!(recovers_raw_output(command), "{command}");
        }
        for command in [
            "rtk cargo test",
            "cargo test",
            "echo rtk",
            "grep bypass notes.txt",
        ] {
            assert!(!recovers_raw_output(command), "{command}");
        }
    }

    #[test]
    fn measurements_join_existing_structured_data() {
        let policy = ObservationPolicy {
            compression: Some(Compression::Truncate),
            ..ObservationPolicy::default()
        };
        let measured = Measured {
            command: "cargo test",
            kind: OutputKind::Test,
            raw_bytes: 900,
            stream_bytes: 880,
            capture_truncated: false,
            note: None,
        };
        let mut structured = Some(json!({"optimization": {"input_bytes": 1}}));
        attach_measurements(&mut structured, &policy, &measured, 200);
        let value = structured.expect("structured data");
        assert_eq!(value["optimization"]["input_bytes"], 1);
        assert_eq!(value["observation"]["condition"], "truncate");
        assert_eq!(value["observation"]["kind"], "test");
        assert_eq!(value["observation"]["raw_bytes"], 900);
        assert_eq!(value["observation"]["tool_output_bytes"], 200);
        let mut empty = None;
        attach_measurements(&mut empty, &ObservationPolicy::default(), &measured, 5);
        assert_eq!(
            empty.expect("created")["observation"]["condition"],
            "default"
        );
    }
}
