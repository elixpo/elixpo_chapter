//! The loop's live status, its stop request and its lock, kept under
//! `.crumb/research/` so `crumb research status|stop|log` and `/research`
//! can read them from another process.

use std::fs::OpenOptions;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

/// What a running or finished loop reports.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub(crate) struct ResearchStatus {
    pub branch: String,
    pub spec: String,
    pub metric_name: String,
    pub results: String,
    pub summary: String,
    pub process_id: u32,
    pub job_id: Option<String>,
    pub started_at_unix: u64,
    pub updated_at_unix: u64,
    /// `starting`, `baseline`, `agent turn`, `experiment` or `finished`.
    pub phase: String,
    /// The experiment running now, or the last one.
    pub experiment: u32,
    pub experiments_run: u32,
    pub kept: u32,
    pub discarded: u32,
    pub baseline: Option<f64>,
    pub best: Option<f64>,
    pub finished: bool,
    pub stop_reason: Option<String>,
    /// Whether the experiment command's network rule is enforced on this
    /// machine, as `crumb research status` shows it.
    #[serde(default)]
    pub network: String,
    /// Things the user should know, such as a spec edited during the run.
    pub notes: Vec<String>,
}

impl ResearchStatus {
    /// Time since the loop started.
    pub(crate) fn elapsed(&self) -> Duration {
        let end = if self.finished {
            self.updated_at_unix
        } else {
            unix_now()
        };
        Duration::from_secs(end.saturating_sub(self.started_at_unix))
    }

    /// One line for a status bar or the running view: experiment, best
    /// metric, elapsed time.
    pub(crate) fn line(&self) -> String {
        let best = self
            .best
            .map_or_else(|| "-".to_owned(), |best| format!("{best}"));
        let state = if self.finished {
            "finished"
        } else {
            self.phase.as_str()
        };
        format!(
            "research {} · {state} · experiment {} · best {} {best} · {}",
            self.branch,
            self.experiment,
            self.metric_name,
            elapsed_text(self.elapsed())
        )
    }

    /// Adds a note once.
    pub(crate) fn note(&mut self, note: String) {
        if !self.notes.contains(&note) {
            self.notes.push(note);
        }
    }
}

/// `1h04m`, `12m05s`, `9s`.
pub(crate) fn elapsed_text(elapsed: Duration) -> String {
    let seconds = elapsed.as_secs();
    let (hours, minutes, seconds) = (seconds / 3_600, seconds / 60 % 60, seconds % 60);
    if hours > 0 {
        format!("{hours}h{minutes:02}m")
    } else if minutes > 0 {
        format!("{minutes}m{seconds:02}s")
    } else {
        format!("{seconds}s")
    }
}

pub(crate) fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

/// `.crumb/research` in the workspace.
pub(crate) fn state_dir(workspace: &Path) -> PathBuf {
    workspace.join(".crumb").join("research")
}

fn status_path(workspace: &Path) -> PathBuf {
    state_dir(workspace).join("status.json")
}

fn stop_path(workspace: &Path) -> PathBuf {
    state_dir(workspace).join("stop")
}

fn lock_path(workspace: &Path) -> PathBuf {
    state_dir(workspace).join("lock")
}

/// The status file of one loop. Every change is written at once, through a
/// temporary file, so readers never see half a file.
pub(crate) struct StatusFile {
    path: Option<PathBuf>,
    pub status: ResearchStatus,
}

impl StatusFile {
    pub(crate) fn new(workspace: &Path, status: ResearchStatus) -> Self {
        Self {
            path: Some(status_path(workspace)),
            status,
        }
    }

    /// A status kept in memory only, for tests.
    #[cfg(test)]
    pub(crate) fn in_memory(status: ResearchStatus) -> Self {
        Self { path: None, status }
    }

    /// Applies `change` and saves the result.
    pub(crate) fn update(&mut self, change: impl FnOnce(&mut ResearchStatus)) -> Result<()> {
        change(&mut self.status);
        self.status.updated_at_unix = unix_now();
        let Some(path) = &self.path else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).context("cannot create .crumb/research")?;
        }
        let temporary = path.with_extension("json.tmp");
        std::fs::write(&temporary, serde_json::to_vec_pretty(&self.status)?)
            .context("cannot write the research status")?;
        std::fs::rename(&temporary, path).context("cannot write the research status")
    }
}

/// The last loop's status in `workspace`, if any.
pub(crate) fn read_status(workspace: &Path) -> Option<ResearchStatus> {
    let bytes = std::fs::read(status_path(workspace)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// One line about the running loop in `workspace`, or `None` when no loop
/// is running there.
///
/// Hook for the running view (PR #660): register this with
/// `RunningBoard::register` so the loop shows next to agents and jobs.
/// `/research` prints it today.
pub(crate) fn running_line(workspace: &Path) -> Option<String> {
    read_status(workspace)
        .filter(|status| !status.finished)
        .map(|status| status.line())
}

/// Asks the loop in `workspace` to stop after its current step.
pub(crate) fn request_stop(workspace: &Path) -> Result<()> {
    std::fs::create_dir_all(state_dir(workspace)).context("cannot create .crumb/research")?;
    std::fs::write(stop_path(workspace), b"stop\n").context("cannot write the stop request")
}

pub(crate) fn stop_requested(workspace: &Path) -> bool {
    stop_path(workspace).exists()
}

pub(crate) fn clear_stop(workspace: &Path) {
    let _ = std::fs::remove_file(stop_path(workspace));
}

/// Held while a loop runs, so two loops never share a working tree.
///
/// The lock file is created with `create_new`, so of two starts only one
/// gets it. A background start takes it before it creates the job, names
/// the job in it and hands it over; the worker then adopts it with
/// [`LoopLock::adopt`]. The file holds `pid <n>`, the process of the loop,
/// or `job <id>` while the lock waits for that job's worker. A lock whose
/// holder is gone is taken over (see [`lock_is_stale`]).
pub(crate) struct LoopLock {
    path: PathBuf,
    /// Whether dropping the lock removes the file.
    release: bool,
}

/// How long a lock may wait for its job's worker to adopt it before it
/// counts as stale. A worker adopts it as soon as it starts, well within
/// a second.
const HANDOFF_GRACE: Duration = Duration::from_secs(120);
/// Tries at taking over a stale lock before giving up.
const TAKEOVER_ATTEMPTS: usize = 3;

/// Who a lock file names.
#[derive(Debug, Eq, PartialEq)]
enum Holder {
    /// `pid <n>`: the process running the loop. A bare number is read the
    /// same way.
    Process(u32),
    /// `job <id>`: waiting for that job's worker.
    Job,
    /// Empty (being written) or unreadable.
    Unknown,
}

fn parse_holder(text: &str) -> Holder {
    let text = text.trim();
    if text.starts_with("job ") {
        return Holder::Job;
    }
    text.strip_prefix("pid ")
        .unwrap_or(text)
        .parse()
        .map_or(Holder::Unknown, Holder::Process)
}

/// Whether process `pid` is known to have exited. Only Linux can tell
/// without `unsafe` or a new crate, from `/proc/<pid>`; elsewhere, or when
/// `/proc` is not mounted, the process is taken to be running. A reused
/// pid also reads as running, which only keeps a stale lock.
fn process_exited(pid: u32) -> bool {
    let procfs = Path::new("/proc");
    cfg!(target_os = "linux")
        && procfs.join("self").exists()
        && !procfs.join(pid.to_string()).exists()
}

/// Whether the lock file at `path`, holding `holder`, was left behind:
///
/// - `pid <n>`: that process has exited (Linux only, see
///   [`process_exited`]);
/// - `job <id>`: no worker adopted it within [`HANDOFF_GRACE`] of the
///   hand-off, judged by the file's modification time, on every system;
/// - anything else (an empty file being written, unknown text): never.
fn lock_is_stale(path: &Path, holder: &str) -> bool {
    match parse_holder(holder) {
        Holder::Process(pid) => process_exited(pid),
        Holder::Job => std::fs::metadata(path)
            .and_then(|metadata| metadata.modified())
            .ok()
            .and_then(|modified| modified.elapsed().ok())
            .is_some_and(|age| age > HANDOFF_GRACE),
        Holder::Unknown => false,
    }
}

/// Moves the stale lock at `path` aside so `create_new` can be tried again,
/// and reports whether that may go ahead. Renaming is atomic, so of two
/// starts that both found it stale only one moves it. The other may move a
/// fresh lock the first one just created instead: its text then differs
/// from `stale`, so it is linked back (only if nothing took its place) and
/// this start gives up.
fn move_stale_lock(path: &Path, stale: &str) -> bool {
    let aside = path.with_extension(format!("stale-{}", std::process::id()));
    if std::fs::rename(path, &aside).is_err() {
        // Already gone: `create_new` decides.
        return true;
    }
    let moved = std::fs::read_to_string(&aside).unwrap_or_default();
    let ours = moved == stale;
    if !ours {
        let _ = std::fs::hard_link(&aside, path);
    }
    let _ = std::fs::remove_file(&aside);
    ours
}

/// What the lock file holds while it waits for the worker of `job_id`.
fn job_holder(job_id: &str) -> String {
    format!("job {job_id}")
}

impl LoopLock {
    /// Takes the lock, taking over a stale one (see [`lock_is_stale`]).
    ///
    /// # Errors
    ///
    /// Returns an error when another loop holds the lock.
    pub(crate) fn acquire(workspace: &Path) -> Result<Self> {
        std::fs::create_dir_all(state_dir(workspace)).context("cannot create .crumb/research")?;
        let path = lock_path(workspace);
        for _ in 0..TAKEOVER_ATTEMPTS {
            match OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(mut file) => return Self::claim(path, &mut file),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    // Gone since: the loop ended, so try again.
                    let Ok(holder) = std::fs::read_to_string(&path) else {
                        continue;
                    };
                    if !(lock_is_stale(&path, &holder) && move_stale_lock(&path, &holder)) {
                        bail!(
                            "another research loop is running in this folder (lock holder: {}); see `crumb research status`. A lock left by a loop that exited is taken over on Linux, and one whose worker never started after {} seconds on every system; if no loop is running, delete {}",
                            holder.trim(),
                            HANDOFF_GRACE.as_secs(),
                            path.display()
                        );
                    }
                }
                Err(error) => return Err(error).context("cannot create the research lock"),
            }
        }
        bail!(
            "cannot take over the stale research lock {}; delete it if no loop is running",
            path.display()
        )
    }

    /// Writes this process into a lock file just created.
    fn claim(path: PathBuf, file: &mut std::fs::File) -> Result<Self> {
        let lock = Self {
            path,
            release: true,
        };
        writeln!(file, "pid {}", std::process::id()).context("cannot write the research lock")?;
        Ok(lock)
    }

    /// Names the background job that will run the loop, so its worker can
    /// adopt the lock.
    ///
    /// # Errors
    ///
    /// Returns an error when the lock file cannot be written.
    pub(crate) fn assign_job(&self, job_id: &str) -> Result<()> {
        std::fs::write(&self.path, format!("{}\n", job_holder(job_id)))
            .context("cannot write the research lock")
    }

    /// Leaves the lock in place for the worker of the job it names.
    pub(crate) fn hand_off(mut self) {
        self.release = false;
    }

    /// Takes over the lock a background start handed to the worker of
    /// `job_id`.
    ///
    /// # Errors
    ///
    /// Returns an error when the lock is missing or not waiting for that
    /// job.
    pub(crate) fn adopt(workspace: &Path, job_id: &str) -> Result<Self> {
        let path = lock_path(workspace);
        let holder = std::fs::read_to_string(&path).unwrap_or_default();
        if holder.trim() != job_holder(job_id) {
            bail!(
                "research job {job_id} does not hold the research lock in {}",
                workspace.display()
            );
        }
        let lock = Self {
            path,
            release: true,
        };
        std::fs::write(&lock.path, format!("pid {}\n", std::process::id()))
            .context("cannot write the research lock")?;
        Ok(lock)
    }

    /// Whether a loop holds the lock in `workspace`; a stale lock does not
    /// count.
    pub(crate) fn held(workspace: &Path) -> bool {
        let path = lock_path(workspace);
        std::fs::read_to_string(&path).is_ok_and(|holder| !lock_is_stale(&path, &holder))
    }
}

impl Drop for LoopLock {
    fn drop(&mut self) {
        if self.release {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::{
        LoopLock, ResearchStatus, StatusFile, clear_stop, elapsed_text, read_status, request_stop,
        running_line, stop_requested,
    };

    #[test]
    fn status_round_trips_and_reports_one_line() {
        let workspace = tempfile::tempdir().expect("workspace");
        let mut file = StatusFile::new(
            workspace.path(),
            ResearchStatus {
                branch: "research/x".to_owned(),
                metric_name: "val_bpb".to_owned(),
                phase: "experiment".to_owned(),
                started_at_unix: super::unix_now(),
                ..ResearchStatus::default()
            },
        );
        file.update(|status| {
            status.experiment = 7;
            status.best = Some(0.98);
        })
        .expect("saved");
        let read = read_status(workspace.path()).expect("readable");
        assert_eq!(read, file.status);
        let line = running_line(workspace.path()).expect("running");
        assert!(line.contains("experiment 7"), "{line}");
        assert!(line.contains("best val_bpb 0.98"), "{line}");
        file.update(|status| status.finished = true).expect("saved");
        assert_eq!(running_line(workspace.path()), None);
    }

    #[test]
    fn stop_requests_and_the_lock_are_files() {
        let workspace = tempfile::tempdir().expect("workspace");
        assert!(!stop_requested(workspace.path()));
        request_stop(workspace.path()).expect("stop");
        assert!(stop_requested(workspace.path()));
        clear_stop(workspace.path());
        assert!(!stop_requested(workspace.path()));

        let lock = LoopLock::acquire(workspace.path()).expect("first lock");
        assert!(LoopLock::held(workspace.path()));
        assert!(LoopLock::acquire(workspace.path()).is_err());
        drop(lock);
        assert!(LoopLock::acquire(workspace.path()).is_ok());
    }

    #[test]
    fn a_background_start_hands_the_lock_to_its_worker_only() {
        let workspace = tempfile::tempdir().expect("workspace");
        let launcher = LoopLock::acquire(workspace.path()).expect("launcher lock");
        // A second start racing the first cannot get the lock.
        assert!(LoopLock::acquire(workspace.path()).is_err());
        launcher.assign_job("job-1").expect("job named");
        launcher.hand_off();
        assert!(LoopLock::held(workspace.path()));
        assert!(LoopLock::acquire(workspace.path()).is_err());
        assert!(LoopLock::adopt(workspace.path(), "job-2").is_err());

        let worker = LoopLock::adopt(workspace.path(), "job-1").expect("worker adopts");
        assert!(LoopLock::held(workspace.path()));
        // Once adopted, the lock names the worker's process, not the job.
        assert!(LoopLock::adopt(workspace.path(), "job-1").is_err());
        drop(worker);
        assert!(!LoopLock::held(workspace.path()));

        let missing = LoopLock::adopt(workspace.path(), "job-1");
        assert!(missing.is_err());
        assert!(!LoopLock::held(workspace.path()));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_lock_naming_an_exited_process_is_taken_over() {
        let workspace = tempfile::tempdir().expect("workspace");
        std::fs::create_dir_all(super::state_dir(workspace.path())).expect("state folder");
        let path = super::lock_path(workspace.path());
        // Above any Linux `pid_max` (at most 2^22), so never running.
        std::fs::write(&path, "pid 4294967294\n").expect("stale lock");
        assert!(!LoopLock::held(workspace.path()));

        let lock = LoopLock::acquire(workspace.path()).expect("stale lock taken over");
        let holder = std::fs::read_to_string(&path).expect("lock file");
        assert_eq!(holder.trim(), format!("pid {}", std::process::id()));
        // A lock naming a running process is never taken over.
        assert!(LoopLock::acquire(workspace.path()).is_err());
        drop(lock);
        let leftovers = std::fs::read_dir(super::state_dir(workspace.path()))
            .expect("state folder")
            .count();
        assert_eq!(leftovers, 0);
    }

    #[test]
    fn a_hand_off_no_worker_adopted_expires() {
        let workspace = tempfile::tempdir().expect("workspace");
        let launcher = LoopLock::acquire(workspace.path()).expect("launcher lock");
        launcher.assign_job("job-1").expect("job named");
        launcher.hand_off();
        assert!(LoopLock::acquire(workspace.path()).is_err());

        // Older than `HANDOFF_GRACE` (two minutes).
        let old = std::time::SystemTime::now()
            .checked_sub(Duration::from_secs(600))
            .expect("ten minutes ago");
        std::fs::File::options()
            .write(true)
            .open(super::lock_path(workspace.path()))
            .and_then(|file| file.set_modified(old))
            .expect("lock aged");
        assert!(!LoopLock::held(workspace.path()));
        let lock = LoopLock::acquire(workspace.path()).expect("expired hand-off taken over");
        assert!(LoopLock::adopt(workspace.path(), "job-1").is_err());
        drop(lock);
    }

    #[test]
    fn lock_holders_are_parsed() {
        use super::{Holder, parse_holder};
        assert_eq!(parse_holder("pid 42\n"), Holder::Process(42));
        assert_eq!(parse_holder("42"), Holder::Process(42));
        assert_eq!(parse_holder("job abc"), Holder::Job);
        assert_eq!(parse_holder(""), Holder::Unknown);
        assert_eq!(parse_holder("pid x"), Holder::Unknown);
    }

    #[test]
    fn elapsed_time_is_short() {
        assert_eq!(elapsed_text(Duration::from_secs(9)), "9s");
        assert_eq!(elapsed_text(Duration::from_secs(725)), "12m05s");
        assert_eq!(elapsed_text(Duration::from_mins(64)), "1h04m");
    }
}
