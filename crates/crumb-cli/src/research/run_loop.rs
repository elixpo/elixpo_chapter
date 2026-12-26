//! The research loop: baseline, then one agent turn and one experiment at a
//! time, keeping improvements as commits and restoring everything else.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use crumb_agent::CancellationToken;
use crumb_tools::{AgentShellConfig, EditableScope};
use sha2::{Digest, Sha256};

use super::git;
use super::report::{self, Outcome, ResultRow};
use super::spec::ResearchSpec;
use super::status::StatusFile;

/// Rows of history shown to the agent each turn.
const HISTORY_ROWS: usize = 15;
/// Failed agent turns in a row that end the loop.
const MAX_TURN_FAILURES: u32 = 3;

/// Runs one agent turn. The real one is an `AgentRuntime` with the loop's
/// policy; tests use a fake that edits files directly.
pub(crate) trait TurnRunner {
    /// Runs `request` and returns the agent's final answer.
    ///
    /// # Errors
    ///
    /// Returns an error when the turn fails or is cancelled.
    fn run_turn(&mut self, request: &str, cancellation: &CancellationToken) -> Result<String>;
}

/// Everything one loop run needs.
pub(crate) struct LoopSetup<'a> {
    /// The repository's top-level folder.
    pub workspace: &'a Path,
    /// The spec as read at start; later edits to the file are ignored.
    pub spec: &'a ResearchSpec,
    /// The spec file, relative to `workspace`.
    pub spec_path: &'a Path,
    /// The spec file's bytes at start.
    pub spec_bytes: &'a [u8],
    pub scope: &'a EditableScope,
    /// The shell that runs the experiment command.
    pub shell: &'a AgentShellConfig,
    /// The built-in `research-loop` skill text, sent with every turn.
    pub skill: &'a str,
    /// True once the user asked the loop to stop after this step.
    pub stop_requested: &'a dyn Fn() -> bool,
    pub cancellation: &'a CancellationToken,
}

/// How a loop run ended.
#[derive(Debug)]
pub(crate) struct LoopOutcome {
    pub stop_reason: String,
    pub results: PathBuf,
    pub summary: PathBuf,
    pub baseline: f64,
    pub best: f64,
}

/// Where the loop stands; the stop rules read it.
#[derive(Clone, Debug, Default)]
pub(crate) struct Progress {
    pub experiments: u32,
    pub since_improvement: u32,
    pub turn_failures: u32,
}

/// The first budget or stop rule that ends the loop, checked before each
/// experiment.
pub(crate) fn stop_reason(
    spec: &ResearchSpec,
    progress: &Progress,
    elapsed: Duration,
    stop_requested: bool,
) -> Option<String> {
    if stop_requested {
        return Some("stopped on request".to_owned());
    }
    if progress.experiments >= spec.max_experiments {
        return Some(format!(
            "max_experiments reached ({})",
            spec.max_experiments
        ));
    }
    if spec.max_duration.is_some_and(|limit| elapsed >= limit) {
        return Some("max_hours reached".to_owned());
    }
    if let Some(limit) = spec.stop_after_no_improvement
        && progress.since_improvement >= limit
    {
        return Some(format!("no improvement in {limit} experiments in a row"));
    }
    if progress.turn_failures >= MAX_TURN_FAILURES {
        return Some(format!(
            "the agent turn failed {MAX_TURN_FAILURES} times in a row"
        ));
    }
    None
}

/// The folder holding `results.tsv` and `summary.md` for `branch`.
pub(crate) fn results_folder(branch: &str) -> String {
    format!("research/{branch}")
}

/// Runs the whole loop and writes the summary.
///
/// # Errors
///
/// Returns an error when the working tree is not ready, the baseline has no
/// metric, or git fails to keep a change. The summary is written whenever
/// the baseline succeeded.
pub(crate) fn run_loop(
    setup: &LoopSetup<'_>,
    turns: &mut dyn TurnRunner,
    status: &mut StatusFile,
    log: &mut dyn Write,
) -> Result<LoopOutcome> {
    let started = Instant::now();
    let folder = results_folder(&setup.spec.branch);
    prepare_tree(setup, &folder, log)?;
    let results = setup.workspace.join(&folder).join("results.tsv");
    let summary = setup.workspace.join(&folder).join("summary.md");
    let mut next = report::open_results(&results)?;
    let spec_digest = digest(setup.spec_bytes);

    status.update(|status| "baseline".clone_into(&mut status.phase))?;
    let baseline = run_baseline(setup, next, &results, log)?;
    let baseline_metric = baseline.metric.context("the baseline has a metric")?;
    status.update(|status| {
        status.baseline = Some(baseline_metric);
        status.best = Some(baseline_metric);
        status.experiment = next;
    })?;
    let mut rows = vec![baseline];
    let mut best = baseline_metric;
    let mut progress = Progress::default();
    let stop = loop {
        next += 1;
        if let Some(reason) = stop_reason(
            setup.spec,
            &progress,
            started.elapsed(),
            (setup.stop_requested)(),
        ) {
            break reason;
        }
        note_spec_edits(setup, &spec_digest, status)?;
        status.update(|status| {
            status.experiment = next;
            "agent turn".clone_into(&mut status.phase);
        })?;
        let step = run_experiment(setup, turns, (next, best, rows.as_slice()), status, log);
        let (row, failed_turn) = match step {
            Ok(step) => step,
            Err(error) => {
                let _ = git::restore(setup.workspace, &editable_changes(setup)?);
                break format!("error: {error:#}");
            }
        };
        progress.experiments += 1;
        progress.turn_failures = if failed_turn {
            progress.turn_failures + 1
        } else {
            0
        };
        if row.outcome == Outcome::Kept {
            best = row.metric.unwrap_or(best);
            progress.since_improvement = 0;
        } else {
            progress.since_improvement += 1;
        }
        report::append_row(&results, &row)?;
        writeln!(log, "{}", progress_line(&row, setup.spec))?;
        status.update(|status| {
            status.experiments_run = progress.experiments;
            status.best = Some(best);
            if row.outcome == Outcome::Kept {
                status.kept += 1;
            } else {
                status.discarded += 1;
            }
        })?;
        rows.push(row);
        if setup.cancellation.is_cancelled() {
            break "interrupted".to_owned();
        }
    };
    let text = report::summary(setup.spec, &rows, &stop, &status.status.notes);
    std::fs::write(&summary, text)
        .with_context(|| format!("cannot write `{}`", summary.display()))?;
    Ok(LoopOutcome {
        stop_reason: stop,
        results,
        summary,
        baseline: baseline_metric,
        best,
    })
}

/// Checks the working tree, switches to the research branch, and commits
/// uncommitted edits to editable files so a discard never loses them.
fn prepare_tree(setup: &LoopSetup<'_>, folder: &str, log: &mut dyn Write) -> Result<()> {
    if setup.scope.allows(setup.spec_path) {
        bail!(
            "the spec `{}` matches the editable files; the agent must not be able to change its own rules",
            setup.spec_path.display()
        );
    }
    if setup.scope.allows(&Path::new(folder).join("results.tsv")) {
        bail!("the editable files include the loop's own records in `{folder}`");
    }
    let spec_path = slash_path(setup.spec_path);
    let blocking = git::changed_paths(setup.workspace)?
        .into_iter()
        .filter(|path| {
            !setup.scope.allows(Path::new(path))
                && *path != spec_path
                && !path.starts_with(".crumb/")
                && !path.starts_with(&format!("{folder}/"))
        })
        .collect::<Vec<_>>();
    if !blocking.is_empty() {
        bail!(
            "the working tree has uncommitted changes outside the editable files; commit or stash them first: {}",
            blocking
                .iter()
                .take(5)
                .cloned()
                .collect::<Vec<_>>()
                .join(", ")
        );
    }
    git::switch_branch(setup.workspace, &setup.spec.branch)?;
    git::exclude(setup.workspace, &format!("/{folder}/"))?;
    let pending = editable_changes(setup)?;
    if !pending.is_empty() {
        let commit = git::commit(
            setup.workspace,
            &pending,
            "research: start from uncommitted changes to the editable files",
        )?;
        writeln!(
            log,
            "◇ committed your uncommitted editable changes as {commit}"
        )?;
    }
    writeln!(log, "◆ research branch {}", setup.spec.branch)?;
    Ok(())
}

fn run_baseline(
    setup: &LoopSetup<'_>,
    number: u32,
    results: &Path,
    log: &mut dyn Write,
) -> Result<ResultRow> {
    writeln!(log, "◇ baseline: {}", setup.spec.run)?;
    let measured = measure(setup)?;
    let Some(metric) = measured.metric else {
        bail!(
            "the baseline run gave no {} ({}); fix the run command or the metric regex first",
            setup.spec.metric_name,
            measured.problem.unwrap_or_default()
        );
    };
    let row = ResultRow {
        experiment: number,
        time: local_time(),
        metric: Some(metric),
        outcome: Outcome::Baseline,
        description: "baseline".to_owned(),
        commit: Some(git::head(setup.workspace)?),
    };
    report::append_row(results, &row)?;
    writeln!(log, "{}", progress_line(&row, setup.spec))?;
    Ok(row)
}

/// One experiment. Returns its row and whether the agent turn failed.
/// An `Err` is a problem the loop cannot continue past, such as a commit
/// that git refused.
fn run_experiment(
    setup: &LoopSetup<'_>,
    turns: &mut dyn TurnRunner,
    (number, best, history): (u32, f64, &[ResultRow]),
    status: &mut StatusFile,
    log: &mut dyn Write,
) -> Result<(ResultRow, bool)> {
    let request = turn_request(setup, number, best, history);
    writeln!(log, "◇ experiment {number}: agent turn")?;
    let answer = turns.run_turn(&request, setup.cancellation);
    let changed = editable_changes(setup)?;
    let answer = match answer {
        Ok(answer) => answer,
        Err(error) => {
            git::restore(setup.workspace, &changed)?;
            let cancelled = setup.cancellation.is_cancelled();
            let note = if cancelled {
                "interrupted during the agent turn".to_owned()
            } else {
                format!("error: the agent turn failed: {error:#}")
            };
            return Ok((discarded(number, note, None), !cancelled));
        }
    };
    let description = change_description(&answer);
    if changed.is_empty() {
        let note = format!("{description} [error: no change to the editable files]");
        return Ok((discarded(number, note, None), false));
    }
    status.update(|status| "experiment".clone_into(&mut status.phase))?;
    writeln!(log, "◇ experiment {number}: {}", setup.spec.run)?;
    let measured = match measure(setup) {
        Ok(measured) => measured,
        Err(error) => {
            git::restore(setup.workspace, &editable_changes(setup)?)?;
            let note = if setup.cancellation.is_cancelled() {
                format!("{description} [interrupted during the experiment]")
            } else {
                format!("{description} [error: {error:#}]")
            };
            return Ok((discarded(number, note, None), false));
        }
    };
    // The command may itself touch editable files; keep what it measured.
    let changed = editable_changes(setup)?;
    let improved = measured
        .metric
        .filter(|metric| setup.spec.goal.improves(*metric, best));
    if let Some(metric) = improved
        && !changed.is_empty()
    {
        let message = format!(
            "research: {} {metric} (was {best}), experiment {number}: {description}",
            setup.spec.metric_name
        );
        let commit = git::commit(setup.workspace, &changed, &message)?;
        let row = ResultRow {
            commit: Some(commit),
            outcome: Outcome::Kept,
            ..discarded(number, description, Some(metric))
        };
        return Ok((row, false));
    }
    git::restore(setup.workspace, &changed)?;
    let note = match measured.problem {
        Some(problem) => format!("{description} [error: {problem}]"),
        None => description,
    };
    Ok((discarded(number, note, measured.metric), false))
}

fn discarded(experiment: u32, description: String, metric: Option<f64>) -> ResultRow {
    ResultRow {
        experiment,
        time: local_time(),
        metric,
        outcome: Outcome::Discarded,
        description,
        commit: None,
    }
}

/// What one run of the experiment command measured.
struct Measured {
    metric: Option<f64>,
    /// Why there is no metric: the exit status, a timeout, or a missing match.
    problem: Option<String>,
}

fn measure(setup: &LoopSetup<'_>) -> Result<Measured> {
    let run = crumb_tools::run_experiment_command(
        setup.shell,
        setup.workspace,
        &setup.spec.run,
        setup.cancellation,
    )?;
    if run.timed_out {
        return Ok(Measured {
            metric: None,
            problem: Some(format!(
                "timed out after {}",
                super::status::elapsed_text(setup.spec.timeout)
            )),
        });
    }
    if !run.success {
        let tail = run
            .stderr
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or_default();
        return Ok(Measured {
            metric: None,
            problem: Some(report::one_line(&format!(
                "exit {}: {tail}",
                run.exit_status
            ))),
        });
    }
    let metric = setup
        .spec
        .extract_metric(&format!("{}\n{}", run.stdout, run.stderr));
    Ok(Measured {
        metric,
        problem: metric
            .is_none()
            .then(|| format!("{} not found in the output", setup.spec.metric_name)),
    })
}

/// Editable files that differ from `HEAD`, including new ones.
fn editable_changes(setup: &LoopSetup<'_>) -> Result<Vec<String>> {
    Ok(git::changed_paths(setup.workspace)?
        .into_iter()
        .filter(|path| setup.scope.allows(Path::new(path)))
        .collect())
}

/// Notes once that the spec file changed on disk. The loop keeps the rules
/// it started with.
fn note_spec_edits(setup: &LoopSetup<'_>, start: &str, status: &mut StatusFile) -> Result<()> {
    let current = std::fs::read(setup.workspace.join(setup.spec_path)).unwrap_or_default();
    if digest(&current) != start {
        status.update(|status| {
            status.note(format!(
                "{} changed during the run; the loop kept the rules it started with. Restart the loop to use the new spec.",
                setup.spec_path.display()
            ));
        })?;
    }
    Ok(())
}

/// The request for one agent turn: the skill, the human's instructions, the
/// fixed rules, and a compact history.
fn turn_request(setup: &LoopSetup<'_>, number: u32, best: f64, history: &[ResultRow]) -> String {
    use std::fmt::Write as _;
    let spec = setup.spec;
    let mut request = format!(
        "You are inside an unattended Crumb research loop. This is experiment {number}.\n\n{}\n\n## Instructions from the user\n\n{}\n\n## Rules of this loop (set by the user; you cannot change them)\n\n",
        setup.skill.trim(),
        if spec.instructions.is_empty() {
            "Improve the metric."
        } else {
            spec.instructions.as_str()
        }
    );
    let _ = writeln!(
        request,
        "- You may change only these files: {}. Writes anywhere else are refused.",
        spec.editable.join(", ")
    );
    let _ = writeln!(
        request,
        "- After your turn the loop runs `{}` (timeout {}, network {}) and reads `{}`, {}.",
        spec.run,
        super::status::elapsed_text(spec.timeout),
        if spec.network { "on" } else { "off" },
        spec.metric_name,
        spec.goal.describe()
    );
    let _ = writeln!(
        request,
        "- Do not run the experiment yourself; every other shell command is denied."
    );
    let _ = writeln!(request, "- Current best {}: {best}.", spec.metric_name);
    let _ = writeln!(
        request,
        "- Make ONE small change, then stop. End your answer with one line:\n  DESCRIPTION: <what you changed, under 80 characters>\n\n## Recent results (oldest first)\n\n| # | {} | status | change |\n|---|---|---|---|",
        spec.metric_name
    );
    let start = history.len().saturating_sub(HISTORY_ROWS);
    for row in &history[start..] {
        let _ = writeln!(
            request,
            "| {} | {} | {} | {} |",
            row.experiment,
            row.metric
                .map_or_else(|| "-".to_owned(), |number| number.to_string()),
            row.outcome.label(),
            report::one_line(&row.description)
        );
    }
    request
}

/// The `DESCRIPTION:` line of an answer, or its first line.
pub(crate) fn change_description(answer: &str) -> String {
    let visible = crumb_ui::visible_agent_text(answer);
    let marked = visible.lines().rev().find_map(|line| {
        let line = line.trim().trim_start_matches(['*', '_', '`']);
        line.get(..12)
            .filter(|prefix| prefix.eq_ignore_ascii_case("description:"))
            .map(|_| {
                line[12..]
                    .trim()
                    .trim_end_matches(['*', '_', '`'])
                    .to_owned()
            })
    });
    let text = marked
        .filter(|text| !text.is_empty())
        .or_else(|| {
            visible
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| "no description".to_owned());
    report::one_line(&text)
}

fn progress_line(row: &ResultRow, spec: &ResearchSpec) -> String {
    let metric = row
        .metric
        .map_or_else(|| "-".to_owned(), |number| number.to_string());
    let label = match row.outcome {
        Outcome::Baseline => "baseline ",
        Outcome::Kept => "kept     ",
        Outcome::Discarded => "discarded",
    };
    format!(
        "  #{:<3} {label} {} {metric} · {}",
        row.experiment, spec.metric_name, row.description
    )
}

fn slash_path(path: &Path) -> String {
    path.components()
        .map(|part| part.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn local_time() -> String {
    chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string()
}
