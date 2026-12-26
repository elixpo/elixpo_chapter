//! Loop tests with a temporary git repository, a fake agent and `/bin/sh`.
//! No network and no model.

#![cfg(unix)]

use std::collections::VecDeque;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use anyhow::Result;
use crumb_agent::{AgentMode, CancellationToken, ToolCallErrorKind, ToolHost};
use crumb_tools::AgentShellConfig;
use serde_json::json;

use super::policy::ResearchPolicy;
use super::run_loop::{LoopOutcome, LoopSetup, Progress, TurnRunner, run_loop, stop_reason};
use super::spec::ResearchSpec;
use super::status::{ResearchStatus, StatusFile};

type Step = Box<dyn FnMut(&Path) -> Result<String>>;

/// Applies one scripted edit per turn, as a model would through the tools.
struct ScriptedTurns {
    workspace: PathBuf,
    steps: VecDeque<Step>,
    requests: Vec<String>,
}

impl TurnRunner for ScriptedTurns {
    fn run_turn(&mut self, request: &str, _cancellation: &CancellationToken) -> Result<String> {
        self.requests.push(request.to_owned());
        match self.steps.pop_front() {
            Some(mut step) => step(&self.workspace),
            None => Ok("DESCRIPTION: nothing".to_owned()),
        }
    }
}

fn step(action: impl FnMut(&Path) -> Result<String> + 'static) -> Step {
    Box::new(action)
}

fn write_score(value: &'static str, description: &'static str) -> Step {
    step(move |workspace: &Path| {
        std::fs::write(workspace.join("score.txt"), format!("{value}\n"))?;
        Ok(format!("Changed it.\nDESCRIPTION: {description}"))
    })
}

fn git(root: &Path, arguments: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(arguments)
        .output()
        .expect("git runs");
    assert!(
        output.status.success(),
        "git {arguments:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).into_owned()
}

/// A repository with `score.txt` (editable), `other.txt` and the spec.
fn repository(spec: &str) -> tempfile::TempDir {
    let folder = tempfile::tempdir().expect("folder");
    let root = folder.path();
    git(root, &["init", "--quiet", "--initial-branch=main"]);
    git(root, &["config", "user.name", "Research Test"]);
    git(root, &["config", "user.email", "research@example.invalid"]);
    git(root, &["config", "commit.gpgsign", "false"]);
    std::fs::write(root.join("score.txt"), "score=5\n").expect("score");
    std::fs::write(root.join("other.txt"), "keep\n").expect("other");
    std::fs::write(root.join("research.md"), spec).expect("spec");
    std::fs::write(root.join(".gitignore"), ".crumb/\n").expect("ignore");
    git(root, &["add", "."]);
    git(root, &["commit", "--quiet", "-m", "start"]);
    folder
}

fn spec_text(extra: &str) -> String {
    format!(
        "---\neditable: [score.txt]\nrun: 'grep -q fail score.txt && exit 3; grep -q slow score.txt && sleep 5; cat score.txt'\nmetric: 'score=([0-9.]+)'\ngoal: minimize\ntimeout: 1s\nbranch: research/test\n{extra}---\n\nMake the score smaller.\n"
    )
}

fn shell(timeout: Duration) -> AgentShellConfig {
    AgentShellConfig {
        program: PathBuf::from("/bin/sh"),
        arguments: vec![OsString::from("-c")],
        path: std::env::var_os("PATH"),
        command_rewriter: None,
        inherit_environment: false,
        sandbox: None,
        additional_directories: Vec::new(),
        network: crumb_tools::CommandNetwork::None,
        max_output_bytes: 4096,
        timeout,
    }
}

struct Run {
    outcome: Result<LoopOutcome>,
    status: ResearchStatus,
    turns: ScriptedTurns,
}

fn run(root: &Path, steps: Vec<Step>, stop: &dyn Fn() -> bool) -> Run {
    let spec_bytes = std::fs::read(root.join("research.md")).expect("spec");
    let spec = ResearchSpec::parse(
        std::str::from_utf8(&spec_bytes).expect("utf8"),
        "2026-12-23",
    )
    .expect("valid spec");
    let policy = ResearchPolicy::new(&spec).expect("policy");
    let shell = shell(spec.timeout);
    let cancellation = CancellationToken::default();
    let setup = LoopSetup {
        workspace: root,
        spec: &spec,
        spec_path: Path::new("research.md"),
        spec_bytes: &spec_bytes,
        scope: policy.scope(),
        shell: &shell,
        skill: "SKILL TEXT",
        stop_requested: stop,
        cancellation: &cancellation,
    };
    let mut turns = ScriptedTurns {
        workspace: root.to_path_buf(),
        steps: steps.into(),
        requests: Vec::new(),
    };
    let mut status = StatusFile::in_memory(ResearchStatus::default());
    let outcome = run_loop(&setup, &mut turns, &mut status, &mut Vec::new());
    Run {
        outcome,
        status: status.status,
        turns,
    }
}

fn results(root: &Path) -> Vec<Vec<String>> {
    std::fs::read_to_string(root.join("research/research/test/results.tsv"))
        .expect("results")
        .lines()
        .map(|line| line.split('\t').map(str::to_owned).collect())
        .collect()
}

#[test]
fn improvements_are_committed_and_regressions_restored() {
    let repo = repository(&spec_text("max_experiments: 5\n"));
    let root = repo.path();
    let run = run(
        root,
        vec![
            write_score("score=4", "smaller"),
            write_score("score=9", "bigger"),
            write_score("fail", "breaks the run"),
            write_score("slow", "too slow"),
            step(|_: &Path| Ok("I looked around.\nDESCRIPTION: no edit".to_owned())),
        ],
        &|| false,
    );
    let outcome = run.outcome.expect("loop finishes");
    assert!((outcome.baseline - 5.0).abs() < 1e-9);
    assert!((outcome.best - 4.0).abs() < 1e-9);
    assert_eq!(outcome.stop_reason, "max_experiments reached (5)");

    assert_eq!(
        git(root, &["branch", "--show-current"]).trim(),
        "research/test"
    );
    assert_eq!(
        std::fs::read_to_string(root.join("score.txt")).expect("score"),
        "score=4\n",
        "the kept change stays, every later one is restored"
    );
    let log = git(root, &["log", "--format=%s"]);
    assert!(
        log.lines()
            .next()
            .expect("commit")
            .starts_with("research: score 4 (was 5), experiment 1: smaller"),
        "{log}"
    );
    assert_eq!(log.lines().count(), 2, "only the improvement is committed");
    assert_eq!(git(root, &["status", "--porcelain"]).trim(), "");

    let rows = results(root);
    assert_eq!(
        rows[0],
        [
            "experiment",
            "time",
            "metric",
            "status",
            "description",
            "commit"
        ]
    );
    assert_eq!(rows.len(), 7);
    let summary = |row: &Vec<String>| (row[0].clone(), row[2].clone(), row[3].clone());
    assert_eq!(
        summary(&rows[1]),
        ("0".into(), "5".into(), "baseline".into())
    );
    assert_eq!(summary(&rows[2]), ("1".into(), "4".into(), "kept".into()));
    assert_eq!(
        summary(&rows[3]),
        ("2".into(), "9".into(), "discarded".into())
    );
    assert_eq!(
        summary(&rows[4]),
        ("3".into(), "-".into(), "discarded".into())
    );
    assert!(rows[4][4].contains("[error: exit 3"), "{:?}", rows[4]);
    assert!(
        rows[5][4].contains("[error: timed out after 1s]"),
        "{:?}",
        rows[5]
    );
    assert!(rows[6][4].contains("no change to the editable files"));
    assert_eq!(
        rows[2][5].len(),
        git(root, &["rev-parse", "--short", "HEAD"]).trim().len()
    );
    assert_eq!(rows[3][5], "-");
    for row in &rows[1..] {
        assert_eq!(row.len(), 6);
        assert_eq!(row[1].len(), "2026-12-23T01:02:03".len());
    }

    let summary = std::fs::read_to_string(&outcome.summary).expect("summary");
    assert!(summary.contains("| 1 | 4 | smaller |"), "{summary}");
    assert!(summary.contains("every run"), "{summary}");
    assert_eq!(run.status.kept, 1);
    assert_eq!(run.status.discarded, 4);

    // The agent saw the rules, the skill and the history.
    let last = run.turns.requests.last().expect("requests");
    assert!(last.contains("SKILL TEXT"));
    assert!(last.contains("Make the score smaller."));
    assert!(last.contains("only these files: score.txt"));
    assert!(last.contains("| 2 | 9 | discarded | bigger |"), "{last}");
    assert!(last.contains("Current best score: 4"));
}

#[test]
fn a_spec_edited_during_the_run_is_ignored_and_noted() {
    let repo = repository(&spec_text("max_experiments: 2\n"));
    let root = repo.path();
    let run = run(
        root,
        vec![
            step(|workspace: &Path| {
                std::fs::write(
                    workspace.join("research.md"),
                    spec_text("max_experiments: 50\nnetwork: true\n"),
                )?;
                Ok("DESCRIPTION: edited the rules".to_owned())
            }),
            write_score("score=3", "smaller"),
        ],
        &|| false,
    );
    let outcome = run.outcome.expect("loop finishes");
    assert_eq!(outcome.stop_reason, "max_experiments reached (2)");
    assert_eq!(results(root).len(), 4);
    assert!(
        run.status
            .notes
            .iter()
            .any(|note| note.contains("research.md changed during the run")),
        "{:?}",
        run.status.notes
    );
}

#[test]
fn stop_rules_end_the_loop() {
    let repo = repository(&spec_text("stop_after_no_improvement: 2\n"));
    let run_result = run(
        repo.path(),
        vec![
            write_score("score=6", "worse"),
            write_score("score=7", "worse again"),
        ],
        &|| false,
    );
    assert_eq!(
        run_result.outcome.expect("loop").stop_reason,
        "no improvement in 2 experiments in a row"
    );

    let repo = repository(&spec_text(""));
    let stopped = run(repo.path(), Vec::new(), &|| true);
    assert_eq!(
        stopped.outcome.expect("loop").stop_reason,
        "stopped on request"
    );
    assert_eq!(stopped.turns.requests, Vec::<String>::new());
}

#[test]
fn budgets_are_checked_in_order() {
    let spec = ResearchSpec::parse(
        &spec_text("max_experiments: 3\nmax_hours: 1\nstop_after_no_improvement: 2\n"),
        "2026-12-23",
    )
    .expect("spec");
    let progress = |experiments, since_improvement, turn_failures| Progress {
        experiments,
        since_improvement,
        turn_failures,
    };
    let minute = Duration::from_secs(60);
    assert_eq!(stop_reason(&spec, &progress(0, 0, 0), minute, false), None);
    assert_eq!(
        stop_reason(&spec, &progress(3, 0, 0), minute, false).as_deref(),
        Some("max_experiments reached (3)")
    );
    assert_eq!(
        stop_reason(&spec, &progress(1, 0, 0), 61 * minute, false).as_deref(),
        Some("max_hours reached")
    );
    assert_eq!(
        stop_reason(&spec, &progress(2, 2, 0), minute, false).as_deref(),
        Some("no improvement in 2 experiments in a row")
    );
    assert!(
        stop_reason(&spec, &progress(1, 1, 3), minute, false)
            .is_some_and(|reason| reason.contains("failed 3 times"))
    );
    assert_eq!(
        stop_reason(&spec, &progress(0, 0, 0), minute, true).as_deref(),
        Some("stopped on request")
    );
}

#[test]
fn a_dirty_tree_outside_the_editable_files_is_refused() {
    let repo = repository(&spec_text(""));
    let root = repo.path();
    std::fs::write(root.join("other.txt"), "changed\n").expect("dirty");
    let run = run(root, Vec::new(), &|| false);
    let error = run.outcome.expect_err("refused").to_string();
    assert!(error.contains("outside the editable files"), "{error}");
    assert!(error.contains("other.txt"), "{error}");
    assert_eq!(git(root, &["branch", "--show-current"]).trim(), "main");
}

#[test]
fn uncommitted_editable_changes_are_kept_as_the_start_point() {
    let repo = repository(&spec_text("max_experiments: 1\n"));
    let root = repo.path();
    std::fs::write(root.join("score.txt"), "score=4.5\n").expect("edit");
    let run = run(root, vec![write_score("score=8", "worse")], &|| false);
    assert!((run.outcome.expect("loop").baseline - 4.5).abs() < 1e-9);
    assert_eq!(
        std::fs::read_to_string(root.join("score.txt")).expect("score"),
        "score=4.5\n"
    );
}

#[test]
fn loop_turns_may_write_only_editable_files() {
    let repo = repository(&spec_text(""));
    let root = std::fs::canonicalize(repo.path()).expect("root");
    let spec = ResearchSpec::parse(&spec_text(""), "2026-12-23").expect("spec");
    let policy = ResearchPolicy::new(&spec).expect("policy");
    let config = ResearchPolicy::turn_config(&crumb_agent::AgentConfig::default());
    let mut tools = ToolHost::default();
    crumb_tools::register_workspace_write_tool(
        &mut tools,
        &root,
        crumb_tools::WorkspaceWriteLimits {
            max_file_bytes: 4096,
        },
    )
    .expect("normal write tools");
    policy
        .restrict_tools(
            &mut tools,
            &root,
            &config,
            &crumb_tools::TurnCheckpoints::default(),
        )
        .expect("restricted");
    let broker = policy.broker();
    let call = |name: &str, arguments: serde_json::Value| {
        tools.call(
            name,
            &arguments,
            AgentMode::Negotiate,
            broker.as_ref(),
            &CancellationToken::default(),
        )
    };

    let inside = call(
        "write_file",
        json!({"path": "score.txt", "content": "score=1\n"}),
    )
    .expect("editable write runs");
    assert!(!inside.is_error, "{}", inside.text);
    for path in ["other.txt", "research.md", "new.txt"] {
        let refused = call("write_file", json!({"path": path, "content": "x"}))
            .expect("the scoped tool answers");
        assert!(refused.is_error, "{path}");
        assert!(
            refused
                .text
                .contains("outside the files this research loop may change")
        );
    }
    assert_eq!(
        std::fs::read_to_string(root.join("other.txt")).expect("other"),
        "keep\n"
    );
    let denied = call("run_shell", json!({"command": "echo hi > other.txt"}))
        .expect_err("other commands are denied");
    assert_eq!(denied.kind, ToolCallErrorKind::Denied);
}
