//! Files that commands from protected settings run outside the sandbox.
//!
//! Hooks, the status-line command, `checks.command`, an external harness,
//! local MCP servers, token optimizers and the graph command come from the
//! project settings that `config_guard` protects, and Crumb runs them outside
//! the agent sandbox. When such a command runs a script inside a folder the
//! sandbox can write, an agent turn could rewrite the script. Crumb records
//! these files when a turn starts, next to the settings, and does not run a
//! command whose file changed during a turn until the user confirms it with
//! `/config reload`.
//!
//! Crumb finds the files without guessing:
//!
//! - the program itself, when it is written as a path (`./scripts/check.sh`,
//!   `tools/lint`, `/abs/path`) rather than a name looked up on `PATH`;
//! - the script given to a known interpreter: `sh`, `bash`, `zsh`, `dash`,
//!   `ksh`, `.`/`source`, `python`/`python3`, `node`, `ruby`, `perl`,
//!   `pwsh`/`powershell`, `deno run`, `bun`, `npx` and `uv run`. The script is
//!   the first argument after the flags Crumb knows; for `deno`, `bun`, `npx`
//!   and `uv` it must look like a file (`./x`, `x.py`), not a package name.
//!
//! A command Crumb cannot read this way is reported once per session as one
//! it cannot check, and still runs: a shell line with pipes, `&&`, `;`,
//! redirections, variables, `$(…)` or globs; inline code (`python -c`,
//! `node -e`, `bash -c`); an interpreter flag Crumb does not know; a package
//! run by `npx`, `bunx`, `uv run` or `deno run`; and launchers that run
//! something else (`env`, `exec`, `sudo`, `make`, `just`, `npm`, `pnpm`,
//! `yarn` and similar). Programs found on `PATH` are not watched.

use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};

use crumb_agent::{
    AgentConfig, HarnessConfig, McpServer, McpTransport, OptimizerConfig, OutputKind,
    TokenOptimizer,
};

/// How Crumb starts a configured command.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Launch<'a> {
    /// A command line for the platform shell (`sh -c`, `cmd /C`).
    Shell(&'a str),
    /// A program and its arguments, started without a shell.
    Program {
        program: &'a Path,
        arguments: &'a [String],
    },
}

/// A command from protected settings that Crumb runs outside the sandbox.
#[derive(Clone, Copy, Debug)]
pub(crate) struct ConfiguredCommand<'a> {
    /// Where the command is configured, for example `hooks.pre_tool`.
    pub(crate) source: &'static str,
    pub(crate) launch: Launch<'a>,
}

impl ConfiguredCommand<'_> {
    fn describe(&self) -> String {
        let text = match self.launch {
            Launch::Shell(line) => line.to_owned(),
            Launch::Program { program, arguments } => {
                std::iter::once(program.display().to_string())
                    .chain(arguments.iter().cloned())
                    .collect::<Vec<_>>()
                    .join(" ")
            }
        };
        format!("{} `{text}`", self.source)
    }
}

/// The files a command runs.
#[derive(Debug, Eq, PartialEq)]
pub(crate) enum Scripts {
    /// The command runs these files (possibly none).
    Files(Vec<PathBuf>),
    /// Crumb cannot tell which files the command runs.
    Unverifiable,
}

/// What Crumb watches for one agent turn.
#[derive(Debug, Default, Eq, PartialEq)]
pub(crate) struct Watched {
    /// Files configured commands run, in folders the sandbox can write.
    pub(crate) files: Vec<PathBuf>,
    /// Configured commands whose files Crumb cannot tell.
    pub(crate) unverifiable: Vec<String>,
}

/// Every command in `config` (and the graph settings) that Crumb runs
/// outside the sandbox.
pub(crate) fn configured_commands<'a>(
    config: &'a AgentConfig,
    graph: Option<&'a crumb_graph::GraphSettings>,
) -> Vec<ConfiguredCommand<'a>> {
    let mut commands = Vec::new();
    for (source, hooks) in [
        ("hooks.pre_tool", &config.hooks.pre_tool),
        ("hooks.post_tool", &config.hooks.post_tool),
        ("hooks.on_stop", &config.hooks.on_stop),
        ("hooks.session_start", &config.hooks.session_start),
        ("hooks.user_prompt_submit", &config.hooks.user_prompt_submit),
    ] {
        commands.extend(hooks.iter().map(|hook| ConfiguredCommand {
            source,
            launch: Launch::Shell(&hook.command),
        }));
    }
    let shell = |source, line: Option<&'a str>| {
        line.map(str::trim)
            .filter(|line| !line.is_empty())
            .map(|line| ConfiguredCommand {
                source,
                launch: Launch::Shell(line),
            })
    };
    commands.extend(shell(
        "status_line.command",
        config.status_line.command.as_deref(),
    ));
    if config.checks.after_edit {
        commands.extend(shell("checks.command", config.checks.command.as_deref()));
    }
    let argv = |source, program: &'a PathBuf, arguments: &'a [String]| ConfiguredCommand {
        source,
        launch: Launch::Program { program, arguments },
    };
    match &config.harness {
        Some(HarnessConfig::Process {
            command, arguments, ..
        }) => commands.push(argv("harness.command", command, arguments)),
        Some(HarnessConfig::CodingCli { command, .. }) => {
            commands.push(argv("harness.command", command, &[]));
        }
        Some(HarnessConfig::Native) | None => {}
    }
    commands.extend(
        config
            .mcp_servers
            .iter()
            .filter(|server| runs_locally(server))
            .map(|server| argv("mcp_servers", &server.command, &server.arguments)),
    );
    commands.extend(
        config
            .optimizers
            .iter()
            .filter(|optimizer| optimizer.enabled)
            .map(|optimizer| argv("optimizers", &optimizer.command, &optimizer.arguments)),
    );
    if let Some(graph) = graph {
        commands.push(argv("graph.command", &graph.command, &[]));
    }
    commands
}

fn runs_locally(server: &McpServer) -> bool {
    server.enabled && server.transport == McpTransport::Stdio
}

/// The files to watch for a turn in `workspace` with `config`.
pub(crate) fn for_turn(config: &AgentConfig, workspace: &Path) -> Watched {
    let graph = crate::load_graph_settings(workspace).ok();
    watched(
        &configured_commands(config, graph.as_ref()),
        workspace,
        // Agent commands can also write the `/add-dir` directories.
        &crumb_tools::writable_paths_with(workspace, &crate::add_dir::effective(config)),
    )
}

/// The files `commands` run from `cwd` that lie in one of `writable`, plus
/// the commands Crumb cannot check.
pub(crate) fn watched(
    commands: &[ConfiguredCommand<'_>],
    cwd: &Path,
    writable: &[PathBuf],
) -> Watched {
    let roots = writable
        .iter()
        .map(|root| fs::canonicalize(root).unwrap_or_else(|_| root.clone()))
        .collect::<Vec<_>>();
    let mut watched = Watched::default();
    for command in commands {
        match scripts(command.launch, cwd) {
            Scripts::Files(files) => watched.files.extend(files.into_iter().filter(|file| {
                let place = located(file);
                roots.iter().any(|root| place.starts_with(root))
            })),
            Scripts::Unverifiable => watched.unverifiable.push(command.describe()),
        }
    }
    watched.files.sort();
    watched.files.dedup();
    watched.unverifiable.dedup();
    watched
}

/// Files `launch` runs when started in `cwd` that changed during an agent
/// turn and are not confirmed yet. Empty when the command may run.
pub(crate) fn changed_files(launch: Launch<'_>, cwd: &Path) -> Vec<PathBuf> {
    match scripts(launch, cwd) {
        Scripts::Files(files) => crate::config_guard::refused_scripts(&files),
        Scripts::Unverifiable => Vec::new(),
    }
}

/// Why Crumb did not run `what`, whose `changed` files changed during a turn.
pub(crate) fn refusal(what: &str, changed: &[PathBuf]) -> String {
    let files = changed
        .iter()
        .map(|file| file.display().to_string())
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "Crumb did not run {what}: {files} changed during an agent turn, and Crumb runs it \
         outside the sandbox. The user must review the change and run /config reload."
    )
}

/// Refuses to start the configured external harness when a file it runs
/// changed during an agent turn.
///
/// # Errors
///
/// Returns an error naming the changed files.
pub(crate) fn ensure_harness_may_run(config: &AgentConfig, workspace: &Path) -> anyhow::Result<()> {
    let (program, arguments): (&Path, &[String]) = match &config.harness {
        Some(HarnessConfig::Process {
            command, arguments, ..
        }) => (command.as_path(), arguments.as_slice()),
        Some(HarnessConfig::CodingCli { command, .. }) => (command.as_path(), &[]),
        Some(HarnessConfig::Native) | None => return Ok(()),
    };
    let changed = changed_files(Launch::Program { program, arguments }, workspace);
    if changed.is_empty() {
        Ok(())
    } else {
        anyhow::bail!(refusal("the agent harness", &changed))
    }
}

/// The local MCP servers that may start in `workspace`, and a diagnostic for
/// each one Crumb holds back because a file it runs changed during a turn.
pub(crate) fn startable_mcp_servers(
    servers: &[McpServer],
    workspace: &Path,
) -> (Vec<McpServer>, Vec<crumb_mcp::McpDiagnostic>) {
    let mut startable = Vec::new();
    let mut held = Vec::new();
    for server in servers {
        let changed = if runs_locally(server) {
            changed_files(
                Launch::Program {
                    program: &server.command,
                    arguments: &server.arguments,
                },
                workspace,
            )
        } else {
            Vec::new()
        };
        if changed.is_empty() {
            startable.push(server.clone());
        } else {
            held.push(crumb_mcp::McpDiagnostic {
                server_id: server.id.clone(),
                message: refusal("this MCP server", &changed),
            });
        }
    }
    (startable, held)
}

/// A configured token optimizer, held back while a file it runs waits for
/// the user's confirmation. Optimizers run during turns, on the output of
/// agent commands, and start without a working folder of their own.
pub(crate) struct WatchedOptimizer {
    inner: Box<dyn TokenOptimizer>,
    files: Vec<PathBuf>,
}

impl WatchedOptimizer {
    pub(crate) fn new(inner: Box<dyn TokenOptimizer>, configured: &OptimizerConfig) -> Self {
        let own = std::env::current_dir().unwrap_or_default();
        let launch = Launch::Program {
            program: &configured.command,
            arguments: &configured.arguments,
        };
        let files = match scripts(launch, &own) {
            Scripts::Files(files) => files,
            Scripts::Unverifiable => Vec::new(),
        };
        Self { inner, files }
    }
}

impl TokenOptimizer for WatchedOptimizer {
    fn name(&self) -> &str {
        self.inner.name()
    }

    fn available(&self) -> bool {
        self.inner.available() && crate::config_guard::refused_scripts(&self.files).is_empty()
    }

    fn optimize(&self, kind: OutputKind, input: &[u8], budget: usize) -> anyhow::Result<Vec<u8>> {
        self.inner.optimize(kind, input, budget)
    }
}

/// The files `launch` runs when started in `cwd`. Relative paths are also
/// resolved against Crumb's own working folder, because some commands start
/// without a working folder of their own.
pub(crate) fn scripts(launch: Launch<'_>, cwd: &Path) -> Scripts {
    let words = match launch {
        Launch::Shell(line) => {
            let Some(words) = shell_words(line) else {
                return Scripts::Unverifiable;
            };
            words
        }
        Launch::Program { program, arguments } => {
            std::iter::once(program.to_string_lossy().into_owned())
                .chain(arguments.iter().cloned())
                .collect()
        }
    };
    let Some((program, arguments)) = words.split_first() else {
        return Scripts::Files(Vec::new());
    };
    let mut paths = Vec::new();
    if has_separator(program) {
        paths.push(program.as_str());
    }
    match script_argument(program, arguments) {
        Script::None => {}
        Script::File(word) => paths.push(word),
        Script::Unknown => return Scripts::Unverifiable,
    }
    let cwd = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let own = std::env::current_dir()
        .ok()
        .map(|own| fs::canonicalize(&own).unwrap_or(own));
    let mut files = Vec::new();
    for word in paths {
        let Some(path) = expand_home(word) else {
            return Scripts::Unverifiable;
        };
        if path.is_absolute() {
            files.push(normal(&path));
        } else {
            files.push(normal(&cwd.join(&path)));
            if let Some(own) = &own {
                files.push(normal(&own.join(&path)));
            }
        }
    }
    files.sort();
    files.dedup();
    Scripts::Files(files)
}

/// What a command's arguments say about the script it runs.
#[derive(Debug, Eq, PartialEq)]
enum Script<'a> {
    /// No script file (the program is not an interpreter, or reads stdin).
    None,
    File(&'a str),
    /// Crumb cannot tell.
    Unknown,
}

/// Programs that run another command or project-defined tasks, so their
/// arguments cannot be checked.
const LAUNCHERS: &[&str] = &[
    "env", "exec", "eval", "command", "nohup", "timeout", "nice", "xargs", "sudo", "doas", "time",
    "make", "just", "npm", "pnpm", "yarn", "bunx", "uvx", "cmd",
];

/// File endings that mark an argument as a script rather than a package.
const SCRIPT_EXTENSIONS: &[&str] = &[
    "py", "js", "mjs", "cjs", "ts", "mts", "cts", "jsx", "tsx", "sh", "bash", "zsh", "rb", "pl",
    "ps1",
];

/// How a known interpreter takes its script.
struct Interpreter {
    names: &'static [&'static str],
    /// A subcommand that must come first (`deno run`, `uv run`).
    subcommand: Option<&'static str>,
    /// A subcommand that may come first (`bun run`).
    optional_subcommand: Option<&'static str>,
    /// Flags that take no value and run no code.
    flags: &'static [&'static str],
    /// Flags that take the next argument as a plain value.
    value_flags: &'static [&'static str],
    /// Flags whose value is the script (`pwsh -File`).
    script_flags: &'static [&'static str],
    /// Prefixes of further harmless flags (`deno run --allow-read=.`).
    flag_prefixes: &'static [&'static str],
    /// The script must look like a file, not a package or task name.
    needs_file: bool,
    /// Flags are matched without regard to case.
    ignore_case: bool,
}

const PLAIN: Interpreter = Interpreter {
    names: &[],
    subcommand: None,
    optional_subcommand: None,
    flags: &[],
    value_flags: &[],
    script_flags: &[],
    flag_prefixes: &[],
    needs_file: false,
    ignore_case: false,
};

const INTERPRETERS: &[Interpreter] = &[
    Interpreter {
        names: &["sh", "bash", "zsh", "dash", "ksh"],
        flags: &[
            "-e",
            "-u",
            "-x",
            "-v",
            "-l",
            "-f",
            "--login",
            "--norc",
            "--noprofile",
            "--posix",
        ],
        value_flags: &["-o", "-O"],
        ..PLAIN
    },
    Interpreter {
        names: &[".", "source"],
        ..PLAIN
    },
    Interpreter {
        names: &["python", "python3", "py"],
        flags: &["-B", "-E", "-I", "-O", "-P", "-q", "-s", "-S", "-u", "-v"],
        value_flags: &["-W", "-X"],
        ..PLAIN
    },
    Interpreter {
        names: &["node"],
        flags: &[
            "--no-warnings",
            "--no-deprecation",
            "--enable-source-maps",
            "--trace-warnings",
            "--experimental-strip-types",
        ],
        ..PLAIN
    },
    Interpreter {
        names: &["ruby"],
        flags: &["-w", "-W"],
        ..PLAIN
    },
    Interpreter {
        names: &["perl"],
        flags: &["-w", "-W", "-T"],
        ..PLAIN
    },
    Interpreter {
        names: &["pwsh", "powershell"],
        flags: &["-noprofile", "-nop", "-nologo", "-noninteractive", "-noni"],
        value_flags: &["-executionpolicy", "-ep", "-ex", "-workingdirectory", "-wd"],
        script_flags: &["-file", "-f"],
        ignore_case: true,
        ..PLAIN
    },
    Interpreter {
        names: &["deno"],
        subcommand: Some("run"),
        flags: &["-A", "-q", "--quiet", "--no-check", "--no-prompt"],
        flag_prefixes: &["--allow-", "--deny-", "--unstable"],
        needs_file: true,
        ..PLAIN
    },
    Interpreter {
        names: &["bun"],
        optional_subcommand: Some("run"),
        flags: &["--bun", "--silent", "--smol", "--hot", "--watch"],
        needs_file: true,
        ..PLAIN
    },
    Interpreter {
        names: &["npx"],
        flags: &["-y", "--yes", "--no", "-q", "--quiet"],
        needs_file: true,
        ..PLAIN
    },
    Interpreter {
        names: &["uv"],
        subcommand: Some("run"),
        flags: &[
            "-q",
            "--quiet",
            "--frozen",
            "--locked",
            "--no-sync",
            "--offline",
            "--no-project",
            "--isolated",
            "--script",
        ],
        needs_file: true,
        ..PLAIN
    },
];

impl Interpreter {
    fn named(&self, name: &str) -> bool {
        self.names.contains(&name)
            || (self.names.contains(&"python")
                && name
                    .strip_prefix("python")
                    .is_some_and(|version| version.chars().all(|c| c.is_ascii_digit() || c == '.')))
    }

    /// Whether `flag` is known to take no value and run no code.
    fn plain_flag(&self, flag: &str) -> bool {
        if self.flags.contains(&flag)
            || self
                .flag_prefixes
                .iter()
                .any(|prefix| flag.starts_with(prefix))
        {
            return true;
        }
        // Combined short flags such as `-eu` or `-OO`.
        flag.len() > 2
            && !flag.starts_with("--")
            && !self.ignore_case
            && flag[1..]
                .chars()
                .all(|letter| self.flags.contains(&format!("-{letter}").as_str()))
    }

    fn script<'a>(&self, arguments: &'a [String]) -> Script<'a> {
        let mut rest = arguments.iter().map(String::as_str);
        if let Some(subcommand) = self.subcommand
            && rest.next() != Some(subcommand)
        {
            return Script::Unknown;
        }
        let mut positional = false;
        while let Some(argument) = rest.next() {
            let flag = if self.ignore_case {
                argument.to_ascii_lowercase()
            } else {
                argument.to_owned()
            };
            if self.script_flags.contains(&flag.as_str()) {
                return rest.next().map_or(Script::Unknown, |word| self.file(word));
            }
            if self.value_flags.contains(&flag.as_str()) {
                if rest.next().is_none() {
                    return Script::Unknown;
                }
                continue;
            }
            if flag == "--" {
                return rest.next().map_or(Script::None, |word| self.file(word));
            }
            if flag == "-" {
                // Reads the script from stdin.
                return Script::None;
            }
            // `+o` and the like are shell options Crumb does not read.
            if flag.starts_with('-') || flag.starts_with('+') {
                if self.plain_flag(&flag) {
                    continue;
                }
                return Script::Unknown;
            }
            if !positional && self.optional_subcommand == Some(argument) {
                positional = true;
                continue;
            }
            return self.file(argument);
        }
        Script::None
    }

    fn file<'a>(&self, word: &'a str) -> Script<'a> {
        if self.needs_file && !looks_like_file(word) {
            Script::Unknown
        } else {
            Script::File(word)
        }
    }
}

fn script_argument<'a>(program: &str, arguments: &'a [String]) -> Script<'a> {
    let name = program_name(program);
    if LAUNCHERS.contains(&name.as_str()) {
        return Script::Unknown;
    }
    INTERPRETERS
        .iter()
        .find(|interpreter| interpreter.named(&name))
        .map_or(Script::None, |interpreter| interpreter.script(arguments))
}

/// A program's name without folders, in lower case, without a Windows
/// program extension.
fn program_name(program: &str) -> String {
    let name = program
        .rsplit(['/', std::path::MAIN_SEPARATOR])
        .next()
        .unwrap_or(program)
        .to_ascii_lowercase();
    for extension in [".exe", ".cmd", ".bat"] {
        if let Some(stem) = name.strip_suffix(extension) {
            return stem.to_owned();
        }
    }
    name
}

fn has_separator(word: &str) -> bool {
    word.contains('/') || (cfg!(windows) && word.contains('\\'))
}

/// Whether `word` names a file rather than a package or task.
fn looks_like_file(word: &str) -> bool {
    let explicit = word.starts_with("./")
        || word.starts_with("../")
        || word.starts_with('/')
        || word.starts_with("~/")
        || (cfg!(windows)
            && (word.starts_with(".\\") || word.starts_with("..\\") || word.contains(":\\")));
    explicit
        || Path::new(word)
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| SCRIPT_EXTENSIONS.contains(&extension))
}

/// `~/…` with the home folder put in; `None` when it is not set.
fn expand_home(word: &str) -> Option<PathBuf> {
    match word.strip_prefix("~/") {
        Some(rest) => std::env::var_os("HOME").map(|home| PathBuf::from(home).join(rest)),
        None => Some(PathBuf::from(word)),
    }
}

/// `path` without `.` components. `..` is kept: it is resolved by the
/// system when the command runs.
fn normal(path: &Path) -> PathBuf {
    path.components().collect()
}

/// `path` with the folders above it resolved, as far as they exist. The file
/// itself is not resolved: if it is a link, the link lives where it is.
fn located(path: &Path) -> PathBuf {
    let mut names = Vec::<OsString>::new();
    if let Some(name) = path.file_name() {
        names.push(name.to_owned());
    }
    let mut folder = path.parent();
    while let Some(current) = folder {
        if let Ok(resolved) = fs::canonicalize(current) {
            return names
                .iter()
                .rev()
                .fold(resolved, |resolved, name| resolved.join(name));
        }
        match current.file_name() {
            Some(name) => names.push(name.to_owned()),
            None => break,
        }
        folder = current.parent();
    }
    path.to_path_buf()
}

/// Splits a simple shell line into words. `None` when the line uses anything
/// beyond words and quotes: pipes, lists, redirections, expansions, globs,
/// comments, escapes, a leading variable assignment or several lines.
fn shell_words(line: &str) -> Option<Vec<String>> {
    let (special, quoted_special): (&[char], &[char]) = if cfg!(windows) {
        (
            &['&', '|', ';', '<', '>', '(', ')', '^', '%', '!', '\n', '\r'],
            &['%', '!', '\n', '\r'],
        )
    } else {
        (
            &[
                '&', '|', ';', '<', '>', '(', ')', '$', '`', '\\', '*', '?', '[', ']', '{', '}',
                '!', '#', '\n', '\r',
            ],
            &['$', '`', '\\', '\n', '\r'],
        )
    };
    let mut words = Vec::new();
    let mut word = String::new();
    let mut in_word = false;
    let mut characters = line.chars().peekable();
    while let Some(character) = characters.next() {
        if special.contains(&character) {
            return None;
        }
        match character {
            '\'' if cfg!(not(windows)) => {
                in_word = true;
                loop {
                    match characters.next()? {
                        '\'' => break,
                        // A quoted `~` is not the home folder.
                        '~' if word.is_empty() => return None,
                        inner => word.push(inner),
                    }
                }
            }
            '"' => {
                in_word = true;
                loop {
                    match characters.next()? {
                        '"' => break,
                        '~' if word.is_empty() => return None,
                        inner if quoted_special.contains(&inner) => return None,
                        inner => word.push(inner),
                    }
                }
            }
            // `~/` at the start of a word is the home folder; Crumb does not
            // follow any other use of `~`.
            '~' if in_word || characters.peek() != Some(&'/') => return None,
            // `NAME=value command` sets a variable for the command.
            '=' if words.is_empty() => return None,
            character if character.is_whitespace() => {
                if in_word {
                    words.push(std::mem::take(&mut word));
                    in_word = false;
                }
            }
            character => {
                in_word = true;
                word.push(character);
            }
        }
    }
    if in_word {
        words.push(word);
    }
    Some(words)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files(line: &str, cwd: &Path) -> Vec<PathBuf> {
        match scripts(Launch::Shell(line), cwd) {
            Scripts::Files(files) => files
                .into_iter()
                .filter(|file| file.starts_with(cwd))
                .collect(),
            Scripts::Unverifiable => panic!("`{line}` should be checkable"),
        }
    }

    fn workspace() -> (tempfile::TempDir, PathBuf) {
        let folder = tempfile::tempdir().expect("workspace");
        let root = fs::canonicalize(folder.path()).expect("canonical");
        (folder, root)
    }

    #[test]
    fn a_program_written_as_a_path_is_its_own_script() {
        let (_folder, root) = workspace();
        assert_eq!(
            files("./scripts/check.sh --fast", &root),
            [root.join("scripts/check.sh")]
        );
        assert_eq!(files("tools/lint", &root), [root.join("tools/lint")]);
        let spaced = root.join("a b.sh");
        assert_eq!(
            files(&format!("\"{}\"", spaced.display()), &root),
            std::slice::from_ref(&spaced)
        );
        // `cmd.exe` does not quote with `'`.
        #[cfg(not(windows))]
        assert_eq!(
            files(&format!("'{}'", spaced.display()), &root),
            std::slice::from_ref(&spaced)
        );
        assert_eq!(files("cargo fmt --all", &root), Vec::<PathBuf>::new());
        assert_eq!(
            files("notify-send 'Crumb is done'", &root),
            Vec::<PathBuf>::new()
        );
    }

    #[test]
    fn interpreters_run_their_first_argument() {
        let (_folder, root) = workspace();
        for (line, script) in [
            ("sh scripts/a.sh", "scripts/a.sh"),
            ("bash -eu ./b.sh one two", "b.sh"),
            ("zsh -o pipefail c.zsh", "c.zsh"),
            (". ./env.sh", "env.sh"),
            ("source env.sh", "env.sh"),
            ("python check.py", "check.py"),
            ("python3 -u -W ignore tools/check.py --x", "tools/check.py"),
            ("python3.12 -OO run.py", "run.py"),
            ("node --no-warnings ./hook.mjs", "hook.mjs"),
            ("ruby -w lint.rb", "lint.rb"),
            ("perl check.pl", "check.pl"),
            (
                "pwsh -NoProfile -ExecutionPolicy Bypass -File ./check.ps1",
                "check.ps1",
            ),
            ("deno run --allow-read=. -A main.ts", "main.ts"),
            ("bun run ./build.ts", "build.ts"),
            ("bun hook.js", "hook.js"),
            ("npx -y ./tools/hook.js", "tools/hook.js"),
            ("uv run --frozen server.py", "server.py"),
            ("bash -- ./after.sh", "after.sh"),
        ] {
            assert_eq!(files(line, &root), [root.join(script)], "{line}");
        }
        assert_eq!(
            files("./.venv/bin/python script.py", &root),
            [root.join(".venv/bin/python"), root.join("script.py")]
        );
    }

    #[test]
    fn a_program_and_arguments_are_read_the_same_way() {
        let (_folder, root) = workspace();
        let arguments = ["./mcp/server.js".to_owned()];
        let Scripts::Files(found) = scripts(
            Launch::Program {
                program: Path::new("node"),
                arguments: &arguments,
            },
            &root,
        ) else {
            panic!("checkable");
        };
        assert!(found.contains(&root.join("mcp/server.js")), "{found:?}");
        assert_eq!(
            scripts(
                Launch::Program {
                    program: Path::new("python3"),
                    arguments: &["-m".to_owned(), "server".to_owned()],
                },
                &root,
            ),
            Scripts::Unverifiable
        );
    }

    #[test]
    fn lines_crumb_cannot_read_are_unverifiable() {
        let (_folder, root) = workspace();
        // `cmd.exe` runs shell lines on Windows: it has no `$` variables,
        // backticks, globs or `'` quotes, and uses `%`, `!` and `^` instead.
        #[cfg(not(windows))]
        let native = [
            "./check.sh $FILE",
            "\"$HOME/check.sh\"",
            "`which check`",
            "./scripts/*.sh",
            "'unterminated",
        ];
        #[cfg(windows)]
        let native = [
            "./check.sh %FILE%",
            "\"%USERPROFILE%\\check.sh\"",
            "./check.sh !FILE!",
            "./a.sh ^& ./b.sh",
            "\"unterminated",
        ];
        for line in native.into_iter().chain([
            "./a.sh && ./b.sh",
            "./a.sh | tee log",
            "./a.sh; exit 2",
            "echo 'no' >&2",
            "$(which check)",
            "FOO=1 ./a.sh",
            "bash -c 'echo hi'",
            "sh -s",
            "python -c 'print(1)'",
            "python -m pytest",
            "node -e 'x'",
            "node --require ./x.js y.js",
            "perl -e 'x'",
            "ruby -e 'x'",
            "pwsh -Command Get-Item",
            "deno task lint",
            "deno run npm:cowsay",
            "bun run lint",
            "npx prettier --check .",
            "npx -p pkg cmd",
            "uv run pytest",
            "uvx ruff check",
            "env bash ./a.sh",
            "sudo ./a.sh",
            "make lint",
            "npm run lint",
            "./a.sh\n./b.sh",
        ]) {
            assert_eq!(
                scripts(Launch::Shell(line), &root),
                Scripts::Unverifiable,
                "{line}"
            );
        }
    }

    #[test]
    fn only_files_in_writable_folders_are_watched() {
        let (_folder, root) = workspace();
        let (_other, outside) = workspace();
        fs::create_dir_all(root.join("scripts")).expect("folder");
        let hook = format!("{}/check.sh", outside.display());
        let commands = [
            ConfiguredCommand {
                source: "hooks.pre_tool",
                launch: Launch::Shell("./scripts/check.sh"),
            },
            ConfiguredCommand {
                source: "hooks.post_tool",
                launch: Launch::Shell(&hook),
            },
            ConfiguredCommand {
                source: "status_line.command",
                launch: Launch::Shell("git status | head -1"),
            },
        ];
        let watched = watched(&commands, &root, std::slice::from_ref(&root));
        assert_eq!(watched.files, [root.join("scripts/check.sh")]);
        assert_eq!(
            watched.unverifiable,
            ["status_line.command `git status | head -1`"]
        );
    }

    #[test]
    fn every_unsandboxed_command_in_the_settings_is_listed() {
        let config: AgentConfig = serde_json::from_value(serde_json::json!({
            "hooks": {
                "pre_tool": [{"command": "./pre.sh"}],
                "post_tool": [{"command": "./post.sh"}],
                "on_stop": [{"command": "./stop.sh"}]
            },
            "status_line": {"command": "./status.sh"},
            "checks": {"command": "./check.sh"},
            "harness": {"kind": "process", "command": "./harness"},
            "mcp_servers": [
                {"id": "local", "command": "node", "arguments": ["./mcp.js"], "enabled": true},
                {"id": "off", "command": "./off", "enabled": false}
            ],
            "optimizers": [{"id": "rtk", "command": "./rtk"}]
        }))
        .expect("config");
        let graph = crumb_graph::GraphSettings {
            command: PathBuf::from("./graphify"),
            ..crumb_graph::GraphSettings::default()
        };
        let sources = configured_commands(&config, Some(&graph))
            .iter()
            .map(|command| command.source)
            .collect::<Vec<_>>();
        assert_eq!(
            sources,
            [
                "hooks.pre_tool",
                "hooks.post_tool",
                "hooks.on_stop",
                "status_line.command",
                "checks.command",
                "harness.command",
                "mcp_servers",
                "optimizers",
                "graph.command",
            ]
        );
    }
}
