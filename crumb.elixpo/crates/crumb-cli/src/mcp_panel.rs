//! `/mcp`: the project's MCP servers and their status inside the terminal,
//! with sign-in, sign-out, enable, disable and remove. Servers connect at
//! the start of each request, so a change here applies from the next one.
//!
//! Status never shows tokens: sign-in state comes from whether the token
//! store holds an entry, and connection errors are redacted diagnostics.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::io::Write;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
use crumb_agent::{McpServer, McpTransport, ToolHost};
use crumb_mcp::{McpDiagnostic, OAuthTokenStore, oauth};

use crate::choice_dialog::{ChoiceDialog, DialogOutcome, DialogRow, run_choice_dialog};
use crate::mcp_command::{self, McpCommand};
use crate::{FullscreenStatusWriter, InputContext, MouseCapturePause};

/// How a server's last connection, at the start of a request, went.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum Connection {
    Connected { tools: usize },
    Failed(String),
}

/// The latest connection of each server, by id. Cleared for a server when
/// its sign-in or settings change, until it connects again.
static LAST_CONNECTIONS: Mutex<BTreeMap<String, Connection>> = Mutex::new(BTreeMap::new());

/// Records how each enabled server connected, from the tools it added to
/// `host` and the diagnostics of those that failed.
pub(crate) fn record_connections(
    servers: &[McpServer],
    host: &ToolHost,
    diagnostics: &[McpDiagnostic],
) {
    let mut connections = LAST_CONNECTIONS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    for server in servers.iter().filter(|server| server.enabled) {
        let failure = diagnostics
            .iter()
            .find(|diagnostic| diagnostic.server_id == server.id);
        let connection = if let Some(diagnostic) = failure {
            Connection::Failed(diagnostic.message.clone())
        } else {
            let prefix = format!("mcp__{}__", server.id);
            Connection::Connected {
                tools: host
                    .tools()
                    .filter(|tool| tool.name.starts_with(&prefix))
                    .count(),
            }
        };
        connections.insert(server.id.clone(), connection);
    }
}

fn forget_connection(id: &str) {
    LAST_CONNECTIONS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(id);
}

fn last_connection(id: &str) -> Option<Connection> {
    LAST_CONNECTIONS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(id)
        .cloned()
}

/// What the panel shows for one server.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum ServerStatus {
    Disabled,
    NeedsSignIn,
    /// The token store could not be read.
    SignInUnknown,
    Failed(String),
    Connected {
        tools: usize,
    },
    /// Enabled, but no request has connected it since it changed.
    NotConnectedYet,
}

/// The status of `server`. `signed_in` is `None` when the token store could
/// not be read; it is ignored for servers that do not sign in.
pub(crate) fn server_status(
    server: &McpServer,
    signed_in: Option<bool>,
    last: Option<&Connection>,
) -> ServerStatus {
    if !server.enabled {
        return ServerStatus::Disabled;
    }
    if server.oauth.is_some() {
        match signed_in {
            Some(false) => return ServerStatus::NeedsSignIn,
            None => return ServerStatus::SignInUnknown,
            Some(true) => {}
        }
    }
    match last {
        Some(Connection::Connected { tools }) => ServerStatus::Connected { tools: *tools },
        Some(Connection::Failed(message)) => ServerStatus::Failed(message.clone()),
        None => ServerStatus::NotConnectedYet,
    }
}

impl ServerStatus {
    pub(crate) fn label(&self) -> String {
        match self {
            Self::Disabled => "disabled".to_owned(),
            Self::NeedsSignIn => "needs sign-in · its tools load after you sign in".to_owned(),
            Self::SignInUnknown => "sign-in state unavailable".to_owned(),
            Self::Failed(message) => format!("failed · {}", shown_error(message)),
            Self::Connected { tools } => {
                format!(
                    "connected · {tools} tool{}",
                    if *tools == 1 { "" } else { "s" }
                )
            }
            Self::NotConnectedYet => "connects on the next request".to_owned(),
        }
    }
}

/// A connection error on one short line, with anything secret-looking
/// removed.
fn shown_error(message: &str) -> String {
    let (redacted, _) = crumb_core::redact_sensitive_text(message);
    let mut line = redacted
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .filter(|character| !character.is_control())
        .collect::<String>();
    if line.chars().count() > 160 {
        line = line.chars().take(159).collect::<String>() + "…";
    }
    if line.is_empty() {
        "see `crumb mcp list`".to_owned()
    } else {
        line
    }
}

pub(crate) fn signed_in(server: &McpServer, store: &dyn OAuthTokenStore) -> Option<bool> {
    if server.oauth.is_none() {
        return Some(true);
    }
    let resource = oauth::canonical_resource(server.url.as_deref()?).ok()?;
    store.load(&resource).ok().map(|token| token.is_some())
}

fn kind(server: &McpServer) -> &'static str {
    match server.transport {
        McpTransport::Stdio => "local",
        McpTransport::StreamableHttp => "remote",
    }
}

fn status_of(server: &McpServer, store: &dyn OAuthTokenStore) -> ServerStatus {
    server_status(
        server,
        signed_in(server, store),
        last_connection(&server.id).as_ref(),
    )
}

/// One line per server, for `/mcp list`, screen readers, and output that is
/// not a terminal.
pub(crate) fn status_lines(servers: &[McpServer], store: &dyn OAuthTokenStore) -> Vec<String> {
    servers
        .iter()
        .map(|server| {
            format!(
                "{} · {} · {}",
                server.id,
                kind(server),
                status_of(server, store).label()
            )
        })
        .collect()
}

/// `/mcp` and `/mcp <subcommand>` inside the terminal.
pub(crate) fn handle_command(command: &str, context: &mut InputContext<'_>) -> Result<()> {
    let rest = command.strip_prefix("/mcp").unwrap_or_default().trim();
    if rest.is_empty() {
        if context.interactive && !context.renderer.is_screen_reader() {
            run_panel(context)?;
            repaint(context)?;
            return Ok(());
        }
        return write_status_list(context.cwd, context.writer);
    }
    if rest == "list" {
        return write_status_list(context.cwd, context.writer);
    }
    let words = std::iter::once(OsString::from("mcp"))
        .chain(rest.split_whitespace().map(OsString::from))
        .collect::<Vec<_>>();
    let parsed = mcp_command::parse(&words)?.context(mcp_command::USAGE)?;
    let changed = changed_server(&parsed);
    let _mouse =
        MouseCapturePause::new(context.fullscreen && matches!(parsed, McpCommand::Login(_)))?;
    with_status_writer(context, |cwd, writer| mcp_command::run(parsed, cwd, writer))?;
    if let Some(id) = changed {
        forget_connection(&id);
    }
    Ok(())
}

fn changed_server(command: &McpCommand) -> Option<String> {
    match command {
        McpCommand::Add { id, .. }
        | McpCommand::Login(id)
        | McpCommand::Logout(id)
        | McpCommand::Remove(id)
        | McpCommand::Enable(id)
        | McpCommand::Disable(id) => Some(id.clone()),
        McpCommand::List => None,
    }
}

fn write_status_list(cwd: &std::path::Path, writer: &mut dyn Write) -> Result<()> {
    let servers = crate::read_agent_config(cwd)?.mcp_servers;
    if servers.is_empty() {
        writeln!(writer, "{}", no_servers_text())?;
        return Ok(());
    }
    let store = mcp_command::token_store();
    for line in status_lines(&servers, store.as_ref()) {
        writeln!(writer, "{line}")?;
    }
    writeln!(writer, "Changes apply from the next request.")?;
    Ok(())
}

fn no_servers_text() -> String {
    format!(
        "No MCP servers yet. Add one with `/mcp add <id> [<url>]`; known without a URL: {}.",
        mcp_command::known_names()
    )
}

/// Runs `action` with a writer that shows its lines in the fullscreen
/// transcript, or the plain writer inline.
fn with_status_writer(
    context: &mut InputContext<'_>,
    action: impl FnOnce(&std::path::Path, &mut dyn Write) -> Result<()>,
) -> Result<()> {
    if context.fullscreen {
        let mut writer = FullscreenStatusWriter::new(
            context.renderer,
            Arc::clone(context.transcript),
            context.header_rows,
        );
        let result = action(context.cwd, &mut writer);
        writer.flush()?;
        result
    } else {
        action(context.cwd, context.writer)
    }
}

fn repaint(context: &InputContext<'_>) -> Result<()> {
    if context.fullscreen {
        // The panel drew over the bottom of the screen.
        let state = context
            .transcript
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        crate::render_transcript_view(&state, context.renderer, context.header_rows)?;
    }
    Ok(())
}

const PANEL_HINT: &str =
    "↑/↓ choose · Enter actions · l sign in · o sign out · e enable/disable · x remove · Esc close";

/// The keyboard and mouse panel: pick a server, then an action.
fn run_panel(context: &mut InputContext<'_>) -> Result<()> {
    let notes = vec![
        format!(
            "Saved in {} · changes apply from the next request",
            crate::agent_config_location(context.cwd).0.display()
        ),
        format!(
            "Add a server: /mcp add <id> [<url>] · known: {}",
            mcp_command::known_names()
        ),
    ];
    let dialog = ChoiceDialog {
        title: "MCP servers",
        notes: &notes,
        hint: PANEL_HINT,
        actions: &['l', 'o', 'e', 'x'],
    };
    loop {
        let servers = crate::read_agent_config(context.cwd)?.mcp_servers;
        if servers.is_empty() {
            writeln!(context.writer, "{}", no_servers_text())?;
            return Ok(());
        }
        let store = mcp_command::token_store();
        let mut rows = servers
            .iter()
            .map(|server| DialogRow {
                label: server.id.clone(),
                detail: format!(
                    "{} · {}",
                    kind(server),
                    status_of(server, store.as_ref()).label()
                ),
                checked: None,
            })
            .collect::<Vec<_>>();
        let (action, index) =
            match run_choice_dialog(context.renderer, &dialog, &mut rows, context.fullscreen)? {
                DialogOutcome::Cancelled => return Ok(()),
                DialogOutcome::Action(action, index) => (action, index),
                DialogOutcome::Chosen(index) => {
                    match choose_action(context, &servers[index], store.as_ref())? {
                        Some(action) => (action, index),
                        None => continue,
                    }
                }
            };
        let server = &servers[index];
        let Some(command) = panel_command(action, server, context)? else {
            continue;
        };
        repaint(context)?;
        let id = server.id.clone();
        let _mouse =
            MouseCapturePause::new(context.fullscreen && matches!(command, McpCommand::Login(_)))?;
        // A failed sign-in or change is reported and the panel stays open.
        let outcome = with_status_writer(context, |cwd, writer| {
            mcp_command::run(command, cwd, writer)
        });
        forget_connection(&id);
        if let Err(error) = outcome {
            with_status_writer(context, |_, writer| {
                writeln!(writer, "MCP `{id}`: {error:#}")?;
                Ok(())
            })?;
        }
    }
}

/// The actions that make sense for `server`, as a second list.
fn choose_action(
    context: &InputContext<'_>,
    server: &McpServer,
    store: &dyn OAuthTokenStore,
) -> Result<Option<char>> {
    let mut actions = Vec::new();
    if server.oauth.is_some() {
        match signed_in(server, store) {
            Some(true) => actions.push(('o', "Sign out", "forget this server's sign-in")),
            _ => actions.push(('l', "Sign in", "opens your browser")),
        }
    }
    if server.enabled {
        actions.push(('e', "Disable", "keep it configured but do not connect"));
    } else {
        actions.push(('e', "Enable", "connect from the next request"));
    }
    actions.push((
        'x',
        "Remove",
        "delete it from the project and forget its sign-in",
    ));
    let mut rows = actions
        .iter()
        .map(|(_, label, detail)| DialogRow {
            label: (*label).to_owned(),
            detail: (*detail).to_owned(),
            checked: None,
        })
        .collect::<Vec<_>>();
    let title = format!("MCP server {}", server.id);
    let dialog = ChoiceDialog {
        title: &title,
        notes: &[],
        hint: "↑/↓ choose · Enter do it · Esc back",
        actions: &[],
    };
    Ok(
        match run_choice_dialog(context.renderer, &dialog, &mut rows, context.fullscreen)? {
            DialogOutcome::Chosen(index) => actions.get(index).map(|(action, _, _)| *action),
            _ => None,
        },
    )
}

/// The command a panel key stands for; removing asks first.
fn panel_command(
    action: char,
    server: &McpServer,
    context: &InputContext<'_>,
) -> Result<Option<McpCommand>> {
    let id = server.id.clone();
    Ok(match action {
        'l' => Some(McpCommand::Login(id)),
        'o' => Some(McpCommand::Logout(id)),
        'e' if server.enabled => Some(McpCommand::Disable(id)),
        'e' => Some(McpCommand::Enable(id)),
        'x' if confirm_remove(context, &id)? => Some(McpCommand::Remove(id)),
        _ => None,
    })
}

fn confirm_remove(context: &InputContext<'_>, id: &str) -> Result<bool> {
    let title = format!("Remove MCP server {id}?");
    let dialog = ChoiceDialog {
        title: &title,
        notes: &[],
        hint: "Enter choose · Esc keep it",
        actions: &[],
    };
    let mut rows = vec![
        DialogRow {
            label: "Keep it".to_owned(),
            detail: String::new(),
            checked: None,
        },
        DialogRow {
            label: "Remove".to_owned(),
            detail: "also forgets its sign-in".to_owned(),
            checked: None,
        },
    ];
    Ok(
        run_choice_dialog(context.renderer, &dialog, &mut rows, context.fullscreen)?
            == DialogOutcome::Chosen(1),
    )
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use crumb_agent::{McpOAuth, McpServer, McpTransport};

    use super::{Connection, ServerStatus, server_status, shown_error};

    fn server(oauth: bool, enabled: bool) -> McpServer {
        McpServer {
            id: "linear".to_owned(),
            transport: McpTransport::StreamableHttp,
            command: PathBuf::new(),
            arguments: Vec::new(),
            url: Some("https://mcp.linear.app/mcp".to_owned()),
            credential: None,
            oauth: oauth.then(|| McpOAuth { scopes: Vec::new() }),
            enabled,
        }
    }

    #[test]
    fn statuses_cover_disabled_sign_in_failed_and_connected() {
        let connected = Connection::Connected { tools: 132 };
        let failed = Connection::Failed("timed out".to_owned());
        assert_eq!(
            server_status(&server(true, false), Some(true), Some(&connected)),
            ServerStatus::Disabled
        );
        assert_eq!(
            server_status(&server(true, true), Some(false), Some(&connected)),
            ServerStatus::NeedsSignIn
        );
        assert_eq!(
            server_status(&server(true, true), None, None),
            ServerStatus::SignInUnknown
        );
        assert_eq!(
            server_status(&server(true, true), Some(true), Some(&failed)),
            ServerStatus::Failed("timed out".to_owned())
        );
        assert_eq!(
            server_status(&server(true, true), Some(true), Some(&connected)),
            ServerStatus::Connected { tools: 132 }
        );
        // A server without sign-in ignores the token store.
        assert_eq!(
            server_status(&server(false, true), Some(false), None),
            ServerStatus::NotConnectedYet
        );
    }

    #[test]
    fn labels_are_short_and_never_show_secrets() {
        assert_eq!(
            ServerStatus::Connected { tools: 1 }.label(),
            "connected · 1 tool"
        );
        assert_eq!(
            ServerStatus::Connected { tools: 54 }.label(),
            "connected · 54 tools"
        );
        let label = ServerStatus::Failed(
            "401 from server\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789"
                .to_owned(),
        )
        .label();
        assert!(
            !label.contains("abcdefghijklmnopqrstuvwxyz0123456789"),
            "{label}"
        );
        assert!(!label.contains('\n'));
        assert!(shown_error(&"x".repeat(500)).chars().count() <= 160);
    }
}
