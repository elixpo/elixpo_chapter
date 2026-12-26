//! A lock file shared by every Crumb process of one project, for the Discord
//! state that `crumb discord serve` and the shell's background job may both
//! change: the drafts file and the digest ledger.
//!
//! The lock is an operating system lock on `<file>.lock`, so only one process
//! holds it and a process that dies releases it. The file itself stays: removing
//! it would let two processes lock different files of the same name.

use std::fs::{self, File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};

/// How long to wait for another process before giving up.
const WAIT: Duration = Duration::from_secs(5);
const POLL: Duration = Duration::from_millis(20);

/// Holds `<file>.lock` until dropped.
#[derive(Debug)]
pub(crate) struct FileLock {
    file: File,
}

impl FileLock {
    /// Takes the lock for `file`, waiting up to a few seconds for another
    /// process.
    ///
    /// # Errors
    ///
    /// Returns an error when the lock stays busy or cannot be created.
    pub(crate) fn acquire(file: &Path) -> Result<Self> {
        let path = lock_path(file);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .with_context(|| format!("could not create {}", parent.display()))?;
        }
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .with_context(|| format!("could not open {}", path.display()))?;
        let started = Instant::now();
        loop {
            match lock.try_lock() {
                Ok(()) => return Ok(Self { file: lock }),
                Err(TryLockError::WouldBlock) => {
                    if started.elapsed() >= WAIT {
                        bail!(
                            "{} is busy (another Crumb process holds {})",
                            file.display(),
                            path.display()
                        );
                    }
                    thread::sleep(POLL);
                }
                Err(TryLockError::Error(error)) => {
                    return Err(error)
                        .with_context(|| format!("could not lock {}", path.display()));
                }
            }
        }
    }
}

impl Drop for FileLock {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

fn lock_path(file: &Path) -> PathBuf {
    let mut name = file.file_name().unwrap_or_default().to_os_string();
    name.push(".lock");
    file.with_file_name(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_holder_at_a_time_and_released_on_drop() {
        let directory = tempfile::tempdir().expect("directory");
        let file = directory.path().join("state.json");
        let lock = FileLock::acquire(&file).expect("first");
        assert!(directory.path().join("state.json.lock").exists());
        let waiter = {
            let file = file.clone();
            thread::spawn(move || FileLock::acquire(&file).map(drop))
        };
        thread::sleep(Duration::from_millis(100));
        drop(lock);
        waiter
            .join()
            .expect("thread")
            .expect("second after release");
    }

    #[test]
    fn a_lock_file_nobody_holds_is_taken() {
        let directory = tempfile::tempdir().expect("directory");
        let file = directory.path().join("state.json");
        fs::write(directory.path().join("state.json.lock"), "999999").expect("left behind");
        FileLock::acquire(&file).expect("taken");
    }
}
