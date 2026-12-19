//! Operating-system confinement for agent shell commands.
//!
//! On Linux, agent commands run under a Landlock ruleset. Writes are limited
//! to the workspace, temporary directories, `/dev` and the usual toolchain
//! caches, so an agent command cannot change the user's other files (for
//! example `~/.bashrc`). Everything else stays readable and executable except
//! credential stores such as `~/.ssh`, `~/.gnupg`, `~/.config/gh` and Crumb's
//! own sign-ins ([`hidden_paths`]).
//!
//! Landlock only grants access, so hiding works as a read allowlist: the
//! directories leading to a hidden path keep only the right to list entries,
//! and each of their other entries is granted in full. Hidden paths can
//! therefore be listed but not opened. Entries are taken when the command
//! starts, so files created in those directories later are not readable by
//! that command. Credentials inside a writable cache (such as
//! `~/.cargo/credentials.toml`) stay readable; the command text check asks
//! before commands that name them.
//!
//! The command is started through Crumb's own executable
//! (`crumb __sandbox-exec --write <dir>… -- <program> <args>…`), which
//! restricts itself and then replaces itself with the real program. This
//! needs no `unsafe` code: the restriction is applied by the helper process
//! to itself while it is still single-threaded.
//!
//! The sandbox is best effort: on kernels without Landlock, and on other
//! platforms, commands run unconfined. The interactive shell is never
//! sandboxed; only agent-run commands are.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// Hidden subcommand that applies the sandbox and runs the real program.
pub const SANDBOX_EXEC_ARG: &str = "__sandbox-exec";

/// Appended to failed command output when the sandbox was active, so the
/// model asks for approval instead of retrying blocked writes.
pub(crate) const SANDBOX_HINT: &str = "Note: agent commands run in a sandbox that only allows writing inside the workspace, temporary directories and toolchain caches, and cannot read credential stores such as ~/.ssh, ~/.gnupg or ~/.config/gh (so git over SSH and the gh CLI fail there; prefer the github tools). If the user really wants this command to write elsewhere or use those credentials, run it with run_shell_outside_sandbox, which asks the user to approve it; do not retry it with run_shell.";

/// Credential stores under the home directory hidden from agent commands.
const HIDDEN_IN_HOME: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".azure",
    ".kube",
    ".docker/config.json",
    ".netrc",
    ".git-credentials",
    ".pgpass",
    ".pypirc",
    ".password-store",
    ".local/share/keyrings",
    ".crumb/mcp-oauth",
    ".crumb/pollinations.key",
];

/// Credential stores under the configuration directory (`~/.config` or
/// `$XDG_CONFIG_HOME`).
const HIDDEN_IN_CONFIG: &[&str] = &["gh", "glab-cli", "gcloud", "hub"];

/// Credential stores hidden from agent commands: SSH and GPG keys, cloud and
/// forge sign-ins, keyrings, and Crumb's own tokens. Only paths that exist
/// are returned.
#[must_use]
pub fn hidden_paths() -> Vec<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| home.as_ref().map(|home| home.join(".config")));
    let mut paths = Vec::new();
    if let Some(home) = &home {
        paths.extend(HIDDEN_IN_HOME.iter().map(|path| home.join(path)));
        paths.extend(
            HIDDEN_IN_CONFIG
                .iter()
                .map(|path| home.join(".config").join(path)),
        );
    }
    if let Some(config) = &config {
        paths.extend(HIDDEN_IN_CONFIG.iter().map(|path| config.join(path)));
    }
    for variable in ["GNUPGHOME", "PASSWORD_STORE_DIR"] {
        if let Some(value) = std::env::var_os(variable) {
            paths.push(PathBuf::from(value));
        }
    }
    paths.retain(|path| path.is_absolute() && path.symlink_metadata().is_ok());
    paths.sort();
    paths.dedup();
    paths
}

/// What the read side of the ruleset grants.
#[derive(Debug, Default, Eq, PartialEq)]
pub struct ReadGrants {
    /// Paths readable (and executable) with everything beneath them.
    pub full: Vec<PathBuf>,
    /// Directories leading to a hidden path: their entries can be listed,
    /// nothing more.
    pub list_only: Vec<PathBuf>,
}

/// Splits read access below `root` so that no grant covers a `hidden` path.
/// Paths are compared after resolving symbolic links; a link that leads to
/// or into a hidden path is never granted.
#[must_use]
pub fn read_grants(root: &Path, hidden: &[PathBuf]) -> ReadGrants {
    let hidden = hidden
        .iter()
        .filter_map(|path| std::fs::canonicalize(path).ok())
        .collect::<Vec<_>>();
    let mut grants = ReadGrants::default();
    let Ok(root) = std::fs::canonicalize(root) else {
        return grants;
    };
    if hidden.iter().any(|path| root.starts_with(path)) {
        return grants;
    }
    if hidden.iter().any(|path| path.starts_with(&root)) {
        collect_read_grants(&root, &hidden, &mut grants);
    } else {
        grants.full.push(root);
    }
    grants
}

/// `directory` (a real directory) leads to a hidden path: it is listed only,
/// and its entries are sorted into grants.
fn collect_read_grants(directory: &Path, hidden: &[PathBuf], grants: &mut ReadGrants) {
    grants.list_only.push(directory.to_path_buf());
    let Ok(entries) = std::fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        // Broken links lead nowhere and are left out.
        let Ok(target) = std::fs::canonicalize(&path) else {
            continue;
        };
        if hidden.iter().any(|hidden| target.starts_with(hidden)) {
            continue;
        }
        if hidden.iter().any(|hidden| hidden.starts_with(&target)) {
            // A link to a directory above a hidden path is left out; the real
            // directory is reached on its own path.
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                collect_read_grants(&path, hidden, grants);
            }
        } else {
            grants.full.push(path);
        }
    }
}

/// Directories an agent command may write to.
#[must_use]
pub fn writable_paths(workspace: &Path) -> Vec<PathBuf> {
    let mut paths = vec![
        workspace.to_path_buf(),
        std::env::temp_dir(),
        PathBuf::from("/tmp"),
        PathBuf::from("/var/tmp"),
        PathBuf::from("/dev"),
    ];
    for variable in [
        "CARGO_HOME",
        "RUSTUP_HOME",
        "GOPATH",
        "GOCACHE",
        "XDG_CACHE_HOME",
    ] {
        if let Some(value) = std::env::var_os(variable) {
            paths.push(PathBuf::from(value));
        }
    }
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        for cache in [".cargo", ".rustup", ".cache", ".npm", "go"] {
            paths.push(home.join(cache));
        }
    }
    paths.retain(|path| path.is_dir());
    paths.sort();
    paths.dedup();
    paths
}

/// Arguments for `launcher` that run `program args…` inside the sandbox.
pub(crate) fn wrapped_arguments(
    writable: &[PathBuf],
    hidden: &[PathBuf],
    program: &Path,
    arguments: impl IntoIterator<Item = OsString>,
) -> Vec<OsString> {
    let mut wrapped = vec![OsString::from(SANDBOX_EXEC_ARG)];
    for path in writable {
        wrapped.push(OsString::from("--write"));
        wrapped.push(path.clone().into_os_string());
    }
    for path in hidden {
        wrapped.push(OsString::from("--hide"));
        wrapped.push(path.clone().into_os_string());
    }
    wrapped.push(OsString::from("--"));
    wrapped.push(program.as_os_str().to_owned());
    wrapped.extend(arguments);
    wrapped
}

/// Parsed `__sandbox-exec` invocation.
#[derive(Debug, Eq, PartialEq)]
pub struct SandboxExec {
    pub writable: Vec<PathBuf>,
    pub hidden: Vec<PathBuf>,
    pub program: OsString,
    pub arguments: Vec<OsString>,
}

/// Parses the arguments after [`SANDBOX_EXEC_ARG`].
///
/// # Errors
///
/// Returns an error for a missing `--` separator or program.
pub fn parse_sandbox_exec(
    arguments: impl IntoIterator<Item = OsString>,
) -> Result<SandboxExec, String> {
    let mut arguments = arguments.into_iter();
    let mut writable = Vec::new();
    let mut hidden = Vec::new();
    loop {
        match arguments.next() {
            Some(flag) if flag == "--write" => {
                let path = arguments
                    .next()
                    .ok_or_else(|| "--write needs a directory".to_owned())?;
                writable.push(PathBuf::from(path));
            }
            Some(flag) if flag == "--hide" => {
                let path = arguments
                    .next()
                    .ok_or_else(|| "--hide needs a path".to_owned())?;
                hidden.push(PathBuf::from(path));
            }
            Some(separator) if separator == "--" => break,
            Some(other) => return Err(format!("unexpected argument {}", other.to_string_lossy())),
            None => return Err("missing -- before the program".to_owned()),
        }
    }
    let program = arguments
        .next()
        .ok_or_else(|| "missing program to run".to_owned())?;
    Ok(SandboxExec {
        writable,
        hidden,
        program,
        arguments: arguments.collect(),
    })
}

/// Restricts the calling thread, and every thread or process it starts
/// afterwards, to writing only below `writable` and to reading everything
/// except `hidden`. Returns whether a restriction was enforced (`false` on
/// kernels without Landlock).
///
/// # Errors
///
/// Returns an error when Landlock is available but the ruleset fails.
#[cfg(target_os = "linux")]
pub fn restrict_current_thread(writable: &[PathBuf], hidden: &[PathBuf]) -> Result<bool, String> {
    use landlock::{
        ABI, Access, AccessFs, Ruleset, RulesetAttr, RulesetCreatedAttr, RulesetStatus,
        path_beneath_rules,
    };

    let abi = ABI::V5;
    let reads = read_grants(Path::new("/"), hidden);
    let status = Ruleset::default()
        .handle_access(AccessFs::from_all(abi))
        .and_then(landlock::Ruleset::create)
        .and_then(|ruleset| {
            ruleset.add_rules(path_beneath_rules(&reads.full, AccessFs::from_read(abi)))
        })
        .and_then(|ruleset| {
            ruleset.add_rules(path_beneath_rules(&reads.list_only, AccessFs::ReadDir))
        })
        .and_then(|ruleset| {
            ruleset.add_rules(path_beneath_rules(writable, AccessFs::from_all(abi)))
        })
        .and_then(landlock::RulesetCreated::restrict_self)
        .map_err(|error| error.to_string())?;
    Ok(status.ruleset != RulesetStatus::NotEnforced)
}

#[cfg(not(target_os = "linux"))]
pub fn restrict_current_thread(_writable: &[PathBuf], _hidden: &[PathBuf]) -> Result<bool, String> {
    Ok(false)
}

/// Whether this system can enforce the agent command sandbox. The check
/// restricts a short-lived thread of its own, so nothing else is affected.
#[must_use]
pub fn sandbox_available() -> bool {
    std::thread::Builder::new()
        .name("crumb-sandbox-probe".to_owned())
        .spawn(|| restrict_current_thread(&[], &[]).unwrap_or(false))
        .ok()
        .and_then(|probe| probe.join().ok())
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrapped_arguments_round_trip_through_the_parser() {
        let writable = vec![PathBuf::from("/work"), PathBuf::from("/tmp")];
        let hidden = vec![PathBuf::from("/home/me/.ssh")];
        let wrapped = wrapped_arguments(
            &writable,
            &hidden,
            Path::new("/bin/sh"),
            [OsString::from("-c"), OsString::from("echo --write -- x")],
        );
        assert_eq!(wrapped[0], SANDBOX_EXEC_ARG);

        let parsed = parse_sandbox_exec(wrapped.into_iter().skip(1)).expect("parses");
        assert_eq!(parsed.writable, writable);
        assert_eq!(parsed.hidden, hidden);
        assert_eq!(parsed.program, "/bin/sh");
        assert_eq!(parsed.arguments, ["-c", "echo --write -- x"]);
    }

    #[test]
    fn malformed_invocations_are_rejected() {
        assert!(parse_sandbox_exec([OsString::from("--write")]).is_err());
        assert!(parse_sandbox_exec([OsString::from("--hide")]).is_err());
        assert!(parse_sandbox_exec([OsString::from("sh")]).is_err());
        assert!(parse_sandbox_exec([OsString::from("--")]).is_err());
    }

    #[test]
    fn writable_paths_include_the_workspace_and_temp() {
        let workspace = tempfile::tempdir().expect("workspace");
        let paths = writable_paths(workspace.path());
        assert!(paths.contains(&workspace.path().to_path_buf()));
        assert!(paths.iter().all(|path| path.is_dir()));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn restricted_threads_can_only_write_to_allowed_paths() {
        let workspace = tempfile::tempdir().expect("workspace");
        let outside = tempfile::tempdir().expect("outside");
        let allowed = workspace.path().to_path_buf();
        let blocked = outside.path().join("file");
        // Landlock applies to the calling thread, so other tests are untouched.
        let result = std::thread::spawn(move || {
            let enforced =
                restrict_current_thread(std::slice::from_ref(&allowed), &[]).expect("ruleset");
            let inside = std::fs::write(allowed.join("file"), "ok").is_ok();
            let elsewhere = std::fs::write(&blocked, "no").is_ok();
            let readable = std::fs::read_dir("/").is_ok();
            (enforced, inside, elsewhere, readable)
        })
        .join()
        .expect("thread");
        let (enforced, inside, elsewhere, readable) = result;
        if !enforced {
            // Kernel without Landlock: nothing to check.
            return;
        }
        assert!(inside, "the workspace stays writable");
        assert!(!elsewhere, "writes elsewhere are blocked");
        assert!(readable, "reading stays allowed");
    }

    /// A home folder with a key folder, a token file, a config folder holding
    /// one hidden and one ordinary entry, and a link into the key folder.
    fn fake_home() -> (tempfile::TempDir, PathBuf, Vec<PathBuf>) {
        let directory = tempfile::tempdir().expect("home");
        let home = directory.path().canonicalize().expect("canonical home");
        std::fs::create_dir_all(home.join(".ssh")).expect("ssh");
        std::fs::write(home.join(".ssh/id_ed25519"), "key").expect("key");
        std::fs::write(home.join(".netrc"), "machine x").expect("netrc");
        std::fs::create_dir_all(home.join(".config/gh")).expect("gh");
        std::fs::write(home.join(".config/gh/hosts.yml"), "token").expect("hosts");
        std::fs::create_dir_all(home.join(".config/git")).expect("git");
        std::fs::write(home.join(".config/git/config"), "[user]").expect("git config");
        std::fs::write(home.join(".bashrc"), "# shell").expect("bashrc");
        std::fs::create_dir_all(home.join("project")).expect("project");
        #[cfg(unix)]
        std::os::unix::fs::symlink(home.join(".ssh"), home.join("keys")).expect("link");
        let hidden = vec![
            home.join(".ssh"),
            home.join(".netrc"),
            home.join(".config/gh"),
        ];
        (directory, home, hidden)
    }

    #[test]
    fn read_grants_leave_out_hidden_paths_and_links_to_them() {
        let (_directory, home, hidden) = fake_home();
        let grants = read_grants(&home, &hidden);
        assert_eq!(grants.list_only, vec![home.clone(), home.join(".config")]);
        for granted in [
            home.join(".bashrc"),
            home.join("project"),
            home.join(".config/git"),
        ] {
            assert!(
                grants.full.contains(&granted),
                "{} is granted",
                granted.display()
            );
        }
        for path in &grants.full {
            let target = path.canonicalize().expect("granted paths resolve");
            assert!(
                !hidden.iter().any(|hidden| target.starts_with(hidden)),
                "{} must not be granted",
                path.display()
            );
        }
        assert!(!grants.full.contains(&home.join("keys")));
    }

    #[test]
    fn read_grants_are_whole_when_nothing_is_hidden_below() {
        let (_directory, home, hidden) = fake_home();
        let project = home.join("project");
        assert_eq!(
            read_grants(&project, &hidden),
            ReadGrants {
                full: vec![project],
                list_only: Vec::new(),
            }
        );
        assert_eq!(
            read_grants(&home.join(".ssh"), &hidden),
            ReadGrants::default()
        );
        // Missing hidden paths change nothing.
        assert_eq!(
            read_grants(&home, &[home.join(".aws")]).full,
            vec![home.clone()]
        );
    }

    #[test]
    fn hidden_paths_are_absolute_and_exist() {
        for path in hidden_paths() {
            assert!(path.is_absolute());
            assert!(path.symlink_metadata().is_ok());
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn restricted_threads_cannot_read_hidden_paths() {
        let (_directory, home, hidden) = fake_home();
        let workspace = tempfile::tempdir().expect("workspace");
        let writable = vec![workspace.path().to_path_buf()];
        let result = std::thread::spawn(move || {
            let enforced = restrict_current_thread(&writable, &hidden).expect("ruleset");
            let read = |path: &str| std::fs::read(home.join(path)).is_ok();
            (
                enforced,
                read(".ssh/id_ed25519"),
                read("keys/id_ed25519"),
                read(".netrc"),
                read(".config/gh/hosts.yml"),
                read(".bashrc"),
                read(".config/git/config"),
                std::fs::read_dir(&home).is_ok(),
                std::fs::read("/etc/hostname").is_ok() || std::fs::read_dir("/usr").is_ok(),
            )
        })
        .join()
        .expect("thread");
        let (enforced, key, linked_key, netrc, gh, bashrc, git, home_listing, system) = result;
        if !enforced {
            return;
        }
        assert!(
            !key && !linked_key && !netrc && !gh,
            "credentials are hidden"
        );
        assert!(bashrc && git, "other home files stay readable");
        assert!(home_listing, "home can still be listed");
        assert!(system, "the rest of the system stays readable");
    }
}
