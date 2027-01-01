//! `crumb research run|status|stop|log` and `/research`.

use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use crumb_agent::{
    AgentConfig, CancellationToken, HarnessConfig, JobSchedule, JobState, JobStore, NewJob,
};
use crumb_tools::NetworkEnforcement;

use super::policy::ResearchPolicy;
use super::run_loop::{LoopSetup, TurnRunner, results_folder, run_loop};
use super::spec::ResearchSpec;
use super::status::{self, LoopLock, ResearchStatus, StatusFile};

pub(crate) const USAGE: &str =
    "usage: crumb research run [--spec <file>] [--background] | status | stop | log";
const DEFAULT_SPEC: &str = "research.md";

/// A parsed `crumb research` command line.
#[derive(Debug, Eq, PartialEq)]
pub(crate) enum ResearchCommand {
    Run {
        spec: PathBuf,
        background: bool,
        /// Set only for the background worker that `--background` starts.
        job: Option<String>,
    },
    Status,
    Stop,
    Log,
}

/// Parses `crumb research …`; `None` when the command is something else.
///
/// # Errors
///
/// Returns the usage text for a malformed `research` command.
pub(crate) fn parse(arguments: &[OsString]) -> Result<Option<ResearchCommand>> {
    let Some((first, rest)) = arguments.split_first() else {
        return Ok(None);
    };
    if first != "research" {
        return Ok(None);
    }
    let words = rest
        .iter()
        .map(|word| word.to_str().context("research arguments must be UTF-8"))
        .collect::<Result<Vec<_>>>()?;
    parse_words(&words).map(Some)
}

fn parse_words(words: &[&str]) -> Result<ResearchCommand> {
    match words {
        ["status"] => return Ok(ResearchCommand::Status),
        ["stop"] => return Ok(ResearchCommand::Stop),
        ["log"] => return Ok(ResearchCommand::Log),
        ["run", ..] => {}
        _ => bail!(USAGE),
    }
    let mut spec = PathBuf::from(DEFAULT_SPEC);
    let mut background = false;
    let mut job = None;
    let mut rest = words[1..].iter();
    while let Some(word) = rest.next() {
        match *word {
            "--background" => background = true,
            "--spec" => spec = PathBuf::from(rest.next().context(USAGE)?),
            "--job" => job = Some((*rest.next().context(USAGE)?).to_owned()),
            other => match other.strip_prefix("--spec=") {
                Some(path) if !path.is_empty() => spec = PathBuf::from(path),
                _ => bail!(USAGE),
            },
        }
    }
    if background && job.is_some() {
        bail!(USAGE);
    }
    Ok(ResearchCommand::Run {
        spec,
        background,
        job,
    })
}

/// Runs one `crumb research` command.
///
/// # Errors
///
/// Returns an error when the loop cannot start or its state is unreadable.
pub(crate) fn run(command: &ResearchCommand, cwd: &Path, writer: &mut dyn Write) -> Result<()> {
    if let ResearchCommand::Run { .. } = command {
        // The spec and the project config both name commands to run.
        crate::workspace_trust::require(&super::git::toplevel(cwd)?)?;
    }
    match command {
        ResearchCommand::Run {
            spec,
            background: true,
            ..
        } => launch_background(cwd, spec, writer),
        ResearchCommand::Run { spec, job, .. } => run_foreground(cwd, spec, job.as_deref(), writer),
        ResearchCommand::Status => show_status(cwd, writer),
        ResearchCommand::Stop => stop(cwd, writer),
        ResearchCommand::Log => show_log(cwd, writer),
    }
}

/// `/research [run [spec] | status | stop | log]` in the interactive shell.
/// A loop started here always runs in the background, so the shell stays
/// usable.
///
/// # Errors
///
/// Returns the same errors as [`run`].
pub(crate) fn handle_slash(command: &str, cwd: &Path, writer: &mut dyn Write) -> Result<()> {
    let words = command.split_whitespace().skip(1).collect::<Vec<_>>();
    match words.as_slice() {
        [] => {
            let workspace = super::git::toplevel(cwd).unwrap_or_else(|_| cwd.to_path_buf());
            match status::running_line(&workspace) {
                Some(line) => writeln!(writer, "◆ {line}")?,
                None => writeln!(writer, "◇ No research loop is running here.")?,
            }
            writeln!(writer, "  /research run [spec] · status · stop · log")?;
            Ok(())
        }
        ["run"] => launch_background(cwd, Path::new(DEFAULT_SPEC), writer),
        ["run", spec] => launch_background(cwd, Path::new(spec), writer),
        _ => match parse_words(&words) {
            Ok(ResearchCommand::Run { .. }) | Err(_) => {
                bail!("usage: /research [run [spec] | status | stop | log]")
            }
            Ok(command) => run(&command, cwd, writer),
        },
    }
}

/// The checks shared by foreground and background starts.
struct Prepared {
    workspace: PathBuf,
    spec_path: PathBuf,
    spec: ResearchSpec,
    spec_bytes: Vec<u8>,
    config: AgentConfig,
    confinement: Confinement,
}

fn prepare(cwd: &Path, spec: &Path) -> Result<Prepared> {
    let workspace = super::git::toplevel(cwd)?;
    let here = std::fs::canonicalize(cwd).context("cannot resolve the current folder")?;
    if here != workspace {
        bail!(
            "run the research loop from the repository root, {}",
            workspace.display()
        );
    }
    let absolute = std::fs::canonicalize(workspace.join(spec))
        .with_context(|| format!("cannot find the spec `{}`", spec.display()))?;
    let spec_path = absolute
        .strip_prefix(&workspace)
        .context("the spec must be inside the repository")?
        .to_path_buf();
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    let (spec, spec_bytes) = ResearchSpec::load(&absolute, &today)?;
    let config = crate::effective_agent_config(&workspace)?;
    if !matches!(config.harness, Some(HarnessConfig::Native)) {
        bail!(
            "research loops need Crumb's native harness, which asks Crumb before every tool call; run `/config harness native` first"
        );
    }
    if crate::selected_text_route(&config).is_some_and(|route| route.provider == "pollinations")
        && let Some(message) =
            crate::pollinations_access_message(&crate::ensure_pollinations(&config))
    {
        bail!("{message}");
    }
    let launcher = ResearchPolicy::new(&spec)?
        .experiment_shell(&config)
        .sandbox
        .is_some();
    let confinement = Confinement::probe(launcher, spec.network);
    check_network_requirement(spec.require_network_off, confinement.network)?;
    Ok(Prepared {
        workspace,
        spec_path,
        spec,
        spec_bytes,
        config,
        confinement,
    })
}

fn run_foreground(
    cwd: &Path,
    spec: &Path,
    job: Option<&str>,
    writer: &mut dyn Write,
) -> Result<()> {
    let Some(job) = job else {
        return run_prepared(cwd, spec, None, None, writer);
    };
    // The start took the lock for this job before spawning the worker.
    // Adopting it first means every way out below releases it.
    let workspace = super::git::toplevel(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let result = LoopLock::adopt(&workspace, job).and_then(|lock| {
        wait_for_claim(cwd, job)?;
        run_prepared(cwd, spec, Some(job), Some(lock), writer)
    });
    let error = result.as_ref().err().map(|error| format!("{error:#}"));
    // The job ledger only records how the run ended.
    let _ = JobStore::new(cwd.to_path_buf()).finish(job, error.as_deref());
    result
}

/// The status a loop starts with, in `phase`.
fn initial_status(prepared: &Prepared, job: Option<&str>, phase: &str) -> ResearchStatus {
    let folder = results_folder(&prepared.spec.branch);
    ResearchStatus {
        branch: prepared.spec.branch.clone(),
        spec: prepared.spec_path.display().to_string(),
        metric_name: prepared.spec.metric_name.clone(),
        results: format!("{folder}/results.tsv"),
        summary: format!("{folder}/summary.md"),
        process_id: std::process::id(),
        job_id: job.map(str::to_owned),
        started_at_unix: status::unix_now(),
        phase: phase.to_owned(),
        ..ResearchStatus::default()
    }
}

fn run_prepared(
    cwd: &Path,
    spec: &Path,
    job: Option<&str>,
    lock: Option<LoopLock>,
    writer: &mut dyn Write,
) -> Result<()> {
    let prepared = prepare(cwd, spec)?;
    let workspace = prepared.workspace.as_path();
    let policy = Arc::new(ResearchPolicy::new(&prepared.spec)?);
    let shell = policy.experiment_shell(&prepared.config);
    let _lock = match lock {
        Some(lock) => lock,
        None => LoopLock::acquire(workspace)?,
    };
    if job.is_none() {
        status::clear_stop(workspace);
    }
    let mut status_file = StatusFile::new(workspace, initial_status(&prepared, job, "starting"));
    let confinement = prepared.confinement;
    status_file.update(|status| {
        status.network = network_text(confinement.network, std::env::consts::OS);
        for note in confinement.notes(std::env::consts::OS) {
            status.note(note);
        }
    })?;
    writeln!(
        writer,
        "◆ network {}",
        network_text(confinement.network, std::env::consts::OS)
    )?;
    let cancellation = CancellationToken::default();
    let mut turns = AgentTurns {
        workspace: workspace.to_path_buf(),
        config: ResearchPolicy::turn_config(&prepared.config),
        policy: Arc::clone(&policy),
        interrupts: Some(crate::agent_runtime::interrupt_scope(&cancellation)?),
        cancellation: cancellation.clone(),
    };
    let stop_requested = || status::stop_requested(workspace) || job_cancelled(workspace, job);
    let setup = LoopSetup {
        workspace,
        spec: &prepared.spec,
        spec_path: &prepared.spec_path,
        spec_bytes: &prepared.spec_bytes,
        scope: policy.scope(),
        shell: &shell,
        skill: crate::bundled_skills::get("research-loop").map_or("", |skill| skill.instructions),
        stop_requested: &stop_requested,
        cancellation: &cancellation,
    };
    let result = run_loop(&setup, &mut turns, &mut status_file, writer);
    status_file.update(|status| {
        status.finished = true;
        "finished".clone_into(&mut status.phase);
        status.stop_reason = Some(match &result {
            Ok(outcome) => outcome.stop_reason.clone(),
            Err(error) => format!("error: {error:#}"),
        });
    })?;
    status::clear_stop(workspace);
    let outcome = result?;
    writeln!(
        writer,
        "◆ research loop finished: {}\n  {} baseline {} · best {}\n  results {}\n  summary {}",
        outcome.stop_reason,
        prepared.spec.metric_name,
        outcome.baseline,
        outcome.best,
        outcome.results.display(),
        outcome.summary.display()
    )?;
    Ok(())
}

/// How the experiment command is confined on this machine, found when the
/// loop starts.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Confinement {
    /// Whether the OS sandbox confines the command's file access.
    files: bool,
    /// Whether the spec's network rule is enforced.
    network: NetworkEnforcement,
}

impl Confinement {
    /// Probes this machine. `launcher` is whether the experiment command is
    /// started through Crumb's sandbox launcher at all.
    fn probe(launcher: bool, network: bool) -> Self {
        Self::from_probes(
            launcher,
            network,
            crumb_tools::sandbox_available,
            crumb_tools::network_block_support,
        )
    }

    /// [`Self::probe`] with the probes passed in, so tests do not depend
    /// on the kernel they run on.
    fn from_probes(
        launcher: bool,
        network: bool,
        sandbox: impl FnOnce() -> bool,
        network_block: impl FnOnce() -> NetworkEnforcement,
    ) -> Self {
        let files = launcher && sandbox();
        let network = if network {
            NetworkEnforcement::NotRequested
        } else if files {
            match network_block() {
                // The probe never asks for the network, so this cannot
                // happen; never let it read as enforced.
                NetworkEnforcement::NotRequested => NetworkEnforcement::NotSupported,
                found => found,
            }
        } else {
            // Without the sandbox nothing blocks the network.
            NetworkEnforcement::NotSupported
        };
        Self { files, network }
    }

    /// What the user should know about how the experiment command is
    /// confined; kept in the status notes and in `summary.md`.
    fn notes(self, os: &str) -> Vec<String> {
        let mut notes = Vec::new();
        if !self.files {
            notes.push(
                "The OS sandbox is not available here, so the experiment command runs unconfined."
                    .to_owned(),
            );
        }
        match self.network {
            NetworkEnforcement::Enforced => {
                notes.push(format!("Network {}.", network_text(self.network, os)));
            }
            NetworkEnforcement::NotSupported => notes.push(format!(
                "Warning: the spec turns the network off, but that is NOT enforced on this machine ({}), so the experiment command could use the network. Set `require_network_off: true` in the spec to refuse to start instead.",
                not_enforced_reason(os)
            )),
            NetworkEnforcement::NotRequested => {}
        }
        notes
    }
}

/// The network rule as `crumb research status` shows it.
fn network_text(network: NetworkEnforcement, os: &str) -> String {
    match network {
        NetworkEnforcement::Enforced if os == "macos" => {
            "off, enforced: Seatbelt (sandbox-exec) denies all network use".to_owned()
        }
        NetworkEnforcement::Enforced => {
            "off, enforced: Landlock blocks outgoing TCP connections (UDP is not blocked)"
                .to_owned()
        }
        NetworkEnforcement::NotSupported => format!(
            "off requested but NOT enforced: {}; the experiment command can still use the network",
            not_enforced_reason(os)
        ),
        NetworkEnforcement::NotRequested => "on (the spec sets `network: true`)".to_owned(),
    }
}

/// Why this machine cannot block the network for agent commands.
fn not_enforced_reason(os: &str) -> &'static str {
    match os {
        "linux" => {
            "blocking it needs the agent sandbox with Landlock ABI 4 (Linux 6.7 or later), which this kernel does not offer"
        }
        "macos" => "sandbox-exec is unavailable, so agent commands run unconfined",
        _ => "this platform has no agent command sandbox",
    }
}

/// Refuses to start when the spec requires the network off and this
/// machine cannot block it.
fn check_network_requirement(required: bool, network: NetworkEnforcement) -> Result<()> {
    if required && network != NetworkEnforcement::Enforced {
        bail!(
            "the spec sets `require_network_off: true`, but network-off cannot be enforced on this machine: {}. Run the loop on a machine that can block the network, or remove `require_network_off` to run with a warning",
            not_enforced_reason(std::env::consts::OS)
        );
    }
    Ok(())
}

/// Agent turns for the loop: a fresh runtime per experiment, with the
/// loop's policy, so each turn starts from the compact history only.
struct AgentTurns {
    workspace: PathBuf,
    config: AgentConfig,
    policy: Arc<ResearchPolicy>,
    cancellation: CancellationToken,
    interrupts: Option<crate::agent_runtime::InterruptScope>,
}

impl TurnRunner for AgentTurns {
    fn run_turn(&mut self, request: &str, cancellation: &CancellationToken) -> Result<String> {
        let mut runtime = crate::AgentRuntime::new()?;
        runtime.set_research_policy(Some(Arc::clone(&self.policy)));
        let result = runtime.run_local_job(request, &self.config, &self.workspace, cancellation);
        // The turn clears the Ctrl+C route when it ends; route it back to
        // the loop so an experiment can be interrupted too.
        drop(self.interrupts.take());
        self.interrupts = Some(crate::agent_runtime::interrupt_scope(&self.cancellation)?);
        Ok(result?.final_response)
    }
}

fn job_cancelled(workspace: &Path, job: Option<&str>) -> bool {
    job.is_some_and(|job| {
        JobStore::new(workspace.to_path_buf())
            .inspect(job)
            .is_ok_and(|summary| matches!(summary.state, JobState::CancellationRequested { .. }))
    })
}

/// The background worker waits until its parent has marked the job running.
fn wait_for_claim(cwd: &Path, job: &str) -> Result<()> {
    let store = JobStore::new(cwd.to_path_buf());
    for _ in 0..100 {
        match store.inspect(job)?.state {
            JobState::Running { .. } | JobState::CancellationRequested { .. } => return Ok(()),
            JobState::Queued => std::thread::sleep(Duration::from_millis(50)),
            _ => bail!("research job {job} has already finished"),
        }
    }
    bail!("research job {job} was never started")
}

fn launch_background(cwd: &Path, spec: &Path, writer: &mut dyn Write) -> Result<()> {
    let prepared = prepare(cwd, spec)?;
    let workspace = prepared.workspace.clone();
    // Taken atomically before the job exists, so of two starts only one
    // goes ahead. The worker adopts it.
    let lock = LoopLock::acquire(&workspace)?;
    status::clear_stop(&workspace);
    let store = JobStore::new(workspace.clone());
    let spec_text = prepared.spec_path.display().to_string();
    let job = store.create(NewJob {
        request: format!("Research loop from {spec_text}; follow it with `crumb research status`."),
        config: crate::read_agent_config(&workspace)?,
        schedule: JobSchedule::Immediate,
        scheduler_opt_in: false,
    })?;
    let job_id = job.id.as_str().to_owned();
    lock.assign_job(&job_id)?;
    let log_path = status::state_dir(&workspace).join("loop.log");
    let log = std::fs::File::create(&log_path)
        .with_context(|| format!("cannot create `{}`", log_path.display()))?;
    let executable = std::env::current_exe().context("cannot find the crumb executable")?;
    let mut command = Command::new(executable);
    command
        .args(["research", "run", "--spec", &spec_text, "--job", &job_id])
        .current_dir(&workspace)
        // Both callers, /research and a checked `research run`, already trust it.
        .env(crate::workspace_trust::TRUSTED_ENV, &workspace)
        .stdin(Stdio::null())
        .stdout(log.try_clone().context("cannot share the loop log")?)
        .stderr(log);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Its own process group: closing the terminal or Ctrl+C there does
        // not stop an overnight loop.
        command.process_group(0);
    }
    // Written before the worker starts, so `status` right after this
    // command shows this loop rather than the last one.
    let mut status_file = StatusFile::new(
        &workspace,
        initial_status(&prepared, Some(&job_id), "queued"),
    );
    status_file.update(|_| ())?;
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let _ = store.request_cancel(&job_id);
            let _ = status_file.update(|status| {
                status.finished = true;
                "finished".clone_into(&mut status.phase);
                status.stop_reason = Some(format!("error: the worker did not start: {error}"));
            });
            return Err(error).context("cannot start the research loop worker");
        }
    };
    lock.hand_off();
    store.claim_due(&job_id, child.id())?;
    drop(std::thread::spawn(move || {
        let _ = child.wait();
    }));
    writeln!(
        writer,
        "◆ Research loop started in the background as job {job_id}\n  branch {} · log {}\n  network {}\n  crumb research status · crumb research stop · /jobs",
        prepared.spec.branch,
        log_path.display(),
        network_text(prepared.confinement.network, std::env::consts::OS)
    )?;
    Ok(())
}

fn last_status(cwd: &Path) -> Result<(PathBuf, ResearchStatus)> {
    let workspace = super::git::toplevel(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let status = status::read_status(&workspace)
        .context("no research loop has run in this folder; start one with `crumb research run`")?;
    Ok((workspace, status))
}

fn show_status(cwd: &Path, writer: &mut dyn Write) -> Result<()> {
    let (_, status) = last_status(cwd)?;
    let show =
        |value: Option<f64>| value.map_or_else(|| "-".to_owned(), |number| number.to_string());
    writeln!(writer, "◆ {}", status.line())?;
    writeln!(writer, "  spec      {}", status.spec)?;
    writeln!(
        writer,
        "  {:<9} baseline {} · best {}",
        status.metric_name,
        show(status.baseline),
        show(status.best)
    )?;
    writeln!(
        writer,
        "  runs      {} ({} kept, {} discarded)",
        status.experiments_run, status.kept, status.discarded
    )?;
    if let Some(job) = &status.job_id {
        writeln!(writer, "  job       {job}")?;
    }
    if !status.network.is_empty() {
        writeln!(writer, "  network   {}", status.network)?;
    }
    if let Some(reason) = &status.stop_reason {
        writeln!(writer, "  stopped   {reason}")?;
    }
    writeln!(writer, "  results   {}", status.results)?;
    if status.finished {
        writeln!(writer, "  summary   {}", status.summary)?;
    }
    for note in &status.notes {
        writeln!(writer, "  note      {note}")?;
    }
    Ok(())
}

fn stop(cwd: &Path, writer: &mut dyn Write) -> Result<()> {
    let workspace = super::git::toplevel(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    if !LoopLock::held(&workspace) {
        writeln!(writer, "◇ No research loop is running here.")?;
        return Ok(());
    }
    status::request_stop(&workspace)?;
    writeln!(
        writer,
        "◆ The research loop will stop after its current step and write its summary."
    )?;
    Ok(())
}

fn show_log(cwd: &Path, writer: &mut dyn Write) -> Result<()> {
    let (workspace, status) = last_status(cwd)?;
    let path = workspace.join(&status.results);
    let text = std::fs::read_to_string(&path)
        .with_context(|| format!("cannot read `{}`", path.display()))?;
    write!(writer, "{text}")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;
    use std::path::PathBuf;

    use crumb_tools::NetworkEnforcement;

    use super::{Confinement, ResearchCommand, check_network_requirement, network_text, parse};

    fn parsed(words: &[&str]) -> anyhow::Result<Option<ResearchCommand>> {
        parse(&words.iter().map(OsString::from).collect::<Vec<_>>())
    }

    #[test]
    fn the_command_line_parses() {
        assert_eq!(parsed(&["exec", "x"]).unwrap(), None);
        assert_eq!(
            parsed(&["research", "run"]).unwrap(),
            Some(ResearchCommand::Run {
                spec: PathBuf::from("research.md"),
                background: false,
                job: None
            })
        );
        assert_eq!(
            parsed(&["research", "run", "--spec", "bench.md", "--background"]).unwrap(),
            Some(ResearchCommand::Run {
                spec: PathBuf::from("bench.md"),
                background: true,
                job: None
            })
        );
        assert_eq!(
            parsed(&["research", "run", "--spec=a.md", "--job", "j1"]).unwrap(),
            Some(ResearchCommand::Run {
                spec: PathBuf::from("a.md"),
                background: false,
                job: Some("j1".to_owned())
            })
        );
        assert_eq!(
            parsed(&["research", "status"]).unwrap(),
            Some(ResearchCommand::Status)
        );
        assert_eq!(
            parsed(&["research", "stop"]).unwrap(),
            Some(ResearchCommand::Stop)
        );
        assert_eq!(
            parsed(&["research", "log"]).unwrap(),
            Some(ResearchCommand::Log)
        );
        for bad in [
            &["research"][..],
            &["research", "go"],
            &["research", "run", "--spec"],
            &["research", "run", "--fast"],
            &["research", "run", "--background", "--job", "x"],
        ] {
            assert!(parsed(bad).is_err(), "{bad:?}");
        }
    }

    fn confinement(launcher: bool, network: bool, kernel: NetworkEnforcement) -> Confinement {
        Confinement::from_probes(launcher, network, || true, || kernel)
    }

    #[test]
    fn network_off_is_enforced_only_when_the_sandbox_blocks_it() {
        use NetworkEnforcement::{Enforced, NotRequested, NotSupported};

        assert_eq!(confinement(true, false, Enforced).network, Enforced);
        // An old kernel: file rules only.
        let old = confinement(true, false, NotSupported);
        assert!(old.files);
        assert_eq!(old.network, NotSupported);
        // No launcher, or no working sandbox: nothing is blocked, whatever
        // the network probe says.
        assert_eq!(confinement(false, false, Enforced).network, NotSupported);
        let no_sandbox = Confinement::from_probes(true, false, || false, || Enforced);
        assert!(!no_sandbox.files);
        assert_eq!(no_sandbox.network, NotSupported);
        // A probe that wrongly says "not requested" never reads as enforced.
        assert_eq!(confinement(true, false, NotRequested).network, NotSupported);
        // Network on: nothing to enforce.
        assert_eq!(confinement(true, true, Enforced).network, NotRequested);
        assert_eq!(confinement(false, true, NotSupported).network, NotRequested);
    }

    #[test]
    fn the_status_says_exactly_whether_network_off_is_enforced() {
        use NetworkEnforcement::{Enforced, NotRequested, NotSupported};

        assert_eq!(
            network_text(Enforced, "linux"),
            "off, enforced: Landlock blocks outgoing TCP connections (UDP is not blocked)"
        );
        assert_eq!(
            network_text(Enforced, "macos"),
            "off, enforced: Seatbelt (sandbox-exec) denies all network use"
        );
        let linux = network_text(NotSupported, "linux");
        assert!(
            linux.starts_with("off requested but NOT enforced: "),
            "{linux}"
        );
        assert!(
            linux.contains("Landlock ABI 4 (Linux 6.7 or later)"),
            "{linux}"
        );
        assert!(linux.ends_with("the experiment command can still use the network"));
        assert!(network_text(NotSupported, "macos").contains("sandbox-exec is unavailable"));
        assert!(network_text(NotSupported, "windows").contains("no agent command sandbox"));
        assert_eq!(
            network_text(NotRequested, "linux"),
            "on (the spec sets `network: true`)"
        );
    }

    #[test]
    fn the_notes_warn_when_network_off_is_not_enforced() {
        use NetworkEnforcement::{Enforced, NotRequested, NotSupported};

        let warning = confinement(true, false, NotSupported).notes("linux");
        assert_eq!(warning.len(), 1);
        assert!(warning[0].starts_with("Warning: "), "{warning:?}");
        assert!(warning[0].contains("NOT enforced"), "{warning:?}");
        assert!(
            warning[0].contains("require_network_off: true"),
            "{warning:?}"
        );
        let enforced = confinement(true, false, Enforced).notes("linux");
        assert_eq!(
            enforced,
            [
                "Network off, enforced: Landlock blocks outgoing TCP connections (UDP is not blocked)."
            ]
        );
        let unconfined = confinement(false, false, Enforced).notes("linux");
        assert_eq!(unconfined.len(), 2);
        assert!(unconfined[0].contains("unconfined"));
        assert!(unconfined[1].contains("NOT enforced"));
        assert_eq!(
            confinement(true, true, NotRequested).notes("linux"),
            Vec::<String>::new()
        );
        assert_eq!(confinement(false, true, Enforced).notes("linux").len(), 1);
    }

    #[test]
    fn require_network_off_refuses_to_start_without_enforcement() {
        use NetworkEnforcement::{Enforced, NotSupported};

        let refused =
            check_network_requirement(true, confinement(true, false, NotSupported).network)
                .expect_err("refuses")
                .to_string();
        assert!(refused.contains("require_network_off: true"), "{refused}");
        assert!(refused.contains("cannot be enforced"), "{refused}");
        assert!(
            check_network_requirement(true, confinement(false, false, Enforced).network).is_err()
        );
        check_network_requirement(true, confinement(true, false, Enforced).network)
            .expect("enforced starts");
        // Without the field, an unenforced network only warns.
        check_network_requirement(false, NotSupported).expect("warns only");
    }
}
