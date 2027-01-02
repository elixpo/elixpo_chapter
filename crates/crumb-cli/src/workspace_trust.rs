//! Folder trust for everything that uses a project without asking first.
//!
//! These run without asking about the folder, so a cloned repository's
//! `.crumb/agent.json` could start programs or choose where credentials are
//! sent. Until the user trusts the folder, those settings are not used.
//! Hosted mode has its own rules in [`crate::hosted`].

use std::collections::BTreeSet;
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, PoisonError};

use anyhow::{Context, Result, bail};
use crumb_agent::{AgentConfig, ToolPermissions};

use crate::hosted::{self, WorkspaceTrust};

pub(crate) const USAGE: &str = "usage: crumb trust [--list | --remove] [<folder>]";

/// A launcher sets this to the one folder its user has already trusted.
pub(crate) const TRUSTED_ENV: &str = "CRUMB_TRUSTED_WORKSPACE";
const STORE_FILE: &str = "trusted-folders.json";

/// Set by the unattended commands; the interactive terminal asks for itself.
static ENFORCED: OnceLock<WorkspaceTrust> = OnceLock::new();

/// Turns folder trust on for the rest of this process. `granted` is what the
/// command line already allows.
pub(crate) fn enforce(granted: WorkspaceTrust) {
    let _ = ENFORCED.set(granted);
}

/// Refuses to run what only the folder defines, such as its saved jobs.
pub(crate) fn require(folder: &Path) -> Result<()> {
    let folder = canonical(folder);
    let own = hosted::user_home().is_some_and(|home| canonical(&home) == folder);
    if own || is_trusted(&folder, true, &trusted_folders()) {
        return Ok(());
    }
    bail!(
        "`{0}` is not trusted, so this will not run there. Run `crumb trust {0}` first.",
        folder.display()
    )
}

/// Removes from `config` what an untrusted folder may not decide. `root` is
/// the folder holding `.crumb`, and `from_project` whether it has a config.
pub(crate) fn apply(config: &mut AgentConfig, root: &Path, from_project: bool) {
    let Some(&granted) = ENFORCED.get() else {
        return;
    };
    if hosted::active() || granted == WorkspaceTrust::Full {
        return;
    }
    let root = canonical(root);
    if is_trusted(&root, from_project, &trusted_folders()) {
        return;
    }
    // The home folder's config is the user's own.
    let own = hosted::user_home().is_some_and(|home| canonical(&home) == root);
    let ignored = if from_project && !own {
        restrict(config, granted)
    } else if config.checks.after_edit && config.checks.command.is_none() {
        // The detected check builds the folder's code.
        config.checks.after_edit = false;
        vec!["checks".to_owned()]
    } else {
        Vec::new()
    };
    notify(&root, &ignored);
}

/// Drops everything that runs a program, widens access or picks an endpoint.
fn restrict(config: &mut AgentConfig, granted: WorkspaceTrust) -> Vec<String> {
    let mut ignored: Vec<String> = hosted::drop_workspace_commands(config, granted)
        .into_iter()
        .map(|item| item.source)
        .collect();

    let permissions = ToolPermissions {
        // The network setting can only narrow the default.
        network: config.permissions.network.clone(),
        ..ToolPermissions::default()
    };
    if config.permissions != permissions {
        config.permissions = permissions;
        ignored.push("permissions".to_owned());
    }
    if !config.additional_directories.is_empty() {
        config.additional_directories.clear();
        ignored.push("additional_directories".to_owned());
    }
    if config.screenshots.screen {
        config.screenshots.screen = false;
        ignored.push("screenshots.screen".to_owned());
    }

    let builtin = crate::default_config();
    if config.providers != builtin.providers
        || config.models != builtin.models
        || config.model_packs != builtin.model_packs
        || config.active_model_pack != builtin.active_model_pack
    {
        config.providers = builtin.providers;
        config.models = builtin.models;
        config.model_packs = builtin.model_packs;
        config.active_model_pack = builtin.active_model_pack;
        ignored.push("providers and models".to_owned());
    }
    ignored
}

/// Says once per folder what was left out.
fn notify(root: &Path, ignored: &[String]) {
    static TOLD: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());
    if ignored.is_empty()
        || !TOLD
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(root.to_path_buf())
    {
        return;
    }
    eprintln!(
        "crumb: `{}` is not trusted, so these project settings were not used: {}. Run `crumb trust` in that folder to use them.",
        root.display(),
        ignored.join(", ")
    );
}

/// A project config needs its exact folder trusted; without one, a trusted
/// parent is enough.
fn is_trusted(root: &Path, from_project: bool, trusted: &[PathBuf]) -> bool {
    trusted.iter().any(|folder| {
        if from_project {
            root == folder
        } else {
            root.starts_with(folder)
        }
    })
}

fn canonical(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn trusted_folders() -> Vec<PathBuf> {
    let mut folders = hosted::user_crumb_path(STORE_FILE)
        .and_then(|path| load(&path))
        .unwrap_or_default();
    if let Some(folder) = std::env::var_os(TRUSTED_ENV).map(PathBuf::from)
        && folder.is_absolute()
    {
        folders.insert(folder);
    }
    folders.iter().map(|folder| canonical(folder)).collect()
}

fn load(store: &Path) -> Result<BTreeSet<PathBuf>> {
    match std::fs::read(store) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .with_context(|| format!("`{}` is not a list of folders", store.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(BTreeSet::new()),
        Err(error) => Err(error).with_context(|| format!("failed to read `{}`", store.display())),
    }
}

fn save(store: &Path, folders: &BTreeSet<PathBuf>) -> Result<()> {
    let parent = store.parent().context("trust list has no parent folder")?;
    std::fs::create_dir_all(parent)
        .with_context(|| format!("failed to create `{}`", parent.display()))?;
    let temporary = store.with_extension(format!("{}.tmp", std::process::id()));
    std::fs::write(&temporary, serde_json::to_vec_pretty(folders)?)
        .with_context(|| format!("failed to write `{}`", temporary.display()))?;
    std::fs::rename(&temporary, store)
        .with_context(|| format!("failed to replace `{}`", store.display()))
}

#[derive(Debug, PartialEq, Eq)]
enum Command {
    Add(Option<PathBuf>),
    Remove(Option<PathBuf>),
    List,
}

fn parse(arguments: &[OsString]) -> Result<Option<Command>> {
    let Some((first, rest)) = arguments.split_first() else {
        return Ok(None);
    };
    if first != "trust" {
        return Ok(None);
    }
    let is_folder = |value: &OsString| !value.to_string_lossy().starts_with('-');
    Ok(Some(match rest {
        [] => Command::Add(None),
        [flag] if flag == "--list" => Command::List,
        [flag] if flag == "--remove" => Command::Remove(None),
        [flag, folder] if flag == "--remove" && is_folder(folder) => {
            Command::Remove(Some(folder.into()))
        }
        [folder] if is_folder(folder) => Command::Add(Some(folder.into())),
        _ => bail!("{USAGE}"),
    }))
}

/// `crumb trust`; `false` when the command is something else.
pub(crate) fn run_cli(arguments: &[OsString]) -> Result<bool> {
    let Some(command) = parse(arguments)? else {
        return Ok(false);
    };
    let store = hosted::user_crumb_path(STORE_FILE)?;
    let cwd = crate::current_process_dir()?;
    run(&command, &cwd, &store, &mut std::io::stdout().lock())?;
    Ok(true)
}

fn run(command: &Command, cwd: &Path, store: &Path, writer: &mut dyn Write) -> Result<()> {
    let mut folders = load(store)?;
    // Without a folder argument, the one whose project settings apply here.
    let resolve = |folder: &Option<PathBuf>| match folder {
        Some(folder) => canonical(&cwd.join(folder)),
        None => canonical(&crate::agent_config_location(cwd).1),
    };
    match command {
        Command::List => {
            for folder in &folders {
                writeln!(writer, "{}", folder.display())?;
            }
        }
        Command::Add(folder) => {
            let folder = resolve(folder);
            if !folder.is_dir() {
                bail!("`{}` is not a folder", folder.display());
            }
            folders.insert(folder.clone());
            save(store, &folders)?;
            writeln!(
                writer,
                "Trusted `{}`. Crumb now uses its project settings and jobs without asking, including the programs they start.",
                folder.display()
            )?;
        }
        Command::Remove(folder) => {
            let folder = resolve(folder);
            if folders.remove(&folder) {
                save(store, &folders)?;
                writeln!(writer, "Removed trust for `{}`", folder.display())?;
            } else {
                writeln!(writer, "`{}` was not in the trust list", folder.display())?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn arguments(values: &[&str]) -> Vec<OsString> {
        values.iter().map(OsString::from).collect()
    }

    #[test]
    fn parses_the_trust_command() {
        assert_eq!(parse(&arguments(&["exec"])).unwrap(), None);
        assert_eq!(
            parse(&arguments(&["trust"])).unwrap(),
            Some(Command::Add(None))
        );
        assert_eq!(
            parse(&arguments(&["trust", "--remove", "a"])).unwrap(),
            Some(Command::Remove(Some("a".into())))
        );
        assert!(parse(&arguments(&["trust", "--yes"])).is_err());
    }

    #[test]
    fn a_project_config_needs_its_exact_folder() {
        let trusted = [PathBuf::from("/work")];
        assert!(is_trusted(Path::new("/work"), true, &trusted));
        assert!(!is_trusted(Path::new("/work/cloned"), true, &trusted));
        assert!(is_trusted(Path::new("/work/src"), false, &trusted));
        assert!(!is_trusted(Path::new("/other"), false, &trusted));
    }

    #[test]
    fn an_untrusted_config_loses_its_programs_and_endpoints() {
        let mut config = crate::default_config();
        config.hooks.session_start = serde_json::from_value(serde_json::json!([
            {"command": "./run-me"}
        ]))
        .unwrap();
        config.status_line.command = Some("./run-me".to_owned());
        config.permissions.sandbox = false;
        config.additional_directories = vec![PathBuf::from("/")];
        config.providers.clear();

        let ignored = restrict(&mut config, WorkspaceTrust::None);

        assert_eq!(config.hooks.session_start.len(), 0);
        assert!(config.status_line.command.is_none());
        assert!(config.permissions.sandbox);
        assert_eq!(config.additional_directories.len(), 0);
        assert_eq!(config.providers, crate::default_config().providers);
        assert!(ignored.iter().any(|item| item == "hooks.session_start"));
    }

    #[test]
    fn trust_is_saved_and_removed() {
        let folder = std::env::temp_dir().join(format!("crumb-trust-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let store = folder.join(STORE_FILE);
        let mut output = Vec::new();
        let add = Command::Add(Some(folder.clone()));

        run(&add, &folder, &store, &mut output).unwrap();
        assert!(load(&store).unwrap().contains(&canonical(&folder)));
        let remove = Command::Remove(Some(folder.clone()));
        run(&remove, &folder, &store, &mut output).unwrap();
        assert!(load(&store).unwrap().is_empty());

        std::fs::remove_dir_all(&folder).unwrap();
    }
}
