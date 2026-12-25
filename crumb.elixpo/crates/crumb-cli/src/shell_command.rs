//! Runs a user-configured command line through the platform shell.

use std::process::Command;

/// `sh -c <line>`.
#[cfg(not(windows))]
pub(crate) fn shell_command(line: &str) -> Command {
    let mut command = Command::new("sh");
    command.args(["-c", line]);
    command
}

/// `cmd /S /C "<line>"`.
///
/// `cmd` does not follow the quoting rules `Command::arg` writes for, so the
/// line is passed verbatim. With `/S` it removes exactly the outer quotes
/// added here and keeps every quote inside them.
#[cfg(windows)]
pub(crate) fn shell_command(line: &str) -> Command {
    use std::os::windows::process::CommandExt;

    let mut command = Command::new("cmd");
    command.raw_arg("/S /C").raw_arg(format!("\"{line}\""));
    command
}

#[cfg(all(test, windows))]
mod tests {
    use std::path::Path;

    use crumb_agent::{CancellationToken, CheckSettings, HookCommand, HookSettings};
    use crumb_harness::ToolHooks;
    use serde_json::json;

    use crate::hooks::CommandHooks;
    use crate::post_edit_check::verifier_for;

    fn hook_reason(workspace: &Path, command: &str) -> Option<String> {
        let settings = HookSettings {
            pre_tool: vec![HookCommand {
                command: command.to_owned(),
                tools: Vec::new(),
                timeout_secs: 10,
            }],
            ..HookSettings::default()
        };
        CommandHooks::new(settings, workspace.to_path_buf()).before_tool(
            "edit_file",
            &json!({}),
            &CancellationToken::default(),
        )
    }

    #[test]
    fn hooks_keep_quotes() {
        let root = tempfile::tempdir().expect("tempdir");
        assert_eq!(
            hook_reason(root.path(), r#"echo "hi there">&2& exit 2"#),
            Some(r#""hi there""#.to_owned())
        );
    }

    #[test]
    fn hooks_run_a_quoted_program_path_with_quoted_arguments() {
        let root = tempfile::tempdir().expect("tempdir");
        let folder = root.path().join("with space");
        std::fs::create_dir(&folder).expect("dir");
        let script = folder.join("say it.cmd");
        std::fs::write(&script, "@echo %~1>&2\r\n@exit /b 2\r\n").expect("write");

        assert_eq!(
            hook_reason(
                root.path(),
                &format!(r#""{}" "two words""#, script.display())
            ),
            Some("two words".to_owned())
        );
    }

    #[test]
    fn configured_checks_keep_quotes() {
        let root = tempfile::tempdir().expect("tempdir");
        let settings = CheckSettings {
            command: Some(r#"echo "broken">&2& exit 1"#.to_owned()),
            ..CheckSettings::default()
        };
        let verifier = verifier_for(root.path(), &settings, None).expect("configured check");

        assert_eq!(
            verifier.verify(&CancellationToken::default()).as_deref(),
            Some("\"broken\"\r\n")
        );
    }
}
