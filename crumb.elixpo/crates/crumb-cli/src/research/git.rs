//! The git steps of a research loop. Git keeps the record: improvements are
//! commits on the research branch, regressions are restored from `HEAD`.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, bail};

/// Runs `git` in `root` and returns its standard output.
fn git(root: &Path, arguments: &[&str]) -> Result<String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        // File names are never read as patterns.
        .arg("--literal-pathspecs")
        .args(arguments)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .output()
        .context("failed to run git; is it installed?")?;
    if !output.status.success() {
        bail!(
            "git {} failed: {}",
            arguments.first().copied().unwrap_or_default(),
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// The repository's top-level folder for `cwd`.
///
/// # Errors
///
/// Returns an error outside a git repository.
pub(crate) fn toplevel(cwd: &Path) -> Result<PathBuf> {
    let top = git(cwd, &["rev-parse", "--show-toplevel"])
        .context("a research loop needs a git repository")?;
    std::fs::canonicalize(top.trim()).context("cannot resolve the repository folder")
}

/// Every changed, deleted or untracked path, relative to `root`, with `/`
/// separators. Both sides of a rename are listed.
pub(crate) fn changed_paths(root: &Path) -> Result<Vec<String>> {
    let status = git(
        root,
        &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    )?;
    let mut paths = Vec::new();
    let mut entries = status.split('\0').filter(|entry| !entry.is_empty());
    while let Some(entry) = entries.next() {
        let (code, path) = entry.split_at_checked(3).unwrap_or(("", entry));
        paths.push(path.to_owned());
        let renamed = code.starts_with(['R', 'C']) || matches!(code.get(1..2), Some("R" | "C"));
        if renamed && let Some(original) = entries.next() {
            paths.push(original.to_owned());
        }
    }
    paths.sort();
    paths.dedup();
    Ok(paths)
}

/// Switches to `branch`, creating it from `HEAD` when it does not exist.
pub(crate) fn switch_branch(root: &Path, branch: &str) -> Result<()> {
    let reference = format!("refs/heads/{branch}");
    if git(root, &["rev-parse", "--verify", "--quiet", &reference]).is_ok() {
        git(root, &["switch", "--quiet", branch])?;
    } else {
        git(root, &["switch", "--quiet", "--create", branch])?;
    }
    Ok(())
}

/// Commits exactly `paths` (additions, edits and deletions) and returns the
/// short commit id. Research commits are unsigned so an overnight loop never
/// waits on a passphrase prompt.
pub(crate) fn commit(root: &Path, paths: &[String], message: &str) -> Result<String> {
    if paths.is_empty() {
        bail!("nothing to commit");
    }
    let mut add = vec!["add", "--all", "--"];
    add.extend(paths.iter().map(String::as_str));
    git(root, &add)?;
    let mut commit = vec![
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--quiet",
        "--message",
        message,
        "--",
    ];
    commit.extend(paths.iter().map(String::as_str));
    git(root, &commit)?;
    head(root)
}

/// Puts `paths` back as they are in `HEAD`: tracked files are checked out,
/// files `HEAD` does not have are removed.
pub(crate) fn restore(root: &Path, paths: &[String]) -> Result<()> {
    let mut tracked = Vec::new();
    for path in paths {
        let object = format!("HEAD:{path}");
        if git(root, &["cat-file", "-e", &object]).is_ok() {
            tracked.push(path.as_str());
        } else {
            let file = root.join(path);
            if file
                .symlink_metadata()
                .is_ok_and(|metadata| !metadata.is_dir())
            {
                std::fs::remove_file(&file)
                    .with_context(|| format!("cannot remove the new file `{path}`"))?;
            }
        }
    }
    if !tracked.is_empty() {
        let mut checkout = vec!["checkout", "HEAD", "--"];
        checkout.extend(tracked);
        git(root, &checkout)?;
    }
    Ok(())
}

/// The short id of `HEAD`.
pub(crate) fn head(root: &Path) -> Result<String> {
    Ok(git(root, &["rev-parse", "--short", "HEAD"])?
        .trim()
        .to_owned())
}

/// Adds `pattern` to the repository's local exclude file once, so loop
/// records never show up as changes or get committed.
pub(crate) fn exclude(root: &Path, pattern: &str) -> Result<()> {
    let path = git(root, &["rev-parse", "--git-path", "info/exclude"])?;
    let path = root.join(path.trim());
    let current = std::fs::read_to_string(&path).unwrap_or_default();
    if current.lines().any(|line| line.trim() == pattern) {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).context("cannot create .git/info")?;
    }
    let mut updated = current;
    if !updated.is_empty() && !updated.ends_with('\n') {
        updated.push('\n');
    }
    updated.push_str(pattern);
    updated.push('\n');
    std::fs::write(&path, updated).context("cannot update .git/info/exclude")
}
