//! The interactive session's permission mode (Shift+Tab in the composer).
//!
//! The mode lives only in this process: it is never written to the agent
//! config, so every new session starts in `default`. Only the composer key
//! and the `/permissions session` command change it; no tool can reach it.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use anyhow::{Result, bail};
use crumb_agent::{AgentMode, ApprovalBroker, ModeApprovals, PermissionMode, PermissionModeCell};

/// Reedline host command sent by Shift+Tab.
pub(crate) const CYCLE_HOST_COMMAND: &str = "crumb:cycle-permission-mode";

const USAGE: &str = "usage: /permissions session [default|accept-edits|plan|auto]";

fn session_cell() -> &'static PermissionModeCell {
    static CELL: OnceLock<PermissionModeCell> = OnceLock::new();
    CELL.get_or_init(PermissionModeCell::default)
}

pub(crate) fn current() -> PermissionMode {
    session_cell().get()
}

/// A handle on the live mode, for auto mode's per-turn review.
pub(crate) fn cell() -> PermissionModeCell {
    session_cell().clone()
}

/// Advances the mode from the composer key. The footer shows the result.
pub(crate) fn cycle() {
    let _next = session_cell().cycle();
}

/// Sets the mode for an editor session in `crumb acp`, as the
/// `/permissions session` command does. Only the user's choice reaches it.
pub(crate) fn set(mode: PermissionMode) {
    session_cell().set(mode);
}

/// Puts the live mode in front of a turn's approval policy. `additional`
/// are the directories added with `/add-dir`; accept-edits treats edits
/// there like workspace edits.
pub(crate) fn guard(
    inner: Arc<dyn ApprovalBroker>,
    workspace: &Path,
    additional: Vec<PathBuf>,
) -> Arc<dyn ApprovalBroker> {
    Arc::new(
        ModeApprovals::new(inner, session_cell().clone(), workspace.to_path_buf())
            .with_additional_directories(additional),
    )
}

/// Trusted per-turn instruction for the current mode.
pub(crate) fn turn_context() -> Option<String> {
    current().turn_instruction().map(str::to_owned)
}

/// External harness adapters cannot consult Crumb's broker for each call, so
/// plan mode starts them in their own read-only plan mode.
pub(crate) fn external_mode(configured: AgentMode) -> AgentMode {
    if current() == PermissionMode::Plan {
        AgentMode::Plan
    } else {
        configured
    }
}

/// Footer label for a non-default mode.
pub(crate) fn label(mode: PermissionMode) -> Option<&'static str> {
    match mode {
        PermissionMode::Default => None,
        PermissionMode::AcceptEdits => Some("⏵⏵ accept edits"),
        PermissionMode::Plan => Some("⏸ plan mode"),
        PermissionMode::Auto => Some("⏵ auto review"),
    }
}

/// Prefixes the composer status row with the mode when it is not default.
pub(crate) fn decorate_status(status: String) -> String {
    decorate(current(), status)
}

fn decorate(mode: PermissionMode, status: String) -> String {
    match (label(mode), status.is_empty()) {
        (None, _) => status,
        (Some(label), true) => format!("{label} · shift+tab to cycle"),
        (Some(label), false) => format!("{label} · {status}"),
    }
}

/// Handles `/permissions session [mode]`.
pub(crate) fn handle_command(command: &str, writer: &mut dyn Write) -> Result<()> {
    let argument = command
        .strip_prefix("/permissions session")
        .map(str::trim)
        .unwrap_or_default();
    if !argument.is_empty() {
        let Some(mode) = PermissionMode::parse(argument) else {
            bail!(USAGE);
        };
        session_cell().set(mode);
    }
    report(current(), writer)
}

/// Prints the mode after a change.
pub(crate) fn report(mode: PermissionMode, writer: &mut dyn Write) -> Result<()> {
    writeln!(
        writer,
        "◆ Permission mode · {} · {}",
        mode.id(),
        mode.description()
    )?;
    writeln!(
        writer,
        "  shift+tab cycles default → accept-edits → plan → auto"
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use crumb_agent::PermissionMode;

    use super::decorate;

    #[test]
    fn footer_shows_only_non_default_modes() {
        assert_eq!(
            decorate(PermissionMode::Default, "model x".to_owned()),
            "model x"
        );
        assert_eq!(
            decorate(PermissionMode::Plan, "model x".to_owned()),
            "⏸ plan mode · model x"
        );
        assert_eq!(
            decorate(PermissionMode::AcceptEdits, String::new()),
            "⏵⏵ accept edits · shift+tab to cycle"
        );
    }
}
