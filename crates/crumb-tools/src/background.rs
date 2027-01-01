//! Long-running commands the agent starts and checks back on.
//!
//! `start_background` launches a command through the same isolated shell as
//! `run_shell` and returns at once; `check_background` reports status and the
//! latest output, optionally waiting for the job to finish; `stop_background`
//! ends it. Output goes to a log file in the session folder, and a manifest
//! records every job so a resumed session knows what ran. Jobs still running
//! when Crumb exits are stopped with it.
//!
//! A foreground `run_shell` command can also become a job without being
//! restarted: when the user asks (Ctrl+B, `/running`, `_crumb/background`)
//! or once it has run for `background.auto_after_seconds`, its process
//! group keeps running and its output goes on into a new job log, seeded
//! with what it printed so far. The command keeps the sandbox it started
//! in. Jobs record who stopped them, how they ended, how long they ran and
//! their last lines, for the user's status notes and the agent's context.

use std::cell::RefCell;
use std::fmt::Write as _;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write as _};
use std::path::{Path, PathBuf};
use std::process::{Child, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use crumb_agent::{
    CancellationToken, RiskClass, ToolDescriptor, ToolHandler, ToolHost, ToolOutput, ToolTransport,
};
use crumb_core::redact_sensitive_text;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::long_running::{LONG_RUNNING_AFTER, looks_long_running};
use crate::shell::{
    AgentShellConfig, RUN_SHELL, RUN_SHELL_OUTSIDE_SANDBOX, configure_process_group, terminate,
};

/// Tool names, for labels and permission listings.
pub const START_BACKGROUND: &str = "start_background";
pub const CHECK_BACKGROUND: &str = "check_background";
pub const STOP_BACKGROUND: &str = "stop_background";
pub const SEND_BACKGROUND_INPUT: &str = "send_background_input";
const MAX_INPUT_BYTES: usize = 4096;
const INPUT_TIMEOUT: Duration = Duration::from_secs(5);
const MANIFEST: &str = "jobs.json";
const MAX_JOBS: usize = 16;
const MAX_LOG_BYTES: u64 = 20 * 1024 * 1024;
const MAX_WAIT: Duration = Duration::from_secs(120);
const DEFAULT_TAIL_LINES: usize = 40;
const MAX_TAIL_LINES: usize = 200;
const POLL: Duration = Duration::from_millis(200);
/// `background.auto_after_seconds` when the setting is left out.
pub const DEFAULT_AUTO_BACKGROUND_SECONDS: u64 = 120;
/// Output lines a finished job keeps in its record.
const LAST_LINES: usize = 3;
const MAX_LINE_CHARS: usize = 200;

/// Where a background job stands.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "state")]
pub enum JobStatus {
    Running,
    Exited {
        code: Option<i32>,
    },
    Stopped {
        reason: String,
        /// Who asked for the stop; `None` when Crumb stopped it on its own
        /// (on exit, or when its output grew too large).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        by: Option<StoppedBy>,
    },
    /// It was running when a previous Crumb process ended.
    Interrupted,
}

/// Who stopped a background job.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StoppedBy {
    /// The user, from `/running`, the editor or `_crumb/stop`.
    User,
    /// The agent, with `stop_background`.
    Agent,
}

impl StoppedBy {
    const fn reason(self) -> &'static str {
        match self {
            Self::User => "stopped by the user",
            Self::Agent => "stopped by the agent",
        }
    }
}

impl JobStatus {
    /// How the job stands, for the user.
    #[must_use]
    pub fn describe(&self) -> String {
        match self {
            Self::Running => "running".to_owned(),
            Self::Exited { code: Some(0) } => "succeeded (exit 0)".to_owned(),
            Self::Exited { code: Some(code) } => format!("failed (exit {code})"),
            Self::Exited { code: None } => "ended by a signal".to_owned(),
            Self::Stopped {
                by: Some(StoppedBy::User),
                ..
            } => "stopped by you".to_owned(),
            Self::Stopped {
                by: Some(StoppedBy::Agent),
                ..
            } => "stopped by Crumb".to_owned(),
            Self::Stopped { reason, by: None } => format!("stopped: {reason}"),
            Self::Interrupted => "interrupted when Crumb last exited".to_owned(),
        }
    }

    /// How the job stands, for the agent's context: a stop by the user is
    /// spelled out so the agent does not take the job for a success.
    fn describe_for_agent(&self) -> String {
        match self {
            Self::Stopped {
                by: Some(StoppedBy::User),
                ..
            } => "stopped by the user".to_owned(),
            Self::Stopped {
                by: Some(StoppedBy::Agent),
                ..
            } => "stopped by you with stop_background".to_owned(),
            other => other.describe(),
        }
    }
}

/// A job as recorded in the manifest.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct JobRecord {
    pub id: u32,
    pub label: String,
    pub command: String,
    pub started_unix: u64,
    #[serde(default)]
    pub finished_unix: Option<u64>,
    pub status: JobStatus,
    pub log: PathBuf,
    /// How it ended: `exit 0`, `exit 3` or `signal 9`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit: Option<String>,
    /// Its last few output lines when it ended, secrets redacted.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub last_lines: Vec<String>,
    /// It started as a foreground `run_shell` command and was moved here.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub moved: bool,
}

impl JobRecord {
    /// How long it ran, once it has ended.
    #[must_use]
    pub fn runtime(&self) -> Option<Duration> {
        self.finished_unix
            .map(|finished| Duration::from_secs(finished.saturating_sub(self.started_unix)))
    }

    /// One line for the user, such as
    /// `job 3 · dev server · stopped by you after 2m 05s · last: ready`.
    #[must_use]
    pub fn status_line(&self) -> String {
        let mut line = format!(
            "job {} · {} · {}",
            self.id,
            self.label,
            self.status.describe()
        );
        self.append_details(&mut line);
        line
    }

    /// The agent's line for this job in each turn's context.
    fn agent_line(&self) -> String {
        let mut line = format!(
            "- job {}: {} · {}",
            self.id,
            self.label,
            self.status.describe_for_agent()
        );
        self.append_details(&mut line);
        if matches!(
            self.status,
            JobStatus::Stopped {
                by: Some(StoppedBy::User),
                ..
            }
        ) {
            line.push_str(" · it did not finish, so do not assume it succeeded");
        }
        if self.moved {
            line.push_str(" · moved from run_shell");
        }
        let _ = write!(line, " (`{}`)", self.command);
        line
    }

    fn append_details(&self, line: &mut String) {
        if let Some(runtime) = self.runtime() {
            let _ = write!(line, " after {}", duration_label(runtime));
        }
        if matches!(self.status, JobStatus::Stopped { .. })
            && let Some(exit) = &self.exit
        {
            let _ = write!(line, " ({exit})");
        }
        if let Some(last) = self.last_lines.last() {
            let _ = write!(line, " · last: {last}");
        }
    }
}

struct Job {
    record: JobRecord,
    child: Option<Child>,
    started: Instant,
    /// The user has had a status note about how it ended.
    announced: bool,
}

/// A `run_shell` command running in the foreground, as the registry keeps it.
struct ForegroundEntry {
    id: u64,
    command: String,
    started: Instant,
    requested: Arc<AtomicBool>,
}

/// A `run_shell` command running in the foreground, which the user can move
/// to the background.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ForegroundShell {
    /// Stable while it runs; pass it to [`BackgroundJobs::move_to_background`].
    pub id: u64,
    /// The command, secrets redacted.
    pub command: String,
    pub elapsed: Duration,
}

struct Inner {
    workspace: PathBuf,
    shell: AgentShellConfig,
    /// The user's current `/add-dir` directories; new jobs use them.
    additional_directories: Mutex<Vec<PathBuf>>,
    folder: PathBuf,
    jobs: Mutex<Vec<Job>>,
    foreground: Mutex<Vec<ForegroundEntry>>,
    next_foreground: AtomicU64,
    /// `background.auto_after_seconds`; 0 keeps commands in the foreground.
    auto_after_seconds: AtomicU64,
    /// The user asked to move a `run_shell` command that had not started
    /// yet (it was waiting for approval); the next one to start moves.
    move_next: AtomicBool,
    /// Agent turns the user moved to the background, as the host tracks them.
    turns: Mutex<Option<Arc<dyn BackgroundTurns>>>,
}

/// Agent turns the user moved to the background (Ctrl+B, `/background`),
/// as the host tracks them. The agent's context and `check_background`
/// list them by id next to the shell jobs.
pub trait BackgroundTurns: Send + Sync {
    /// One line per turn, such as `- turn job-…: running for 40s · "request"`.
    fn lines(&self) -> Vec<String>;
    /// Turn `id`'s status with its reply, or the end of it; `None` when
    /// there is no such turn.
    fn describe(&self, id: &str) -> Option<String>;
    /// The ids of every turn, oldest first.
    fn ids(&self) -> Vec<String>;
}

impl Drop for Inner {
    fn drop(&mut self) {
        let jobs = self
            .jobs
            .get_mut()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for job in jobs.iter_mut() {
            if let Some(child) = job.child.as_mut() {
                terminate(child);
                let _ = child.wait();
                job.record.status = JobStatus::Stopped {
                    reason: "Crumb exited".to_owned(),
                    by: None,
                };
            }
        }
        let _ = save_manifest(&self.folder, jobs);
    }
}

/// The background jobs of one session, shared by every turn's tools.
#[derive(Clone)]
pub struct BackgroundJobs {
    inner: Arc<Inner>,
}

impl BackgroundJobs {
    /// Jobs for a session whose files live in `folder`. Jobs a previous Crumb
    /// process left running are reported as interrupted.
    ///
    /// # Errors
    ///
    /// Returns an error when the workspace or shell program is invalid.
    pub fn new(workspace: &Path, shell: AgentShellConfig, folder: PathBuf) -> Result<Self> {
        if !shell.program.is_absolute() {
            bail!("background shell program must be an absolute path");
        }
        let workspace = fs::canonicalize(workspace)
            .with_context(|| format!("failed to resolve workspace `{}`", workspace.display()))?;
        let jobs = load_manifest(&folder)
            .into_iter()
            .map(|mut record| {
                if record.status == JobStatus::Running {
                    record.status = JobStatus::Interrupted;
                }
                Job {
                    record,
                    child: None,
                    started: Instant::now(),
                    announced: true,
                }
            })
            .collect();
        Ok(Self {
            inner: Arc::new(Inner {
                workspace,
                additional_directories: Mutex::new(shell.additional_directories.clone()),
                shell,
                folder,
                jobs: Mutex::new(jobs),
                foreground: Mutex::new(Vec::new()),
                next_foreground: AtomicU64::new(1),
                auto_after_seconds: AtomicU64::new(DEFAULT_AUTO_BACKGROUND_SECONDS),
                move_next: AtomicBool::new(false),
                turns: Mutex::new(None),
            }),
        })
    }

    /// Sets `background.auto_after_seconds`: foreground `run_shell` commands
    /// still running after this many seconds move to the background; 0
    /// keeps them in the foreground until they end or time out.
    pub fn set_auto_background_after(&self, seconds: u64) {
        self.inner
            .auto_after_seconds
            .store(seconds, Ordering::Relaxed);
    }

    /// The `run_shell` commands running in the foreground right now.
    #[must_use]
    pub fn foreground_commands(&self) -> Vec<ForegroundShell> {
        self.foreground()
            .iter()
            .map(|entry| ForegroundShell {
                id: entry.id,
                command: entry.command.clone(),
                elapsed: entry.started.elapsed(),
            })
            .collect()
    }

    /// Asks foreground command `id` (or, with `None`, every one) to move to
    /// the background. It moves within a moment, and its `run_shell` call
    /// returns with the new job number. Returns how many were asked.
    #[must_use]
    pub fn move_to_background(&self, id: Option<u64>) -> usize {
        let foreground = self.foreground();
        let mut asked = 0;
        for entry in foreground
            .iter()
            .filter(|entry| id.is_none_or(|id| entry.id == id))
        {
            entry.requested.store(true, Ordering::SeqCst);
            asked += 1;
        }
        asked
    }

    /// Lets `check_background` and the agent's context report the agent
    /// turns the user moved to the background.
    pub fn set_background_turns(&self, turns: Arc<dyn BackgroundTurns>) {
        *self
            .inner
            .turns
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(turns);
    }

    fn turns(&self) -> Option<Arc<dyn BackgroundTurns>> {
        self.inner
            .turns
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// What exists, for an error about an id that does not: the job
    /// numbers and background turn ids.
    fn known_ids(&self) -> String {
        let jobs = self
            .records()
            .iter()
            .map(|record| record.id.to_string())
            .collect::<Vec<_>>();
        let turns = self.turns().map(|turns| turns.ids()).unwrap_or_default();
        match (jobs.is_empty(), turns.is_empty()) {
            (true, true) => "there are no background jobs or turns this session".to_owned(),
            (false, true) => format!("jobs this session: {}", jobs.join(", ")),
            (true, false) => format!(
                "no shell jobs; background agent turns (pass turn): {}",
                turns.join(", ")
            ),
            (false, false) => format!(
                "jobs this session: {}; background agent turns (pass turn): {}",
                jobs.join(", "),
                turns.join(", ")
            ),
        }
    }

    /// Asks the next `run_shell` command to start to move to the background
    /// at once: the user pressed Ctrl+B while it waited for approval.
    pub fn move_next_to_background(&self) {
        self.inner.move_next.store(true, Ordering::SeqCst);
    }

    /// Drops a [`Self::move_next_to_background`] request no command took,
    /// such as when the command was denied.
    pub fn cancel_pending_move(&self) {
        self.inner.move_next.store(false, Ordering::SeqCst);
    }

    /// Status notes for jobs that ended since the last call, one line each,
    /// such as `job 2 · build · failed (exit 101) after 1m 10s · last: …`.
    /// Jobs the user stopped are left out: they saw the stop.
    #[must_use]
    pub fn take_status_notes(&self) -> Vec<String> {
        let mut jobs = self.lock();
        refresh(&mut jobs);
        jobs.iter_mut()
            .filter(|job| !job.announced && job.record.status != JobStatus::Running)
            .map(|job| {
                job.announced = true;
                job.record.status_line()
            })
            .collect()
    }

    fn foreground(&self) -> MutexGuard<'_, Vec<ForegroundEntry>> {
        self.inner
            .foreground
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Lists a `run_shell` command that just started in the foreground. It
    /// moves to the background when the user asks or after `auto_after`,
    /// the configured threshold or the shorter one `requested` by the
    /// model (0 turns it off for this command).
    pub(crate) fn register_foreground(
        &self,
        command: &str,
        started: Instant,
        requested: Option<u64>,
    ) -> ForegroundGuard {
        let id = self.inner.next_foreground.fetch_add(1, Ordering::Relaxed);
        let asked_early = self.inner.move_next.swap(false, Ordering::SeqCst);
        let requested_flag = Arc::new(AtomicBool::new(asked_early));
        self.foreground().push(ForegroundEntry {
            id,
            command: redact_sensitive_text(command).0.trim().to_owned(),
            started,
            requested: Arc::clone(&requested_flag),
        });
        ForegroundGuard {
            jobs: self.clone(),
            id,
            command: command.to_owned(),
            started,
            auto_after: auto_after(
                self.inner.auto_after_seconds.load(Ordering::Relaxed),
                requested,
            )
            .map(|after| {
                if looks_long_running(command) {
                    after.min(LONG_RUNNING_AFTER)
                } else {
                    after
                }
            }),
            requested: requested_flag,
        }
    }

    /// Takes over a foreground command's running process as a new job.
    /// `redirect` seeds the job's log with the output so far and sends the
    /// rest there. On failure the process is handed back, still running.
    fn adopt(
        &self,
        command: &str,
        started: Instant,
        child: Child,
        redirect: &dyn Fn(&File) -> Result<()>,
    ) -> Result<JobRecord, (Child, anyhow::Error)> {
        let mut jobs = self.lock();
        refresh(&mut jobs);
        let prepared = self
            .new_log(&jobs)
            .and_then(|(id, log, file)| redirect(&file).map(|()| (id, log)));
        let (id, log) = match prepared {
            Ok(prepared) => prepared,
            Err(error) => return Err((child, error)),
        };
        let record = JobRecord {
            id,
            label: job_label(command),
            command: command.to_owned(),
            started_unix: unix_now().saturating_sub(started.elapsed().as_secs()),
            finished_unix: None,
            status: JobStatus::Running,
            log,
            exit: None,
            last_lines: Vec::new(),
            moved: true,
        };
        jobs.push(Job {
            record: record.clone(),
            child: Some(child),
            started,
            announced: false,
        });
        // The job runs either way; a later save records it.
        let _ = save_manifest(&self.inner.folder, &jobs);
        Ok(record)
    }

    /// A new job's number and its empty log file.
    fn new_log(&self, jobs: &[Job]) -> Result<(u32, PathBuf, File)> {
        let running = jobs
            .iter()
            .filter(|job| job.record.status == JobStatus::Running)
            .count();
        if running >= MAX_JOBS {
            bail!("{MAX_JOBS} jobs are already running; stop one first");
        }
        let id = jobs.iter().map(|job| job.record.id).max().unwrap_or(0) + 1;
        fs::create_dir_all(&self.inner.folder).context("failed to create the job folder")?;
        let log = self.inner.folder.join(format!("job-{id}.log"));
        let file = File::create(&log).context("failed to create the job log")?;
        Ok((id, log, file))
    }

    /// Replaces the directories the user added with `/add-dir`. Jobs started
    /// afterwards may write there; jobs already running keep the sandbox
    /// they started with.
    pub fn set_additional_directories(&self, directories: Vec<PathBuf>) {
        *self
            .inner
            .additional_directories
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = directories;
    }

    /// Every job, with finished ones brought up to date.
    #[must_use]
    pub fn records(&self) -> Vec<JobRecord> {
        let mut jobs = self.lock();
        refresh(&mut jobs);
        jobs.iter().map(|job| job.record.clone()).collect()
    }

    /// The last `lines` lines of job `id`'s output, secrets redacted.
    #[must_use]
    pub fn output_tail(&self, id: u32, lines: usize) -> Option<String> {
        let record = self.records().into_iter().find(|record| record.id == id)?;
        Some(log_tail(&record.log, lines))
    }

    /// The last non-empty line of job `id`'s output, secrets redacted.
    #[must_use]
    pub fn last_output_line(&self, id: u32) -> Option<String> {
        let record = self.records().into_iter().find(|record| record.id == id)?;
        let tail = log_tail_window(&record.log, 4, 4 * 1024);
        tail.lines()
            .rev()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .map(str::to_owned)
    }

    /// Stops job `id` at the user's request, as `stop_background` does for
    /// the agent.
    ///
    /// # Errors
    ///
    /// Returns an error when there is no such job or the manifest cannot be
    /// saved.
    pub fn stop_by_user(&self, id: u32) -> Result<JobRecord> {
        self.stop(id, StoppedBy::User)
    }

    /// One line per job for the agent's runtime context; `None` when there
    /// are no jobs.
    #[must_use]
    pub fn context_summary(&self) -> Option<String> {
        let records = self.records();
        let turns = self.turns().map(|turns| turns.lines()).unwrap_or_default();
        let mut parts = Vec::new();
        if !records.is_empty() {
            let lines = records
                .iter()
                .map(JobRecord::agent_line)
                .collect::<Vec<_>>()
                .join("\n");
            parts.push(format!(
                "Background jobs this session (check_background with job for output):\n{lines}"
            ));
        }
        if !turns.is_empty() {
            parts.push(format!(
                "Agent turns the user moved to the background (check_background with turn for status and reply):\n{}",
                turns.join("\n")
            ));
        }
        (!parts.is_empty()).then(|| parts.join("\n"))
    }

    fn lock(&self) -> MutexGuard<'_, Vec<Job>> {
        self.inner
            .jobs
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn start(&self, command: &str, label: &str, interactive: bool) -> Result<JobRecord> {
        let mut jobs = self.lock();
        refresh(&mut jobs);
        let (id, log, output) = self.new_log(&jobs)?;
        let shell = &AgentShellConfig {
            additional_directories: self
                .inner
                .additional_directories
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone(),
            ..self.inner.shell.clone()
        };
        let proxy = crate::shell::command_proxy(shell)?;
        let mut process =
            crate::shell::shell_command(shell, &self.inner.workspace, command, proxy.as_deref());
        process
            .current_dir(&self.inner.workspace)
            // Off by default: some tools read a piped stdin and never finish.
            .stdin(if interactive {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(output.try_clone().context("failed to share the job log")?)
            .stderr(output);
        crate::shell::apply_agent_environment(&mut process, shell);
        crate::shell::apply_proxy_environment(&mut process, proxy.as_deref());
        configure_process_group(&mut process);
        let child = process
            .spawn()
            .context("failed to start the background job")?;
        let record = JobRecord {
            id,
            label: label.to_owned(),
            command: command.to_owned(),
            started_unix: unix_now(),
            finished_unix: None,
            status: JobStatus::Running,
            log,
            exit: None,
            last_lines: Vec::new(),
            moved: false,
        };
        jobs.push(Job {
            record: record.clone(),
            child: Some(child),
            started: Instant::now(),
            announced: false,
        });
        save_manifest(&self.inner.folder, &jobs)?;
        Ok(record)
    }

    /// Writes `text` to an interactive job, then closes its input if asked.
    fn send_input(&self, id: u32, text: &str, close: bool) -> Result<()> {
        let mut stdin = self
            .lock()
            .iter_mut()
            .find(|job| job.record.id == id)
            .with_context(|| format!("no job {id}"))?
            .child
            .as_mut()
            .and_then(|child| child.stdin.take())
            .with_context(|| format!("job {id} takes no input; start it with interactive: true"))?;
        // Written off the lock: a job that never reads would block the writer.
        let (sender, receiver) = std::sync::mpsc::channel();
        let bytes = text.as_bytes().to_vec();
        thread::spawn(move || {
            let written = stdin.write_all(&bytes).and_then(|()| stdin.flush());
            let _ = sender.send(written.map(|()| stdin));
        });
        let stdin = receiver
            .recv_timeout(INPUT_TIMEOUT)
            .context("the job is not reading its input")?
            .context("failed to write to the job")?;
        if !close
            && let Some(child) = self
                .lock()
                .iter_mut()
                .find(|job| job.record.id == id)
                .and_then(|job| job.child.as_mut())
        {
            child.stdin = Some(stdin);
        }
        Ok(())
    }

    fn stop(&self, id: u32, by: StoppedBy) -> Result<JobRecord> {
        let mut jobs = self.lock();
        refresh(&mut jobs);
        let job = jobs
            .iter_mut()
            .find(|job| job.record.id == id)
            .with_context(|| format!("no job {id}"))?;
        if let Some(mut child) = job.child.take() {
            terminate(&mut child);
            let status = child.wait().ok();
            job.record.status = JobStatus::Stopped {
                reason: by.reason().to_owned(),
                by: Some(by),
            };
            job.record.exit = status.map(exit_label);
            job.record.finished_unix = Some(unix_now());
            job.record.last_lines = last_lines(&job.record.log);
            // The user sees their own stop; a stop by the agent gets a note.
            job.announced = by == StoppedBy::User;
        }
        let record = job.record.clone();
        save_manifest(&self.inner.folder, &jobs)?;
        Ok(record)
    }

    /// Waits up to `wait` for job `id` to leave the running state.
    fn wait_for(&self, id: u32, wait: Duration, cancellation: &CancellationToken) -> Result<()> {
        let deadline = Instant::now() + wait;
        loop {
            let running = {
                let mut jobs = self.lock();
                refresh(&mut jobs);
                jobs.iter()
                    .find(|job| job.record.id == id)
                    .with_context(|| format!("no job {id}"))?
                    .record
                    .status
                    == JobStatus::Running
            };
            if !running || Instant::now() >= deadline {
                return Ok(());
            }
            if cancellation.is_cancelled() {
                bail!("tool call cancelled");
            }
            thread::sleep(POLL);
        }
    }

    fn elapsed(&self, id: u32) -> Option<Duration> {
        let jobs = self.lock();
        let job = jobs.iter().find(|job| job.record.id == id)?;
        Some(match job.record.finished_unix {
            Some(finished) => Duration::from_secs(finished.saturating_sub(job.record.started_unix)),
            None if job.record.status == JobStatus::Running => job.started.elapsed(),
            None => Duration::ZERO,
        })
    }
}

/// Reaps finished jobs and stops any whose log outgrew its cap.
fn refresh(jobs: &mut [Job]) {
    for job in jobs {
        let Some(child) = job.child.as_mut() else {
            continue;
        };
        let oversized = fs::metadata(&job.record.log).is_ok_and(|meta| meta.len() > MAX_LOG_BYTES);
        if oversized {
            terminate(child);
            let _ = child.wait();
            job.child = None;
            job.record.status = JobStatus::Stopped {
                reason: format!("output passed {} MB", MAX_LOG_BYTES / (1024 * 1024)),
                by: None,
            };
            job.record.finished_unix = Some(unix_now());
            job.record.last_lines = last_lines(&job.record.log);
            continue;
        }
        if let Ok(Some(status)) = child.try_wait() {
            job.child = None;
            job.record.status = JobStatus::Exited {
                code: status.code(),
            };
            job.record.exit = Some(exit_label(status));
            job.record.finished_unix = Some(unix_now());
            job.record.last_lines = last_lines(&job.record.log);
        }
    }
}

fn load_manifest(folder: &Path) -> Vec<JobRecord> {
    fs::read(folder.join(MANIFEST))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn save_manifest(folder: &Path, jobs: &[Job]) -> Result<()> {
    fs::create_dir_all(folder).context("failed to create the job folder")?;
    let records = jobs.iter().map(|job| &job.record).collect::<Vec<_>>();
    let temporary = folder.join("jobs.json.tmp");
    fs::write(&temporary, serde_json::to_vec_pretty(&records)?)
        .context("failed to save the job manifest")?;
    fs::rename(&temporary, folder.join(MANIFEST)).context("failed to save the job manifest")
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

/// The last `lines` lines of a log, reading at most its final 256 KB.
pub(crate) fn log_tail(path: &Path, lines: usize) -> String {
    log_tail_window(path, lines, 256 * 1024)
}

/// The last `lines` lines of a log, reading at most its final `window` bytes.
fn log_tail_window(path: &Path, lines: usize, window: u64) -> String {
    let Ok(mut file) = File::open(path) else {
        return String::new();
    };
    let length = file.metadata().map_or(0, |meta| meta.len());
    let _ = file.seek(SeekFrom::Start(length.saturating_sub(window)));
    let mut bytes = Vec::new();
    let _ = file.read_to_end(&mut bytes);
    let text = String::from_utf8_lossy(&bytes);
    let all = text.lines().collect::<Vec<_>>();
    let tail = all[all.len().saturating_sub(lines)..].join("\n");
    redact_sensitive_text(&tail).0
}

/// The last few non-empty lines of a log, secrets redacted and shortened.
fn last_lines(path: &Path) -> Vec<String> {
    let mut lines = log_tail_window(path, LAST_LINES * 4, 16 * 1024)
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| {
            if line.chars().count() > MAX_LINE_CHARS {
                let mut short = line.chars().take(MAX_LINE_CHARS - 1).collect::<String>();
                short.push('…');
                short
            } else {
                line.to_owned()
            }
        })
        .collect::<Vec<_>>();
    lines.split_off(lines.len().saturating_sub(LAST_LINES))
}

/// `exit 0`, `exit 3`, or `signal 9`.
#[cfg(unix)]
fn exit_label(status: ExitStatus) -> String {
    use std::os::unix::process::ExitStatusExt;

    match (status.code(), status.signal()) {
        (Some(code), _) => format!("exit {code}"),
        (None, Some(signal)) => format!("signal {signal}"),
        (None, None) => "ended".to_owned(),
    }
}

#[cfg(not(unix))]
fn exit_label(status: ExitStatus) -> String {
    status
        .code()
        .map_or_else(|| "ended".to_owned(), |code| format!("exit {code}"))
}

/// A job's label from its command: at most 80 characters, secrets redacted.
fn job_label(command: &str) -> String {
    redact_sensitive_text(command.trim())
        .0
        .chars()
        .take(80)
        .collect()
}

/// When a foreground command moves to the background on its own: after
/// the `configured` seconds, or the shorter time the model `requested`.
/// Either one at 0 keeps it in the foreground; the model cannot lengthen
/// the user's threshold or turn it on when the user turned it off.
fn auto_after(configured: u64, requested: Option<u64>) -> Option<Duration> {
    match (configured, requested) {
        (0, _) | (_, Some(0)) => None,
        (configured, Some(requested)) => Some(Duration::from_secs(configured.min(requested))),
        (configured, None) => Some(Duration::from_secs(configured)),
    }
}

/// Why a foreground command is moving to the background.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum MoveReason {
    /// The user asked: Ctrl+B, `/running`, or the editor.
    User,
    /// It ran past the automatic threshold.
    Auto(Duration),
}

/// A foreground `run_shell` command's place in the registry; dropping it
/// takes the command off the list.
pub(crate) struct ForegroundGuard {
    jobs: BackgroundJobs,
    id: u64,
    command: String,
    started: Instant,
    auto_after: Option<Duration>,
    requested: Arc<AtomicBool>,
}

impl ForegroundGuard {
    /// Whether, and why, the command should move to the background now.
    pub(crate) fn move_reason(&self) -> Option<MoveReason> {
        if self.requested.load(Ordering::SeqCst) {
            return Some(MoveReason::User);
        }
        self.auto_after
            .filter(|after| self.started.elapsed() >= *after)
            .map(MoveReason::Auto)
    }

    /// Keeps the command in the foreground after a failed move.
    pub(crate) fn decline(&mut self) {
        self.requested.store(false, Ordering::SeqCst);
        self.auto_after = None;
    }

    /// Hands the running process to the background jobs as a new job.
    /// `redirect` seeds its log with the output so far and sends the rest
    /// there; on failure the process comes back, still running.
    pub(crate) fn adopt(
        &self,
        child: Child,
        redirect: &dyn Fn(&File) -> Result<()>,
    ) -> Result<JobRecord, (Child, anyhow::Error)> {
        self.jobs
            .adopt(&self.command, self.started, child, redirect)
    }
}

impl Drop for ForegroundGuard {
    fn drop(&mut self) {
        self.jobs.foreground().retain(|entry| entry.id != self.id);
    }
}

thread_local! {
    /// The jobs a `run_shell` call on this thread may move its command to.
    static HANDOFF: RefCell<Option<BackgroundJobs>> = const { RefCell::new(None) };
}

/// The background jobs the current `run_shell` call can hand its command
/// to, when the shell runs inside a session that has them.
pub(crate) fn handoff_target() -> Option<BackgroundJobs> {
    HANDOFF.with(|slot| slot.borrow().clone())
}

/// Restores the previous handoff target when a wrapped call ends.
struct HandoffScope(Option<BackgroundJobs>);

impl HandoffScope {
    fn enter(jobs: &BackgroundJobs) -> Self {
        Self(HANDOFF.with(|slot| slot.replace(Some(jobs.clone()))))
    }
}

impl Drop for HandoffScope {
    fn drop(&mut self) {
        let previous = self.0.take();
        HANDOFF.with(|slot| *slot.borrow_mut() = previous);
    }
}

/// `run_shell` (and its outside-the-sandbox variant) with this session's
/// background jobs at hand, so a long command can move there. Everything
/// else, approval included, is the wrapped tool's.
struct HandoffShell {
    inner: Arc<dyn ToolHandler>,
    jobs: BackgroundJobs,
}

impl ToolHandler for HandoffShell {
    fn access_request(&self, arguments: &Value) -> Option<Value> {
        self.inner.access_request(arguments)
    }

    fn access_decided(&self, access: &Value, allowed: bool) {
        self.inner.access_decided(access, allowed);
    }

    fn prepare(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<Value> {
        self.inner.prepare(arguments, cancellation)
    }

    fn call(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<ToolOutput> {
        let _scope = HandoffScope::enter(&self.jobs);
        self.inner.call(arguments, cancellation)
    }

    fn call_with_progress(
        &self,
        arguments: &Value,
        cancellation: &CancellationToken,
        progress: &mut dyn FnMut(&str),
    ) -> Result<ToolOutput> {
        let _scope = HandoffScope::enter(&self.jobs);
        self.inner
            .call_with_progress(arguments, cancellation, progress)
    }
}

pub(crate) fn duration_label(duration: Duration) -> String {
    let seconds = duration.as_secs();
    if seconds >= 60 {
        format!("{}m {:02}s", seconds / 60, seconds % 60)
    } else {
        format!("{seconds}s")
    }
}

/// Registers `start_background`, `check_background`, and `stop_background`,
/// and lets the host's `run_shell` move long commands to these jobs.
///
/// # Errors
///
/// Returns an error if a tool name is already registered.
pub fn register_background_tools(host: &mut ToolHost, jobs: BackgroundJobs) -> Result<()> {
    *host = host.narrowed(|descriptor, handler| {
        if matches!(
            descriptor.name.as_str(),
            RUN_SHELL | RUN_SHELL_OUTSIDE_SANDBOX
        ) {
            let wrapped: Arc<dyn ToolHandler> = Arc::new(HandoffShell {
                inner: Arc::clone(handler),
                jobs: jobs.clone(),
            });
            Some(wrapped)
        } else {
            Some(Arc::clone(handler))
        }
    });
    host.register(start_descriptor(), Arc::new(StartBackground(jobs.clone())))?;
    host.register(check_descriptor(), Arc::new(CheckBackground(jobs.clone())))?;
    host.register(
        input_descriptor(),
        Arc::new(SendBackgroundInput(jobs.clone())),
    )?;
    host.register(stop_descriptor(), Arc::new(StopBackground(jobs)))
}

struct SendBackgroundInput(BackgroundJobs);

impl ToolHandler for SendBackgroundInput {
    fn call(&self, arguments: &Value, _cancellation: &CancellationToken) -> Result<ToolOutput> {
        let job = arguments
            .get("job")
            .and_then(Value::as_u64)
            .and_then(|id| u32::try_from(id).ok());
        let text = arguments.get("text").and_then(Value::as_str);
        let (Some(id), Some(text)) = (job, text) else {
            return Ok(ToolOutput::error("job and text are required"));
        };
        if text.len() > MAX_INPUT_BYTES {
            return Ok(ToolOutput::error(format!(
                "input can be at most {MAX_INPUT_BYTES} bytes"
            )));
        }
        let close = arguments.get("close").and_then(Value::as_bool) == Some(true);
        Ok(match self.0.send_input(id, text, close) {
            Ok(()) => ToolOutput::text(format!(
                "sent to job {id}; call check_background to see what it did"
            )),
            Err(error) => ToolOutput::error(error.to_string()),
        })
    }
}

fn input_descriptor() -> ToolDescriptor {
    ToolDescriptor {
        name: SEND_BACKGROUND_INPUT.to_owned(),
        description: "Type into a background job started with interactive: true, such as answering a prompt or driving a REPL. Include \\n to press Enter; close: true ends its input. The job has a pipe, not a terminal, so full-screen programs will not work.".to_owned(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "job": {"type": "integer", "minimum": 1},
                "text": {"type": "string"},
                "close": {"type": "boolean"}
            },
            "required": ["job", "text"],
            "additionalProperties": false
        }),
        risk: RiskClass::ProcessExecution,
        transport: ToolTransport::Native,
    }
}

struct StartBackground(BackgroundJobs);
struct CheckBackground(BackgroundJobs);
struct StopBackground(BackgroundJobs);

impl ToolHandler for StartBackground {
    fn call(&self, arguments: &Value, _cancellation: &CancellationToken) -> Result<ToolOutput> {
        let Some(command) = arguments
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|command| !command.is_empty())
        else {
            return Ok(ToolOutput::error("command must be a non-empty string"));
        };
        let label = arguments
            .get("label")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|label| !label.is_empty())
            .unwrap_or(command)
            .chars()
            .take(80)
            .collect::<String>();
        let interactive = arguments.get("interactive").and_then(Value::as_bool) == Some(true);
        Ok(match self.0.start(command, &label, interactive) {
            Ok(record) => ToolOutput::text(format!(
                "Started job {} ({}). Keep working; call check_background with job {} to see its output, or wait_seconds to wait for it.",
                record.id, record.label, record.id
            )),
            Err(error) => ToolOutput::error(error.to_string()),
        })
    }
}

impl ToolHandler for CheckBackground {
    fn call(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<ToolOutput> {
        if let Some(turn) = arguments.get("turn").and_then(Value::as_str) {
            let found = self.0.turns().and_then(|turns| turns.describe(turn.trim()));
            return Ok(found.map_or_else(
                || ToolOutput::error(format!("no background turn {turn}; {}", self.0.known_ids())),
                ToolOutput::text,
            ));
        }
        let Some(id) = arguments
            .get("job")
            .and_then(Value::as_u64)
            .and_then(|id| u32::try_from(id).ok())
        else {
            return Ok(ToolOutput::text(self.0.context_summary().unwrap_or_else(
                || "No background jobs or turns this session.".to_owned(),
            )));
        };
        let wait = Duration::from_secs(
            arguments
                .get("wait_seconds")
                .and_then(Value::as_u64)
                .unwrap_or(0),
        )
        .min(MAX_WAIT);
        if !self.0.records().iter().any(|record| record.id == id) {
            return Ok(ToolOutput::error(format!(
                "no job {id}; {}",
                self.0.known_ids()
            )));
        }
        if let Err(error) = self.0.wait_for(id, wait, cancellation) {
            if cancellation.is_cancelled() {
                return Err(error);
            }
            return Ok(ToolOutput::error(error.to_string()));
        }
        let Some(record) = self.0.records().into_iter().find(|record| record.id == id) else {
            return Ok(ToolOutput::error(format!("no job {id}")));
        };
        let lines = usize::try_from(
            arguments
                .get("tail_lines")
                .and_then(Value::as_u64)
                .unwrap_or(DEFAULT_TAIL_LINES as u64),
        )
        .unwrap_or(MAX_TAIL_LINES)
        .clamp(1, MAX_TAIL_LINES);
        let mut text = format!(
            "job {} · {} · {} after {}\ncommand: {}",
            record.id,
            record.label,
            record.status.describe_for_agent(),
            duration_label(self.0.elapsed(id).unwrap_or_default()),
            record.command
        );
        let tail = log_tail(&record.log, lines);
        if tail.trim().is_empty() {
            text.push_str("\n(no output yet)");
        } else {
            let _ = write!(text, "\nlast output:\n{tail}");
        }
        Ok(ToolOutput {
            text,
            structured: serde_json::to_value(&record).ok(),
            is_error: matches!(record.status, JobStatus::Exited { code: Some(code) } if code != 0),
        })
    }
}

impl ToolHandler for StopBackground {
    fn call(&self, arguments: &Value, _cancellation: &CancellationToken) -> Result<ToolOutput> {
        let Some(id) = arguments
            .get("job")
            .and_then(Value::as_u64)
            .and_then(|id| u32::try_from(id).ok())
        else {
            return Ok(ToolOutput::error("job must be a job number"));
        };
        Ok(match self.0.stop(id, StoppedBy::Agent) {
            Ok(record) => {
                let mut text =
                    format!("job {} · {}", record.id, record.status.describe_for_agent());
                if let Some(runtime) = record.runtime() {
                    let _ = write!(text, " after {}", duration_label(runtime));
                }
                if !record.last_lines.is_empty() {
                    let _ = write!(text, "\nlast output:\n{}", record.last_lines.join("\n"));
                }
                ToolOutput::text(text)
            }
            Err(error) => ToolOutput::error(error.to_string()),
        })
    }
}

fn start_descriptor() -> ToolDescriptor {
    ToolDescriptor {
        name: START_BACKGROUND.to_owned(),
        description: "Start a long-running shell command in the background (build, deploy, dev server, CI or PR watch) and return at once with a job number. Same shell and approval as run_shell. Use it instead of blocking run_shell for anything slow or endless: dev servers (npm run dev, vite, next dev, python -m http.server), watchers (cargo watch, watch, tail -f), sleep of 10 s or more, and builds the user asked to run in the background. Keep working and check back with check_background.".to_owned(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "command": {"type": "string", "minLength": 1},
                "description": {"type": "string", "description": crate::shell::DESCRIPTION_HELP},
                "label": {"type": "string", "description": "Short name shown to the user."},
                "interactive": {"type": "boolean", "description": "Keep stdin open for send_background_input."}
            },
            "required": ["command"],
            "additionalProperties": false
        }),
        risk: RiskClass::ProcessExecution,
        transport: ToolTransport::Native,
    }
}

fn check_descriptor() -> ToolDescriptor {
    ToolDescriptor {
        name: CHECK_BACKGROUND.to_owned(),
        description: "Report a background job's status and latest output, or with turn, a background agent turn's status and reply. wait_seconds (up to 120) waits for a job to finish first; omit job and turn to list every job and turn this session.".to_owned(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "job": {"type": "integer", "minimum": 1},
                "turn": {"type": "string", "description": "A background agent turn's id, such as job-1798739086383-127158-0."},
                "wait_seconds": {"type": "integer", "minimum": 0, "maximum": 120},
                "tail_lines": {"type": "integer", "minimum": 1, "maximum": MAX_TAIL_LINES}
            },
            "additionalProperties": false
        }),
        risk: RiskClass::ReadOnly,
        transport: ToolTransport::Native,
    }
}

fn stop_descriptor() -> ToolDescriptor {
    ToolDescriptor {
        name: STOP_BACKGROUND.to_owned(),
        description: "Stop a running background job and everything it started.".to_owned(),
        input_schema: json!({
            "type": "object",
            "properties": {"job": {"type": "integer", "minimum": 1}},
            "required": ["job"],
            "additionalProperties": false
        }),
        risk: RiskClass::ProcessExecution,
        transport: ToolTransport::Native,
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::path::PathBuf;
    use std::time::Duration;

    use crumb_agent::{AgentMode, CancellationToken, DenyAllApprovals, ToolHost};
    use serde_json::{Value, json};

    use super::{BackgroundJobs, JobStatus, StoppedBy, auto_after, register_background_tools};
    use crate::AgentShellConfig;

    fn shell_config() -> AgentShellConfig {
        AgentShellConfig {
            program: PathBuf::from("/bin/sh"),
            arguments: vec!["-c".into()],
            path: std::env::var_os("PATH"),
            command_rewriter: None,
            inherit_environment: false,
            sandbox: None,
            additional_directories: Vec::new(),
            network: crate::CommandNetwork::Any,
            max_output_bytes: 4096,
            timeout: Duration::from_secs(30),
        }
    }

    fn jobs(workspace: &std::path::Path, folder: PathBuf) -> BackgroundJobs {
        BackgroundJobs::new(workspace, shell_config(), folder).expect("jobs")
    }

    /// `run_shell` and the background tools, as a session registers them.
    fn session_host(workspace: &std::path::Path, board: &BackgroundJobs) -> ToolHost {
        let mut host = ToolHost::default();
        crate::register_shell_tool(&mut host, workspace, shell_config()).expect("shell");
        register_background_tools(&mut host, board.clone()).expect("tools");
        host
    }

    struct AllowAll;

    impl crumb_agent::ApprovalBroker for AllowAll {
        fn decide(
            &self,
            _request: &crumb_agent::ApprovalRequest,
            _arguments: &Value,
            _cancellation: &CancellationToken,
        ) -> crumb_agent::ApprovalDecision {
            crumb_agent::ApprovalDecision::AllowOnce
        }
    }

    fn call(host: &ToolHost, name: &str, arguments: &Value) -> crumb_agent::ToolOutput {
        host.call(
            name,
            arguments,
            AgentMode::Auto,
            &AllowAll,
            &CancellationToken::default(),
        )
        .expect("tool call")
    }

    #[test]
    fn jobs_start_report_output_and_finish() {
        let workspace = tempfile::tempdir().expect("workspace");
        let folder = workspace.path().join(".crumb/jobs");
        let board = jobs(workspace.path(), folder);
        let mut host = ToolHost::default();
        register_background_tools(&mut host, board.clone()).expect("tools");

        let started = call(
            &host,
            "start_background",
            &json!({"command": "echo building; sleep 0.3; echo done", "label": "build"}),
        );
        assert!(
            started.text.starts_with("Started job 1 (build)"),
            "{}",
            started.text
        );
        let finished = call(
            &host,
            "check_background",
            &json!({"job": 1, "wait_seconds": 10}),
        );
        assert!(
            finished.text.contains("job 1 · build · succeeded (exit 0)"),
            "{}",
            finished.text
        );
        assert!(finished.text.contains("building\ndone"));

        call(&host, "start_background", &json!({"command": "exit 3"}));
        let failed = call(
            &host,
            "check_background",
            &json!({"job": 2, "wait_seconds": 10}),
        );
        assert!(failed.is_error);
        assert!(failed.text.contains("failed (exit 3)"));
        let listing = call(&host, "check_background", &json!({}));
        assert!(
            listing.text.contains("- job 1: build · succeeded (exit 0)"),
            "{}",
            listing.text
        );
        let notes = board.take_status_notes();
        assert_eq!(notes.len(), 2, "{notes:?}");
        assert!(notes[0].contains("last: done"), "{}", notes[0]);
        assert!(notes[1].contains("failed (exit 3) after"), "{}", notes[1]);
        assert_eq!(board.take_status_notes().len(), 0, "each job is told once");
    }

    #[test]
    fn jobs_can_be_stopped_and_interrupted_jobs_are_reported_after_a_restart() {
        let workspace = tempfile::tempdir().expect("workspace");
        let folder = workspace.path().join(".crumb/jobs");
        {
            let board = jobs(workspace.path(), folder.clone());
            let mut host = ToolHost::default();
            register_background_tools(&mut host, board.clone()).expect("tools");
            call(
                &host,
                "start_background",
                &json!({"command": "sleep 30", "label": "server"}),
            );
            let stopped = call(&host, "stop_background", &json!({"job": 1}));
            assert!(
                stopped.text.contains("stopped by you with stop_background"),
                "{}",
                stopped.text
            );
            let record = &board.records()[0];
            assert!(matches!(
                record.status,
                JobStatus::Stopped {
                    by: Some(StoppedBy::Agent),
                    ..
                }
            ));
            assert_eq!(record.exit.as_deref(), Some("signal 9"));
            let notes = board.take_status_notes();
            assert_eq!(notes.len(), 1);
            assert!(notes[0].contains("stopped by Crumb after"), "{}", notes[0]);
            call(
                &host,
                "start_background",
                &json!({"command": "sleep 30", "label": "watch"}),
            );
        }
        // The first registry was dropped like a Crumb exit; a new one reads the manifest.
        let restored = jobs(workspace.path(), folder);
        let records = restored.records();
        assert_eq!(records.len(), 2);
        assert!(
            matches!(records[1].status, JobStatus::Stopped { ref reason, by: None } if reason == "Crumb exited")
        );
        assert!(
            restored
                .context_summary()
                .expect("summary")
                .contains("job 2: watch")
        );
    }

    #[test]
    fn the_user_can_stop_a_job_and_read_its_last_line() {
        let workspace = tempfile::tempdir().expect("workspace");
        let board = jobs(workspace.path(), workspace.path().join("j"));
        let mut host = ToolHost::default();
        register_background_tools(&mut host, board.clone()).expect("tools");
        call(
            &host,
            "start_background",
            &json!({"command": "echo first; echo second; sleep 30"}),
        );
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while board.last_output_line(1).as_deref() != Some("second") {
            assert!(std::time::Instant::now() < deadline, "no output");
            std::thread::sleep(Duration::from_millis(20));
        }
        let stopped = board.stop_by_user(1).expect("stop");
        assert!(matches!(
            stopped.status,
            JobStatus::Stopped { ref reason, by: Some(StoppedBy::User) } if reason == "stopped by the user"
        ));
        assert_eq!(stopped.last_lines, ["first", "second"]);
        assert!(stopped.runtime().is_some());
        let line = stopped.status_line();
        assert!(
            line.starts_with("job 1 · echo first; echo second; sleep 30 · stopped by you after"),
            "{line}"
        );
        assert!(line.ends_with("(signal 9) · last: second"), "{line}");
        // The user saw the stop; the agent learns of it in its next turn.
        assert_eq!(board.take_status_notes().len(), 0);
        let summary = board.context_summary().expect("summary");
        assert!(
            summary
                .contains("job 1: echo first; echo second; sleep 30 · stopped by the user after"),
            "{summary}"
        );
        assert!(summary.contains("do not assume it succeeded"), "{summary}");
        assert!(board.stop_by_user(7).is_err());
    }

    #[test]
    fn a_long_run_shell_command_moves_to_the_background_with_its_process_and_output() {
        let workspace = tempfile::tempdir().expect("workspace");
        let board = jobs(workspace.path(), workspace.path().join("j"));
        let host = session_host(workspace.path(), &board);
        let marker = workspace.path().join("finished");
        let moved = call(
            &host,
            "run_shell",
            &json!({
                "command": format!("echo before; sleep 2; echo after; touch '{}'", marker.display()),
                "background_after_seconds": 1
            }),
        );
        assert!(!moved.is_error, "{}", moved.text);
        assert!(
            moved.text.contains("because it passed the 1s limit"),
            "{}",
            moved.text
        );
        assert!(moved.text.contains("as job 1."), "{}", moved.text);
        assert!(moved.text.contains("check_background 1"), "{}", moved.text);
        assert!(moved.text.contains("before"), "{}", moved.text);
        let records = board.records();
        assert_eq!(records.len(), 1);
        assert!(records[0].moved);
        assert_eq!(records[0].status, JobStatus::Running, "not restarted");
        assert_eq!(board.foreground_commands().len(), 0);

        let finished = call(
            &host,
            "check_background",
            &json!({"job": 1, "wait_seconds": 30}),
        );
        assert!(
            finished.text.contains("succeeded (exit 0)"),
            "{}",
            finished.text
        );
        assert!(finished.text.contains("before\nafter"), "{}", finished.text);
        assert!(marker.exists(), "the same process carried on");
    }

    #[test]
    fn the_user_can_move_a_running_command_when_the_automatic_move_is_off() {
        let workspace = tempfile::tempdir().expect("workspace");
        let board = jobs(workspace.path(), workspace.path().join("j"));
        board.set_auto_background_after(0);
        let host = session_host(workspace.path(), &board);
        assert_eq!(board.move_to_background(None), 0, "nothing runs yet");
        let requester = {
            let board = board.clone();
            std::thread::spawn(move || {
                let deadline = std::time::Instant::now() + Duration::from_secs(20);
                while board.foreground_commands().is_empty() {
                    assert!(std::time::Instant::now() < deadline, "never started");
                    std::thread::sleep(Duration::from_millis(20));
                }
                let listed = board.foreground_commands();
                assert_eq!(listed[0].command, "echo started; sleep 30");
                assert_eq!(board.move_to_background(Some(listed[0].id)), 1);
            })
        };
        let moved = call(
            &host,
            "run_shell",
            &json!({"command": "echo started; sleep 30"}),
        );
        requester.join().expect("requester");
        assert!(
            moved
                .text
                .contains("moved to background at the user's request as job 1"),
            "{}",
            moved.text
        );
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while board.last_output_line(1).as_deref() != Some("started") {
            assert!(std::time::Instant::now() < deadline, "no output");
            std::thread::sleep(Duration::from_millis(20));
        }
        let stopped = board.stop_by_user(1).expect("stop");
        assert_eq!(stopped.last_lines, ["started"]);
        assert!(
            board
                .context_summary()
                .expect("summary")
                .contains("moved from run_shell")
        );
    }

    struct OneTurn;

    impl super::BackgroundTurns for OneTurn {
        fn lines(&self) -> Vec<String> {
            vec!["- turn job-7: finished after 41s · \"run sleep\"".to_owned()]
        }

        fn describe(&self, id: &str) -> Option<String> {
            (id == "job-7").then(|| "- turn job-7: finished\nreply:\ndone".to_owned())
        }

        fn ids(&self) -> Vec<String> {
            vec!["job-7".to_owned()]
        }
    }

    #[test]
    fn check_background_reports_background_turns_and_names_what_exists() {
        let workspace = tempfile::tempdir().expect("workspace");
        let board = jobs(workspace.path(), workspace.path().join("j"));
        let host = session_host(workspace.path(), &board);
        let missing = call(&host, "check_background", &json!({"job": 1}));
        assert!(missing.is_error);
        assert!(
            missing.text.contains("no background jobs or turns"),
            "{}",
            missing.text
        );
        board.set_background_turns(std::sync::Arc::new(OneTurn));
        let turn = call(&host, "check_background", &json!({"turn": "job-7"}));
        assert!(turn.text.ends_with("reply:\ndone"), "{}", turn.text);
        let wrong = call(&host, "check_background", &json!({"job": 1}));
        assert!(wrong.text.contains("(pass turn): job-7"), "{}", wrong.text);
        let listed = call(&host, "check_background", &json!({}));
        assert!(listed.text.contains("- turn job-7"), "{}", listed.text);
    }

    #[test]
    fn a_move_asked_before_the_command_starts_applies_when_it_starts() {
        let workspace = tempfile::tempdir().expect("workspace");
        let board = jobs(workspace.path(), workspace.path().join("j"));
        board.set_auto_background_after(0);
        let host = session_host(workspace.path(), &board);
        board.move_next_to_background();
        let moved = call(&host, "run_shell", &json!({"command": "sleep 30"}));
        assert!(
            moved
                .text
                .contains("moved to background at the user's request as job 1"),
            "{}",
            moved.text
        );
        board.stop_by_user(1).expect("stop");
        // The request is used once.
        let quick = call(&host, "run_shell", &json!({"command": "echo hi"}));
        assert!(
            !quick.text.contains("moved to background"),
            "{}",
            quick.text
        );
    }

    #[test]
    fn a_cancelled_early_move_does_not_move_a_later_command() {
        let workspace = tempfile::tempdir().expect("workspace");
        let board = jobs(workspace.path(), workspace.path().join("j"));
        let host = session_host(workspace.path(), &board);
        board.move_next_to_background();
        board.cancel_pending_move();
        let quick = call(&host, "run_shell", &json!({"command": "echo hi"}));
        assert!(
            !quick.text.contains("moved to background"),
            "{}",
            quick.text
        );
    }

    #[test]
    fn the_model_can_only_shorten_or_turn_off_the_automatic_move() {
        let seconds = Duration::from_secs;
        assert_eq!(auto_after(120, None), Some(seconds(120)));
        assert_eq!(auto_after(120, Some(5)), Some(seconds(5)));
        assert_eq!(auto_after(120, Some(600)), Some(seconds(120)));
        assert_eq!(auto_after(120, Some(0)), None);
        assert_eq!(auto_after(0, None), None);
        assert_eq!(auto_after(0, Some(5)), None);
    }

    #[test]
    fn starting_a_job_needs_approval() {
        let workspace = tempfile::tempdir().expect("workspace");
        let mut host = ToolHost::default();
        register_background_tools(
            &mut host,
            jobs(workspace.path(), workspace.path().join("j")),
        )
        .expect("tools");
        let denied = host.call(
            "start_background",
            &json!({"command": "echo hi"}),
            AgentMode::Auto,
            &DenyAllApprovals,
            &CancellationToken::default(),
        );
        assert!(denied.is_err());
    }
}
