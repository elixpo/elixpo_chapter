//! One running bot per token.
//!
//! `crumb discord serve` and the shell's background job may both start the
//! bot. Two Gateway sessions on one token would handle every event twice,
//! so whichever starts second refuses.
//!
//! The lock is `~/.crumb/discord/bot-<key>.lock`, where `<key>` is the
//! first 16 hex digits of a SHA-256 of the token: the token itself is never
//! written. The process holds an OS advisory lock on that file
//! ([`File::try_lock`]: `flock` on Unix, `LockFileEx` on Windows) for as
//! long as the bot runs. The OS drops the lock when the process exits, so a
//! crashed bot never leaves a stale lock behind and no pid check is needed;
//! that works the same on every platform.
//!
//! Who holds it is written to `bot-<key>.json` next to it (pid and start
//! time), for the refusal message. It is a separate file because Windows
//! locks are mandatory, so the locked file itself cannot be read by others.
//! The `.lock` file is never deleted: deleting it while another process has
//! it open could let two processes lock two different files.

use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::BotToken;

/// Held while the bot runs; dropping it releases the lock.
#[derive(Debug)]
pub(crate) struct InstanceLock {
    /// `None` only where the platform has no file locks.
    file: Option<File>,
    info: PathBuf,
}

/// The process that already runs the bot, as far as its info file says.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct Holder {
    pub pid: Option<u32>,
    /// Local time, `YYYY-MM-DD HH:MM:SS`.
    pub started: Option<String>,
}

impl Holder {
    /// The refusal shown by `crumb discord serve` and `/discord on`.
    pub(crate) fn refusal(&self) -> String {
        let pid = self
            .pid
            .map_or_else(|| "pid unknown".to_owned(), |pid| format!("pid {pid}"));
        let started = self
            .started
            .as_deref()
            .map_or_else(String::new, |started| format!(", started {started}"));
        format!(
            "Crumb's Discord bot is already running ({pid}{started}). Stop it first, or use /discord off in that shell."
        )
    }
}

/// The outcome of [`acquire`].
#[derive(Debug)]
pub(crate) enum Claim {
    Held(InstanceLock),
    Busy(Holder),
}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.info);
        // A child forked meanwhile shares the handle, so closing it may not unlock.
        if let Some(file) = &self.file {
            let _ = file.unlock();
        }
    }
}

/// A key for `token` that does not reveal it.
fn key(token: &BotToken) -> String {
    let digest = Sha256::digest(format!("crumb-discord-instance:{}", token.expose()));
    let mut hex = format!("{digest:x}");
    hex.truncate(16);
    hex
}

/// Claims the bot for `token` under `~/.crumb/discord/`.
///
/// # Errors
///
/// Fails when there is no home folder or the lock file cannot be created.
pub(crate) fn acquire(token: &BotToken) -> Result<Claim> {
    let directory = super::store::discord_dir().context("no home directory")?;
    acquire_in(&directory, token)
}

/// [`acquire`] in `directory`.
///
/// # Errors
///
/// Fails when the lock file cannot be created or locked.
pub(crate) fn acquire_in(directory: &Path, token: &BotToken) -> Result<Claim> {
    fs::create_dir_all(directory)
        .with_context(|| format!("could not create {}", directory.display()))?;
    let key = key(token);
    let path = directory.join(format!("bot-{key}.lock"));
    let info = directory.join(format!("bot-{key}.json"));
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .with_context(|| format!("could not open {}", path.display()))?;
    let file = match file.try_lock() {
        Ok(()) => Some(file),
        Err(TryLockError::WouldBlock) => return Ok(Claim::Busy(read_holder(&info))),
        // No file locks on this platform: run unguarded rather than not at all.
        Err(TryLockError::Error(error)) if error.kind() == ErrorKind::Unsupported => None,
        Err(TryLockError::Error(error)) => {
            return Err(error).with_context(|| format!("could not lock {}", path.display()));
        }
    };
    let holder = Holder {
        pid: Some(std::process::id()),
        started: Some(chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string()),
    };
    // Only for the message a second instance shows; failing to write it
    // does not matter.
    if let Ok(text) = serde_json::to_vec(&holder) {
        let _ = fs::write(&info, text);
    }
    Ok(Claim::Held(InstanceLock { file, info }))
}

fn read_holder(info: &Path) -> Holder {
    fs::read(info)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn token(text: &str) -> BotToken {
        BotToken::parse(text).expect("token")
    }

    #[test]
    fn a_second_instance_is_refused_with_the_holder() {
        let directory = tempfile::tempdir().expect("directory");
        let first = acquire_in(directory.path(), &token("abc.def")).expect("first");
        assert!(matches!(first, Claim::Held(_)));
        let Claim::Busy(holder) = acquire_in(directory.path(), &token("abc.def")).expect("second")
        else {
            panic!("the second instance must be refused");
        };
        assert_eq!(holder.pid, Some(std::process::id()));
        let message = holder.refusal();
        assert!(message.starts_with(&format!(
            "Crumb's Discord bot is already running (pid {}, started ",
            std::process::id()
        )));
        assert!(message.ends_with("Stop it first, or use /discord off in that shell."));
        drop(first);
    }

    #[test]
    fn released_on_drop() {
        let directory = tempfile::tempdir().expect("directory");
        let first = acquire_in(directory.path(), &token("abc.def")).expect("first");
        drop(first);
        let again = acquire_in(directory.path(), &token("abc.def")).expect("again");
        assert!(matches!(again, Claim::Held(_)));
    }

    #[test]
    fn a_leftover_lock_file_from_a_dead_process_is_taken_over() {
        let directory = tempfile::tempdir().expect("directory");
        let key = key(&token("abc.def"));
        // What a crashed bot leaves: both files, but no OS lock.
        fs::write(directory.path().join(format!("bot-{key}.lock")), "").expect("lock");
        fs::write(
            directory.path().join(format!("bot-{key}.json")),
            r#"{"pid":999999,"started":"2020-01-01 00:00:00"}"#,
        )
        .expect("info");
        let claim = acquire_in(directory.path(), &token("abc.def")).expect("claim");
        assert!(matches!(claim, Claim::Held(_)));
        let holder = read_holder(&directory.path().join(format!("bot-{key}.json")));
        assert_eq!(holder.pid, Some(std::process::id()));
    }

    #[test]
    fn other_tokens_do_not_conflict_and_the_token_is_not_written() {
        let directory = tempfile::tempdir().expect("directory");
        let one = acquire_in(directory.path(), &token("first.token")).expect("one");
        let two = acquire_in(directory.path(), &token("second.token")).expect("two");
        assert!(matches!(one, Claim::Held(_)));
        assert!(matches!(two, Claim::Held(_)));
        for entry in fs::read_dir(directory.path()).expect("list") {
            let entry = entry.expect("entry");
            let name = entry.file_name().to_string_lossy().into_owned();
            assert!(!name.contains("token"), "{name}");
            // Windows locks are mandatory: the held `.lock` files are empty
            // and cannot be read, so only the info files are checked.
            let path = entry.path();
            if !path
                .extension()
                .is_some_and(|extension| extension.eq_ignore_ascii_case("json"))
            {
                continue;
            }
            let body = fs::read_to_string(&path).expect("read");
            assert!(!body.contains("token"), "{body}");
        }
    }

    #[test]
    fn refusal_without_holder_details() {
        assert_eq!(
            Holder::default().refusal(),
            "Crumb's Discord bot is already running (pid unknown). Stop it first, or use /discord off in that shell."
        );
    }
}
