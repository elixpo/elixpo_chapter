use std::ffi::OsString;
use std::fmt::Write as _;
use std::fs::File;
use std::io::{self, Read, Write as _};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime};

use anyhow::{Context, Result, bail};
use crumb_agent::{
    CancellationToken, ObservationPolicy, OutputKind, RiskClass, ToolDescriptor, ToolHandler,
    ToolHost, ToolOutput, ToolTransport,
};
use crumb_core::{UndoLedger, redact_sensitive_text};
use crumb_optimize::{OptimizationPipeline, OptimizationResult};
use serde_json::{Value, json};

use crate::background::{ForegroundGuard, MoveReason, duration_label, handoff_target, log_tail};
use crate::bounded_text;
use crate::network_proxy::{CommandNetwork, NetworkProxy, Refusal, proxy_environment};
use crate::observation::{
    Measured, NO_RECOVERY_ENVIRONMENT, RECOVERY_REFUSED, attach_measurements, compress_output,
    recovers_raw_output, registered_summarizer, remove_eval_variables,
};
use crate::sandbox::NetworkAccess;

pub(crate) const RUN_SHELL: &str = "run_shell";
/// The same shell without the OS sandbox; every call needs the user's
/// approval, so the model cannot widen its own access.
pub const RUN_SHELL_OUTSIDE_SANDBOX: &str = "run_shell_outside_sandbox";
const POLL_INTERVAL: Duration = Duration::from_millis(10);

/// Launch and runtime limits for the isolated agent shell.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentShellConfig {
    pub program: PathBuf,
    pub arguments: Vec<OsString>,
    pub path: Option<OsString>,
    /// Optional local command proxy used to rewrite supported commands before
    /// approval and execution (for example, `rtk rewrite`).
    pub command_rewriter: Option<PathBuf>,
    /// Preserve the launching terminal's environment for explicitly selected
    /// full-access sessions. Safer permission modes keep the isolated
    /// PATH-only environment.
    pub inherit_environment: bool,
    /// Crumb executable used to confine commands with the OS sandbox
    /// (`crumb __sandbox-exec`): writes are limited to the workspace,
    /// temporary directories and toolchain caches. `None` runs unconfined.
    pub sandbox: Option<PathBuf>,
    /// Directories the user added with `/add-dir` (canonical). The sandbox
    /// lets commands write there just as in the workspace; nothing else
    /// about the command changes.
    pub additional_directories: Vec<PathBuf>,
    /// What commands may connect to (`permissions.network`), enforced
    /// inside the sandbox (Linux 6.7 or later, and macOS). It has no effect
    /// without `sandbox`.
    pub network: CommandNetwork,
    pub max_output_bytes: usize,
    pub timeout: Duration,
}
/// Snapshot of the most recent failed `run_shell` invocation, for read-only
/// diagnosis by `diagnose_last_failure`.
#[derive(Clone, Debug)]
struct LastFailure {
    command: String,
    exit_status: String,
    stdout_tail: String,
    stderr_tail: String,
    modified_files: Vec<PathBuf>,
    modified_files_truncated: bool,
}
/// Registers an approval-gated shell tool rooted at one canonical workspace.
///
/// The program receives the model-proposed command as its final argument. Its
/// inherited environment is cleared; only the configured `PATH` is restored.
///
/// # Errors
///
/// Returns an error when the workspace, executable, or runtime limits are
/// invalid, or when the tool name is already registered.
pub fn register_shell_tool(
    host: &mut ToolHost,
    workspace: &Path,
    config: AgentShellConfig,
) -> Result<()> {
    register_shell_tool_inner(host, workspace, config, None)
}

/// Registers the isolated shell with an agent-output optimization pipeline.
///
/// Native interactive output never reaches this pipeline.
///
/// # Errors
///
/// Returns the same validation and registration errors as
/// [`register_shell_tool`].
pub fn register_shell_tool_with_optimizer(
    host: &mut ToolHost,
    workspace: &Path,
    config: AgentShellConfig,
    optimizer: Arc<OptimizationPipeline>,
) -> Result<()> {
    register_shell_tool_inner(host, workspace, config, Some(optimizer))
}

fn register_shell_tool_inner(
    host: &mut ToolHost,
    workspace: &Path,
    config: AgentShellConfig,
    optimizer: Option<Arc<OptimizationPipeline>>,
) -> Result<()> {
    if !config.program.is_absolute() {
        bail!("agent shell program must be an absolute path");
    }
    if config.max_output_bytes == 0 {
        bail!("agent shell output limit must be positive");
    }
    if config.timeout.is_zero() {
        bail!("agent shell timeout must be positive");
    }
    let workspace = std::fs::canonicalize(workspace)
        .with_context(|| format!("failed to resolve workspace `{}`", workspace.display()))?;
    if !workspace.is_dir() {
        bail!("agent shell workspace must be a directory");
    }
    // Experiment switches come from Crumb's own environment only.
    let policy = ObservationPolicy::current()?.clone();
    let capacity = std::num::NonZeroUsize::new(UNDO_LEDGER_CAPACITY)
        .expect("UNDO_LEDGER_CAPACITY is a nonzero constant");
    // While the sandbox is on, offer an approval-gated way out of it for
    // commands that genuinely need to write elsewhere.
    if config.sandbox.is_some() {
        host.register(
            outside_sandbox_descriptor(),
            Arc::new(ShellTool {
                workspace: workspace.clone(),
                config: AgentShellConfig {
                    sandbox: None,
                    // Sign-ins need HOME and the session bus; token variables are still removed.
                    inherit_environment: true,
                    ..config.clone()
                },
                optimizer: optimizer.clone(),
                policy: policy.clone(),
                ledger: Mutex::new(UndoLedger::new(capacity)),
                last_failure: Mutex::new(None),
            }),
        )?;
    }
    let shell_tool = Arc::new(ShellTool {
        workspace,
        config,
        optimizer,
        policy,
        ledger: Mutex::new(UndoLedger::new(capacity)),
        last_failure: Mutex::new(None),
    });
    host.register(descriptor(), shell_tool.clone())?;
    host.register(
        diagnose_descriptor(),
        Arc::new(DiagnoseLastFailureTool { shell: shell_tool }),
    )?;
    Ok(())
}
const UNDO_LEDGER_CAPACITY: usize = 50;

struct ShellTool {
    workspace: PathBuf,
    config: AgentShellConfig,
    optimizer: Option<Arc<OptimizationPipeline>>,
    policy: ObservationPolicy,
    ledger: Mutex<UndoLedger>,
    last_failure: Mutex<Option<LastFailure>>,
}

impl ToolHandler for ShellTool {
    fn prepare(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<Value> {
        Ok(rewrite_arguments(
            &self.workspace,
            &self.config,
            arguments,
            cancellation,
            self.policy.rewrites_commands(),
        ))
    }

    fn call(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<ToolOutput> {
        let command_text = arguments
            .get("command")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if !self.policy.recoverable && command_text.as_deref().is_some_and(recovers_raw_output) {
            return Ok(ToolOutput::error(RECOVERY_REFUSED.to_owned()));
        }
        match run_shell(
            &self.workspace,
            &self.config,
            self.optimizer.as_deref(),
            &self.policy,
            arguments,
            cancellation,
        ) {
            Ok(result) => {
                if let Some(command) = &command_text {
                    if result.output.is_error {
                        self.record_failure(command, &result);
                    } else if let Ok(mut ledger) = self.ledger.lock() {
                        ledger.record(command);
                    }
                }
                Ok(result.output)
            }
            Err(error) if cancellation.is_cancelled() => Err(error),
            Err(error) => Ok(ToolOutput::error(error.to_string())),
        }
    }
}

fn rewrite_arguments(
    workspace: &Path,
    config: &AgentShellConfig,
    arguments: &Value,
    cancellation: &CancellationToken,
    rewrite: bool,
) -> Value {
    let Some(command) = arguments.get("command").and_then(Value::as_str) else {
        return arguments.clone();
    };
    let normalized = normalize_shell_command(command);
    let mut prepared = arguments.clone();
    if normalized != command {
        prepared["command"] = Value::String(normalized.clone());
    }
    let Some(rewriter) = config.command_rewriter.as_ref().filter(|_| rewrite) else {
        return prepared;
    };
    if cancellation.is_cancelled() || rtk_disabled(std::env::var_os("RTK_DISABLED").as_deref()) {
        return prepared;
    }
    let mut process = Command::new(rewriter);
    // `--` keeps a command such as `--help` from reading as an option of
    // `rtk rewrite` itself (rtk's documented host contract).
    process
        .args(["rewrite", "--", &normalized])
        .current_dir(workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    apply_agent_environment(&mut process, config);
    let Some((code, stdout)) = run_rewriter(&mut process, REWRITE_TIMEOUT) else {
        return prepared;
    };
    if !rewrite_accepted_exit(code) {
        return prepared;
    }
    let Some(rewritten) = accepted_rewrite(&normalized, &stdout) else {
        return prepared;
    };
    prepared["command"] = Value::String(rewritten);
    prepared
}

/// How long `rtk rewrite` may take before the original command runs; it
/// normally answers in well under 20 ms.
const REWRITE_TIMEOUT: Duration = Duration::from_secs(2);

/// `RTK_DISABLED` set to anything but empty or `0` turns rewriting off, as
/// rtk's own hooks honour it.
fn rtk_disabled(value: Option<&std::ffi::OsStr>) -> bool {
    value.is_some_and(|value| !value.is_empty() && value != "0")
}

/// rtk's rewrite exit codes: 0 and 3 carry a rewrite to run; 1 (no
/// equivalent), 2 (a deny rule from another agent's settings) and anything
/// else mean the original command runs unchanged.
fn rewrite_accepted_exit(code: Option<i32>) -> bool {
    matches!(code, Some(0 | 3))
}

/// Runs the rewriter, giving up after `timeout`; the exit code and stdout,
/// or `None` when it could not start, timed out or could not be read.
fn run_rewriter(process: &mut Command, timeout: Duration) -> Option<(Option<i32>, Vec<u8>)> {
    let mut child = process.spawn().ok()?;
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().ok()? {
            break status;
        }
        if started.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        thread::sleep(POLL_INTERVAL);
    };
    let mut stdout = Vec::new();
    child
        .stdout
        .take()?
        .take(4 * 1024 + 1)
        .read_to_end(&mut stdout)
        .ok()?;
    Some((status.code(), stdout))
}

fn normalize_shell_command(command: &str) -> String {
    let trimmed = command.trim();
    if let Some(expression) = trimmed.strip_prefix("find -") {
        return format!("find . -{expression}");
    }
    command.to_owned()
}

fn accepted_rewrite(original: &str, output: &[u8]) -> Option<String> {
    const MAX_REWRITE_BYTES: usize = 4 * 1024;
    if output.len() > MAX_REWRITE_BYTES {
        return None;
    }
    let rewritten = std::str::from_utf8(output).ok()?.trim();
    if rewritten.is_empty()
        || rewritten == original.trim()
        || rewritten.contains(['\n', '\r', '\0'])
    {
        return None;
    }
    Some(rewritten.to_owned())
}

impl ShellTool {
    fn record_failure(&self, command: &str, result: &ShellRunResult) {
        const MAX_MODIFIED_FILES: usize = 50;
        let (modified_files, modified_files_truncated) =
            match modified_since(&self.workspace, result.started_at) {
                Ok(mut paths) => {
                    let truncated = paths.len() > MAX_MODIFIED_FILES;
                    paths.truncate(MAX_MODIFIED_FILES);
                    (paths, truncated)
                }
                Err(_) => (Vec::new(), false),
            };
        let (stdout_tail, stderr_tail) = if self.policy.recoverable {
            (
                redact_sensitive_text(&result.stdout_text).0,
                redact_sensitive_text(&result.stderr_text).0,
            )
        } else {
            // The raw tails would give back what the condition withheld.
            (result.output.text.clone(), String::new())
        };
        if let Ok(mut last_failure) = self.last_failure.lock() {
            *last_failure = Some(LastFailure {
                command: redact_sensitive_text(command).0.trim_end().to_owned(),
                exit_status: result.exit_status.clone(),
                stdout_tail,
                stderr_tail,
                modified_files,
                modified_files_truncated,
            });
        }
    }
}

struct ShellRunResult {
    output: ToolOutput,
    exit_status: String,
    stdout_text: String,
    stderr_text: String,
    started_at: SystemTime,
}

fn run_shell(
    workspace: &Path,
    config: &AgentShellConfig,
    optimizer: Option<&OptimizationPipeline>,
    policy: &ObservationPolicy,
    arguments: &Value,
    cancellation: &CancellationToken,
) -> Result<ShellRunResult> {
    ensure_active(cancellation)?;
    let command = arguments
        .get("command")
        .and_then(Value::as_str)
        .context("command must be a string")?;
    if command.trim().is_empty() {
        bail!("command cannot be empty");
    }
    let timeout = requested_timeout(arguments, config.timeout)?;
    let auto_background = requested_auto_background(arguments)?;
    let started_at = SystemTime::now();
    let proxy = command_proxy(config)?;
    let refusal_mark = proxy.as_deref().map(NetworkProxy::refusal_mark);
    let mut process = agent_process(config, workspace, command, proxy.as_deref());
    if !policy.recoverable {
        process.envs(NO_RECOVERY_ENVIRONMENT);
    }
    let sandboxed = config.sandbox.is_some();
    let (child, stdout_reader, stderr_reader) =
        spawn_captured(&mut process, config.max_output_bytes)?;
    let started = Instant::now();
    let foreground =
        handoff_target().map(|jobs| jobs.register_foreground(command, started, auto_background));
    let (mut child, outcome, move_note) = match wait_in_foreground(
        child,
        [&stdout_reader, &stderr_reader],
        (started, timeout),
        cancellation,
        foreground,
    )? {
        Waited::Finished {
            child,
            outcome,
            note,
        } => (child, outcome, note),
        Waited::Moved(output) => {
            return Ok(ShellRunResult {
                output,
                exit_status: "background".to_owned(),
                stdout_text: String::new(),
                stderr_text: String::new(),
                started_at,
            });
        }
    };

    let stopped_leftovers =
        wait_for_output(&mut child, [&stdout_reader, &stderr_reader], cancellation);
    let stdout = finish_capture(stdout_reader)?;
    let stderr = finish_capture(stderr_reader)?;
    let stdout_text = String::from_utf8_lossy(&stdout.bytes).into_owned();
    let stderr_text = String::from_utf8_lossy(&stderr.bytes).into_owned();

    let rendered = finish_shell_output(
        &outcome,
        command,
        (&stdout, &stderr),
        optimizer,
        policy,
        config.max_output_bytes,
    )?;
    let mut output = rendered.output;
    if stopped_leftovers {
        output.text.push('\n');
        output.text.push_str(STOPPED_LEFTOVERS_NOTE);
    }
    if let Some(note) = move_note {
        output.text.push('\n');
        output.text.push_str(&note);
    }
    if sandboxed {
        append_sandbox_notes(
            &mut output,
            config,
            &stderr_text,
            proxy.as_deref().zip(refusal_mark),
        );
    }
    if policy.log.is_some() {
        let raw = (rendered.raw_bytes, rendered.note);
        measure_run(&mut output, policy, command, [&stdout, &stderr], raw);
    }

    Ok(ShellRunResult {
        output,
        exit_status: rendered.exit_status,
        stdout_text,
        stderr_text,
        started_at,
    })
}

/// The agent shell command for `command`, with the agent environment, the
/// allowlist proxy and its own process group, and both streams piped.
fn agent_process(
    config: &AgentShellConfig,
    workspace: &Path,
    command: &str,
    proxy: Option<&NetworkProxy>,
) -> Command {
    let mut process = shell_command(config, workspace, command, proxy);
    process
        .current_dir(workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    apply_agent_environment(&mut process, config);
    apply_proxy_environment(&mut process, proxy);
    configure_process_group(&mut process);
    process
}

/// Starts the agent shell with a reader on each output stream: the head of
/// standard output and the tail of standard error are kept.
fn spawn_captured(process: &mut Command, limit: usize) -> Result<(Child, Capture, Capture)> {
    let mut child = process
        .spawn()
        .context("failed to start isolated agent shell")?;
    let stdout = child
        .stdout
        .take()
        .context("agent shell stdout unavailable")?;
    let stderr = child
        .stderr
        .take()
        .context("agent shell stderr unavailable")?;
    Ok((
        child,
        capture(stdout, limit, CapturePosition::Head),
        capture(stderr, limit, CapturePosition::Tail),
    ))
}

/// How one experiment command ended, for a research loop.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExperimentRun {
    /// The last `max_output_bytes` of standard output.
    pub stdout: String,
    /// The last `max_output_bytes` of standard error.
    pub stderr: String,
    /// The exit code, `signal`, or `timed_out`.
    pub exit_status: String,
    pub success: bool,
    pub timed_out: bool,
}

/// Runs one fixed command the way `run_shell` does (same environment rules,
/// sandbox launcher and process-group cleanup) and keeps the end of both
/// streams, where experiment scripts print their final metric.
///
/// # Errors
///
/// Returns an error when the command cannot start or is cancelled.
pub fn run_experiment_command(
    config: &AgentShellConfig,
    workspace: &Path,
    command: &str,
    cancellation: &CancellationToken,
) -> Result<ExperimentRun> {
    ensure_active(cancellation)?;
    let proxy = command_proxy(config)?;
    let mut process = shell_command(config, workspace, command, proxy.as_deref());
    process
        .current_dir(workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    apply_agent_environment(&mut process, config);
    apply_proxy_environment(&mut process, proxy.as_deref());
    configure_process_group(&mut process);
    let mut child = process
        .spawn()
        .context("failed to start the experiment command")?;
    let stdout = child
        .stdout
        .take()
        .context("experiment stdout unavailable")?;
    let stderr = child
        .stderr
        .take()
        .context("experiment stderr unavailable")?;
    let stdout_reader = capture(stdout, config.max_output_bytes, CapturePosition::Tail);
    let stderr_reader = capture(stderr, config.max_output_bytes, CapturePosition::Tail);
    let started = Instant::now();
    let outcome = loop {
        if cancellation.is_cancelled() {
            terminate(&mut child);
            child.wait().context("failed to reap the experiment")?;
            break ProcessOutcome::Cancelled;
        }
        if started.elapsed() >= config.timeout {
            terminate(&mut child);
            child.wait().context("failed to reap the experiment")?;
            break ProcessOutcome::TimedOut;
        }
        if let Some(status) = child
            .try_wait()
            .context("failed to inspect the experiment")?
        {
            break ProcessOutcome::Exited(status);
        }
        thread::sleep(POLL_INTERVAL);
    };
    wait_for_output(&mut child, [&stdout_reader, &stderr_reader], cancellation);
    let stdout = finish_capture(stdout_reader)?;
    let stderr = finish_capture(stderr_reader)?;
    let (exit_status, success, timed_out) = match outcome {
        ProcessOutcome::Cancelled => bail!("experiment cancelled"),
        ProcessOutcome::TimedOut => ("timed_out".to_owned(), false, true),
        ProcessOutcome::Exited(status) => (
            status
                .code()
                .map_or_else(|| "signal".to_owned(), |code| code.to_string()),
            status.success(),
            false,
        ),
    };
    Ok(ExperimentRun {
        stdout: String::from_utf8_lossy(&stdout.bytes).into_owned(),
        stderr: String::from_utf8_lossy(&stderr.bytes).into_owned(),
        exit_status,
        success,
        timed_out,
    })
}

/// Sets the environment of an agent-started process: nothing but `PATH`
/// unless the user chose full access, and never a credential variable.
pub(crate) fn apply_agent_environment(process: &mut Command, config: &AgentShellConfig) {
    if config.inherit_environment {
        remove_credential_variables(process);
        remove_eval_variables(process);
    } else {
        process.env_clear();
    }
    if let Some(path) = &config.path {
        process.env("PATH", path);
    }
}

/// Removes the variables that look like credentials
/// (`*_TOKEN`, `*_API_KEY`, …) from what `process` inherits and from what was
/// set on it, keeping the rest of the environment.
pub fn remove_credential_variables(process: &mut Command) {
    let inherited = std::env::vars_os().map(|(name, _)| name);
    let explicit = process
        .get_envs()
        .filter(|(_, value)| value.is_some())
        .map(|(name, _)| name.to_owned())
        .collect::<Vec<_>>();
    for name in inherited.chain(explicit) {
        if name.to_str().is_none_or(is_credential_variable) {
            process.env_remove(name);
        }
    }
}

/// Whether an environment variable name looks like it carries a credential:
/// `GH_TOKEN`, `GITLAB_TOKEN`, any `*_TOKEN`, `*_API_KEY`, `*_SECRET`,
/// `*PASSWORD` and the cloud access-key variables.
pub(crate) fn is_credential_variable(name: &str) -> bool {
    let name = name.to_ascii_uppercase();
    [
        "TOKEN",
        "_API_KEY",
        "APIKEY",
        "_SECRET",
        "SECRET_KEY",
        "PASSWORD",
        "PASSWD",
        "_ACCESS_KEY",
        "ACCESS_KEY_ID",
        "_CREDENTIALS",
        "_PAT",
    ]
    .iter()
    .any(|suffix| name.ends_with(suffix))
        || name.contains("_SECRET_")
        || matches!(
            name.as_str(),
            "API_KEY" | "NETRC" | "GOOGLE_APPLICATION_CREDENTIALS" | "AWS_SHARED_CREDENTIALS_FILE"
        )
}

/// Added to the sandbox hint when `permissions.network` restricts
/// commands.
const NETWORK_HINT: &str = "Outgoing connections are also limited by the user's permissions.network setting: with mode none nothing is reachable; with mode allowlist only the hosts the user allowed are, through the proxy in HTTPS_PROXY, and tools that ignore proxy variables (git over SSH, raw sockets) are refused. Only the user can change this.";

/// Explains sandbox refusals in a sandboxed command's output: blocked
/// writes or connections, and destinations the allowlist proxy refused
/// since `refusals` (proxy and log mark) was taken.
fn append_sandbox_notes(
    output: &mut ToolOutput,
    config: &AgentShellConfig,
    stderr: &str,
    refusals: Option<(&NetworkProxy, usize)>,
) {
    if output.is_error
        && (crate::sandbox::looks_blocked(stderr) || crate::sandbox::looks_signed_out(stderr))
    {
        output.text.push('\n');
        output.text.push_str(crate::sandbox::SANDBOX_HINT);
        if let Some(hint) = crate::sandbox::dependency_cache_hint(stderr) {
            output.text.push(' ');
            output.text.push_str(&hint);
        }
        if config.network != CommandNetwork::Any {
            output.text.push(' ');
            output.text.push_str(NETWORK_HINT);
        }
    }
    if let Some((proxy, mark)) = refusals {
        let refused = proxy.refusals_since(mark);
        if !refused.is_empty() {
            output.text.push('\n');
            output.text.push_str(&refusal_note(&refused));
        }
    }
}

/// Tells the model (and the user, in the transcript) which destinations the
/// allowlist refused during a command, as `host:port` only.
fn refusal_note(refused: &[Refusal]) -> String {
    let list = refused
        .iter()
        .map(|refusal| {
            if refusal.count > 1 {
                format!("{} ({}×)", refusal.destination, refusal.count)
            } else {
                refusal.destination.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "Note: the network allowlist (permissions.network) refused {list}. Only the user can allow a host, with `/permissions network allow <host>`; do not try to work around the proxy."
    )
}

/// The session's allowlist proxy, when sandboxed commands use one. It is
/// started on first use.
///
/// # Errors
///
/// Returns an error when the proxy cannot be started; the command must
/// not run then, so the allowlist never silently turns into no limit.
pub(crate) fn command_proxy(config: &AgentShellConfig) -> Result<Option<Arc<NetworkProxy>>> {
    match (&config.sandbox, &config.network) {
        (Some(_), CommandNetwork::Allowlist(rules)) => crate::network_proxy::session_proxy(rules)
            .map(Some)
            .context("could not start the network allowlist proxy"),
        _ => Ok(None),
    }
}

/// Points a sandboxed command at the allowlist proxy. Call after
/// [`apply_agent_environment`], which may clear the environment.
pub(crate) fn apply_proxy_environment(process: &mut Command, proxy: Option<&NetworkProxy>) {
    if let Some(proxy) = proxy {
        for (name, value) in proxy_environment(proxy.port()) {
            process.env(name, value);
        }
    }
}

/// Builds the command for `command`, started through the sandbox launcher
/// when one is configured. `proxy` is the allowlist proxy from
/// [`command_proxy`].
pub(crate) fn shell_command(
    config: &AgentShellConfig,
    workspace: &Path,
    command: &str,
    proxy: Option<&NetworkProxy>,
) -> Command {
    let arguments = config
        .arguments
        .iter()
        .cloned()
        .chain(std::iter::once(OsString::from(command)));
    if let Some(launcher) = &config.sandbox {
        let network = match (&config.network, proxy) {
            (_, Some(proxy)) => NetworkAccess::Proxy(proxy.port()),
            (CommandNetwork::Any, None) => NetworkAccess::Any,
            // An allowlist without its proxy reaches nothing.
            (CommandNetwork::None | CommandNetwork::Allowlist(_), None) => NetworkAccess::None,
        };
        crate::sandbox::sandboxed_command_networked(
            launcher,
            workspace,
            &config.additional_directories,
            network,
            &config.program,
            arguments,
        )
    } else {
        let mut process = Command::new(&config.program);
        process.args(arguments);
        process
    }
}

/// Records how much the condition reduced one command's output, for the
/// observation log.
fn measure_run(
    output: &mut ToolOutput,
    policy: &ObservationPolicy,
    command: &str,
    [stdout, stderr]: [&CapturedStream; 2],
    (raw_bytes, note): (usize, Option<&'static str>),
) {
    let measured = Measured {
        command,
        kind: classify_output(command),
        raw_bytes,
        stream_bytes: stdout.bytes.len() + stderr.bytes.len(),
        capture_truncated: stdout.truncated || stderr.truncated,
        note,
    };
    let shown = output.text.len();
    attach_measurements(&mut output.structured, policy, &measured, shown);
}

/// A finished command's result before notes are added.
struct Rendered {
    exit_status: String,
    output: ToolOutput,
    /// Bytes of the rendered output before compression.
    raw_bytes: usize,
    note: Option<&'static str>,
}

fn finish_shell_output(
    outcome: &ProcessOutcome,
    command: &str,
    (stdout, stderr): (&CapturedStream, &CapturedStream),
    optimizer: Option<&OptimizationPipeline>,
    policy: &ObservationPolicy,
    max_output_bytes: usize,
) -> Result<Rendered> {
    let (exit_status, failed) = match outcome {
        ProcessOutcome::Cancelled => bail!("tool call cancelled"),
        ProcessOutcome::TimedOut => ("timed_out".to_owned(), true),
        ProcessOutcome::Exited(status) => (
            status
                .code()
                .map_or_else(|| "signal".to_owned(), |code| code.to_string()),
            !status.success(),
        ),
    };
    let text = render_output(&exit_status, stdout, stderr, failed, max_output_bytes);
    let raw_bytes = text.len();
    let kind = classify_output(command);
    let (output, note) = match policy.compression {
        None => (
            render_tool_output(text, failed, optimizer, kind, max_output_bytes),
            None,
        ),
        Some(condition) => {
            let compressed = compress_output(
                condition,
                kind,
                &text,
                (max_output_bytes, policy.truncate_bytes),
                registered_summarizer(),
            );
            let output = ToolOutput {
                text: compressed.text,
                structured: None,
                is_error: failed,
            };
            (output, compressed.note)
        }
    };
    Ok(Rendered {
        exit_status,
        output,
        raw_bytes,
        note,
    })
}

fn render_tool_output(
    text: String,
    is_error: bool,
    optimizer: Option<&OptimizationPipeline>,
    kind: OutputKind,
    budget: usize,
) -> ToolOutput {
    let Some(optimizer) = optimizer else {
        return if is_error {
            ToolOutput::error(text)
        } else {
            ToolOutput::text(text)
        };
    };
    let result = optimizer.optimize(kind, text.as_bytes(), budget);
    let text = String::from_utf8_lossy(&result.bytes).into_owned();
    ToolOutput {
        text,
        structured: Some(optimization_metadata(&result)),
        is_error,
    }
}

fn optimization_metadata(result: &OptimizationResult) -> Value {
    json!({
        "optimization": {
            "optimizer": result.optimizer.as_deref(),
            "input_bytes": result.input_bytes,
            "output_bytes": result.output_bytes,
            "saved_bytes": result.saved_bytes,
            "redacted_lines": result.redacted_lines
        }
    })
}

fn classify_output(command: &str) -> OutputKind {
    let command = command.trim_start();
    let command = command.strip_prefix("rtk ").unwrap_or(command);
    if command.starts_with("cargo ") {
        OutputKind::Cargo
    } else if command.starts_with("git diff") {
        OutputKind::GitDiff
    } else if ["npm install", "npm i ", "pnpm install", "yarn install"]
        .iter()
        .any(|prefix| command.starts_with(prefix))
    {
        OutputKind::PackageInstall
    } else if command.contains(" test") || command.starts_with("test ") {
        OutputKind::Test
    } else {
        OutputKind::Generic
    }
}

/// How a foreground command's wait ended.
enum Waited {
    Finished {
        child: Child,
        outcome: ProcessOutcome,
        /// Why a requested move to the background did not happen.
        note: Option<String>,
    },
    /// It moved to the background; this is the `run_shell` result.
    Moved(ToolOutput),
}

/// Waits for the command to end, time out or be cancelled, and moves it to
/// the background jobs when the user asks or the automatic threshold
/// passes. A move keeps the process, its process group and its output.
fn wait_in_foreground(
    mut child: Child,
    streams: [&Capture; 2],
    (started, timeout): (Instant, Duration),
    cancellation: &CancellationToken,
    mut foreground: Option<ForegroundGuard>,
) -> Result<Waited> {
    let mut note = None;
    loop {
        let outcome = if cancellation.is_cancelled() {
            terminate(&mut child);
            child
                .wait()
                .context("failed to reap cancelled agent shell")?;
            Some(ProcessOutcome::Cancelled)
        } else if started.elapsed() >= timeout {
            terminate(&mut child);
            child
                .wait()
                .context("failed to reap timed-out agent shell")?;
            Some(ProcessOutcome::TimedOut)
        } else {
            child
                .try_wait()
                .context("failed to inspect agent shell status")?
                .map(ProcessOutcome::Exited)
        };
        if let Some(outcome) = outcome {
            return Ok(Waited::Finished {
                child,
                outcome,
                note,
            });
        }
        if let Some(guard) = foreground.as_mut()
            && let Some(reason) = guard.move_reason()
        {
            match guard.adopt(child, &|log| redirect_output(log, streams)) {
                Ok(record) => {
                    return Ok(Waited::Moved(moved_output(
                        record.id,
                        &record.log,
                        reason,
                        started.elapsed(),
                    )));
                }
                Err((returned, error)) => {
                    child = returned;
                    guard.decline();
                    note = Some(format!(
                        "note: this command could not move to the background ({error:#}), so it kept running here"
                    ));
                }
            }
        }
        thread::sleep(POLL_INTERVAL);
    }
}

/// Seeds a background job's log with what the command printed so far and
/// sends the rest of both streams there.
fn redirect_output(log: &File, streams: [&Capture; 2]) -> Result<()> {
    let mut stdout = lock_sink(&streams[0].sink);
    let mut stderr = lock_sink(&streams[1].sink);
    let mut writer = log;
    for sink in [&*stdout, &*stderr] {
        writer.write_all(&sink.captured)?;
        if sink.truncated {
            writer.write_all(b"\n[output cut here]\n")?;
        }
    }
    writer.flush()?;
    stdout.log = Some(log.try_clone()?);
    stderr.log = Some(log.try_clone()?);
    Ok(())
}

/// The `run_shell` result for a command that moved to background job `id`.
fn moved_output(id: u32, log: &Path, reason: MoveReason, elapsed: Duration) -> ToolOutput {
    let why = match reason {
        MoveReason::User => "at the user's request".to_owned(),
        MoveReason::Auto(after) => format!(
            "because it passed the {}s limit for foreground commands",
            after.as_secs()
        ),
    };
    let mut text = format!(
        "Still running after {}; moved to background {why} as job {id}. Use check_background {id} for output or stop_background {id} to stop it. Do not start it again; keep working and check back.",
        duration_label(elapsed)
    );
    let tail = log_tail(log, 10);
    if !tail.trim().is_empty() {
        let _ = write!(text, "\noutput so far (last lines):\n{tail}");
    }
    ToolOutput::text(text)
}

/// `background_after_seconds`: the model may move its command to the
/// background sooner than the user's threshold, or (with 0) not at all.
fn requested_auto_background(arguments: &Value) -> Result<Option<u64>> {
    arguments
        .get("background_after_seconds")
        .map(|seconds| {
            seconds
                .as_u64()
                .context("background_after_seconds must be a whole number of seconds")
        })
        .transpose()
}

fn requested_timeout(arguments: &Value, ceiling: Duration) -> Result<Duration> {
    let Some(seconds) = arguments.get("timeout_seconds") else {
        return Ok(ceiling);
    };
    let seconds = seconds
        .as_u64()
        .context("timeout_seconds must be a positive integer")?;
    if seconds == 0 {
        bail!("timeout_seconds must be positive");
    }
    Ok(Duration::from_secs(seconds).min(ceiling))
}

enum ProcessOutcome {
    Cancelled,
    TimedOut,
    Exited(ExitStatus),
}

#[derive(Clone, Copy)]
enum CapturePosition {
    Head,
    Tail,
}

struct CapturedStream {
    bytes: Vec<u8>,
    truncated: bool,
}

/// What one output stream's reader collected, and where the rest goes once
/// the command moved to the background.
#[derive(Default)]
struct OutputSink {
    captured: Vec<u8>,
    truncated: bool,
    /// The background job's log, after a move.
    log: Option<File>,
}

impl OutputSink {
    fn push(&mut self, bytes: &[u8], limit: usize, position: CapturePosition) {
        match position {
            CapturePosition::Head => {
                let remaining = limit.saturating_sub(self.captured.len());
                self.captured
                    .extend_from_slice(&bytes[..bytes.len().min(remaining)]);
                self.truncated |= bytes.len() > remaining;
            }
            CapturePosition::Tail => {
                self.captured.extend_from_slice(bytes);
                if self.captured.len() > limit {
                    self.truncated = true;
                    self.captured.drain(..self.captured.len() - limit);
                }
            }
        }
    }
}

/// A stream's reader thread and what it has collected so far.
struct Capture {
    reader: JoinHandle<io::Result<()>>,
    sink: Arc<Mutex<OutputSink>>,
}

fn lock_sink(sink: &Mutex<OutputSink>) -> MutexGuard<'_, OutputSink> {
    sink.lock().unwrap_or_else(PoisonError::into_inner)
}

fn capture(
    mut reader: impl Read + Send + 'static,
    limit: usize,
    position: CapturePosition,
) -> Capture {
    let sink = Arc::new(Mutex::new(OutputSink::default()));
    let shared = Arc::clone(&sink);
    let reader = thread::spawn(move || {
        let mut buffer = [0_u8; 8192];
        loop {
            let read = reader.read(&mut buffer)?;
            if read == 0 {
                return Ok(());
            }
            let mut sink = lock_sink(&shared);
            if let Some(log) = sink.log.as_mut() {
                // The job owns the output now; a full disk must not stop it.
                let _ = log.write_all(&buffer[..read]);
            } else {
                sink.push(&buffer[..read], limit, position);
            }
        }
    });
    Capture { reader, sink }
}

/// After the shell exits, background processes it started (`server &`) can
/// keep its output pipes open, and reading until end of file would then wait
/// for them forever. They get [`OUTPUT_DRAIN_GRACE`] to finish, or none once
/// the turn is cancelled; then the command's process group is stopped, and a
/// reader still blocked after [`ABANDON_GRACE`] (a process that left the
/// group) is abandoned. Returns whether leftover processes were stopped.
fn wait_for_output(
    child: &mut Child,
    readers: [&Capture; 2],
    cancellation: &CancellationToken,
) -> bool {
    let started = Instant::now();
    let mut stopped_at: Option<Instant> = None;
    while !readers.iter().all(|capture| capture.reader.is_finished()) {
        if stopped_at.is_none()
            && (cancellation.is_cancelled() || started.elapsed() >= OUTPUT_DRAIN_GRACE)
        {
            terminate(child);
            stopped_at = Some(Instant::now());
        }
        if stopped_at.is_some_and(|at| at.elapsed() >= ABANDON_GRACE) {
            break;
        }
        thread::sleep(POLL_INTERVAL);
    }
    stopped_at.is_some()
}

const OUTPUT_DRAIN_GRACE: Duration = Duration::from_secs(2);
const ABANDON_GRACE: Duration = Duration::from_millis(500);
const STOPPED_LEFTOVERS_NOTE: &str = "note: background processes started by this command kept its output open and were stopped; use start_background for long-running processes";

/// Joins a reader that finished and takes what it collected; one still
/// blocked is left behind, and what it had collected counts as truncated.
fn finish_capture(capture: Capture) -> Result<CapturedStream> {
    let finished = capture.reader.is_finished();
    if finished {
        capture
            .reader
            .join()
            .map_err(|_| anyhow::anyhow!("agent shell output reader panicked"))?
            .context("failed to read agent shell output")?;
    }
    let mut sink = lock_sink(&capture.sink);
    Ok(CapturedStream {
        bytes: std::mem::take(&mut sink.captured),
        truncated: sink.truncated || !finished,
    })
}

fn render_output(
    status: &str,
    stdout: &CapturedStream,
    stderr: &CapturedStream,
    diagnostics_first: bool,
    limit: usize,
) -> String {
    let stdout_text = String::from_utf8_lossy(&stdout.bytes);
    let stderr_text = String::from_utf8_lossy(&stderr.bytes);
    let stdout_label = if stdout.truncated {
        "stdout (head, truncated)"
    } else {
        "stdout"
    };
    let stderr_label = if stderr.truncated {
        "stderr (tail, truncated)"
    } else {
        "stderr"
    };
    let streams = if diagnostics_first {
        format!("{stderr_label}:\n{stderr_text}\n{stdout_label}:\n{stdout_text}")
    } else {
        format!("{stdout_label}:\n{stdout_text}\n{stderr_label}:\n{stderr_text}")
    };
    bounded_text(format!("exit: {status}\n{streams}"), limit)
}

fn ensure_active(cancellation: &CancellationToken) -> Result<()> {
    if cancellation.is_cancelled() {
        bail!("tool call cancelled");
    }
    Ok(())
}

fn modified_since(workspace: &Path, since: std::time::SystemTime) -> Result<Vec<PathBuf>> {
    let since = since.checked_sub(Duration::from_secs(1)).unwrap_or(since);

    let mut modified = Vec::new();
    let mut stack = vec![workspace.to_path_buf()];

    while let Some(dir) = stack.pop() {
        let entries = std::fs::read_dir(&dir)
            .with_context(|| format!("failed to read directory `{}`", dir.display()))?;
        for entry in entries {
            let entry = entry.context("failed to read directory entry")?;
            let path = entry.path();
            let file_type = entry
                .file_type()
                .with_context(|| format!("failed to inspect `{}`", path.display()))?;

            if file_type.is_symlink() {
                continue;
            }
            if file_type.is_dir() {
                if matches!(
                    path.file_name().and_then(|name| name.to_str()),
                    Some(".git" | "target" | "node_modules")
                ) {
                    continue;
                }
                stack.push(path);
                continue;
            }
            if !file_type.is_file() {
                continue;
            }

            let metadata = entry
                .metadata()
                .with_context(|| format!("failed to read metadata for `{}`", path.display()))?;
            let mtime = metadata.modified().with_context(|| {
                format!("filesystem lacks mtime support for `{}`", path.display())
            })?;

            if mtime >= since {
                modified.push(path);
            }
        }
    }

    Ok(modified)
}

#[cfg(unix)]
pub(crate) fn configure_process_group(command: &mut Command) {
    use std::os::unix::process::CommandExt;

    command.process_group(0);
}

#[cfg(not(unix))]
pub(crate) fn configure_process_group(_command: &mut Command) {}

#[cfg(unix)]
pub(crate) fn terminate(child: &mut Child) {
    use rustix::process::{Pid, Signal, kill_process_group};

    let pid = i32::try_from(child.id()).ok().and_then(Pid::from_raw);
    if let Some(pid) = pid {
        if kill_process_group(pid, Signal::KILL).is_err() {
            let _ = child.kill();
        }
    } else {
        let _ = child.kill();
    }
}

#[cfg(not(unix))]
pub(crate) fn terminate(child: &mut Child) {
    let _ = child.kill();
}

fn descriptor() -> ToolDescriptor {
    ToolDescriptor {
        name: RUN_SHELL.to_owned(),
        description: "Run bounded Bash from the workspace. Parent/absolute paths, pipelines, installed programs, authenticated CLIs, builds, tests, Git, system inspection, and bounded wait/watch polling are supported; user policy gates approval. A command still running after the user's threshold (or when the user asks) moves to the background as a job and the call returns with its number. For commands that do not end soon on their own (dev servers, watchers, tail -f, sleep of 10 s or more, long builds the user wants in the background) call start_background instead."
            .to_owned(),
        input_schema: json!({
            "type":"object",
            "properties":{
                "command":{"type":"string","minLength":1},
                "description":{"type":"string","description":DESCRIPTION_HELP},
                "timeout_seconds":{"type":"integer","minimum":1},
                "background_after_seconds":{"type":"integer","minimum":0,"description":BACKGROUND_AFTER_HELP}
            },
            "required":["command"],
            "additionalProperties":false
        }),
        risk: RiskClass::ProcessExecution,
        transport: ToolTransport::Native,
    }
}
/// The optional `description` of a shell command, shown beside the step.
pub(crate) const DESCRIPTION_HELP: &str = "What the command does in 3 to 8 words, shown to the user beside the step, such as \"Run the unit tests\".";
const BACKGROUND_AFTER_HELP: &str = "Move the command to the background if it is still running after this many seconds; only shortens the user's threshold. 0 keeps it in the foreground until it ends or times out.";

fn outside_sandbox_descriptor() -> ToolDescriptor {
    ToolDescriptor {
        name: RUN_SHELL_OUTSIDE_SANDBOX.to_owned(),
        description: "Run one Bash command WITHOUT the sandbox, so it can write outside the workspace and use the user's sign-ins (git push, gh). Use it only after run_shell failed for one of those reasons. The user must approve every call; explain why the command needs it."
            .to_owned(),
        input_schema: json!({
            "type":"object",
            "properties":{
                "command":{"type":"string","minLength":1},
                "description":{"type":"string","description":DESCRIPTION_HELP},
                "timeout_seconds":{"type":"integer","minimum":1},
                "background_after_seconds":{"type":"integer","minimum":0,"description":BACKGROUND_AFTER_HELP}
            },
            "required":["command"],
            "additionalProperties":false
        }),
        risk: RiskClass::SystemMutation,
        transport: ToolTransport::Native,
    }
}

struct DiagnoseLastFailureTool {
    shell: Arc<ShellTool>,
}

impl ToolHandler for DiagnoseLastFailureTool {
    fn call(&self, _arguments: &Value, cancellation: &CancellationToken) -> Result<ToolOutput> {
        ensure_active(cancellation)?;
        let last_failure = self
            .shell
            .last_failure
            .lock()
            .map_err(|_| anyhow::anyhow!("last-failure state poisoned"))?;
        match &*last_failure {
            None => Ok(ToolOutput::text(
                "No failed command has been recorded in this session.".to_owned(),
            )),
            Some(failure) => Ok(ToolOutput::text(render_last_failure(failure))),
        }
    }
}

fn render_last_failure(failure: &LastFailure) -> String {
    let mut sections = vec![
        format!("command: {}", failure.command),
        format!("exit: {}", failure.exit_status),
        format!("stderr:\n{}", failure.stderr_tail),
        format!("stdout:\n{}", failure.stdout_tail),
    ];
    if failure.modified_files.is_empty() {
        sections.push("modified files: none detected".to_owned());
    } else {
        let mut listing = String::from("modified files:\n");
        for path in &failure.modified_files {
            let _ = writeln!(listing, "  {}", path.display());
        }
        if failure.modified_files_truncated {
            listing.push_str("  ... (truncated)\n");
        }
        sections.push(listing);
    }
    sections.join("\n")
}

fn diagnose_descriptor() -> ToolDescriptor {
    ToolDescriptor {
        name: "diagnose_last_failure".to_owned(),
        description:
            "Read-only diagnosis of the most recent failed run_shell command: exit status, \
             stderr/stdout tails, and files modified since it started."
                .to_owned(),
        input_schema: json!({
            "type": "object",
            "properties": {},
            "additionalProperties": false
        }),
        risk: RiskClass::ReadOnly,
        transport: ToolTransport::Native,
    }
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;
    use std::path::PathBuf;
    #[cfg(unix)]
    use std::process::{Command, Stdio};
    use std::sync::Arc;
    use std::thread;
    use std::time::{Duration, Instant};

    use crumb_agent::{
        AgentMode, ApprovalBroker, ApprovalDecision, ApprovalRequest, CancellationToken,
        DenyAllApprovals, OutputKind, RiskClass, TokenOptimizer, ToolCallErrorKind, ToolHost,
    };
    use crumb_optimize::OptimizationPipeline;
    use serde_json::json;

    use super::{
        AgentShellConfig, STOPPED_LEFTOVERS_NOTE, accepted_rewrite, apply_agent_environment,
        is_credential_variable, normalize_shell_command, register_shell_tool,
        register_shell_tool_with_optimizer,
    };

    struct AllowOnce;

    struct Shortener;

    impl TokenOptimizer for Shortener {
        fn name(&self) -> &'static str {
            "fixture"
        }

        fn available(&self) -> bool {
            true
        }

        fn optimize(
            &self,
            _kind: OutputKind,
            _input: &[u8],
            _budget: usize,
        ) -> anyhow::Result<Vec<u8>> {
            Ok(b"optimized\n".to_vec())
        }
    }

    impl ApprovalBroker for AllowOnce {
        fn decide(
            &self,
            _request: &ApprovalRequest,
            _arguments: &serde_json::Value,
            _cancellation: &CancellationToken,
        ) -> ApprovalDecision {
            ApprovalDecision::AllowOnce
        }
    }

    fn config(timeout: Duration) -> AgentShellConfig {
        #[cfg(unix)]
        let (program, arguments, path) = (
            PathBuf::from("/bin/sh"),
            vec![OsString::from("-c")],
            Some(OsString::from("/usr/bin:/bin")),
        );
        #[cfg(windows)]
        let (program, arguments, path) = (
            PathBuf::from(r"C:\Windows\System32\cmd.exe"),
            vec![OsString::from("/C")],
            None,
        );

        AgentShellConfig {
            program,
            arguments,
            path,
            command_rewriter: None,
            inherit_environment: false,
            sandbox: None,
            additional_directories: Vec::new(),
            network: super::CommandNetwork::Any,
            max_output_bytes: 256,
            timeout,
        }
    }

    fn host(timeout: Duration) -> ToolHost {
        let mut host = ToolHost::default();
        register_shell_tool(
            &mut host,
            &std::env::current_dir().expect("current directory is available"),
            config(timeout),
        )
        .expect("shell tool is registered");
        host
    }

    fn optimized_host(timeout: Duration) -> ToolHost {
        let mut host = ToolHost::default();
        register_shell_tool_with_optimizer(
            &mut host,
            &std::env::current_dir().expect("current directory is available"),
            config(timeout),
            Arc::new(OptimizationPipeline::new(vec![Box::new(Shortener)])),
        )
        .expect("optimized shell tool is registered");
        host
    }

    #[test]
    fn sandboxed_commands_get_the_network_rule_and_the_proxy_environment() {
        use std::collections::HashMap;
        use std::ffi::OsStr;

        let workspace = tempfile::tempdir().expect("workspace");
        let arguments = |process: &std::process::Command| {
            process
                .get_args()
                .map(ToOwned::to_owned)
                .collect::<Vec<OsString>>()
        };
        let mut config = config(Duration::from_secs(5));
        config.network = super::CommandNetwork::Allowlist(vec![
            crumb_agent::NetworkRule::parse("crates.io").expect("valid"),
        ]);
        // Unsandboxed commands (full access, run_shell_outside_sandbox) get
        // no proxy.
        assert!(super::command_proxy(&config).expect("no proxy").is_none());

        config.sandbox = Some(PathBuf::from("/usr/bin/crumb"));
        // Without its proxy an allowlist reaches nothing.
        let unproxied = super::shell_command(&config, workspace.path(), "true", None);
        assert!(arguments(&unproxied).contains(&OsString::from("--no-network")));

        let proxy = crate::NetworkProxy::start(Vec::new()).expect("proxy starts");
        let mut process = super::shell_command(&config, workspace.path(), "true", Some(&proxy));
        let wrapped = arguments(&process);
        let flag = wrapped
            .iter()
            .position(|argument| argument == "--network-proxy")
            .expect("proxy flag");
        assert_eq!(wrapped[flag + 1], OsString::from(proxy.port().to_string()));
        super::apply_agent_environment(&mut process, &config);
        super::apply_proxy_environment(&mut process, Some(&proxy));
        let environment = process.get_envs().collect::<HashMap<_, _>>();
        let url = format!("http://127.0.0.1:{}", proxy.port());
        assert_eq!(
            environment[OsStr::new("HTTPS_PROXY")],
            Some(OsStr::new(&url))
        );
        assert_eq!(environment[OsStr::new("NO_PROXY")], Some(OsStr::new("")));

        config.network = super::CommandNetwork::Any;
        let open = super::shell_command(&config, workspace.path(), "true", None);
        assert!(
            !arguments(&open)
                .iter()
                .any(|argument| argument == "--no-network" || argument == "--network-proxy")
        );
    }

    #[test]
    fn refusal_notes_list_destinations_only() {
        let note = super::refusal_note(&[
            crate::Refusal {
                destination: "example.com:443".to_owned(),
                count: 2,
            },
            crate::Refusal {
                destination: "evil.test:80".to_owned(),
                count: 1,
            },
        ]);
        assert!(
            note.contains("refused example.com:443 (2×), evil.test:80."),
            "{note}"
        );
        assert!(note.contains("/permissions network allow"));
    }

    #[test]
    fn the_unsandboxed_shell_exists_only_with_the_sandbox_and_always_needs_approval() {
        let workspace = tempfile::tempdir().expect("workspace");
        let mut plain = ToolHost::default();
        super::register_shell_tool(&mut plain, workspace.path(), config(Duration::from_secs(5)))
            .expect("shell registers");
        assert!(plain.descriptor(super::RUN_SHELL_OUTSIDE_SANDBOX).is_none());

        let mut sandboxed = ToolHost::default();
        let mut with_sandbox = config(Duration::from_secs(5));
        with_sandbox.sandbox = Some(PathBuf::from("/usr/bin/crumb"));
        super::register_shell_tool(&mut sandboxed, workspace.path(), with_sandbox)
            .expect("shell registers");
        let escape = sandboxed
            .descriptor(super::RUN_SHELL_OUTSIDE_SANDBOX)
            .expect("registered while sandboxed");
        assert_eq!(escape.risk, RiskClass::SystemMutation);

        // The default policy never allows it on its own: the user decides.
        let policy = crumb_agent::ConfiguredApprovals::new(std::collections::BTreeSet::new());
        let decision = crumb_agent::ApprovalBroker::decide(
            &policy,
            &crumb_agent::ApprovalRequest {
                tool: super::RUN_SHELL_OUTSIDE_SANDBOX.to_owned(),
                risk: escape.risk,
                arguments_digest: String::new(),
            },
            &serde_json::json!({"command": "echo hi > ~/x"}),
            &CancellationToken::default(),
        );
        assert_eq!(decision, crumb_agent::ApprovalDecision::Deny);
    }

    #[cfg(unix)]
    #[test]
    fn an_approved_command_outside_the_sandbox_can_find_the_users_sign_ins() {
        let workspace = tempfile::tempdir().expect("workspace");
        let mut host = ToolHost::default();
        let mut sandboxed = config(Duration::from_secs(5));
        sandboxed.sandbox = Some(PathBuf::from("/usr/bin/crumb"));
        super::register_shell_tool(&mut host, workspace.path(), sandboxed)
            .expect("shell registers");
        let output = host
            .call(
                super::RUN_SHELL_OUTSIDE_SANDBOX,
                &json!({"command":"printf %s \"${HOME:+home}\""}),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("approved call succeeds");
        assert!(output.text.contains("home"), "{}", output.text);
    }

    #[test]
    fn shell_execution_requires_approval() {
        let host = host(Duration::from_secs(1));
        let descriptor = host
            .tools()
            .find(|descriptor| descriptor.name == "run_shell")
            .expect("shell descriptor exists");
        assert_eq!(descriptor.risk, RiskClass::ProcessExecution);
        let error = host
            .call(
                "run_shell",
                &json!({"command":"printf should-not-run"}),
                AgentMode::Auto,
                &DenyAllApprovals,
                &CancellationToken::default(),
            )
            .expect_err("process execution is approval gated");
        assert_eq!(error.kind, ToolCallErrorKind::Denied);
    }

    #[test]
    fn rtk_rewrite_follows_the_host_contract() {
        assert!(super::rewrite_accepted_exit(Some(0)));
        assert!(super::rewrite_accepted_exit(Some(3)));
        for refused in [Some(1), Some(2), Some(4), None] {
            assert!(!super::rewrite_accepted_exit(refused));
        }
        assert!(super::rtk_disabled(Some(std::ffi::OsStr::new("1"))));
        assert!(!super::rtk_disabled(Some(std::ffi::OsStr::new("0"))));
        assert!(!super::rtk_disabled(Some(std::ffi::OsStr::new(""))));
        assert!(!super::rtk_disabled(None));
    }

    #[cfg(unix)]
    #[test]
    fn a_slow_rewriter_gives_up_and_a_quick_one_answers() {
        let mut slow = Command::new("sh");
        slow.args(["-c", "sleep 5"]).stdout(Stdio::piped());
        let started = Instant::now();
        assert_eq!(
            super::run_rewriter(&mut slow, Duration::from_millis(100)),
            None
        );
        assert!(started.elapsed() < Duration::from_secs(2));
        let mut quick = Command::new("sh");
        quick
            .args(["-c", "printf 'rtk git status'; exit 3"])
            .stdout(Stdio::piped());
        assert_eq!(
            super::run_rewriter(&mut quick, Duration::from_secs(2)),
            Some((Some(3), b"rtk git status".to_vec()))
        );
    }

    #[test]
    fn rtk_rewrites_are_bounded_and_never_nested() {
        assert_eq!(
            accepted_rewrite("find . -name Cargo.toml", b"rtk find . -name Cargo.toml\n"),
            Some("rtk find . -name Cargo.toml".to_owned())
        );
        assert_eq!(accepted_rewrite("pwd", b""), None);
        assert_eq!(accepted_rewrite("pwd", b"rtk read x\nsecond line"), None);
        assert_eq!(
            accepted_rewrite("rtk git status", b"rtk git status\n"),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_rewriter_runs_only_when_the_condition_allows_it() {
        if super::rtk_disabled(std::env::var_os("RTK_DISABLED").as_deref()) {
            return;
        }
        let workspace = tempfile::tempdir().expect("workspace");
        // `sh rewrite -- <command>` runs this script, standing in for `rtk rewrite`.
        std::fs::write(
            workspace.path().join("rewrite"),
            "printf 'echo rewritten'\n",
        )
        .expect("rewriter script");
        let shell = AgentShellConfig {
            command_rewriter: Some(PathBuf::from("/bin/sh")),
            ..config(Duration::from_secs(5))
        };
        let arguments = json!({"command": "echo original"});
        let cancellation = CancellationToken::default();
        let rewritten =
            super::rewrite_arguments(workspace.path(), &shell, &arguments, &cancellation, true);
        assert_eq!(rewritten["command"], "echo rewritten");
        let kept =
            super::rewrite_arguments(workspace.path(), &shell, &arguments, &cancellation, false);
        assert_eq!(kept["command"], "echo original");
    }

    #[test]
    fn rootless_find_gets_an_explicit_search_root() {
        assert_eq!(
            normalize_shell_command("find -path 'elixpo_projects' -type d"),
            "find . -path 'elixpo_projects' -type d"
        );
        assert_eq!(
            normalize_shell_command("find /home/user -type d -name projects"),
            "find /home/user -type d -name projects"
        );
    }

    #[cfg(unix)]
    #[test]
    fn approved_shell_is_isolated_and_returns_bounded_output() {
        let output = host(Duration::from_secs(1))
            .call(
                "run_shell",
                &json!({"command":"printf hello; /usr/bin/env"}),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("approved shell call succeeds");
        assert!(!output.is_error);
        assert!(output.text.contains("hello"));
        assert!(output.text.contains("PATH=/usr/bin:/bin"));
        assert!(!output.text.contains("HOME="));
        assert!(output.text.len() <= 256);
    }

    #[test]
    fn credential_variables_are_recognised() {
        for name in [
            "GH_TOKEN",
            "GITHUB_TOKEN",
            "GITLAB_TOKEN",
            "CI_JOB_TOKEN",
            "OPENAI_API_KEY",
            "pollinations_api_key",
            "AWS_SECRET_ACCESS_KEY",
            "AWS_ACCESS_KEY_ID",
            "AWS_SESSION_TOKEN",
            "PGPASSWORD",
            "CLIENT_SECRET",
            "GOOGLE_APPLICATION_CREDENTIALS",
        ] {
            assert!(is_credential_variable(name), "{name}");
        }
        for name in [
            "PATH",
            "HOME",
            "CARGO_HOME",
            "TERM",
            "LANG",
            "EDITOR",
            "RUSTUP_TOOLCHAIN",
        ] {
            assert!(!is_credential_variable(name), "{name}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn full_access_commands_never_receive_token_variables() {
        let mut config = config(Duration::from_secs(1));
        config.inherit_environment = true;
        let mut process = std::process::Command::new("/bin/sh");
        process
            .args([
                "-c",
                "printf %s \"${CRUMB_TEST_TOKEN:-unset}:${HOME:+home}\"",
            ])
            .env("CRUMB_TEST_TOKEN", "secret");
        apply_agent_environment(&mut process, &config);
        for (name, _) in std::env::vars_os() {
            if name.to_str().is_none_or(is_credential_variable) {
                assert!(
                    process
                        .get_envs()
                        .any(|(removed, value)| removed == name && value.is_none()),
                    "{} is removed",
                    name.to_string_lossy()
                );
            }
        }
        let output = process.output().expect("shell runs");
        assert_eq!(String::from_utf8_lossy(&output.stdout), "unset:home");
    }

    #[cfg(unix)]
    #[test]
    fn full_access_shell_can_inherit_the_terminal_environment() {
        let mut config = config(Duration::from_secs(1));
        config.inherit_environment = true;
        let mut host = ToolHost::default();
        register_shell_tool(
            &mut host,
            &std::env::current_dir().expect("current directory is available"),
            config,
        )
        .expect("shell tool is registered");
        let output = host
            .call(
                "run_shell",
                &json!({"command":"printf %s \"${HOME:+available}\""}),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("approved shell call succeeds");
        assert!(output.text.contains("stdout:\navailable\n"));
    }

    #[cfg(unix)]
    #[test]
    fn optimized_shell_reports_measured_savings() {
        let output = optimized_host(Duration::from_secs(1))
            .call(
                "run_shell",
                &json!({"command":"printf 'repeated output repeated output'"}),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("optimized shell call succeeds");
        assert_eq!(output.text, "optimized\n");
        let optimization = output
            .structured
            .as_ref()
            .and_then(|value| value.get("optimization"))
            .expect("optimization metadata is present");
        assert_eq!(optimization["optimizer"], "fixture");
        assert!(
            optimization["saved_bytes"]
                .as_u64()
                .is_some_and(|bytes| bytes > 0)
        );
    }

    #[cfg(unix)]
    #[test]
    fn nonzero_exit_prioritizes_stderr() {
        let output = host(Duration::from_secs(1))
            .call(
                "run_shell",
                &json!({"command":"printf diagnostic >&2; exit 7"}),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("command failure is returned as tool output");
        assert!(output.is_error);
        assert!(output.text.starts_with("exit: 7\nstderr:\ndiagnostic"));
    }

    #[cfg(unix)]
    #[test]
    fn timeout_terminates_the_command() {
        let output = host(Duration::from_millis(30))
            .call(
                "run_shell",
                &json!({"command":"sleep 2"}),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("timeout is an expected tool result");
        assert!(output.is_error);
        assert!(output.text.starts_with("exit: timed_out"));
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_terminates_the_command() {
        let host = Arc::new(host(Duration::from_secs(2)));
        let cancellation = CancellationToken::default();
        let call_token = cancellation.clone();
        let call_host = Arc::clone(&host);
        let call = thread::spawn(move || {
            call_host.call(
                "run_shell",
                &json!({"command":"sleep 2"}),
                AgentMode::Auto,
                &AllowOnce,
                &call_token,
            )
        });
        thread::sleep(Duration::from_millis(30));
        cancellation.cancel();
        let error = call
            .join()
            .expect("tool thread does not panic")
            .expect_err("cancelled command returns a typed error");
        assert_eq!(error.kind, ToolCallErrorKind::Cancelled);
    }
    #[cfg(unix)]
    #[test]
    fn background_processes_holding_output_do_not_hang_the_command() {
        let host = host(Duration::from_secs(30));
        let started = Instant::now();
        let output = host
            .call(
                "run_shell",
                &json!({"command":"sleep 30 & echo started"}),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("command returns");
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(output.text.contains("started"), "{}", output.text);
        assert!(output.text.contains(STOPPED_LEFTOVERS_NOTE));
    }

    #[cfg(unix)]
    #[test]
    fn diagnose_last_failure_reports_nothing_before_any_failure() {
        let host = host(Duration::from_secs(1));
        let output = host
            .call(
                "diagnose_last_failure",
                &json!({}),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("diagnose call succeeds even with no prior failure");
        assert!(!output.is_error);
        assert!(output.text.contains("No failed command"));
    }

    #[cfg(unix)]
    #[test]
    fn diagnose_last_failure_reports_the_most_recent_failure() {
        let host = host(Duration::from_secs(1));
        let run = host
            .call(
                "run_shell",
                &json!({"command":"printf diagnostic >&2; exit 7"}),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("failing command is returned as tool output, not a call error");
        assert!(run.is_error);

        let diagnosis = host
            .call(
                "diagnose_last_failure",
                &json!({}),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("diagnose call succeeds after a recorded failure");
        assert!(!diagnosis.is_error);
        assert!(diagnosis.text.contains("printf diagnostic >&2; exit 7"));
        assert!(diagnosis.text.contains("exit: 7"));
        assert!(diagnosis.text.contains("diagnostic"));
    }

    #[cfg(unix)]
    #[test]
    fn diagnose_last_failure_is_read_only_and_needs_no_approval_beyond_run_shell() {
        let host = host(Duration::from_secs(1));
        let descriptor = host
            .tools()
            .find(|descriptor| descriptor.name == "diagnose_last_failure")
            .expect("diagnose descriptor exists");
        assert_eq!(descriptor.risk, RiskClass::ReadOnly);
    }
}
