//! Operating-system confinement for agent shell commands.
//!
//! On Linux, agent commands run under a Landlock ruleset. On macOS, agent
//! commands run under a Seatbelt (`sandbox-exec`) profile. Writes are limited
//! to the workspace, the directories the user added with `/add-dir`,
//! temporary directories, `/dev` and the toolchain caches builds need, so an
//! agent command cannot change the user's other files (for example
//! `~/.bashrc`). Toolchain `bin` and install folders, and anything on `PATH`,
//! stay read-only: the programs there run outside the sandbox later.
//! Everything else stays readable and executable except credential stores
//! such as `~/.ssh`, `~/.gnupg`, `~/.config/gh` and Crumb's own sign-ins
//! ([`hidden_paths`]).
//!
//! Landlock only grants access, so hiding works as a read allowlist: the
//! directories leading to a hidden path keep only the right to list entries,
//! and each of their other entries is granted in full. Hidden paths can
//! therefore be listed but not opened. Entries are taken when the command
//! starts, so files created in those directories later are not readable by
//! that command. Credentials inside a toolchain folder (such as
//! `~/.cargo/credentials.toml`) stay readable; the command text check asks
//! before commands that name them.
//!
//! The command is started through Crumb's own executable
//! (`crumb __sandbox-exec --write <dir>… -- <program> <args>…`), which
//! restricts itself (or on macOS, execs `/usr/bin/sandbox-exec`) and then
//! replaces itself with the real program. This needs no `unsafe` code: on
//! Linux the restriction is applied by the helper process to itself while it
//! is still single-threaded.
//!
//! The sandbox is best effort: on kernels without Landlock, on macOS without
//! `sandbox-exec`, and on other platforms, commands run unconfined. The
//! interactive shell is never sandboxed; only agent-run commands are.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// Hidden subcommand that applies the sandbox and runs the real program.
pub const SANDBOX_EXEC_ARG: &str = "__sandbox-exec";

/// macOS Seatbelt wrapper binary.
pub const SEATBELT_EXEC: &str = "/usr/bin/sandbox-exec";

/// Appended to failed command output when the sandbox was active, so the
/// model asks for approval instead of retrying blocked writes.
pub(crate) const SANDBOX_HINT: &str = "Note: agent commands run in a sandbox that only allows writing inside the workspace, directories the user added with /add-dir, temporary directories and toolchain caches, and cannot read credential stores such as ~/.ssh, ~/.gnupg or ~/.config/gh (so git over SSH and the gh CLI fail there; prefer the github tools). Installing programs (cargo install, npm install -g, go install, rustup toolchain install) fails there on purpose, because installed programs later run outside the sandbox; ask the user to run such installs in their own shell. If the user really wants this command to write elsewhere or use those credentials, run it with run_shell_outside_sandbox, which asks the user to approve it; do not retry it with run_shell.";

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

/// Folders in Cargo's home that hold dependencies: the registry (index,
/// downloaded `.crate` archives, unpacked sources) and git sources (bare
/// clones and checkouts). Sandboxed commands can read them but not write
/// them. Cargo builds unpacked sources without checking them again, and
/// unpacks a cached archive or checks out a cached clone without verifying
/// it against the index, so a change made here would run later in the
/// user's own builds.
const CARGO_SOURCE_DIRS: &[&str] = &["registry", "git"];

/// Lock and cache-tracking files Cargo opens directly in its home, also for
/// builds that download nothing. Landlock can grant an existing file without
/// its folder, so these are granted one by one; [`prepare_toolchain_caches`]
/// creates them empty first, as Cargo itself would.
const CARGO_LOCK_FILES: &[&str] = &[".package-cache", ".package-cache-mutate", ".global-cache"];

/// Folders in npm's cache that `npm install` writes: the content cache and
/// the debug logs. Not `_npx`, which holds packages `npx` runs.
const NPM_DIRS: &[&str] = &["_cacache", "_logs"];

/// Reads one environment variable.
type Env<'a> = &'a dyn Fn(&str) -> Option<OsString>;

/// Paths an agent command may write to: the workspace, temporary folders,
/// `/dev`, and the toolchain caches builds need (Cargo's lock files, Go's
/// build cache, the cache folder, npm's content cache).
///
/// Dependency sources are read-only ([`dependency_caches`]): Cargo's
/// `registry` and `git` folders and Go's module cache. A build that needs a
/// dependency not yet unpacked there fails; the user runs `cargo fetch` or
/// `go mod download` in their own shell ([`dependency_cache_hint`]).
///
/// No toolchain install folder (`~/.rustup`, `GOPATH/bin`, npm's global
/// prefix) or `bin` folder is included, because the programs in them run
/// outside the sandbox later. As a second guard, a path that is, contains or
/// lies inside a folder on `PATH` is left out ([`dropped_writable_paths`]
/// lists those). The workspace is kept even then: Crumb's file tools write
/// it from outside the sandbox anyway.
#[must_use]
pub fn writable_paths(workspace: &Path) -> Vec<PathBuf> {
    writable_paths_with(workspace, &[])
}

/// The credential store in `hidden` that `path` is inside of, or that lies
/// inside `path`, if any. Paths are compared after resolving symbolic links,
/// falling back to the path as given when it cannot be resolved.
///
/// A directory that holds a credential store must never be granted as a
/// whole: on Linux a write grant also allows reading everything below it,
/// which would undo the read allowlist built by [`read_grants`].
#[must_use]
pub fn credential_overlap(path: &Path, hidden: &[PathBuf]) -> Option<PathBuf> {
    let resolve = |path: &Path| std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let path = resolve(path);
    hidden.iter().find_map(|store| {
        let resolved = resolve(store);
        (path.starts_with(&resolved) || resolved.starts_with(&path)).then(|| store.clone())
    })
}

/// Directories an agent command may write to: [`writable_paths`] plus the
/// directories the user added with `/add-dir`. An added directory that is,
/// holds or sits inside a credential store from [`hidden_paths`] is left
/// out, so it can never widen access to those stores. An added directory
/// that overlaps a folder on `PATH` is left out too, like a toolchain cache
/// would be ([`dropped_writable_paths`]).
#[must_use]
pub fn writable_paths_with(workspace: &Path, additional: &[PathBuf]) -> Vec<PathBuf> {
    let hidden = if additional.is_empty() {
        Vec::new()
    } else {
        hidden_paths()
    };
    writable_with_hidden(workspace, additional, &hidden)
}

fn writable_with_hidden(
    workspace: &Path,
    additional: &[PathBuf],
    hidden: &[PathBuf],
) -> Vec<PathBuf> {
    split_writable_paths_with(workspace, additional, hidden, &|name| {
        std::env::var_os(name)
    })
    .0
}

/// Toolchain and temporary paths left out of [`writable_paths`] because they
/// overlap a folder on `PATH`.
#[must_use]
pub fn dropped_writable_paths(workspace: &Path) -> Vec<PathBuf> {
    split_writable_paths(workspace, &|name| std::env::var_os(name)).1
}

/// The writable paths for `workspace`, and the ones dropped for overlapping
/// a folder on `PATH`, reading the environment through `env`.
fn split_writable_paths(workspace: &Path, env: Env<'_>) -> (Vec<PathBuf>, Vec<PathBuf>) {
    split_writable_paths_with(workspace, &[], &[], env)
}

/// [`split_writable_paths`] with the `/add-dir` directories in `additional`;
/// those overlapping a credential store in `hidden` are never granted.
fn split_writable_paths_with(
    workspace: &Path,
    additional: &[PathBuf],
    hidden: &[PathBuf],
    env: Env<'_>,
) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut paths = additional
        .iter()
        .filter(|path| path.is_absolute() && credential_overlap(path, hidden).is_none())
        .cloned()
        .collect::<Vec<_>>();
    paths.extend([
        std::env::temp_dir(),
        PathBuf::from("/tmp"),
        PathBuf::from("/var/tmp"),
        PathBuf::from("/dev"),
    ]);
    paths.extend(toolchain_cache_paths(env));
    // Paths that do not exist cannot be granted, and would let a command
    // create them where Crumb did not intend.
    paths.retain(|path| path.is_absolute() && path.exists());
    paths.sort();
    paths.dedup();
    let on_path = env("PATH")
        .map(|value| {
            std::env::split_paths(&value)
                .filter(|path| path.is_absolute())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let (mut kept, dropped) = drop_path_overlaps(paths, &on_path);
    if workspace.is_dir() {
        kept.push(workspace.to_path_buf());
        kept.sort();
        kept.dedup();
    }
    (kept, dropped)
}

/// Cargo's home: `CARGO_HOME`, or `~/.cargo`.
fn cargo_home(env: Env<'_>) -> Option<PathBuf> {
    env("CARGO_HOME")
        .map(PathBuf::from)
        .or_else(|| env("HOME").map(|home| PathBuf::from(home).join(".cargo")))
}

/// npm's cache folder: `npm_config_cache`, or `~/.npm`.
fn npm_cache(env: Env<'_>) -> Option<PathBuf> {
    env("npm_config_cache")
        .or_else(|| env("NPM_CONFIG_CACHE"))
        .map(PathBuf::from)
        .or_else(|| env("HOME").map(|home| PathBuf::from(home).join(".npm")))
}

/// Go's module cache: `GOMODCACHE`, or `pkg/mod` in the first `GOPATH`
/// entry (`~/go` by default).
fn go_module_cache(env: Env<'_>) -> Option<PathBuf> {
    env("GOMODCACHE").map(PathBuf::from).or_else(|| {
        env("GOPATH")
            .and_then(|value| std::env::split_paths(&value).next())
            .or_else(|| env("HOME").map(|home| PathBuf::from(home).join("go")))
            .map(|gopath| gopath.join("pkg").join("mod"))
    })
}

/// Folders holding dependency sources that sandboxed commands may read but
/// not write, each with the command that fills it from the user's own
/// shell: Cargo's `registry` and `git` folders (`cargo fetch` downloads and
/// unpacks) and Go's module cache (`go mod download` downloads and
/// extracts). Go, like Cargo, reuses a cached archive without hashing it
/// again, so its download cache is read-only as well, not only the
/// extracted modules.
fn dependency_caches(env: Env<'_>) -> Vec<(PathBuf, &'static str)> {
    let mut caches = Vec::new();
    if let Some(cargo) = cargo_home(env) {
        caches.extend(
            CARGO_SOURCE_DIRS
                .iter()
                .map(|name| (cargo.join(name), "cargo fetch")),
        );
    }
    caches.extend(go_module_cache(env).map(|cache| (cache, "go mod download")));
    caches.retain(|(cache, _)| cache.is_absolute());
    caches
}

/// Cache folders and lock files builds write, whether or not they exist.
fn toolchain_cache_paths(env: Env<'_>) -> Vec<PathBuf> {
    let home = env("HOME").map(PathBuf::from);
    let mut paths = Vec::new();
    if let Some(cargo) = cargo_home(env) {
        paths.extend(CARGO_LOCK_FILES.iter().map(|name| cargo.join(name)));
    }
    // Go: the build cache. Not the module cache, and never `GOPATH/bin`.
    paths.extend(env("GOCACHE").map(PathBuf::from));
    paths.extend(env("XDG_CACHE_HOME").map(PathBuf::from));
    paths.extend(home.as_ref().map(|home| home.join(".cache")));
    if let Some(npm) = npm_cache(env) {
        paths.extend(NPM_DIRS.iter().map(|name| npm.join(name)));
    }
    paths
}

/// Splits `paths` into those that do not overlap any folder in `on_path`
/// and those that do: equal to one, inside one, or containing one. Paths
/// are compared as given and after resolving links.
fn drop_path_overlaps(paths: Vec<PathBuf>, on_path: &[PathBuf]) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let forms = |path: &Path| {
        let mut forms = vec![path.to_path_buf()];
        if let Ok(resolved) = std::fs::canonicalize(path)
            && resolved != path
        {
            forms.push(resolved);
        }
        forms
    };
    let on_path = on_path
        .iter()
        .flat_map(|folder| forms(folder.as_path()))
        .collect::<Vec<_>>();
    paths.into_iter().partition(|path| {
        !forms(path).iter().any(|form| {
            on_path
                .iter()
                .any(|folder| form.starts_with(folder) || folder.starts_with(form))
        })
    })
}

/// Creates the empty lock files in Cargo's home and the folders in npm's
/// cache that sandboxed builds write (`.package-cache`,
/// `.package-cache-mutate`, `.global-cache`, `_cacache`, `_logs`), as Cargo
/// and npm would themselves. The sandbox can write these but not the
/// folders around them, so they must exist before a sandboxed command
/// starts. Homes that do not exist are left alone, existing files are not
/// changed, and nothing is created in the dependency caches. Runs once per
/// process.
pub fn prepare_toolchain_caches() {
    static PREPARED: std::sync::Once = std::sync::Once::new();
    PREPARED.call_once(|| prepare_toolchain_caches_with(&|name| std::env::var_os(name)));
}

fn prepare_toolchain_caches_with(env: Env<'_>) {
    if let Some(cargo) = cargo_home(env).filter(|cargo| cargo.is_dir()) {
        for name in CARGO_LOCK_FILES {
            let _ = std::fs::OpenOptions::new()
                .append(true)
                .create(true)
                .open(cargo.join(name));
        }
    }
    if let Some(npm) = npm_cache(env).filter(|npm| npm.is_dir()) {
        for name in NPM_DIRS {
            let _ = std::fs::create_dir_all(npm.join(name));
        }
    }
}

/// Builds the command that runs `program arguments…` inside the agent
/// command sandbox, started through `launcher` (Crumb's own executable),
/// with the same writable, read-only and hidden paths as agent shell
/// commands. The environment is left to the caller.
#[must_use]
pub fn sandboxed_command(
    launcher: &Path,
    workspace: &Path,
    program: &Path,
    arguments: impl IntoIterator<Item = OsString>,
) -> std::process::Command {
    sandboxed_command_with(launcher, workspace, &[], program, arguments)
}

/// [`sandboxed_command`] that may also write the directories the user added
/// with `/add-dir` ([`writable_paths_with`]).
#[must_use]
pub fn sandboxed_command_with(
    launcher: &Path,
    workspace: &Path,
    additional: &[PathBuf],
    program: &Path,
    arguments: impl IntoIterator<Item = OsString>,
) -> std::process::Command {
    let mut command = std::process::Command::new(launcher);
    command.args(wrapped_arguments(
        &writable_paths_with(workspace, additional),
        &read_only_paths(workspace),
        &hidden_paths(),
        program,
        arguments,
    ));
    command
}

/// Whether a failure looks like a write the sandbox refused. Case is
/// ignored: Go spells these errors in lower case.
#[must_use]
pub fn looks_blocked(stderr: &str) -> bool {
    let stderr = stderr.to_ascii_lowercase();
    [
        "permission denied",
        "read-only file system",
        "operation not permitted",
    ]
    .iter()
    .any(|message| stderr.contains(message))
}

/// Folder names that mark a dependency cache in an error message, for when
/// the tool names a cache Crumb did not derive from the environment (for
/// example one set with `go env -w`).
const DEPENDENCY_CACHE_MARKERS: &[(&str, &str)] = &[
    ("/registry/src/", "cargo fetch"),
    ("/registry/cache/", "cargo fetch"),
    ("/registry/index/", "cargo fetch"),
    ("/git/checkouts/", "cargo fetch"),
    ("/git/db/", "cargo fetch"),
    ("/pkg/mod/", "go mod download"),
];

/// A note for a failure whose output shows a refused write in a dependency
/// cache, naming the command that unpacks dependencies from the user's own
/// shell. Added after the general sandbox hint.
#[must_use]
pub fn dependency_cache_hint(output: &str) -> Option<String> {
    dependency_cache_hint_with(output, &|name| std::env::var_os(name))
}

fn dependency_cache_hint_with(output: &str, env: Env<'_>) -> Option<String> {
    if !looks_blocked(output) {
        return None;
    }
    let caches = dependency_caches(env);
    let command = caches
        .iter()
        .find(|(cache, _)| output.contains(&*cache.to_string_lossy()))
        .map(|(_, command)| *command)
        .or_else(|| {
            DEPENDENCY_CACHE_MARKERS
                .iter()
                .find(|(marker, _)| output.contains(marker))
                .map(|(_, command)| *command)
        })?;
    Some(format!(
        "New dependencies must be unpacked outside the sandbox: run `{command}` in your own \
         terminal, then try again. (Tell the user this; the sandbox cannot write dependency \
         caches, and retrying with run_shell will fail the same way.)"
    ))
}

/// Paths that agent commands must not change even when they lie inside a
/// writable path: the project's `.crumb` folder, which holds Crumb's
/// settings (Crumb writes its own state there from its own process, never
/// from an agent command), and the dependency caches
/// ([`dependency_caches`]), in case one lies inside a writable cache folder.
///
/// Only the macOS Seatbelt profile enforces this. Landlock only grants
/// access, so a folder below a writable path cannot be made read-only
/// again. On Linux Crumb instead notices changes to its settings made during
/// a turn and does not apply them without the user's confirmation; a
/// dependency cache placed inside a writable folder stays writable there.
#[must_use]
pub fn read_only_paths(workspace: &Path) -> Vec<PathBuf> {
    let mut paths = vec![workspace.join(".crumb")];
    paths.extend(
        dependency_caches(&|name| std::env::var_os(name))
            .into_iter()
            .map(|(cache, _)| cache),
    );
    paths
}

/// Arguments for `launcher` that run `program args…` inside the sandbox.
pub(crate) fn wrapped_arguments(
    writable: &[PathBuf],
    read_only: &[PathBuf],
    hidden: &[PathBuf],
    program: &Path,
    arguments: impl IntoIterator<Item = OsString>,
) -> Vec<OsString> {
    let mut wrapped = vec![OsString::from(SANDBOX_EXEC_ARG)];
    for path in writable {
        wrapped.push(OsString::from("--write"));
        wrapped.push(path.clone().into_os_string());
    }
    for path in read_only {
        wrapped.push(OsString::from("--read-only"));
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
    /// Paths below `writable` that stay read-only (enforced on macOS only).
    pub read_only: Vec<PathBuf>,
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
    let mut read_only = Vec::new();
    let mut hidden = Vec::new();
    loop {
        match arguments.next() {
            Some(flag) if flag == "--write" => {
                let path = arguments
                    .next()
                    .ok_or_else(|| "--write needs a directory".to_owned())?;
                writable.push(PathBuf::from(path));
            }
            Some(flag) if flag == "--read-only" => {
                let path = arguments
                    .next()
                    .ok_or_else(|| "--read-only needs a path".to_owned())?;
                read_only.push(PathBuf::from(path));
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
        read_only,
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

/// On non-Linux targets, thread-level Landlock confinement is not used.
///
/// # Errors
///
/// Never returns an error on non-Linux targets.
#[cfg(not(target_os = "linux"))]
pub fn restrict_current_thread(_writable: &[PathBuf], _hidden: &[PathBuf]) -> Result<bool, String> {
    Ok(false)
}

fn escape_seatbelt_string(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            '\0' => {}
            other => escaped.push(other),
        }
    }
    escaped
}

fn expand_seatbelt_paths(paths: &[PathBuf]) -> Vec<PathBuf> {
    let mut expanded = Vec::new();
    for path in paths {
        if let Ok(canonical) = std::fs::canonicalize(path)
            && canonical != *path
        {
            expanded.push(canonical);
        }
        expanded.push(path.clone());
    }
    expanded.sort();
    expanded.dedup();
    expanded
}

/// Like [`expand_seatbelt_paths`], but resolves only the parent folder, so a
/// path that does not exist yet is also covered under its resolved parent.
fn expand_seatbelt_children(paths: &[PathBuf]) -> Vec<PathBuf> {
    let mut expanded = Vec::new();
    for path in paths {
        if let (Some(parent), Some(name)) = (path.parent(), path.file_name())
            && let Ok(canonical) = std::fs::canonicalize(parent)
            && canonical != parent
        {
            expanded.push(canonical.join(name));
        }
        expanded.push(path.clone());
    }
    expanded.sort();
    expanded.dedup();
    expanded
}

/// Builds a macOS Seatbelt (SBPL) profile that allows reads everywhere except
/// `hidden`, and denies writes everywhere except `writable`. Paths in
/// `read_only` stay unwritable even inside `writable`.
#[must_use]
pub fn seatbelt_profile(writable: &[PathBuf], read_only: &[PathBuf], hidden: &[PathBuf]) -> String {
    use std::fmt::Write as _;

    let mut profile = String::from("(version 1)\n(allow default)\n(deny file-write*)\n");
    let writable = expand_seatbelt_paths(writable);
    if !writable.is_empty() {
        profile.push_str("(allow file-write*\n");
        for path in writable {
            let escaped = escape_seatbelt_string(&path.to_string_lossy());
            let _ = writeln!(profile, "    (subpath \"{escaped}\")");
        }
        profile.push_str(")\n");
    }
    // Later rules win in SBPL, so this narrows the allow above.
    let read_only = expand_seatbelt_children(read_only);
    if !read_only.is_empty() {
        profile.push_str("(deny file-write*\n");
        for path in read_only {
            let escaped = escape_seatbelt_string(&path.to_string_lossy());
            let _ = writeln!(profile, "    (subpath \"{escaped}\")");
        }
        profile.push_str(")\n");
    }
    let hidden = expand_seatbelt_paths(hidden);
    if !hidden.is_empty() {
        profile.push_str("(deny file-read*\n");
        for path in hidden {
            let escaped = escape_seatbelt_string(&path.to_string_lossy());
            let _ = writeln!(profile, "    (subpath \"{escaped}\")");
        }
        profile.push_str(")\n");
    }
    profile
}

/// Whether this system can enforce the agent command sandbox. On Linux, probes
/// Landlock on a short-lived thread; on macOS, probes `/usr/bin/sandbox-exec`.
#[must_use]
pub fn sandbox_available() -> bool {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new(SEATBELT_EXEC)
            .args(["-p", "(version 1)(allow default)", "/usr/bin/true"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    }
    #[cfg(not(target_os = "macos"))]
    {
        std::thread::Builder::new()
            .name("crumb-sandbox-probe".to_owned())
            .spawn(|| restrict_current_thread(&[], &[]).unwrap_or(false))
            .ok()
            .and_then(|probe| probe.join().ok())
            .unwrap_or(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrapped_arguments_round_trip_through_the_parser() {
        let writable = vec![PathBuf::from("/work"), PathBuf::from("/tmp")];
        let read_only = vec![PathBuf::from("/work/.crumb")];
        let hidden = vec![PathBuf::from("/home/me/.ssh")];
        let wrapped = wrapped_arguments(
            &writable,
            &read_only,
            &hidden,
            Path::new("/bin/sh"),
            [OsString::from("-c"), OsString::from("echo --write -- x")],
        );
        assert_eq!(wrapped[0], SANDBOX_EXEC_ARG);

        let parsed = parse_sandbox_exec(wrapped.into_iter().skip(1)).expect("parses");
        assert_eq!(parsed.writable, writable);
        assert_eq!(parsed.read_only, read_only);
        assert_eq!(parsed.hidden, hidden);
        assert_eq!(parsed.program, "/bin/sh");
        assert_eq!(parsed.arguments, ["-c", "echo --write -- x"]);
    }

    #[test]
    fn malformed_invocations_are_rejected() {
        assert!(parse_sandbox_exec([OsString::from("--write")]).is_err());
        assert!(parse_sandbox_exec([OsString::from("--hide")]).is_err());
        assert!(parse_sandbox_exec([OsString::from("--read-only")]).is_err());
        assert!(parse_sandbox_exec([OsString::from("sh")]).is_err());
        assert!(parse_sandbox_exec([OsString::from("--")]).is_err());
    }

    #[test]
    fn writable_paths_include_the_workspace_and_temp() {
        let workspace = tempfile::tempdir().expect("workspace");
        let paths = writable_paths(workspace.path());
        assert!(paths.contains(&workspace.path().to_path_buf()));
        assert!(paths.iter().all(|path| path.exists()));
    }

    /// `writable` without the temporary folder that holds the fake home
    /// (`/tmp` on Linux). That folder is writable on purpose, and would hide
    /// whether the toolchain grants themselves expose the home; a real home
    /// does not live inside it.
    fn outside_temp(writable: Vec<PathBuf>, home: &Path) -> Vec<PathBuf> {
        let temp = [
            std::env::temp_dir(),
            PathBuf::from("/tmp"),
            PathBuf::from("/var/tmp"),
        ];
        writable
            .into_iter()
            .filter(|path| {
                let fake_home_temp = temp.contains(path)
                    && (home.starts_with(path)
                        || std::fs::canonicalize(path).is_ok_and(|real| home.starts_with(real)));
                !fake_home_temp
            })
            .collect()
    }

    /// A home folder with Cargo, rustup, npm, Go and `~/.local/bin` laid out
    /// as their installers leave them.
    fn fake_toolchain_home() -> (tempfile::TempDir, PathBuf) {
        let directory = tempfile::tempdir().expect("home");
        let home = directory.path().canonicalize().expect("canonical home");
        for folder in [
            ".cargo/bin",
            ".rustup/toolchains/stable/bin",
            ".rustup/downloads",
            ".npm/_npx",
            "go/bin",
            "go/pkg/mod/cache/download/example.com/x/@v",
            "go/pkg/mod/example.com/x@v1.0.0",
            ".cargo/registry/index/index.crates.io-1",
            ".cargo/registry/cache/index.crates.io-1",
            ".cargo/registry/src/index.crates.io-1/x-1.0.0",
            ".cargo/git/db/x-1",
            ".cargo/git/checkouts/x-1/abc",
            ".local/bin",
            ".cache/pip",
        ] {
            std::fs::create_dir_all(home.join(folder)).expect("folder");
        }
        std::fs::write(home.join(".cargo/env"), "# env").expect("env");
        std::fs::write(
            home.join(".cargo/registry/src/index.crates.io-1/x-1.0.0/build.rs"),
            "fn main() {}",
        )
        .expect("build script");
        (directory, home)
    }

    /// An environment with only `HOME` and `PATH` set.
    fn fake_env(home: &Path, on_path: &[PathBuf]) -> impl Fn(&str) -> Option<OsString> + use<> {
        let home = home.as_os_str().to_owned();
        let on_path = std::env::join_paths(on_path).expect("PATH");
        move |name: &str| match name {
            "HOME" => Some(home.clone()),
            "PATH" => Some(on_path.clone()),
            _ => None,
        }
    }

    #[test]
    fn writable_paths_leave_out_toolchain_bin_and_install_folders() {
        let (_directory, home) = fake_toolchain_home();
        let workspace = tempfile::tempdir().expect("workspace");
        let on_path = vec![
            home.join(".cargo/bin"),
            home.join(".local/bin"),
            home.join("go/bin"),
        ];
        let env = fake_env(&home, &on_path);
        prepare_toolchain_caches_with(&env);
        let (writable, dropped) = split_writable_paths(workspace.path(), &env);

        for expected in [
            home.join(".cargo/.package-cache"),
            home.join(".cargo/.package-cache-mutate"),
            home.join(".cargo/.global-cache"),
            home.join(".cache"),
            home.join(".npm/_cacache"),
            home.join(".npm/_logs"),
            workspace.path().to_path_buf(),
        ] {
            assert!(
                writable.contains(&expected),
                "{} is writable",
                expected.display()
            );
        }
        for path in &writable {
            assert!(
                !path.components().any(|part| part.as_os_str() == "bin"),
                "{} is a bin folder",
                path.display()
            );
            assert!(
                !path.starts_with(home.join(".rustup")),
                "{}",
                path.display()
            );
            assert!(
                !path.starts_with(home.join(".npm/_npx")),
                "{}",
                path.display()
            );
            for folder in [
                home.clone(),
                home.join(".cargo"),
                home.join(".npm"),
                home.join("go"),
            ] {
                assert_ne!(
                    path,
                    &folder,
                    "{} is a whole toolchain home",
                    path.display()
                );
            }
            for folder in &on_path {
                assert!(
                    !path.starts_with(folder) && !folder.starts_with(path),
                    "{} overlaps {}",
                    path.display(),
                    folder.display()
                );
            }
        }
        // The fake home lives in a temporary folder, so that folder (`/tmp`
        // on Linux) contains the fake `PATH` and is rightly dropped. No
        // toolchain cache may be. The temporary folder is compared resolved:
        // macOS reports `/var/...` for `/private/var/...`, and Windows a
        // short `RUNNER~1` name for the long one.
        assert!(
            dropped.iter().all(|path| {
                let real = std::fs::canonicalize(path).unwrap_or_else(|_| path.clone());
                home.starts_with(&real)
            }),
            "{dropped:?}"
        );
    }

    #[test]
    fn writable_paths_drop_anything_that_overlaps_a_folder_on_path() {
        let (_directory, home) = fake_toolchain_home();
        let workspace = tempfile::tempdir().expect("workspace");
        std::fs::create_dir_all(home.join(".cache/tool/bin")).expect("tool");
        std::fs::create_dir_all(home.join(".npm/_cacache")).expect("npm cache");
        std::fs::create_dir_all(home.join(".npm/_logs")).expect("npm logs");
        // A link on PATH that leads into a cache is resolved.
        #[cfg(unix)]
        std::os::unix::fs::symlink(home.join(".npm/_cacache"), home.join("linked")).expect("link");
        let on_path = vec![
            // Inside a writable cache: the cache is dropped.
            home.join(".cache/tool/bin"),
            // Inside the workspace: the workspace stays writable.
            workspace.path().join("bin"),
            home.join("linked"),
        ];
        let env = fake_env(&home, &on_path);
        let (writable, dropped) = split_writable_paths(workspace.path(), &env);

        assert!(dropped.contains(&home.join(".cache")), "{dropped:?}");
        assert!(!writable.contains(&home.join(".cache")));
        #[cfg(unix)]
        {
            assert!(dropped.contains(&home.join(".npm/_cacache")), "{dropped:?}");
            assert!(!writable.contains(&home.join(".npm/_cacache")));
        }
        assert!(writable.contains(&workspace.path().to_path_buf()));
        assert!(writable.contains(&home.join(".npm/_logs")));
    }

    #[test]
    fn preparing_caches_creates_only_missing_entries_in_existing_homes() {
        let directory = tempfile::tempdir().expect("home");
        let home = directory.path().to_path_buf();
        let env = fake_env(&home, &[]);
        prepare_toolchain_caches_with(&env);
        assert!(!home.join(".cargo").exists(), "no Cargo home is created");
        assert!(!home.join(".npm").exists(), "no npm cache is created");

        std::fs::create_dir_all(home.join(".cargo")).expect("cargo");
        std::fs::write(home.join(".cargo/.global-cache"), "data").expect("tracker");
        prepare_toolchain_caches_with(&env);
        assert!(home.join(".cargo/.package-cache").is_file());
        assert!(
            !home.join(".cargo/registry").exists() && !home.join(".cargo/git").exists(),
            "nothing is created in the dependency caches"
        );
        assert_eq!(
            std::fs::read_to_string(home.join(".cargo/.global-cache")).expect("tracker"),
            "data",
            "existing files are not changed"
        );
        assert!(!home.join(".cargo/bin").exists());
    }

    #[cfg(unix)]
    #[test]
    fn seatbelt_profile_follows_the_narrowed_paths() {
        let (_directory, home) = fake_toolchain_home();
        let workspace = tempfile::tempdir().expect("workspace");
        let env = fake_env(&home, &[home.join(".cargo/bin")]);
        prepare_toolchain_caches_with(&env);
        let (writable, _) = split_writable_paths(workspace.path(), &env);
        let read_only = dependency_caches(&env)
            .into_iter()
            .map(|(cache, _)| cache)
            .collect::<Vec<_>>();
        let profile = seatbelt_profile(&writable, &read_only, &[]);
        let subpath = |path: &Path| format!("(subpath \"{}\")", path.display());
        // The allow rule comes first; the deny rule after it wins.
        let deny = profile
            .match_indices("(deny file-write*")
            .nth(1)
            .map(|(index, _)| index)
            .expect("deny rule for dependency caches");
        let (allow_rule, deny_rule) = profile.split_at(deny);
        assert!(allow_rule.contains(&subpath(&home.join(".cargo/.package-cache"))));
        for source in [
            home.join(".cargo/registry"),
            home.join(".cargo/git"),
            home.join("go/pkg/mod"),
        ] {
            assert!(
                !allow_rule.contains(&subpath(&source)),
                "{}",
                source.display()
            );
            assert!(
                deny_rule.contains(&subpath(&source)),
                "{}",
                source.display()
            );
        }
        for denied in [
            home.join(".cargo"),
            home.join(".cargo/bin"),
            home.join(".rustup"),
            home.join(".npm"),
            home.join("go"),
        ] {
            assert!(!profile.contains(&subpath(&denied)), "{}", denied.display());
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn landlock_keeps_toolchain_bin_folders_read_only() {
        let (_directory, home) = fake_toolchain_home();
        let workspace = tempfile::tempdir().expect("workspace");
        let env = fake_env(&home, &[home.join(".cargo/bin")]);
        prepare_toolchain_caches_with(&env);
        let (writable, _) = split_writable_paths(workspace.path(), &env);
        let result = std::thread::spawn(move || {
            let enforced = restrict_current_thread(&writable, &[]).expect("ruleset");
            let write = |relative: &str| std::fs::write(home.join(relative), "x").is_ok();
            let open_lock = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(home.join(".cargo/.package-cache"))
                .is_ok();
            (
                enforced,
                [write(".npm/_cacache/content"), open_lock],
                [
                    write(".cargo/bin/cargo"),
                    write(".cargo/config.toml"),
                    write(".cargo/env"),
                    write(".rustup/toolchains/stable/bin/rustc"),
                    write(".npm/_npx/package"),
                    write("go/bin/tool"),
                    write(".local/bin/tool"),
                ],
            )
        })
        .join()
        .expect("thread");
        let (enforced, allowed, refused) = result;
        if !enforced {
            return;
        }
        assert_eq!(allowed, [true; 2], "cache writes and the Cargo lock work");
        assert_eq!(
            refused, [false; 7],
            "bin and install folders stay read-only"
        );
    }

    #[test]
    fn dependency_sources_are_readable_but_not_writable() {
        let (_directory, home) = fake_toolchain_home();
        let workspace = tempfile::tempdir().expect("workspace");
        let env = fake_env(&home, &[]);
        prepare_toolchain_caches_with(&env);
        let writable = outside_temp(split_writable_paths(workspace.path(), &env).0, &home);
        let caches = dependency_caches(&env);
        let cache_paths = caches.iter().map(|(cache, _)| cache).collect::<Vec<_>>();
        assert_eq!(
            cache_paths,
            [
                &home.join(".cargo/registry"),
                &home.join(".cargo/git"),
                &home.join("go/pkg/mod"),
            ]
        );
        assert_eq!(
            caches
                .iter()
                .map(|(_, command)| *command)
                .collect::<Vec<_>>(),
            ["cargo fetch", "cargo fetch", "go mod download"]
        );
        for source in [
            ".cargo/registry/src/index.crates.io-1/x-1.0.0/build.rs",
            ".cargo/registry/cache/index.crates.io-1",
            ".cargo/registry/index/index.crates.io-1",
            ".cargo/git/checkouts/x-1/abc",
            ".cargo/git/db/x-1",
            "go/pkg/mod/example.com/x@v1.0.0",
            "go/pkg/mod/cache/download/example.com/x/@v",
        ] {
            let source = home.join(source);
            assert!(
                !writable.iter().any(|path| source.starts_with(path)),
                "{} is writable",
                source.display()
            );
        }
        // A module cache set apart from GOPATH is found too.
        let modules = home.join("modules");
        let custom = |name: &str| match name {
            "GOMODCACHE" => Some(modules.clone().into_os_string()),
            _ => env(name),
        };
        assert!(
            dependency_caches(&custom)
                .iter()
                .any(|(cache, _)| cache == &modules)
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn landlock_keeps_dependency_sources_read_only() {
        let (_directory, home) = fake_toolchain_home();
        let workspace = tempfile::tempdir().expect("workspace");
        let env = fake_env(&home, &[]);
        prepare_toolchain_caches_with(&env);
        let writable = outside_temp(split_writable_paths(workspace.path(), &env).0, &home);
        let build_script = ".cargo/registry/src/index.crates.io-1/x-1.0.0/build.rs";
        let result = std::thread::spawn(move || {
            let enforced = restrict_current_thread(&writable, &[]).expect("ruleset");
            let write = |relative: &str| std::fs::write(home.join(relative), "x").is_ok();
            (
                enforced,
                std::fs::read_to_string(home.join(build_script)).ok(),
                [
                    write(build_script),
                    write(".cargo/registry/src/index.crates.io-1/y-1.0.0"),
                    write(".cargo/registry/cache/index.crates.io-1/x-1.0.0.crate"),
                    write(".cargo/registry/index/index.crates.io-1/config.json"),
                    write(".cargo/git/checkouts/x-1/abc/build.rs"),
                    write(".cargo/git/db/x-1/config"),
                    write("go/pkg/mod/example.com/x@v1.0.0/x.go"),
                    write("go/pkg/mod/cache/download/example.com/x/@v/v1.0.0.zip"),
                ],
            )
        })
        .join()
        .expect("thread");
        let (enforced, read, refused) = result;
        if !enforced {
            return;
        }
        assert_eq!(
            read.as_deref(),
            Some("fn main() {}"),
            "sources stay readable"
        );
        assert_eq!(refused, [false; 8], "dependency sources stay read-only");
    }

    #[test]
    fn refused_writes_in_dependency_caches_name_the_unpack_command() {
        let home = PathBuf::from("/home/me");
        let env = fake_env(&home, &[]);
        let cargo = "error: failed to open `/home/me/.cargo/registry/src/index.crates.io-1/\
                     x-1.0.0/.cargo-ok`\n\nCaused by:\n  Permission denied (os error 13)";
        let hint = dependency_cache_hint_with(cargo, &env).expect("cargo hint");
        assert_eq!(
            hint,
            "New dependencies must be unpacked outside the sandbox: run `cargo fetch` in your \
             own terminal, then try again. (Tell the user this; the sandbox cannot write \
             dependency caches, and retrying with run_shell will fail the same way.)"
        );
        let git = "failed to create directory `/home/me/.cargo/git/checkouts/x-1`: \
                   Permission denied (os error 13)";
        assert!(dependency_cache_hint_with(git, &env).is_some_and(|h| h.contains("cargo fetch")));
        // Go spells the error in lower case.
        let go = "go: example.com/x@v1.0.0: mkdir /home/me/go/pkg/mod/cache/download/\
                  example.com/x/@v: permission denied";
        assert!(looks_blocked(go));
        assert!(
            dependency_cache_hint_with(go, &env).is_some_and(|h| h.contains("go mod download"))
        );
        // A cache Crumb did not derive from the environment is still recognised.
        let elsewhere = "mkdir /srv/gopath/pkg/mod/example.com: permission denied";
        assert!(
            dependency_cache_hint_with(elsewhere, &env)
                .is_some_and(|h| h.contains("go mod download"))
        );
        // Other refused writes, and ordinary failures in a cache path, get no hint.
        let other = "error: failed to open `/home/me/.rustup/tmp/x`: Permission denied";
        assert_eq!(dependency_cache_hint_with(other, &env), None);
        let compile = "error[E0308]: mismatched types\n --> /home/me/.cargo/registry/src/x/lib.rs";
        assert_eq!(dependency_cache_hint_with(compile, &env), None);
    }

    #[test]
    fn added_directories_are_writable_and_reach_both_sandboxes() {
        let workspace = tempfile::tempdir().expect("workspace");
        let library = tempfile::tempdir().expect("library");
        let library = library.path().canonicalize().expect("canonical library");
        let sibling = library.parent().expect("parent").join("not-added");
        let paths = writable_paths_with(workspace.path(), std::slice::from_ref(&library));
        assert!(paths.contains(&workspace.path().to_path_buf()));
        assert!(paths.contains(&library), "the added directory is writable");
        assert!(!paths.contains(&sibling));

        // Linux: the helper's Landlock write rules come from these arguments.
        let wrapped = wrapped_arguments(&paths, &[], &[], Path::new("/bin/sh"), std::iter::empty());
        let parsed = parse_sandbox_exec(wrapped.into_iter().skip(1)).expect("parses");
        assert!(parsed.writable.contains(&library));

        // macOS: the Seatbelt profile allows writes below the added directory.
        let profile = seatbelt_profile(&parsed.writable, &[], &[]);
        let rule = format!(
            "(subpath \"{}\")",
            escape_seatbelt_string(&library.to_string_lossy())
        );
        let allow = profile.find("(allow file-write*").expect("write allowlist");
        assert!(profile[allow..].contains(&rule), "{profile}");
    }

    #[test]
    fn added_directories_overlapping_credentials_are_never_writable() {
        let (_directory, home, hidden) = fake_home();
        assert!(
            credential_overlap(&home, &hidden).is_some(),
            "home holds credential stores"
        );
        assert!(credential_overlap(&home.join(".config"), &hidden).is_some());
        assert!(credential_overlap(&home.join(".ssh"), &hidden).is_some());
        // `keys` is a symbolic link to `.ssh`, which `fake_home` makes on Unix only.
        #[cfg(unix)]
        assert!(credential_overlap(&home.join("keys"), &hidden).is_some());
        assert!(credential_overlap(&home.join("project"), &hidden).is_none());
        assert!(credential_overlap(&home.join(".config/git"), &hidden).is_none());

        let workspace = tempfile::tempdir().expect("workspace");
        let mut additional = vec![home.join(".config"), home.join("project")];
        if cfg!(unix) {
            additional.push(home.join("keys"));
        }
        let paths = writable_with_hidden(workspace.path(), &additional, &hidden);
        assert!(paths.contains(&home.join("project")));
        assert!(!paths.contains(&home.join(".config")));
        assert!(!paths.contains(&home.join("keys")));
        assert!(!paths.iter().any(|path| path.starts_with(home.join(".ssh"))));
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

    #[test]
    fn seatbelt_profile_escapes_paths_and_includes_writable_and_hidden() {
        let writable = vec![PathBuf::from(r#"/tmp/work "quoted"\dir"#)];
        let hidden = vec![PathBuf::from("/Users/me/.ssh")];
        let profile = seatbelt_profile(&writable, &[], &hidden);
        assert!(profile.starts_with("(version 1)\n(allow default)\n(deny file-write*)\n"));
        assert!(profile.contains(r#"(subpath "/tmp/work \"quoted\"\\dir")"#));
        assert!(profile.contains("(deny file-read*"));
        assert!(profile.contains(r#"(subpath "/Users/me/.ssh")"#));
    }

    #[cfg(unix)]
    #[test]
    fn seatbelt_profile_keeps_project_settings_read_only() {
        let workspace = PathBuf::from("/nonexistent-crumb-workspace");
        let profile = seatbelt_profile(
            std::slice::from_ref(&workspace),
            &read_only_paths(&workspace),
            &[],
        );
        let allow = profile.find("(allow file-write*").expect("allow rule");
        // The deny rule also lists the dependency caches, sorted with it.
        let deny = profile[allow..]
            .find("(deny file-write*\n")
            .map(|index| index + allow)
            .expect("deny rule after the allow rule");
        let settings = profile
            .find("(subpath \"/nonexistent-crumb-workspace/.crumb\")")
            .expect("deny rule for the settings folder");
        assert!(
            settings > deny,
            "the settings folder must be in the deny rule after the allow rule"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn seatbelt_blocks_writes_to_project_settings() {
        if !sandbox_available() {
            return;
        }
        let workspace = tempfile::tempdir().expect("workspace");
        std::fs::create_dir(workspace.path().join(".crumb")).expect("settings folder");
        let profile = seatbelt_profile(
            &[workspace.path().to_path_buf()],
            &read_only_paths(workspace.path()),
            &[],
        );
        let write = |relative: &str| {
            std::process::Command::new(SEATBELT_EXEC)
                .args(["-p", &profile, "/bin/sh", "-c"])
                .arg(format!(
                    "echo x > \"{}\"",
                    workspace.path().join(relative).display()
                ))
                .stderr(std::process::Stdio::null())
                .status()
                .expect("run write")
                .success()
        };
        assert!(write("ok.txt"), "workspace write should succeed");
        assert!(!write(".crumb/agent.json"), "settings write should fail");
        assert!(!workspace.path().join(".crumb/agent.json").exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn seatbelt_confines_writes_to_workspace_and_hides_credentials() {
        if !sandbox_available() {
            return;
        }
        let workspace = tempfile::tempdir().expect("workspace");
        let outside = tempfile::tempdir().expect("outside");
        let secret_dir = tempfile::tempdir().expect("secret");
        let secret_file = secret_dir.path().join("id_ed25519");
        std::fs::write(&secret_file, "secret-key").expect("write secret");

        let writable = vec![workspace.path().to_path_buf(), PathBuf::from("/dev")];
        let hidden = vec![secret_dir.path().to_path_buf()];
        let profile = seatbelt_profile(&writable, &[], &hidden);

        let inside_file = workspace.path().join("ok.txt");
        let outside_file = outside.path().join("blocked.txt");

        let inside_status = std::process::Command::new(SEATBELT_EXEC)
            .args(["-p", &profile, "/bin/sh", "-c"])
            .arg(format!("echo ok > \"{}\"", inside_file.display()))
            .status()
            .expect("run inside write");
        assert!(inside_status.success(), "workspace write should succeed");
        assert_eq!(
            std::fs::read_to_string(&inside_file).expect("read written file"),
            "ok\n"
        );

        let outside_status = std::process::Command::new(SEATBELT_EXEC)
            .args(["-p", &profile, "/bin/sh", "-c"])
            .arg(format!("echo no > \"{}\"", outside_file.display()))
            .stderr(std::process::Stdio::null())
            .status()
            .expect("run outside write");
        assert!(!outside_status.success(), "outside write should fail");
        assert!(!outside_file.exists());

        let secret_status = std::process::Command::new(SEATBELT_EXEC)
            .args(["-p", &profile, "/bin/cat"])
            .arg(&secret_file)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .expect("run hidden read");
        assert!(
            !secret_status.success(),
            "hidden credential read should fail"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn seatbelt_allows_git_and_cargo_in_workspace() {
        if !sandbox_available() {
            return;
        }
        let workspace = tempfile::tempdir().expect("workspace");
        let writable = writable_paths(workspace.path());
        let profile = seatbelt_profile(&writable, &read_only_paths(workspace.path()), &[]);
        let status = std::process::Command::new(SEATBELT_EXEC)
            .args([
                "-p",
                &profile,
                "/bin/sh",
                "-c",
                "git --version >/dev/null && cargo --version >/dev/null",
            ])
            .current_dir(workspace.path())
            .status()
            .expect("run toolchain check");
        assert!(status.success(), "git and cargo should work under seatbelt");
    }
}
