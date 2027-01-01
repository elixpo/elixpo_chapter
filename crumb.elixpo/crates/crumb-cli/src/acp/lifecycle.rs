//! How long `crumb acp` lives, and which process has a session open.
//!
//! An editor starts `crumb acp` and talks to it over a pipe. When the editor
//! closes that pipe, standard input reaches its end and the server stops: a
//! running turn is cancelled, the session is saved as the turn ends, and the
//! locks below are released. An editor whose host process can die while the
//! pipe stays open (a child of the editor that inherited it, for example)
//! also passes its own process id, with `--parent-pid <pid>` or
//! [`PARENT_PID_ENV`]. A small thread checks every [`PARENT_POLL`] that the
//! process still runs and, once it is gone, stops the server the same way.
//! On Linux the check reads `/proc/<pid>/stat` and compares the start time,
//! so a reused process id does not count as the editor. On other Unix
//! systems it only works when the given process is this one's parent, by
//! watching for the parent to change. Elsewhere only the end of standard
//! input stops the server.
//!
//! While a session is open, its folder holds `acp.lock`, locked by this
//! process and naming it (`{pid, parentPid, startedAt}`). A second process
//! that loads or resumes the same session waits up to [`LOCK_WAIT`] for the
//! first one to stop, then answers [`SESSION_BUSY`]. The operating system
//! drops the lock however the process ends, so a lock file left behind
//! never blocks anyone. The file itself is kept: removing it could let two
//! processes lock two different files of the same name.

use std::fmt;
use std::fs::{File, OpenOptions, TryLockError};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc::Sender;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::Incoming;

/// The editor's process id, as an alternative to `--parent-pid`.
pub(crate) const PARENT_PID_ENV: &str = "CRUMB_ACP_PARENT_PID";
/// How often the editor's process is checked.
pub(crate) const PARENT_POLL: Duration = Duration::from_secs(2);
/// The lock file in a session's folder.
pub(crate) const LOCK_FILE: &str = "acp.lock";
/// How long `session/load` and `session/resume` wait for another process
/// to let go of the session.
pub(crate) const LOCK_WAIT: Duration = Duration::from_secs(10);
const LOCK_POLL: Duration = Duration::from_millis(100);
/// The error code of a session open in another Crumb process (JSON-RPC's
/// range for server errors).
pub(crate) const SESSION_BUSY: i64 = -32011;
/// The `_meta` key in the error's `data` naming what went wrong.
pub(crate) const ERROR_META: &str = "com.elixpo.crumb/error";
/// Its value for [`SESSION_BUSY`].
pub(crate) const SESSION_BUSY_META: &str = "session_busy";

/// Reads a process id given on the command line or in the environment.
pub(crate) fn parse_parent_pid(text: &str) -> Option<u32> {
    text.trim().parse::<u32>().ok().filter(|pid| *pid > 0)
}

/// The process id in [`PARENT_PID_ENV`]. A value that is not one is
/// ignored with a warning, so a stray variable never stops the server.
pub(crate) fn parent_from_env() -> Option<u32> {
    let value = std::env::var(PARENT_PID_ENV).ok()?;
    if value.trim().is_empty() {
        return None;
    }
    let pid = parse_parent_pid(&value);
    if pid.is_none() {
        eprintln!("crumb acp: {PARENT_PID_ENV} is not a process id; ignoring it");
    }
    pid
}

/// Sends [`Incoming::Hangup`] once process `pid` is gone. Where that cannot
/// be checked, says so and relies on the end of standard input.
pub(crate) fn watch_parent(pid: u32, hangup: Sender<Incoming>) {
    let alive = match parent_check(pid) {
        Ok(alive) => alive,
        Err(reason) => {
            eprintln!("crumb acp: not watching process {pid}: {reason}");
            return;
        }
    };
    let spawned = std::thread::Builder::new()
        .name("acp-parent-watch".to_owned())
        .spawn(move || {
            while alive() {
                std::thread::sleep(PARENT_POLL);
            }
            eprintln!("crumb acp: process {pid} has ended; stopping");
            let _ = hangup.send(Incoming::Hangup);
        });
    if let Err(error) = spawned {
        eprintln!("crumb acp: not watching process {pid}: {error}");
    }
}

type Alive = Box<dyn Fn() -> bool + Send>;

#[cfg(target_os = "linux")]
fn parent_check(pid: u32) -> Result<Alive, &'static str> {
    let started = running_since(pid).ok_or("it is not running")?;
    Ok(Box::new(move || {
        running_since(pid).as_deref() == Some(started.as_str())
    }))
}

#[cfg(all(unix, not(target_os = "linux")))]
fn parent_check(pid: u32) -> Result<Alive, &'static str> {
    if std::os::unix::process::parent_id() != pid {
        return Err("it is not this process's parent; only the end of input is watched");
    }
    Ok(Box::new(move || std::os::unix::process::parent_id() == pid))
}

#[cfg(not(unix))]
fn parent_check(_pid: u32) -> Result<Alive, &'static str> {
    Err("not supported on this system; only the end of input is watched")
}

/// The start time of `pid` from `/proc`, while it runs and is not a zombie.
#[cfg(target_os = "linux")]
fn running_since(pid: u32) -> Option<String> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let (state, started) = parse_stat(&stat)?;
    (state != 'Z' && state != 'X').then(|| started.to_owned())
}

/// The state and start time in a `/proc/<pid>/stat` line. The command name
/// in parentheses may itself contain spaces and parentheses, so fields are
/// counted from the last `)`: state is the third field, start time the
/// twenty-second.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_stat(stat: &str) -> Option<(char, &str)> {
    let rest = stat.get(stat.rfind(')')? + 1..)?;
    let mut fields = rest.split_whitespace();
    let state = fields.next()?.chars().next()?;
    let started = fields.nth(18)?;
    Some((state, started))
}

/// Who holds a session, as written in its lock file.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LockOwner {
    pub pid: u32,
    #[serde(default)]
    pub parent_pid: Option<u32>,
    /// Milliseconds since the Unix epoch.
    pub started_at: u64,
}

impl LockOwner {
    /// This process, started now for the editor `parent_pid`.
    pub(crate) fn current(parent_pid: Option<u32>) -> Self {
        let started_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |elapsed| {
                u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
            });
        Self {
            pid: std::process::id(),
            parent_pid,
            started_at,
        }
    }
}

/// This process's hold on one session; released when dropped, or by the
/// operating system when the process ends.
#[derive(Debug)]
pub(crate) struct SessionLock {
    _file: File,
}

/// A session another live Crumb process has open.
#[derive(Debug, Eq, PartialEq)]
pub(crate) struct SessionBusy {
    /// The other process, when its lock file could be read.
    pub pid: Option<u32>,
}

impl fmt::Display for SessionBusy {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("session is open in another Crumb process")?;
        match self.pid {
            Some(pid) => write!(formatter, " (pid {pid})"),
            None => Ok(()),
        }
    }
}

impl std::error::Error for SessionBusy {}

/// The `data` of a [`SESSION_BUSY`] error.
pub(crate) fn busy_data(pid: Option<u32>) -> Value {
    json!({"_meta": {ERROR_META: SESSION_BUSY_META, "pid": pid}})
}

/// The folder of `session` under `root`, when the id is one plain name.
/// Anything else (`..`, separators, an empty id) gets no lock file.
pub(crate) fn session_folder(root: &Path, session: &str) -> Option<PathBuf> {
    let mut components = Path::new(session).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(name)), None) if name == session => Some(root.join(session)),
        _ => None,
    }
}

/// Locks the session in `folder` for `owner`, waiting up to `wait` for
/// another process to let go of it. A folder that does not exist, or a
/// file system without locks, gives `None` with a warning: the session
/// still opens, unguarded, as before locks existed.
pub(crate) fn lock_session(
    folder: &Path,
    owner: &LockOwner,
    wait: Duration,
) -> Result<Option<SessionLock>, SessionBusy> {
    if !folder.is_dir() {
        return Ok(None);
    }
    let path = folder.join(LOCK_FILE);
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = match options.open(&path) {
        Ok(file) => file,
        Err(error) => {
            eprintln!("crumb acp: session lock unavailable: {error}");
            return Ok(None);
        }
    };
    let deadline = Instant::now() + wait;
    loop {
        match file.try_lock() {
            Ok(()) => break,
            Err(TryLockError::WouldBlock) => {}
            Err(TryLockError::Error(error)) => {
                eprintln!("crumb acp: session lock unavailable: {error}");
                return Ok(None);
            }
        }
        let now = Instant::now();
        if now >= deadline {
            return Err(SessionBusy { pid: holder(&path) });
        }
        std::thread::sleep(LOCK_POLL.min(deadline - now));
    }
    if let Err(error) = serde_json::to_vec(owner)
        .map_err(std::io::Error::other)
        .and_then(|bytes| rewrite(&mut file, &bytes))
    {
        // The lock holds either way; only the name in the file is missing.
        eprintln!("crumb acp: session lock not written: {error}");
    }
    Ok(Some(SessionLock { _file: file }))
}

/// The process named in a held lock file. On Windows a held lock also
/// blocks reading, so this is `None` there.
fn holder(path: &Path) -> Option<u32> {
    let mut text = String::new();
    File::open(path).ok()?.read_to_string(&mut text).ok()?;
    serde_json::from_str::<LockOwner>(&text)
        .ok()
        .map(|owner| owner.pid)
}

fn rewrite(file: &mut File, bytes: &[u8]) -> std::io::Result<()> {
    file.set_len(0)?;
    file.seek(SeekFrom::Start(0))?;
    file.write_all(bytes)?;
    file.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owner(pid: u32) -> LockOwner {
        LockOwner {
            pid,
            parent_pid: Some(7),
            started_at: 1,
        }
    }

    fn session_dir(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!(
            "crumb-acp-lock-{name}-{}-{}",
            std::process::id(),
            LockOwner::current(None).started_at
        ));
        std::fs::create_dir_all(&folder).unwrap();
        folder
    }

    #[test]
    fn parent_pids_are_positive_integers() {
        assert_eq!(parse_parent_pid("4242"), Some(4242));
        assert_eq!(parse_parent_pid(" 17\n"), Some(17));
        assert_eq!(parse_parent_pid("0"), None);
        assert_eq!(parse_parent_pid("-3"), None);
        assert_eq!(parse_parent_pid("abc"), None);
        assert_eq!(parse_parent_pid(""), None);
    }

    #[test]
    fn stat_lines_give_state_and_start_time() {
        let line =
            "1234 (code (helper) x) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 987654 19";
        assert_eq!(parse_stat(line), Some(('S', "987654")));
        assert_eq!(parse_stat("1234 (short) Z 1 2"), None);
        assert_eq!(parse_stat("garbage"), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn this_process_counts_as_running() {
        let alive = parent_check(std::process::id()).unwrap();
        assert!(alive());
        assert!(running_since(u32::MAX).is_none());
        assert!(parent_check(u32::MAX).is_err());
    }

    #[test]
    fn session_folders_take_only_plain_names() {
        let root = Path::new("root");
        assert_eq!(session_folder(root, "abc-1"), Some(root.join("abc-1")));
        assert_eq!(session_folder(root, ".."), None);
        assert_eq!(session_folder(root, "a/b"), None);
        assert_eq!(session_folder(root, ""), None);
    }

    #[test]
    fn a_held_session_is_busy_until_released() {
        let folder = session_dir("held");
        let first = lock_session(&folder, &owner(11), Duration::ZERO)
            .unwrap()
            .expect("locks are available");
        let busy = lock_session(&folder, &owner(12), Duration::ZERO).unwrap_err();
        #[cfg(unix)]
        assert_eq!(busy, SessionBusy { pid: Some(11) });
        assert!(
            busy.to_string()
                .starts_with("session is open in another Crumb process")
        );
        drop(first);
        let second = lock_session(&folder, &owner(12), Duration::ZERO).unwrap();
        assert!(second.is_some());
        drop(second);
        let written = std::fs::read_to_string(folder.join(LOCK_FILE)).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&written).unwrap(),
            json!({"pid": 12, "parentPid": 7, "startedAt": 1})
        );
        let _ = std::fs::remove_dir_all(folder);
    }

    #[test]
    fn loading_waits_for_the_old_process_to_let_go() {
        let folder = session_dir("wait");
        let held = lock_session(&folder, &owner(21), Duration::ZERO)
            .unwrap()
            .expect("locks are available");
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            drop(held);
        });
        let started = Instant::now();
        let lock = lock_session(&folder, &owner(22), Duration::from_secs(5)).unwrap();
        assert!(lock.is_some());
        assert!(started.elapsed() >= Duration::from_millis(200));
        release.join().unwrap();
        let _ = std::fs::remove_dir_all(folder);
    }

    #[test]
    fn loading_gives_up_after_the_wait() {
        let folder = session_dir("timeout");
        let _held = lock_session(&folder, &owner(31), Duration::ZERO)
            .unwrap()
            .expect("locks are available");
        let started = Instant::now();
        let busy = lock_session(&folder, &owner(32), Duration::from_millis(250));
        assert!(busy.is_err());
        assert!(started.elapsed() >= Duration::from_millis(250));
        let _ = std::fs::remove_dir_all(folder);
    }

    #[test]
    fn a_missing_folder_is_not_created() {
        let folder = std::env::temp_dir().join(format!("crumb-acp-none-{}", std::process::id()));
        assert!(
            lock_session(&folder, &owner(1), Duration::ZERO)
                .unwrap()
                .is_none()
        );
        assert!(!folder.exists());
    }

    #[test]
    fn busy_errors_carry_the_meta_code() {
        assert_eq!(
            busy_data(Some(5)),
            json!({"_meta": {"com.elixpo.crumb/error": "session_busy", "pid": 5}})
        );
        assert_eq!(
            SessionBusy { pid: Some(5) }.to_string(),
            "session is open in another Crumb process (pid 5)"
        );
    }
}
