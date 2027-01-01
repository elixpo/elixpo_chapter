//! `/add-dir`: let the agent work in directories outside the workspace.
//!
//! `/add-dir <path>` adds a directory for this session, `/add-dir` lists the
//! added directories, and `/add-dir remove <path>` drops one. A project can
//! keep more in `additional_directories` in `.crumb/agent.json`.
//!
//! An added directory gets what the workspace gets and nothing more: the file
//! tools read, search and edit there (by absolute path), accept-edits mode
//! treats edits there as workspace edits, and the command sandbox (Landlock
//! or Seatbelt) lets agent commands write there.
//!
//! Only the user's own command line changes the session list: no tool
//! reaches it, so a model cannot grant itself a directory. Every directory is
//! checked again before each turn, so one that has become unsafe since (for
//! example, a credential store was created inside it) stops being used.

use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock, PoisonError};

use anyhow::{Result, bail};
use crumb_agent::AgentConfig;

const USAGE: &str = "usage: /add-dir [<path> | remove <path>]";

/// Folders under the home directory that hold Crumb's own state or
/// sign-ins. A directory that is, holds or sits inside one is refused,
/// whether or not it exists yet.
const PROTECTED_IN_HOME: &[&str] = &[
    ".crumb",
    ".ssh",
    ".gnupg",
    ".aws",
    ".azure",
    ".kube",
    ".docker",
    ".password-store",
    ".local/share/keyrings",
    ".config/gh",
    ".config/glab-cli",
    ".config/gcloud",
    ".config/hub",
];

/// Folders the write tools never touch inside any root.
const PROTECTED_FOLDERS: &[&str] = &[".git", ".crumb", ".ssh"];

fn session() -> &'static Mutex<Vec<PathBuf>> {
    static SESSION: OnceLock<Mutex<Vec<PathBuf>>> = OnceLock::new();
    SESSION.get_or_init(|| Mutex::new(Vec::new()))
}

/// Directories added with `/add-dir` in this session.
fn session_directories() -> Vec<PathBuf> {
    session()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
}

/// The user's home directory, resolved.
fn home_directory() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|home| home.is_absolute())
        .and_then(|home| fs::canonicalize(home).ok())
}

/// `~` and `~/…` expanded against `home`.
fn expand_home(raw: &str, home: Option<&Path>) -> Result<PathBuf, String> {
    let rest = if raw == "~" {
        ""
    } else if let Some(rest) = raw.strip_prefix("~/") {
        rest
    } else {
        return Ok(PathBuf::from(raw));
    };
    home.map(|home| home.join(rest))
        .ok_or_else(|| "your home directory is unknown".to_owned())
}

/// Resolves what the user typed to an existing directory, following
/// symbolic links.
fn resolve(raw: &str, cwd: &Path, home: Option<&Path>) -> Result<PathBuf, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(USAGE.to_owned());
    }
    let expanded = expand_home(raw, home)?;
    let candidate = if expanded.is_absolute() {
        expanded
    } else {
        cwd.join(expanded)
    };
    let path = fs::canonicalize(&candidate)
        .map_err(|_| format!("{} does not exist", candidate.display()))?;
    if !path.is_dir() {
        return Err(format!("{} is not a directory", path.display()));
    }
    Ok(path)
}

/// The folder to ask the user about for `target`: its repository, else the
/// folder itself. `None` when it must never be offered.
pub(crate) fn access_scope(target: &Path) -> Option<PathBuf> {
    let directory = if target.is_dir() {
        target
    } else {
        target.parent()?
    };
    let home = home_directory()?;
    let hidden = crumb_tools::hidden_paths();
    let repository = directory
        .ancestors()
        .find(|folder| folder.join(".git").exists());
    repository
        .into_iter()
        .chain([directory])
        .find(|folder| may_ask(folder, &home, &hidden))
        .map(Path::to_path_buf)
}

/// Outside the home directory the user may still allow a folder once asked.
fn may_ask(folder: &Path, home: &Path, hidden: &[PathBuf]) -> bool {
    if folder.starts_with(home) {
        return refusal(folder, Some(home), hidden).is_none();
    }
    folder.parent().is_some()
        && !home.starts_with(folder)
        && !["/proc", "/sys", "/dev", "/run"]
            .iter()
            .any(|system| folder.starts_with(system))
        && !folder.components().any(|part| {
            PROTECTED_FOLDERS
                .iter()
                .any(|name| part.as_os_str() == *name)
        })
        && !hidden
            .iter()
            .any(|store| folder.starts_with(store) || store.starts_with(folder))
}

/// Why `path` (resolved) may not be added, or `None` when it may. `home` is
/// the resolved home directory and `hidden` the credential stores the
/// command sandbox hides.
pub(crate) fn refusal(path: &Path, home: Option<&Path>, hidden: &[PathBuf]) -> Option<String> {
    if path.parent().is_none() {
        return Some("it is the filesystem root; add a project folder instead".to_owned());
    }
    let Some(home) = home else {
        return Some(
            "your home directory is unknown, so Crumb cannot check this folder".to_owned(),
        );
    };
    if path == home {
        return Some(
            "it is your home directory, which holds your keys and settings; add a project folder inside it instead"
                .to_owned(),
        );
    }
    if !path.starts_with(home) {
        return Some(format!(
            "it is outside your home directory ({})",
            home.display()
        ));
    }
    if let Some(store) = PROTECTED_IN_HOME
        .iter()
        .map(|name| home.join(name))
        .find(|store| path.starts_with(store) || store.starts_with(path))
        .or_else(|| crumb_tools::credential_overlap(path, hidden))
    {
        return Some(format!(
            "it is, holds or sits inside {}, which agent commands must never see",
            store.display()
        ));
    }
    if path.components().any(|component| {
        matches!(component, Component::Normal(name)
            if name.to_str().is_some_and(|name| PROTECTED_FOLDERS.contains(&name)))
    }) {
        return Some(
            "it is inside a .git, .crumb or .ssh folder, which the agent never edits".to_owned(),
        );
    }
    None
}

/// Every directory the agent may use this turn besides the workspace: the
/// session's and the project's (`additional_directories`), resolved, each
/// checked again. Refused or missing ones are left out.
pub(crate) fn effective(config: &AgentConfig) -> Vec<PathBuf> {
    let home = home_directory();
    let hidden = crumb_tools::hidden_paths();
    let configured = config.additional_directories.iter().filter_map(|path| {
        let expanded = expand_home(&path.to_string_lossy(), home.as_deref()).ok()?;
        fs::canonicalize(expanded).ok()
    });
    let mut directories = session_directories()
        .into_iter()
        .chain(configured)
        .filter(|path| path.is_dir() && refusal(path, home.as_deref(), &hidden).is_none())
        .collect::<Vec<_>>();
    directories.sort();
    directories.dedup();
    directories
}

/// Trusted per-turn context naming the added directories, so the model
/// knows it may use them.
pub(crate) fn turn_context(directories: &[PathBuf]) -> Option<String> {
    if directories.is_empty() {
        return None;
    }
    let list = directories
        .iter()
        .map(|directory| format!("- {}", directory.display()))
        .collect::<Vec<_>>()
        .join("\n");
    Some(format!(
        "Additional directories the user added (besides the workspace):\n{list}\n\
         Treat them like the workspace: read_file, list_directory, search_code, write_file \
         and edit_file work there when you give the absolute path (workspace files stay \
         relative), and run_shell commands may write there. Nothing outside the workspace \
         and these directories is writable."
    ))
}

/// [`turn_context`] for this turn's directories.
pub(crate) fn turn_context_for(config: &AgentConfig) -> Option<String> {
    turn_context(&effective(config))
}

/// The `/permissions` row for added directories.
pub(crate) fn permissions_row(config: &AgentConfig) -> String {
    let directories = effective(config);
    if directories.is_empty() {
        "none (add one with /add-dir <path>)".to_owned()
    } else {
        directories
            .iter()
            .map(|directory| directory.display().to_string())
            .collect::<Vec<_>>()
            .join(" · ")
    }
}

pub(crate) fn is_command(command: &str) -> bool {
    command == "/add-dir" || command.starts_with("/add-dir ")
}

/// Handles `/add-dir`, `/add-dir <path>` and `/add-dir remove <path>`.
pub(crate) fn run_command(command: &str, cwd: &Path, writer: &mut dyn Write) -> Result<()> {
    let argument = command.strip_prefix("/add-dir").unwrap_or_default().trim();
    if argument.is_empty() {
        return list(cwd, writer);
    }
    if argument == "remove" {
        bail!(USAGE);
    }
    if let Some(target) = argument.strip_prefix("remove ") {
        return remove(target.trim(), cwd, writer);
    }
    add(argument, cwd, writer)
}

/// Checks `raw` and, when it may be added, returns the resolved directory.
fn checked(raw: &str, cwd: &Path) -> Result<PathBuf, String> {
    checked_with(
        raw,
        cwd,
        home_directory().as_deref(),
        &crumb_tools::hidden_paths(),
    )
}

fn checked_with(
    raw: &str,
    cwd: &Path,
    home: Option<&Path>,
    hidden: &[PathBuf],
) -> Result<PathBuf, String> {
    let path = resolve(raw, cwd, home)?;
    if let Some(reason) = refusal(&path, home, hidden) {
        return Err(format!("{} cannot be added: {reason}", path.display()));
    }
    if fs::canonicalize(cwd).is_ok_and(|workspace| path.starts_with(workspace)) {
        return Err(format!(
            "{} is already inside the workspace",
            path.display()
        ));
    }
    Ok(path)
}

fn add(raw: &str, cwd: &Path, writer: &mut dyn Write) -> Result<()> {
    let path = checked(raw, cwd).map_err(anyhow::Error::msg)?;
    {
        let mut directories = session().lock().unwrap_or_else(PoisonError::into_inner);
        if directories.contains(&path) {
            writeln!(writer, "◇ {} is already added", path.display())?;
            return Ok(());
        }
        directories.push(path.clone());
    }
    writeln!(writer, "◆ Added directory · {}", path.display())?;
    writeln!(
        writer,
        "  The agent can read, search and edit files here, and its commands can write here, as in the workspace."
    )?;
    writeln!(
        writer,
        "  For this session only; list it in additional_directories in .crumb/agent.json to keep it."
    )?;
    Ok(())
}

fn remove(raw: &str, cwd: &Path, writer: &mut dyn Write) -> Result<()> {
    if raw.is_empty() {
        bail!(USAGE);
    }
    let home = home_directory();
    // A directory deleted since it was added no longer resolves; match it
    // as typed instead.
    let path = resolve(raw, cwd, home.as_deref()).unwrap_or_else(|_| {
        let expanded = expand_home(raw, home.as_deref()).unwrap_or_else(|_| PathBuf::from(raw));
        cwd.join(expanded)
    });
    let removed = {
        let mut directories = session().lock().unwrap_or_else(PoisonError::into_inner);
        let before = directories.len();
        directories.retain(|directory| *directory != path);
        before != directories.len()
    };
    if removed {
        writeln!(writer, "◆ Removed directory · {}", path.display())?;
        writeln!(
            writer,
            "  The agent's next turn can no longer use it; background commands already running keep their access until they end."
        )?;
    } else if crate::read_agent_config(cwd).is_ok_and(|config| {
        effective(&AgentConfig {
            additional_directories: config.additional_directories,
            ..AgentConfig::default()
        })
        .contains(&path)
    }) {
        writeln!(
            writer,
            "◇ {} comes from additional_directories in .crumb/agent.json; remove it there",
            path.display()
        )?;
    } else {
        writeln!(writer, "◇ {} was not added", path.display())?;
    }
    Ok(())
}

fn list(cwd: &Path, writer: &mut dyn Write) -> Result<()> {
    let session = session_directories();
    let configured = crate::read_agent_config(cwd)
        .map(|config| config.additional_directories)
        .unwrap_or_default();
    writeln!(writer, "◆ Added directories")?;
    if session.is_empty() && configured.is_empty() {
        writeln!(
            writer,
            "  none · /add-dir <path> lets the agent use another folder"
        )?;
        return Ok(());
    }
    for directory in &session {
        writeln!(writer, "  {}  (this session)", directory.display())?;
    }
    let home = home_directory();
    let hidden = crumb_tools::hidden_paths();
    for directory in &configured {
        let status = expand_home(&directory.to_string_lossy(), home.as_deref())
            .and_then(|expanded| {
                let path = fs::canonicalize(&expanded)
                    .map_err(|_| format!("{} does not exist", expanded.display()))?;
                refusal(&path, home.as_deref(), &hidden).map_or(Ok(()), Err)
            })
            .map_or_else(
                |reason| format!("skipped: {reason}"),
                |()| "agent.json".to_owned(),
            );
        writeln!(writer, "  {}  ({status})", directory.display())?;
    }
    writeln!(writer, "  /add-dir remove <path> drops a session directory")?;
    Ok(())
}

/// Completions for the text after `/add-dir `: folders for a path, and the
/// session's directories after `remove `. Each is the full replacement for
/// that text and a short description.
pub(crate) fn completion_candidates(argument: &str, cwd: &Path) -> Vec<(String, String)> {
    if let Some(typed) = argument.strip_prefix("remove ") {
        return session_directories()
            .into_iter()
            .map(|directory| format!("remove {}", directory.display()))
            .filter(|value| value.starts_with(&format!("remove {typed}")))
            .map(|value| (value, "added this session".to_owned()))
            .collect();
    }
    if argument.contains(char::is_whitespace) {
        return Vec::new();
    }
    let (parent, fragment) = argument
        .rfind('/')
        .map_or(("", argument), |index| argument.split_at(index + 1));
    let home = home_directory();
    let Ok(expanded) = expand_home(parent.trim_end_matches('/'), home.as_deref()) else {
        return Vec::new();
    };
    let directory = if parent.is_empty() {
        cwd.to_path_buf()
    } else if parent == "/" {
        PathBuf::from("/")
    } else if expanded.is_absolute() {
        expanded
    } else {
        cwd.join(expanded)
    };
    let Ok(entries) = fs::read_dir(directory) else {
        return Vec::new();
    };
    let show_hidden = fragment.starts_with('.');
    let mut candidates = entries
        .flatten()
        .filter(|entry| entry.path().is_dir())
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name.starts_with(fragment) && (show_hidden || !name.starts_with('.')))
        .map(|name| (format!("{parent}{name}/"), "folder".to_owned()))
        .take(100)
        .collect::<Vec<_>>();
    candidates.sort();
    if !argument.is_empty() && "remove ".starts_with(argument) && !session_directories().is_empty()
    {
        candidates.push((
            "remove ".to_owned(),
            "stop the agent using an added directory".to_owned(),
        ));
    }
    candidates
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::{checked_with, completion_candidates, refusal, resolve, turn_context};

    /// A fake home with a project, a key folder, a token file inside a
    /// config folder, and a link out of the project.
    fn fake_home() -> (tempfile::TempDir, PathBuf, Vec<PathBuf>) {
        let directory = tempfile::tempdir().expect("home");
        let home = directory.path().canonicalize().expect("canonical");
        for folder in [
            "projects/app",
            "projects/library/.git",
            ".ssh",
            ".config/gh",
            ".config/nvim",
            ".crumb",
        ] {
            std::fs::create_dir_all(home.join(folder)).expect("folder");
        }
        std::fs::write(home.join("projects/notes.txt"), "notes").expect("file");
        let hidden = vec![home.join(".ssh"), home.join(".config/gh")];
        (directory, home, hidden)
    }

    #[test]
    fn project_folders_inside_home_are_accepted() {
        let (_directory, home, hidden) = fake_home();
        let library = resolve("projects/library", &home, Some(&home)).expect("resolves");
        assert_eq!(library, home.join("projects/library"));
        assert_eq!(refusal(&library, Some(&home), &hidden), None);
        assert_eq!(
            resolve(
                "~/projects/library",
                &home.join("projects/app"),
                Some(&home)
            ),
            Ok(library.clone())
        );
        assert_eq!(
            resolve("../library", &home.join("projects/app"), Some(&home)),
            Ok(library)
        );
        assert_eq!(
            refusal(&home.join(".config/nvim"), Some(&home), &hidden),
            None
        );
    }

    #[test]
    fn missing_paths_and_files_are_refused_with_a_reason() {
        let (_directory, home, _hidden) = fake_home();
        let missing = resolve("projects/nowhere", &home, Some(&home)).expect_err("missing");
        assert!(missing.contains("does not exist"), "{missing}");
        let file = resolve("projects/notes.txt", &home, Some(&home)).expect_err("file");
        assert!(file.contains("is not a directory"), "{file}");
        assert!(resolve("  ", &home, Some(&home)).is_err());
    }

    #[test]
    fn root_home_outside_home_and_credential_stores_are_refused() {
        let (_directory, home, hidden) = fake_home();
        let refused = |path: &Path| refusal(path, Some(&home), &hidden);
        let root = Path::new(if cfg!(windows) { r"C:\" } else { "/" });
        assert!(refused(root).is_some_and(|reason| reason.contains("filesystem root")));
        assert!(refused(&home).is_some_and(|reason| reason.contains("home directory")));
        let outside = home.parent().expect("home has a parent");
        assert!(refused(outside).is_some_and(|reason| reason.contains("outside your home")));
        for store in [".ssh", ".config/gh", ".config", ".crumb"] {
            assert!(
                refused(&home.join(store)).is_some_and(|reason| reason.contains("never see")),
                "{store} must be refused"
            );
        }
        assert!(
            refused(&home.join("projects/library/.git"))
                .is_some_and(|reason| reason.contains(".git"))
        );
        assert!(refusal(&home.join("projects"), None, &hidden).is_some());
    }

    #[cfg(unix)]
    #[test]
    fn links_are_resolved_before_checking() {
        let (_directory, home, hidden) = fake_home();
        std::os::unix::fs::symlink(home.join(".ssh"), home.join("projects/keys")).expect("link");
        let resolved = resolve("projects/keys", &home, Some(&home)).expect("resolves");
        assert_eq!(resolved, home.join(".ssh"));
        assert!(refusal(&resolved, Some(&home), &hidden).is_some());
    }

    #[test]
    fn the_workspace_and_folders_inside_it_are_not_added_again() {
        let (_directory, home, hidden) = fake_home();
        let workspace = home.join("projects/app");
        std::fs::create_dir_all(workspace.join("src")).expect("src");
        for inside in [".", "src"] {
            let reason =
                checked_with(inside, &workspace, Some(&home), &hidden).expect_err("refused");
            assert!(reason.contains("already inside the workspace"), "{reason}");
        }
        assert_eq!(
            checked_with("../library", &workspace, Some(&home), &hidden),
            Ok(home.join("projects/library"))
        );
        let reason = checked_with("~/.ssh", &workspace, Some(&home), &hidden).expect_err("refused");
        assert!(reason.contains("cannot be added"), "{reason}");
    }

    #[test]
    fn the_model_is_told_about_added_directories() {
        assert_eq!(turn_context(&[]), None);
        let context = turn_context(&[PathBuf::from("/home/me/library")]).expect("context");
        assert!(context.contains("- /home/me/library"));
        assert!(context.contains("absolute path"));
    }

    #[test]
    fn tab_completes_folders_only() {
        let (_directory, home, _hidden) = fake_home();
        let values = |argument: &str| {
            completion_candidates(argument, &home)
                .into_iter()
                .map(|(value, _)| value)
                .collect::<Vec<_>>()
        };
        assert_eq!(values("pro"), ["projects/"]);
        assert_eq!(values("projects/"), ["projects/app/", "projects/library/"]);
        assert_eq!(values("projects/l"), ["projects/library/"]);
        assert!(values("projects/notes").is_empty(), "files are not offered");
        assert!(values(".s").contains(&".ssh/".to_owned()));
        assert!(!values("").iter().any(|value| value.starts_with('.')));
    }
}
