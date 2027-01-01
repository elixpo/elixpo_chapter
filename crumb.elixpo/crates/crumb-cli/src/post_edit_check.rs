//! Runs the project's fast check after the agent changed the workspace.
//!
//! The check is detected from the project's manifests (or configured with
//! `checks.command`) and run when a turn that edited files is about to
//! finish. Failures go back to the model; a check that cannot give a verdict
//! (missing tool, timeout, cancellation) is ignored so it never blocks a turn.
//!
//! While the agent command sandbox is on, checks run inside it, through the
//! same `crumb __sandbox-exec` launcher and writable paths as agent shell
//! commands: a check runs project code the model may have written (build
//! scripts, proc-macros, `node_modules`, the `Makefile`). A check the sandbox
//! breaks fails with a note naming the command for the user to run; it is
//! never retried outside the sandbox.

use std::ffi::OsString;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crumb_agent::{CancellationToken, CheckSettings};
use crumb_harness::TurnVerifier;

use crate::shell_command::shell_command;
use crate::unsandboxed_scripts::{Launch, changed_files};

/// Diagnostics sent back to the model are capped at this many bytes.
const MAX_REPORT_BYTES: usize = 8 * 1024;
/// `program` of a configured `checks.command`, whose one argument is a shell
/// command line rather than an argument vector.
const SHELL: &str = "<shell>";

/// One concrete check command for a workspace.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct CommandVerifier {
    program: String,
    args: Vec<String>,
    label: String,
    workspace: PathBuf,
    timeout: Duration,
    /// Crumb's executable, to start the check inside the agent command
    /// sandbox; `None` when the sandbox is off.
    sandbox: Option<PathBuf>,
}

/// Returns the verifier for `workspace`, or `None` when checks are off or no
/// check applies. With a `sandbox` launcher the check runs inside the agent
/// command sandbox.
pub(crate) fn verifier_for(
    workspace: &Path,
    settings: &CheckSettings,
    sandbox: Option<PathBuf>,
) -> Option<Arc<dyn TurnVerifier>> {
    detect(workspace, settings, &|program| on_path(program)).map(|verifier| {
        Arc::new(CommandVerifier {
            sandbox,
            ..verifier
        }) as Arc<dyn TurnVerifier>
    })
}

fn detect(
    workspace: &Path,
    settings: &CheckSettings,
    available: &dyn Fn(&str) -> bool,
) -> Option<CommandVerifier> {
    if !settings.after_edit {
        return None;
    }
    let timeout = Duration::from_secs(settings.timeout_secs.max(1));
    let make = |program: &str, args: &[&str], label: &str| CommandVerifier {
        program: program.to_owned(),
        args: args.iter().map(|arg| (*arg).to_owned()).collect(),
        label: label.to_owned(),
        workspace: workspace.to_path_buf(),
        timeout,
        sandbox: None,
    };
    if let Some(command) = settings.command.as_deref().map(str::trim) {
        if command.is_empty() {
            return None;
        }
        // Started through `shell_command`, see `CommandVerifier::command`.
        return Some(make(SHELL, &[command], command));
    }
    let has = |name: &str| workspace.join(name).is_file();
    if has("Cargo.toml") && available("cargo") {
        return Some(make(
            "cargo",
            &["check", "--quiet", "--message-format", "short"],
            "cargo check",
        ));
    }
    let tsc = workspace.join("node_modules").join(".bin").join("tsc");
    if has("tsconfig.json") && tsc.is_file() && available("node") {
        let tsc = tsc.to_string_lossy().into_owned();
        return Some(make(
            &tsc,
            &["--noEmit", "--pretty", "false"],
            "tsc --noEmit",
        ));
    }
    if has("go.mod") && available("go") {
        return Some(make("go", &["vet", "./..."], "go vet ./..."));
    }
    if (has("ruff.toml") || has(".ruff.toml") || has("pyproject.toml")) && available("ruff") {
        return Some(make(
            "ruff",
            &["check", "--quiet", "--output-format", "concise"],
            "ruff check",
        ));
    }
    if let Some(script) = package_script(workspace)
        && available("npm")
    {
        let label = format!("npm run {script}");
        return Some(make("npm", &["run", "--silent", script], &label));
    }
    if makefile_has_check(workspace) && available("make") {
        return Some(make("make", &["--quiet", "check"], "make check"));
    }
    None
}

/// Fast check scripts in `package.json`, in the order they are preferred;
/// `test` is left out because suites can be slow or need services.
const PACKAGE_SCRIPTS: [&str; 4] = ["typecheck", "type-check", "check", "lint"];

/// The first of [`PACKAGE_SCRIPTS`] that `package.json` defines.
fn package_script(workspace: &Path) -> Option<&'static str> {
    let text = std::fs::read_to_string(workspace.join("package.json")).ok()?;
    let manifest: serde_json::Value = serde_json::from_str(&text).ok()?;
    let scripts = manifest.get("scripts")?.as_object()?;
    PACKAGE_SCRIPTS.into_iter().find(|script| {
        scripts
            .get(*script)
            .is_some_and(serde_json::Value::is_string)
    })
}

/// Whether the `Makefile` defines a `check` target.
fn makefile_has_check(workspace: &Path) -> bool {
    std::fs::read_to_string(workspace.join("Makefile")).is_ok_and(|text| {
        text.lines()
            .any(|line| line.starts_with("check:") || line.starts_with("check :"))
    })
}

fn on_path(program: &str) -> bool {
    let Some(paths) = std::env::var_os("PATH") else {
        return false;
    };
    std::env::split_paths(&paths).any(|dir| {
        let candidate = dir.join(program);
        candidate.is_file() || (cfg!(windows) && candidate.with_extension("exe").is_file())
    })
}

impl CommandVerifier {
    fn command(&self) -> Command {
        if let Some(launcher) = &self.sandbox {
            let (program, arguments) = self.argv();
            let mut command = crumb_tools::sandboxed_command(
                launcher,
                &self.workspace,
                Path::new(program),
                arguments.into_iter().map(OsString::from),
            );
            crumb_tools::remove_credential_variables(&mut command);
            return command;
        }
        if self.program == SHELL {
            return shell_command(&self.args[0]);
        }
        let mut command = Command::new(&self.program);
        command.args(&self.args);
        command
    }

    /// The program and arguments to start inside the sandbox. A configured
    /// command line runs through `sh -c`; the sandbox exists only on Linux
    /// and macOS.
    fn argv(&self) -> (&str, Vec<&str>) {
        if self.program == SHELL {
            ("sh", vec!["-c", self.args[0].as_str()])
        } else {
            (
                self.program.as_str(),
                self.args.iter().map(String::as_str).collect(),
            )
        }
    }

    /// Added to a failed check's report when the sandbox may have caused the
    /// failure.
    fn sandbox_note(&self, output: &str) -> Option<String> {
        (self.sandbox.is_some() && crumb_tools::looks_blocked(output)).then(|| {
            let mut note = format!(
                "\n\nNote: Crumb ran `{label}` inside the agent command sandbox, which only \
                 allows writing inside the workspace, temporary folders and toolchain caches. \
                 If the check failed because a write was refused (for example installing a \
                 toolchain or a global package), the code may be fine: tell the user to run \
                 `{label}` in their own shell.",
                label = self.label
            );
            if let Some(hint) = crumb_tools::dependency_cache_hint(output) {
                note.push(' ');
                note.push_str(&hint);
            }
            note
        })
    }
}

impl TurnVerifier for CommandVerifier {
    fn label(&self) -> String {
        self.label.clone()
    }

    fn verify(&self, cancellation: &CancellationToken) -> Option<String> {
        // A configured check whose script changed during the turn is not
        // run, like a check that cannot start; the user is told at the end
        // of the turn.
        if self.program == SHELL
            && !changed_files(Launch::Shell(&self.args[0]), &self.workspace).is_empty()
        {
            return None;
        }
        let mut child = self
            .command()
            .current_dir(&self.workspace)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .ok()?;
        // Drain both pipes on threads so a chatty check cannot fill a pipe
        // and stall while we wait for it.
        let stdout = child.stdout.take().map(drain);
        let stderr = child.stderr.take().map(drain);
        let started = Instant::now();
        let status = loop {
            if let Ok(Some(status)) = child.try_wait() {
                break status;
            }
            if cancellation.is_cancelled() || started.elapsed() >= self.timeout {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        // 126 and 127 mean the check or its interpreter never started.
        if status.success() || matches!(status.code(), Some(126 | 127)) {
            return None;
        }
        let collect = |handle: Option<std::thread::JoinHandle<Vec<u8>>>| {
            handle
                .and_then(|handle| handle.join().ok())
                .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                .unwrap_or_default()
        };
        let mut output = collect(stderr);
        let stdout = collect(stdout);
        if !stdout.trim().is_empty() {
            if !output.is_empty() {
                output.push('\n');
            }
            output.push_str(&stdout);
        }
        if output.trim().is_empty() {
            output = format!("`{}` exited with {status}", self.label);
        }
        let mut report = cap_report(&output);
        if let Some(note) = self.sandbox_note(&output) {
            report.push_str(&note);
        }
        Some(report)
    }
}

fn drain<R: Read + Send + 'static>(mut reader: R) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = reader.read_to_end(&mut bytes);
        bytes
    })
}

/// Keeps the beginning of long output, where compilers put the first errors.
fn cap_report(output: &str) -> String {
    if output.len() <= MAX_REPORT_BYTES {
        return output.to_owned();
    }
    let mut end = MAX_REPORT_BYTES;
    while !output.is_char_boundary(end) {
        end -= 1;
    }
    let omitted = output[end..].lines().count();
    format!("{}\n[… {omitted} more lines omitted]", &output[..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings() -> CheckSettings {
        CheckSettings::default()
    }

    #[test]
    fn detects_cargo_go_and_ruff_projects() {
        let root = tempfile::tempdir().expect("tempdir");
        std::fs::write(root.path().join("Cargo.toml"), "").expect("write");
        let found = detect(root.path(), &settings(), &|_| true).expect("cargo check");
        assert_eq!(found.label, "cargo check");

        let go = tempfile::tempdir().expect("tempdir");
        std::fs::write(go.path().join("go.mod"), "").expect("write");
        assert_eq!(
            detect(go.path(), &settings(), &|_| true).map(|v| v.label),
            Some("go vet ./...".to_owned())
        );

        let py = tempfile::tempdir().expect("tempdir");
        std::fs::write(py.path().join("pyproject.toml"), "").expect("write");
        assert_eq!(
            detect(py.path(), &settings(), &|_| true).map(|v| v.label),
            Some("ruff check".to_owned())
        );
        assert_eq!(detect(py.path(), &settings(), &|_| false), None);
    }

    #[test]
    fn detects_package_scripts_and_make_check() {
        let web = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            web.path().join("package.json"),
            r#"{"scripts": {"test": "jest", "lint": "eslint .", "typecheck": "tsc -p ."}}"#,
        )
        .expect("write");
        assert_eq!(
            detect(web.path(), &settings(), &|_| true).map(|v| v.label),
            Some("npm run typecheck".to_owned())
        );
        assert_eq!(detect(web.path(), &settings(), &|_| false), None);

        let only_tests = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            only_tests.path().join("package.json"),
            r#"{"scripts": {"test": "jest"}}"#,
        )
        .expect("write");
        assert_eq!(detect(only_tests.path(), &settings(), &|_| true), None);

        let make = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            make.path().join("Makefile"),
            "build:\n\tcc main.c\ncheck: build\n\t./run-tests\n",
        )
        .expect("write");
        assert_eq!(
            detect(make.path(), &settings(), &|_| true).map(|v| v.label),
            Some("make check".to_owned())
        );
        std::fs::write(make.path().join("Makefile"), "build:\n\tcc main.c\n").expect("write");
        assert_eq!(detect(make.path(), &settings(), &|_| true), None);
    }

    #[test]
    fn typescript_needs_a_local_tsc() {
        let root = tempfile::tempdir().expect("tempdir");
        std::fs::write(root.path().join("tsconfig.json"), "{}").expect("write");
        assert_eq!(detect(root.path(), &settings(), &|_| true), None);

        let bin = root.path().join("node_modules/.bin");
        std::fs::create_dir_all(&bin).expect("dirs");
        std::fs::write(bin.join("tsc"), "").expect("write");
        assert_eq!(
            detect(root.path(), &settings(), &|_| true).map(|v| v.label),
            Some("tsc --noEmit".to_owned())
        );
    }

    #[test]
    fn can_be_disabled_or_overridden() {
        let root = tempfile::tempdir().expect("tempdir");
        std::fs::write(root.path().join("Cargo.toml"), "").expect("write");
        let off = CheckSettings {
            after_edit: false,
            ..settings()
        };
        assert_eq!(detect(root.path(), &off, &|_| true), None);

        let custom = CheckSettings {
            command: Some("make lint".to_owned()),
            ..settings()
        };
        assert_eq!(
            detect(root.path(), &custom, &|_| true).map(|v| v.label),
            Some("make lint".to_owned())
        );
    }

    #[test]
    fn nothing_to_check_in_an_unknown_project() {
        let root = tempfile::tempdir().expect("tempdir");
        assert_eq!(detect(root.path(), &settings(), &|_| true), None);
    }

    #[cfg(unix)]
    fn shell(root: &Path, command: &str, timeout: Duration) -> CommandVerifier {
        CommandVerifier {
            program: "sh".to_owned(),
            args: vec!["-c".to_owned(), command.to_owned()],
            label: command.to_owned(),
            workspace: root.to_path_buf(),
            timeout,
            sandbox: None,
        }
    }

    /// The program and arguments `command` starts, as text.
    fn command_line(command: &Command) -> (String, Vec<String>) {
        (
            command.get_program().to_string_lossy().into_owned(),
            command
                .get_args()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect(),
        )
    }

    /// The arguments after the `--` that ends the sandbox launcher's options.
    #[cfg(unix)]
    fn sandboxed_program(arguments: &[String]) -> &[String] {
        let separator = arguments
            .iter()
            .position(|argument| argument == "--")
            .expect("separator");
        &arguments[separator + 1..]
    }

    #[cfg(unix)]
    #[test]
    fn a_check_that_cannot_start_gives_no_verdict() {
        let root = tempfile::tempdir().expect("tempdir");
        let verifier = shell(root.path(), "exit 127", Duration::from_secs(10));
        assert_eq!(verifier.verify(&CancellationToken::default()), None);
    }

    #[cfg(unix)]
    #[test]
    fn detected_checks_start_through_the_sandbox_launcher() {
        let root = tempfile::tempdir().expect("tempdir");
        std::fs::write(root.path().join("Cargo.toml"), "").expect("write");
        let verifier = CommandVerifier {
            sandbox: Some(PathBuf::from("/opt/crumb/crumb")),
            ..detect(root.path(), &settings(), &|_| true).expect("cargo check")
        };
        let (program, arguments) = command_line(&verifier.command());
        assert_eq!(program, "/opt/crumb/crumb");
        assert_eq!(arguments[0], crumb_tools::SANDBOX_EXEC_ARG);
        let workspace = root.path().to_string_lossy().into_owned();
        assert!(
            arguments
                .windows(2)
                .any(|pair| pair[0] == "--write" && pair[1] == workspace),
            "the workspace is writable: {arguments:?}"
        );
        assert!(
            arguments.windows(2).any(|pair| pair[0] == "--read-only"
                && Path::new(&pair[1])
                    .file_name()
                    .is_some_and(|name| name == ".crumb")),
            "project settings stay read-only: {arguments:?}"
        );
        assert_eq!(
            sandboxed_program(&arguments),
            ["cargo", "check", "--quiet", "--message-format", "short"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn configured_checks_run_through_sh_inside_the_sandbox() {
        let root = tempfile::tempdir().expect("tempdir");
        let custom = CheckSettings {
            command: Some("make lint".to_owned()),
            ..settings()
        };
        let verifier = CommandVerifier {
            sandbox: Some(PathBuf::from("/opt/crumb/crumb")),
            ..detect(root.path(), &custom, &|_| true).expect("configured check")
        };
        let (program, arguments) = command_line(&verifier.command());
        assert_eq!(program, "/opt/crumb/crumb");
        assert_eq!(arguments[0], crumb_tools::SANDBOX_EXEC_ARG);
        assert_eq!(sandboxed_program(&arguments), ["sh", "-c", "make lint"]);
    }

    #[test]
    fn checks_run_directly_without_the_sandbox() {
        let root = tempfile::tempdir().expect("tempdir");
        std::fs::write(root.path().join("Cargo.toml"), "").expect("write");
        let verifier = detect(root.path(), &settings(), &|_| true).expect("cargo check");
        let (program, arguments) = command_line(&verifier.command());
        assert_eq!(program, "cargo");
        assert_eq!(arguments[0], "check");
    }

    #[test]
    fn refused_writes_in_the_sandbox_name_the_command_for_the_user() {
        let root = tempfile::tempdir().expect("tempdir");
        std::fs::write(root.path().join("Cargo.toml"), "").expect("write");
        let detected = detect(root.path(), &settings(), &|_| true).expect("cargo check");
        let sandboxed = CommandVerifier {
            sandbox: Some(PathBuf::from("/opt/crumb/crumb")),
            ..detected.clone()
        };
        let refused = "error: failed to open `/home/me/.rustup/tmp/x`: Permission denied";
        let note = sandboxed.sandbox_note(refused).expect("note");
        assert!(
            note.contains("run `cargo check` in their own shell"),
            "{note}"
        );
        assert_eq!(
            sandboxed.sandbox_note("error[E0308]: mismatched types"),
            None
        );
        assert_eq!(detected.sandbox_note(refused), None);
        assert!(!note.contains("New dependencies"), "{note}");

        // A refused write in a dependency cache also names the unpack command.
        let unpack = "error: failed to open `/home/me/.cargo/registry/src/index.crates.io-1/\
                      x-1.0.0/.cargo-ok`: Permission denied (os error 13)";
        let note = sandboxed.sandbox_note(unpack).expect("note");
        assert!(
            note.contains("run `cargo check` in their own shell")
                && note.contains(
                    "New dependencies must be unpacked outside the sandbox: run `cargo fetch`"
                ),
            "{note}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn reports_failures_and_passes_successes() {
        let root = tempfile::tempdir().expect("tempdir");
        let token = CancellationToken::default();
        let failing = shell(
            root.path(),
            "echo 'error: broken' >&2; exit 1",
            Duration::from_secs(5),
        );
        assert_eq!(failing.verify(&token).as_deref(), Some("error: broken\n"));

        let passing = shell(root.path(), "echo fine", Duration::from_secs(5));
        assert_eq!(passing.verify(&token), None);

        let silent = shell(root.path(), "exit 3", Duration::from_secs(5));
        assert!(
            silent
                .verify(&token)
                .expect("failure")
                .contains("exited with")
        );
    }

    #[cfg(unix)]
    #[test]
    fn timeouts_and_cancellation_give_no_verdict() {
        let root = tempfile::tempdir().expect("tempdir");
        let slow = shell(root.path(), "sleep 5; exit 1", Duration::from_millis(200));
        assert_eq!(slow.verify(&CancellationToken::default()), None);

        let token = CancellationToken::default();
        token.cancel();
        let cancelled = shell(root.path(), "sleep 5; exit 1", Duration::from_secs(10));
        assert_eq!(cancelled.verify(&token), None);
    }

    #[cfg(windows)]
    fn cmd(root: &Path, command: &str, timeout: Duration) -> CommandVerifier {
        let settings = CheckSettings {
            command: Some(command.to_owned()),
            ..settings()
        };
        CommandVerifier {
            timeout,
            ..detect(root, &settings, &|_| false).expect("configured check")
        }
    }

    #[cfg(windows)]
    #[test]
    fn reports_failures_and_passes_successes_through_cmd() {
        let root = tempfile::tempdir().expect("tempdir");
        let token = CancellationToken::default();
        let failing = cmd(
            root.path(),
            "echo error: broken>&2& exit 1",
            Duration::from_secs(5),
        );
        assert_eq!(failing.verify(&token).as_deref(), Some("error: broken\r\n"));

        // `echo` writes to stdout, which is reported too.
        let chatty = cmd(
            root.path(),
            "echo warning: odd & exit 1",
            Duration::from_secs(5),
        );
        assert_eq!(
            chatty.verify(&token).as_deref().map(str::trim),
            Some("warning: odd")
        );

        let passing = cmd(root.path(), "echo fine", Duration::from_secs(5));
        assert_eq!(passing.verify(&token), None);

        let silent = cmd(root.path(), "exit 3", Duration::from_secs(5));
        assert!(
            silent
                .verify(&token)
                .expect("failure")
                .contains("exited with")
        );
    }

    #[cfg(windows)]
    #[test]
    fn timeouts_and_cancellation_give_no_verdict_through_cmd() {
        // Runs for about five seconds, like `sleep 5`.
        const SLOW: &str = "ping -n 6 127.0.0.1 >nul & exit 1";
        let root = tempfile::tempdir().expect("tempdir");
        let started = Instant::now();
        let slow = cmd(root.path(), SLOW, Duration::from_millis(200));
        assert_eq!(slow.verify(&CancellationToken::default()), None);

        let token = CancellationToken::default();
        token.cancel();
        let cancelled = cmd(root.path(), SLOW, Duration::from_secs(10));
        assert_eq!(cancelled.verify(&token), None);
        assert!(started.elapsed() < Duration::from_secs(4));
    }

    #[test]
    fn long_reports_keep_the_beginning() {
        let output = "error: first\n".repeat(2_000);
        let report = cap_report(&output);
        assert!(report.starts_with("error: first\n"));
        assert!(report.len() < MAX_REPORT_BYTES + 64);
        assert!(report.ends_with("more lines omitted]"));
    }
}
