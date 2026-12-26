use std::io::Write;

use anyhow::{Result, bail};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CompletionShell {
    Bash,
    Zsh,
    Fish,
    PowerShell,
}

impl CompletionShell {
    /// Parses a stable shell identifier.
    ///
    /// # Errors
    ///
    /// Returns an error for unsupported shells.
    pub fn parse(value: &str) -> Result<Self> {
        match value.to_ascii_lowercase().as_str() {
            "bash" => Ok(Self::Bash),
            "zsh" => Ok(Self::Zsh),
            "fish" => Ok(Self::Fish),
            "powershell" | "pwsh" => Ok(Self::PowerShell),
            _ => bail!("supported completion shells: bash, zsh, fish, powershell"),
        }
    }

    const fn script(self) -> &'static str {
        match self {
            Self::Bash => BASH,
            Self::Zsh => ZSH,
            Self::Fish => FISH,
            Self::PowerShell => POWERSHELL,
        }
    }
}

/// Writes a prompt-free completion script.
///
/// # Errors
///
/// Returns an error when the destination cannot be written.
pub fn write_completion(shell: CompletionShell, writer: &mut dyn Write) -> Result<()> {
    writer.write_all(shell.script().as_bytes())?;
    Ok(())
}

const BASH: &str = r#"_crumb() {
    local current previous
    COMPREPLY=()
    current="${COMP_WORDS[COMP_CWORD]}"
    previous="${COMP_WORDS[COMP_CWORD-1]}"
    if [[ ${COMP_CWORD} -eq 1 ]]; then
        COMPREPLY=( $(compgen -W "auth chat mcp review session jobs research completions exec skill acp --help --version" -- "${current}") )
        return
    fi
    case "${COMP_WORDS[1]}" in
        auth) COMPREPLY=( $(compgen -W "login status logout" -- "${current}") ) ;;
        chat) COMPREPLY=( $(compgen -W "login status models sessions logout" -- "${current}") ) ;;
        mcp) COMPREPLY=( $(compgen -W "serve list add login logout remove" -- "${current}") ) ;;
        review) COMPREPLY=( $(compgen -W "export" -- "${current}") ) ;;
        session) COMPREPLY=( $(compgen -W "export import open" -- "${current}") ) ;;
        jobs) COMPREPLY=( $(compgen -W "list run tick" -- "${current}") ) ;;
        research) COMPREPLY=( $(compgen -W "run status stop log" -- "${current}") ) ;;
        completions) COMPREPLY=( $(compgen -W "bash zsh fish powershell" -- "${current}") ) ;;
    esac
}
complete -F _crumb crumb
"#;

const ZSH: &str = r#"#compdef crumb
_crumb() {
    local -a root
    root=(
        'auth:manage crumb.elixpo account access'
        'chat:use your chat.elixpo plan in Crumb'
        'mcp:serve Crumb over MCP or manage MCP servers'
        'review:export edit checkpoint metadata'
        'session:export, import or open an agent session'
        'jobs:manage local agent jobs'
        'research:run an unattended experiment loop'
        'completions:generate a shell completion script'
        'exec'
        'skill'
        'acp'
        '--help'
        '--version'
    )
    if (( CURRENT == 2 )); then
        _describe 'command' root
        return
    fi
    case "${words[2]}" in
        auth) _values 'action' login status logout ;;
        chat) _values 'action' login status models sessions logout ;;
        mcp) _values 'action' serve list add login logout remove ;;
        review) _values 'action' export ;;
        session) _values 'action' export import open ;;
        jobs) _values 'action' list run tick ;;
        research) _values 'action' run status stop log ;;
        completions) _values 'shell' bash zsh fish powershell ;;
    esac
}
compdef _crumb crumb
"#;

const FISH: &str = r"complete -c crumb -f
complete -c crumb -n '__fish_use_subcommand' -a auth -d 'Manage crumb.elixpo account access'
complete -c crumb -n '__fish_use_subcommand' -a chat -d 'Use your chat.elixpo plan in Crumb'
complete -c crumb -n '__fish_use_subcommand' -a mcp -d 'Serve Crumb over MCP or manage MCP servers'
complete -c crumb -n '__fish_use_subcommand' -a review -d 'Review edit checkpoints'
complete -c crumb -n '__fish_use_subcommand' -a session -d 'Export, import or open an agent session'
complete -c crumb -n '__fish_use_subcommand' -a jobs -d 'Manage local agent jobs'
complete -c crumb -n '__fish_use_subcommand' -a research -d 'Run an unattended experiment loop'
complete -c crumb -n '__fish_use_subcommand' -a completions -d 'Generate shell completions'
complete -c crumb -n '__fish_use_subcommand' -a exec
complete -c crumb -n '__fish_use_subcommand' -a skill
complete -c crumb -n '__fish_use_subcommand' -a acp
complete -c crumb -n '__fish_use_subcommand' -l help -d 'Print help'
complete -c crumb -n '__fish_use_subcommand' -l version -d 'Print version'
complete -c crumb -n '__fish_seen_subcommand_from auth' -a 'login status logout'
complete -c crumb -n '__fish_seen_subcommand_from chat' -a 'login status models sessions logout'
complete -c crumb -n '__fish_seen_subcommand_from mcp' -a 'serve list add login logout remove'
complete -c crumb -n '__fish_seen_subcommand_from review' -a export
complete -c crumb -n '__fish_seen_subcommand_from session' -a 'export import open'
complete -c crumb -n '__fish_seen_subcommand_from jobs' -a 'list run tick'
complete -c crumb -n '__fish_seen_subcommand_from research' -a 'run status stop log'
complete -c crumb -n '__fish_seen_subcommand_from completions' -a 'bash zsh fish powershell'
";

const POWERSHELL: &str = r#"Register-ArgumentCompleter -Native -CommandName crumb -ScriptBlock {
    param($wordToComplete, $commandAst, $cursorPosition)
    $words = @($commandAst.CommandElements | ForEach-Object { $_.Extent.Text })
    # Count the words that end before the cursor, not the one being typed or any after it.
    $position = @($commandAst.CommandElements | Where-Object { $_.Extent.EndOffset -lt $cursorPosition }).Count
    $choices = if ($position -le 1) {
        @('auth', 'chat', 'mcp', 'review', 'session', 'jobs', 'research', 'completions', 'exec', 'skill', 'acp', '--help', '--version')
    } elseif ($position -eq 2) {
        switch ($words[1]) {
            'auth' { @('login', 'status', 'logout') }
            'chat' { @('login', 'status', 'models', 'sessions', 'logout') }
            'mcp' { @('serve', 'list', 'add', 'login', 'logout', 'remove') }
            'review' { @('export') }
            'session' { @('export', 'import', 'open') }
            'jobs' { @('list', 'run', 'tick') }
            'research' { @('run', 'status', 'stop', 'log') }
            'completions' { @('bash', 'zsh', 'fish', 'powershell') }
            default { @() }
        }
    }
    $choices | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
        [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
    }
}
"#;

#[cfg(test)]
mod tests {
    use super::{CompletionShell, write_completion};

    #[test]
    fn every_supported_shell_has_a_native_registration() {
        for (shell, marker) in [
            (CompletionShell::Bash, "complete -F"),
            (CompletionShell::Zsh, "#compdef crumb"),
            (CompletionShell::Fish, "complete -c crumb"),
            (CompletionShell::PowerShell, "Register-ArgumentCompleter"),
        ] {
            let mut output = Vec::new();
            write_completion(shell, &mut output).expect("completion renders");
            let output = String::from_utf8(output).expect("completion is UTF-8");
            assert!(output.contains(marker));
            assert!(output.contains("completions"));
        }
    }

    /// Asks PowerShell what Tab would offer with the cursor at a column of each line.
    #[cfg(windows)]
    #[test]
    fn powershell_completes_half_typed_words() {
        use std::fmt::Write as _;

        let mut script = Vec::new();
        write_completion(CompletionShell::PowerShell, &mut script).expect("completion renders");
        let mut script = String::from_utf8(script).expect("completion is UTF-8");
        let lines = [
            ("crumb sk", 8),
            ("crumb auth lo", 13),
            ("crumb completions ", 18),
            ("crumb auth login lo", 19),
            // Words after the cursor do not count.
            ("crumb a login", 7),
            ("crumb auth  login", 11),
        ];
        for (line, column) in lines {
            writeln!(
                script,
                "(TabExpansion2 -inputScript '{line}' -cursorColumn {column}).CompletionMatches.CompletionText -join ' '"
            )
            .expect("write to a String");
        }

        let output = std::process::Command::new("pwsh")
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                &script,
            ])
            .output()
            .expect("pwsh runs");

        assert!(output.status.success(), "{output:?}");
        assert_eq!(
            String::from_utf8_lossy(&output.stdout)
                .lines()
                .collect::<Vec<_>>(),
            // Nothing follows a complete action.
            [
                "skill",
                "login logout",
                "bash zsh fish powershell",
                "",
                "auth acp",
                "login status logout"
            ]
        );
    }

    #[test]
    fn pwsh_alias_selects_powershell() {
        assert_eq!(
            CompletionShell::parse("pwsh").expect("alias parses"),
            CompletionShell::PowerShell
        );
    }
}
