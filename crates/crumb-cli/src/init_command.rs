//! `/init`: asks the agent to write or improve a starter `AGENTS.md`.
//!
//! The command only builds a prompt and sends it through the normal agent
//! turn, so every file the agent reads or writes goes through Crumb's usual
//! tools, permissions and approvals. Nothing here touches the filesystem.
//!
//! `AGENTS.md` is read fresh by `project_instructions::load` at the start of
//! every agent turn (there is no cache), so a file written by `/init` is in
//! the agent's context from the next turn on.

use anyhow::Result;
use crumb_agent::{InputRoute, RouteDecision, RouteReason};
use crumb_history::HistoryMode;

use crate::{
    AgentTerminal, InputContext, handle_agent_boundary, load_effective_agent_config,
    prepare_agent_context, record_history,
};

/// The built-in prompt. It must not contain `@`, which would be read as an
/// inline context reference.
const INIT_PROMPT: &str = "\
Create or improve the AGENTS.md file at the root of this workspace. AGENTS.md \
tells coding agents how to work in this project, and Crumb loads it into the \
agent's context on every turn.

1. Inspect the project first, using tools. Read the build files (for example \
Cargo.toml, package.json, pyproject.toml, go.mod, Makefile, justfile), the \
README, CI configuration (such as .github/workflows), lint and format \
configuration, and the existing docs.
2. Check for existing agent instruction files: AGENTS.md, CLAUDE.md, \
.cursorrules, .cursor/rules and .github/copilot-instructions.md. If any exist, \
improve and merge their content into AGENTS.md instead of overwriting it: keep \
what is still accurate, fix what is wrong, and add what is missing. Do not \
delete or rewrite the other files.
3. Write a concise AGENTS.md (aim for well under 200 lines) with these \
sections, skipping any that would be empty:
   - Build, test and lint: the exact commands, including how to run a single \
test.
   - Project layout: the main directories and what lives in them.
   - Conventions: code style, naming, error handling, commit and PR rules that \
the project actually follows.
   - Gotchas: non-obvious requirements, generated files, slow or flaky steps, \
things that commonly break.
4. Only include commands you have verified exist in the build files, scripts, \
CI configuration or docs. Never invent a command, flag or script name; leave \
it out if you are unsure.
5. Keep secrets out: no API keys, tokens, passwords, private URLs or values \
from .env files. Refer to environment variable names only.
6. Write the file with your normal file-editing tools. When you are done, say \
whether you created or updated AGENTS.md and summarise what changed.";

/// Returns the focus text after `/init`, or `None` when `command` is not
/// `/init`. An empty focus is `Some("")`.
pub(crate) fn parse(command: &str) -> Option<&str> {
    let rest = command.strip_prefix("/init")?;
    if rest.is_empty() {
        return Some("");
    }
    rest.starts_with(char::is_whitespace).then(|| rest.trim())
}

/// Builds the agent request for `/init`, appending `focus` when given.
pub(crate) fn prompt(focus: &str) -> String {
    let focus = focus.trim();
    if focus.is_empty() {
        INIT_PROMPT.to_owned()
    } else {
        format!("{INIT_PROMPT}\n\nExtra focus from the user: {focus}")
    }
}

/// Runs `/init` as an ordinary agent turn.
pub(crate) fn run(command: &str, context: &mut InputContext<'_>) -> Result<()> {
    let focus = parse(command).unwrap_or_default();
    let config = load_effective_agent_config(context.cwd, context.writer)?;
    let mut decision = RouteDecision {
        route: InputRoute::Agent,
        reason: RouteReason::ExplicitAgentPrefix,
        payload: prompt(focus),
        suggestion: None,
    };
    prepare_agent_context(&mut decision, focus, context, &config)?;
    let decision = context.command_context.attach_to(decision, &config);
    let terminal = AgentTerminal::from_input(context);
    handle_agent_boundary(
        &decision,
        &config,
        context.cwd,
        context.agent_runtime,
        context.renderer,
        context.writer,
        &terminal,
    )?;
    record_history(
        context.history,
        command,
        context.cwd,
        context.platform,
        HistoryMode::Agent,
        None,
        context.writer,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bare_command_and_focus() {
        assert_eq!(parse("/init"), Some(""));
        assert_eq!(parse("/init   "), Some(""));
        assert_eq!(
            parse("/init focus on the Rust crates"),
            Some("focus on the Rust crates")
        );
        assert_eq!(parse("/initialize"), None);
        assert_eq!(parse("/instance"), None);
        assert_eq!(parse("init"), None);
    }

    #[test]
    fn prompt_covers_the_required_instructions() {
        let text = prompt("");
        for needle in [
            "AGENTS.md",
            "CLAUDE.md",
            ".cursorrules",
            "copilot-instructions",
            "README",
            "CI configuration",
            "lint",
            "Build, test and lint",
            "Project layout",
            "Conventions",
            "Gotchas",
            "instead of overwriting",
            "Never invent a command",
            "Keep secrets out",
            "summarise what changed",
        ] {
            assert!(text.contains(needle), "prompt is missing {needle:?}");
        }
        assert!(!text.contains("Extra focus"));
    }

    #[test]
    fn prompt_never_contains_context_references() {
        assert!(!prompt("").contains('@'));
    }

    #[test]
    fn focus_is_appended() {
        let text = prompt("  focus on the Rust crates ");
        assert!(text.starts_with(INIT_PROMPT));
        assert!(text.ends_with("Extra focus from the user: focus on the Rust crates"));
    }

    #[test]
    fn written_agents_md_is_loaded_on_the_next_turn() {
        let root = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir_all(root.path().join(".git")).expect("git dir");
        assert_eq!(
            crate::project_instructions::load(root.path()),
            Vec::<String>::new()
        );

        std::fs::write(root.path().join("AGENTS.md"), "Run cargo test.").expect("write");

        let loaded = crate::project_instructions::load(root.path());
        assert_eq!(loaded, vec!["### AGENTS.md\nRun cargo test.".to_owned()]);
    }
}
