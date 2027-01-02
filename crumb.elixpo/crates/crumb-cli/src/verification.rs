//! What a native turn did to check its own work, for the session record,
//! evals and editors.
//!
//! Built from the turn's activity, so it needs nothing from the model: the
//! automatic project check (`verify_changes`, see `post_edit_check`), test
//! or build commands the agent ran with `run_shell`, and screenshots it took.
//! Each finished turn appends one line to `verification.jsonl` in its
//! session folder, and `crumb acp` returns the same object in the turn's
//! `_meta` under [`ACP_META_KEY`]. Commands are kept with secret-looking
//! text redacted; no output is kept.

use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::io::Write as _;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use crumb_harness_dsh::HarnessActivity;
use serde_json::{Value, json};

/// The `_meta` key of a turn's verification in `session/prompt` replies.
pub(crate) const ACP_META_KEY: &str = "com.elixpo.crumb/verification";
/// One JSON line per finished turn, in the session's folder.
pub(crate) const JOURNAL_FILE: &str = "verification.jsonl";
/// Most checks and screenshots one record keeps.
const MAX_ENTRIES: usize = 32;
/// Longest command kept in a record.
const MAX_COMMAND_CHARS: usize = 300;
/// Words that make a shell command a check rather than a look around.
const CHECK_WORDS: [&str; 14] = [
    "test",
    "check",
    "clippy",
    "lint",
    "build",
    "tsc",
    "pytest",
    "vet",
    "ruff",
    "mypy",
    "eslint",
    "typecheck",
    "jest",
    "vitest",
];

/// How the turn's checks ended.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Status {
    /// Every check the turn ran last passed.
    Passed,
    /// A check still failed when the turn ended.
    Failed,
    /// No check ran, usually because nothing changed.
    Skipped,
}

impl Status {
    const fn name(self) -> &'static str {
        match self {
            Self::Passed => "passed",
            Self::Failed => "failed",
            Self::Skipped => "skipped",
        }
    }
}

/// One check: the command and whether it passed.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Check {
    pub command: String,
    pub ok: bool,
}

/// A finished turn's verification.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Verification {
    pub status: Status,
    pub checks: Vec<Check>,
    pub screenshots: Vec<String>,
}

impl Verification {
    /// The record as sent to editors and saved in the session.
    pub(crate) fn to_json(&self) -> Value {
        json!({
            "status": self.status.name(),
            "checks": self
                .checks
                .iter()
                .map(|check| json!({"command": check.command, "ok": check.ok}))
                .collect::<Vec<_>>(),
            "screenshots": self.screenshots,
        })
    }

    /// Appends the record to the session folder's journal. A failure to
    /// write never fails the turn.
    pub(crate) fn record(&self, session_folder: &Path) {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_millis());
        let mut line = self.to_json();
        line["at_ms"] = json!(u64::try_from(now_ms).unwrap_or(u64::MAX));
        let written = std::fs::create_dir_all(session_folder).and_then(|()| {
            let mut file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(session_folder.join(JOURNAL_FILE))?;
            writeln!(file, "{line}")
        });
        if let Err(error) = written {
            eprintln!("crumb: the turn's verification was not saved: {error}");
        }
    }
}

/// Collects a turn's checks from its activity.
#[derive(Debug, Default)]
pub(crate) struct VerificationLog {
    /// Commands of running checks and screenshots, by tool call id.
    pending: BTreeMap<String, Pending>,
    /// The latest result of each command, in the order first seen.
    checks: Vec<Check>,
    screenshots: Vec<String>,
}

#[derive(Debug)]
enum Pending {
    Check(String),
    Screenshot,
}

impl VerificationLog {
    pub(crate) fn observe(&mut self, activity: &HarnessActivity) {
        match activity {
            HarnessActivity::ToolStarted {
                name, detail, id, ..
            } => {
                let key = id.clone().unwrap_or_else(|| name.clone());
                if name == crumb_harness::VERIFY_TOOL_NAME {
                    let label = detail.clone().unwrap_or_else(|| "project check".to_owned());
                    self.pending.insert(key, Pending::Check(label));
                } else if name == crumb_tools::SCREENSHOT {
                    self.pending.insert(key, Pending::Screenshot);
                } else if let Some(command) = shell_check(name, detail.as_deref()) {
                    self.pending.insert(key, Pending::Check(command));
                }
            }
            HarnessActivity::ToolOutput {
                name,
                content: Some(content),
                ..
            } if name == crumb_tools::SCREENSHOT => {
                if let Some(path) = screenshot_path(content) {
                    self.add_screenshot(path);
                }
            }
            HarnessActivity::ToolFinished {
                name, success, id, ..
            } => {
                let key = id.clone().unwrap_or_else(|| name.clone());
                if let Some(Pending::Check(command)) = self.pending.remove(&key) {
                    self.add_check(command, *success);
                }
            }
            _ => {}
        }
    }

    fn add_check(&mut self, command: String, ok: bool) {
        // A rerun of the same command replaces its earlier result.
        if let Some(check) = self
            .checks
            .iter_mut()
            .find(|check| check.command == command)
        {
            check.ok = ok;
        } else if self.checks.len() < MAX_ENTRIES {
            self.checks.push(Check { command, ok });
        }
    }

    fn add_screenshot(&mut self, path: String) {
        if self.screenshots.len() < MAX_ENTRIES && !self.screenshots.contains(&path) {
            self.screenshots.push(path);
        }
    }

    /// The turn's verification. Without any check it is skipped, even when
    /// screenshots were taken: a picture is looked at by the model, which is
    /// not a verdict Crumb can record.
    pub(crate) fn finish(self) -> Verification {
        let status = if self.checks.is_empty() {
            Status::Skipped
        } else if self.checks.iter().all(|check| check.ok) {
            Status::Passed
        } else {
            Status::Failed
        };
        Verification {
            status,
            checks: self.checks,
            screenshots: self.screenshots,
        }
    }
}

/// The command of a shell call that runs tests, a build, a linter or a type
/// check, as the harness showed it (`$ cargo test -p x`).
fn shell_check(name: &str, detail: Option<&str>) -> Option<String> {
    if !matches!(name, "run_shell" | "run_shell_outside_sandbox") {
        return None;
    }
    let command = detail?.trim().trim_start_matches("$ ").trim();
    let is_check = command
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != ':')
        .any(|word| {
            CHECK_WORDS.contains(&word)
                || word.starts_with("test:")
                || word.ends_with(":test")
                || word == "verify"
        });
    // Secret-looking text never reaches the record.
    is_check.then(|| {
        crate::session_resume::redact(command)
            .chars()
            .take(MAX_COMMAND_CHARS)
            .collect()
    })
}

/// The saved picture's path from a `screenshot` result's first line.
fn screenshot_path(content: &str) -> Option<String> {
    let path = content.lines().next()?.strip_prefix("screenshot: ")?.trim();
    (!path.is_empty()).then(|| path.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn started(name: &str, detail: &str, id: &str) -> HarnessActivity {
        HarnessActivity::ToolStarted {
            name: name.to_owned(),
            detail: Some(detail.to_owned()),
            id: Some(id.to_owned()),
            description: None,
        }
    }

    fn finished(name: &str, success: bool, id: &str) -> HarnessActivity {
        HarnessActivity::ToolFinished {
            name: name.to_owned(),
            success,
            id: Some(id.to_owned()),
            detail: None,
            sources: Vec::new(),
        }
    }

    fn log_of(activities: &[HarnessActivity]) -> Verification {
        let mut log = VerificationLog::default();
        for activity in activities {
            log.observe(activity);
        }
        log.finish()
    }

    #[test]
    fn a_turn_without_checks_is_skipped() {
        let verification = log_of(&[
            started("read_file", "src/lib.rs", "1"),
            finished("read_file", true, "1"),
            started("run_shell", "$ git status", "2"),
            finished("run_shell", true, "2"),
        ]);
        assert_eq!(verification.status, Status::Skipped);
        assert_eq!(verification.checks, Vec::new());
    }

    #[test]
    fn a_fixed_check_counts_as_passed() {
        let verify = crumb_harness::VERIFY_TOOL_NAME;
        let verification = log_of(&[
            started(verify, "cargo check", "verify-1"),
            finished(verify, false, "verify-1"),
            started("run_shell", "$ cargo test -p crumb-cli quiet", "7"),
            finished("run_shell", true, "7"),
            started(verify, "cargo check", "verify-2"),
            finished(verify, true, "verify-2"),
        ]);
        assert_eq!(verification.status, Status::Passed);
        assert_eq!(
            verification.checks,
            vec![
                Check {
                    command: "cargo check".to_owned(),
                    ok: true
                },
                Check {
                    command: "cargo test -p crumb-cli quiet".to_owned(),
                    ok: true
                },
            ]
        );
    }

    #[test]
    fn a_check_failing_at_the_end_fails_the_turn() {
        let verification = log_of(&[
            started("run_shell", "$ npm run lint", "1"),
            finished("run_shell", false, "1"),
        ]);
        assert_eq!(verification.status, Status::Failed);
    }

    #[test]
    fn screenshots_are_recorded_with_their_paths() {
        let verification = log_of(&[
            started("screenshot", "screenshot: http://localhost:3000", "s"),
            HarnessActivity::ToolOutput {
                name: "screenshot".to_owned(),
                bytes: None,
                content: Some(
                    "screenshot: .crumb/screenshots/screenshot-1.png\nattached below: x".to_owned(),
                ),
                id: Some("s".to_owned()),
            },
            finished("screenshot", true, "s"),
        ]);
        assert_eq!(
            verification.screenshots,
            vec![".crumb/screenshots/screenshot-1.png".to_owned()]
        );
        assert_eq!(verification.status, Status::Skipped);
    }

    #[test]
    fn the_record_has_the_shape_editors_read() {
        let verification = Verification {
            status: Status::Failed,
            checks: vec![Check {
                command: "cargo check".to_owned(),
                ok: false,
            }],
            screenshots: vec![".crumb/screenshots/a.png".to_owned()],
        };
        assert_eq!(
            verification.to_json(),
            json!({
                "status": "failed",
                "checks": [{"command": "cargo check", "ok": false}],
                "screenshots": [".crumb/screenshots/a.png"],
            })
        );
        let folder = tempfile::tempdir().expect("tempdir");
        verification.record(folder.path());
        verification.record(folder.path());
        let saved = std::fs::read_to_string(folder.path().join(JOURNAL_FILE)).expect("journal");
        let lines = saved.lines().collect::<Vec<_>>();
        assert_eq!(lines.len(), 2);
        let first: Value = serde_json::from_str(lines[0]).expect("json line");
        assert_eq!(first["status"], "failed");
        assert!(first["at_ms"].as_u64().is_some_and(|at| at > 0));
    }

    #[test]
    fn only_shell_commands_that_check_count() {
        for command in [
            "$ cargo test --workspace",
            "$ cargo clippy -- -D warnings",
            "$ npm run test:unit",
            "$ pnpm typecheck",
            "$ pytest -q tests/test_api.py",
            "$ make check",
            "$ go vet ./...",
        ] {
            assert!(
                shell_check("run_shell", Some(command)).is_some(),
                "{command}"
            );
        }
        for command in ["$ ls src", "$ git diff --stat", "$ cat Cargo.toml"] {
            assert_eq!(shell_check("run_shell", Some(command)), None, "{command}");
        }
        assert_eq!(shell_check("read_file", Some("cargo test")), None);
    }
}
