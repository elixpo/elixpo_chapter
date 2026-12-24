//! `crumb mcp add|list|login|logout|remove`: manage the project's remote MCP
//! servers and their OAuth sign-ins. Tokens go to the operating system
//! keyring, or to owner-only files under `~/.crumb/mcp-oauth` where there is
//! none; `.crumb/agent.json` only records that a server signs in.
//!
//! Most servers accept dynamic registration and sign in through the browser
//! with PKCE. GitHub's does not, so it signs in with the device flow and the
//! public client ID of Crumb's GitHub OAuth app; no client secret exists.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use crumb_agent::{McpOAuth, McpServer, McpTransport};
use crumb_mcp::oauth::{self, CLIENT_METADATA_URL, DeviceLoginRequest, DevicePrompt, LoginRequest};
use crumb_mcp::{DefaultTokenStore, KeyringTokenStore, OAuthTokenStore};

pub(crate) const USAGE: &str = "usage: crumb mcp serve|list|add <id> [<url>] [--scope <scope>]...|login <id>|logout <id>|enable <id>|disable <id>|remove <id>";

/// Remote MCP servers whose sign-in discovery Crumb has checked: each
/// publishes OAuth metadata with PKCE and accepts dynamic registration.
/// `crumb mcp add <id>` needs no URL for these.
pub(crate) const KNOWN_SERVERS: &[(&str, &str)] = &[
    ("atlassian", "https://mcp.atlassian.com/v1/mcp"),
    ("cloudflare", "https://bindings.mcp.cloudflare.com/mcp"),
    ("context7", "https://mcp.context7.com/mcp"),
    ("github", GITHUB_MCP_URL),
    ("gitlab", "https://gitlab.com/api/v4/mcp"),
    ("huggingface", "https://huggingface.co/mcp"),
    ("linear", "https://mcp.linear.app/mcp"),
    ("neon", "https://mcp.neon.tech/mcp"),
    ("notion", "https://mcp.notion.com/mcp"),
    ("sentry", "https://mcp.sentry.dev/mcp"),
    ("supabase", "https://mcp.supabase.com/mcp"),
    ("vercel", "https://mcp.vercel.com"),
];

/// GitHub's remote MCP server. It signs in with the device flow.
const GITHUB_MCP_URL: &str = "https://api.githubcopilot.com/mcp/";

/// Public client ID of Crumb's GitHub OAuth app (device flow enabled). It is
/// not a secret: it only names the app on GitHub's approval page.
const GITHUB_CLIENT_ID: Option<&str> = Some("Ov23liBjhgcfOr9fBmql");

/// Overrides [`GITHUB_CLIENT_ID`], for builds and forks with their own app.
const GITHUB_CLIENT_ID_VARIABLE: &str = "CRUMB_GITHUB_CLIENT_ID";

/// Scopes requested when none are configured: what the default GitHub MCP
/// toolsets (repositories, issues, pull requests, users) need.
const GITHUB_DEFAULT_SCOPES: &[&str] = &["repo", "read:org"];

/// How long `crumb mcp login github` waits for the code to be approved;
/// GitHub's codes expire after 15 minutes.
const DEVICE_LOGIN_TIMEOUT: Duration = Duration::from_mins(15);

fn github_client_id() -> Option<String> {
    std::env::var(GITHUB_CLIENT_ID_VARIABLE)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .or_else(|| GITHUB_CLIENT_ID.map(str::to_owned))
}

/// Whether `url` is GitHub's MCP server, which signs in with the device flow.
fn uses_github_device_flow(url: &str) -> bool {
    oauth::canonical_resource(url).is_ok_and(|resource| {
        oauth::canonical_resource(GITHUB_MCP_URL).is_ok_and(|github| resource == github)
    })
}

fn known_server(id: &str) -> Option<&'static str> {
    KNOWN_SERVERS
        .iter()
        .find(|(known, _)| *known == id)
        .map(|(_, url)| *url)
}

pub(crate) fn known_names() -> String {
    KNOWN_SERVERS
        .iter()
        .map(|(id, _)| *id)
        .collect::<Vec<_>>()
        .join(", ")
}

/// Where sign-ins are kept: the keyring, with `~/.crumb/mcp-oauth` files as
/// the fallback.
pub(crate) fn token_store() -> Arc<dyn OAuthTokenStore> {
    match directories::BaseDirs::new() {
        Some(dirs) => Arc::new(DefaultTokenStore::new(
            dirs.home_dir().join(".crumb").join("mcp-oauth"),
        )),
        None => Arc::new(KeyringTokenStore),
    }
}

/// How long `crumb mcp login` waits for the browser to come back.
const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Debug, Eq, PartialEq)]
pub(crate) enum McpCommand {
    List,
    Add {
        id: String,
        url: String,
        scopes: Vec<String>,
    },
    Login(String),
    Logout(String),
    Enable(String),
    Disable(String),
    Remove(String),
}

/// Parses the words after `crumb mcp`; `None` for `serve` and anything that
/// is not an `mcp` command.
pub(crate) fn parse(arguments: &[std::ffi::OsString]) -> Result<Option<McpCommand>> {
    let Some((group, rest)) = arguments.split_first() else {
        return Ok(None);
    };
    if group != "mcp" || rest.first().is_none_or(|action| action == "serve") {
        return Ok(None);
    }
    let words = rest
        .iter()
        .map(|word| word.to_str().context("MCP arguments must be valid UTF-8"))
        .collect::<Result<Vec<_>>>()?;
    let command = match words.as_slice() {
        ["list"] => McpCommand::List,
        ["login", id] => McpCommand::Login((*id).to_owned()),
        ["logout", id] => McpCommand::Logout((*id).to_owned()),
        ["enable", id] => McpCommand::Enable((*id).to_owned()),
        ["disable", id] => McpCommand::Disable((*id).to_owned()),
        ["remove", id] => McpCommand::Remove((*id).to_owned()),
        ["add", id, rest @ ..] => {
            let (url, options) = match rest {
                [url, options @ ..] if url.contains("://") => (Some(*url), options),
                options => (None, options),
            };
            let url = match url {
                Some(url) => url.to_owned(),
                None => known_server(id)
                    .with_context(|| {
                        format!(
                            "`{id}` is not a known MCP server; give its URL, or use one of: {}",
                            known_names()
                        )
                    })?
                    .to_owned(),
            };
            let mut scopes = Vec::new();
            let mut options = options.iter();
            while let Some(option) = options.next() {
                match (*option, options.next()) {
                    ("--scope", Some(scope)) => scopes.push((*scope).to_owned()),
                    _ => bail!("{USAGE}"),
                }
            }
            McpCommand::Add {
                id: (*id).to_owned(),
                url,
                scopes,
            }
        }
        _ => bail!("{USAGE}"),
    };
    Ok(Some(command))
}

pub(crate) fn run(command: McpCommand, cwd: &Path, writer: &mut dyn Write) -> Result<()> {
    let store = token_store();
    let store = store.as_ref();
    match command {
        McpCommand::List => list(cwd, store, writer),
        McpCommand::Add { id, url, scopes } => add(cwd, &id, url, scopes, writer),
        McpCommand::Login(id) => login(cwd, &id, store, writer),
        McpCommand::Logout(id) => logout(cwd, &id, store, writer),
        McpCommand::Enable(id) => set_enabled(cwd, &id, true, writer),
        McpCommand::Disable(id) => set_enabled(cwd, &id, false, writer),
        McpCommand::Remove(id) => remove(cwd, &id, store, writer),
    }
}

fn config_path(cwd: &Path) -> PathBuf {
    crate::agent_config_location(cwd).0
}

fn find_server(cwd: &Path, id: &str) -> Result<McpServer> {
    crate::read_agent_config(cwd)?
        .mcp_servers
        .into_iter()
        .find(|server| server.id == id)
        .with_context(|| format!("no MCP server `{id}`; run `crumb mcp list`"))
}

fn sign_in_url(server: &McpServer) -> Result<&str> {
    match (&server.oauth, server.url.as_deref()) {
        (Some(_), Some(url)) => Ok(url),
        _ => bail!(
            "MCP server `{}` does not sign in with OAuth; add it with `crumb mcp add`",
            server.id
        ),
    }
}

fn list(cwd: &Path, store: &dyn OAuthTokenStore, writer: &mut dyn Write) -> Result<()> {
    let servers = crate::read_agent_config(cwd)?.mcp_servers;
    if servers.is_empty() {
        writeln!(
            writer,
            "No MCP servers. Add one with `crumb mcp add <id> [<url>]`; known without a URL: {}.",
            known_names()
        )?;
        return Ok(());
    }
    for (server, status) in servers
        .iter()
        .zip(crate::mcp_panel::status_lines(&servers, store))
    {
        let target = match server.transport {
            McpTransport::Stdio => server.command.display().to_string(),
            McpTransport::StreamableHttp => server.url.clone().unwrap_or_default(),
        };
        let auth = if server.credential.is_some() {
            " · credential"
        } else {
            ""
        };
        writeln!(writer, "{status}  {target}{auth}")?;
    }
    Ok(())
}

fn add(
    cwd: &Path,
    id: &str,
    url: String,
    scopes: Vec<String>,
    writer: &mut dyn Write,
) -> Result<()> {
    oauth::canonical_resource(&url)?;
    crate::update_agent_config(cwd, |config| {
        if config.mcp_servers.iter().any(|server| server.id == id) {
            bail!("an MCP server named `{id}` already exists");
        }
        config.mcp_servers.push(McpServer {
            id: id.to_owned(),
            transport: McpTransport::StreamableHttp,
            command: PathBuf::new(),
            arguments: Vec::new(),
            url: Some(url),
            credential: None,
            oauth: Some(McpOAuth { scopes }),
            enabled: true,
        });
        Ok(())
    })?;
    writeln!(
        writer,
        "Added MCP server `{id}` to {}.\nSign in with `crumb mcp login {id}`.",
        config_path(cwd).display()
    )?;
    Ok(())
}

fn login(cwd: &Path, id: &str, store: &dyn OAuthTokenStore, writer: &mut dyn Write) -> Result<()> {
    let server = find_server(cwd, id)?;
    let url = sign_in_url(&server)?;
    let scopes = server
        .oauth
        .as_ref()
        .map(|oauth| oauth.scopes.clone())
        .unwrap_or_default();
    if uses_github_device_flow(url) {
        return github_login(id, url, scopes, store, writer);
    }
    writeln!(writer, "Connecting to {url}…")?;
    writer.flush()?;
    let mut open = |authorization_url: &str| {
        let _ = writeln!(
            writer,
            "Opening your browser to sign in. If it does not open, visit:\n\n  {authorization_url}\n"
        );
        let _ = writer.flush();
        crate::device_auth::open_browser(authorization_url);
    };
    let outcome = oauth::login(
        &LoginRequest {
            server_url: url,
            scopes: &scopes,
            client_metadata_url: CLIENT_METADATA_URL,
            timeout: LOGIN_TIMEOUT,
        },
        store,
        &mut open,
    )?;
    write!(writer, "Signed in to `{id}` through {}", outcome.issuer)?;
    match outcome.scope {
        Some(scope) => writeln!(writer, " (scope: {scope}).")?,
        None => writeln!(writer, ".")?,
    }
    Ok(())
}

/// Signs in to GitHub's MCP server with the device flow: shows the code,
/// opens the approval page and waits until the code is approved.
fn github_login(
    id: &str,
    url: &str,
    scopes: Vec<String>,
    store: &dyn OAuthTokenStore,
    writer: &mut dyn Write,
) -> Result<()> {
    let client_id = github_client_id().with_context(|| {
        format!(
            "GitHub sign-in is not configured in this build; set {GITHUB_CLIENT_ID_VARIABLE} to the client ID of a GitHub OAuth app with device flow enabled, or add the server with a personal access token as its credential"
        )
    })?;
    let scopes = if scopes.is_empty() {
        GITHUB_DEFAULT_SCOPES
            .iter()
            .map(|scope| (*scope).to_owned())
            .collect()
    } else {
        scopes
    };
    let mut show = |prompt: &DevicePrompt<'_>| {
        let _ = writeln!(writer, "{}", device_prompt_text(prompt));
        let _ = writer.flush();
        crate::device_auth::open_browser(
            prompt
                .verification_uri_complete
                .unwrap_or(prompt.verification_uri),
        );
    };
    let outcome = oauth::device_login(
        &DeviceLoginRequest {
            server_url: url,
            issuer: "https://github.com",
            device_authorization_endpoint: "https://github.com/login/device/code",
            token_endpoint: "https://github.com/login/oauth/access_token",
            client_id: &client_id,
            scopes: &scopes,
            timeout: DEVICE_LOGIN_TIMEOUT,
        },
        store,
        &mut show,
    )?;
    write!(writer, "Signed in to `{id}` through GitHub")?;
    match outcome.scope {
        Some(scope) => writeln!(writer, " (scope: {scope}).")?,
        None => writeln!(writer, ".")?,
    }
    Ok(())
}

fn device_prompt_text(prompt: &DevicePrompt<'_>) -> String {
    format!(
        "To sign in, open {} and enter this code:\n\n  {}\n\nOpening your browser. Waiting for approval (Ctrl+C to stop)…",
        prompt.verification_uri, prompt.user_code
    )
}

fn logout(cwd: &Path, id: &str, store: &dyn OAuthTokenStore, writer: &mut dyn Write) -> Result<()> {
    let server = find_server(cwd, id)?;
    let resource = oauth::canonical_resource(sign_in_url(&server)?)?;
    if store.delete(&resource)? {
        writeln!(writer, "Signed out of `{id}`.")?;
    } else {
        writeln!(writer, "`{id}` was not signed in.")?;
    }
    Ok(())
}

fn set_enabled(cwd: &Path, id: &str, enabled: bool, writer: &mut dyn Write) -> Result<()> {
    find_server(cwd, id)?;
    crate::update_agent_config(cwd, |config| {
        for server in config
            .mcp_servers
            .iter_mut()
            .filter(|server| server.id == id)
        {
            server.enabled = enabled;
        }
        Ok(())
    })?;
    writeln!(
        writer,
        "{} MCP server `{id}`; this applies from the next request.",
        if enabled { "Enabled" } else { "Disabled" }
    )?;
    Ok(())
}

fn remove(cwd: &Path, id: &str, store: &dyn OAuthTokenStore, writer: &mut dyn Write) -> Result<()> {
    let server = find_server(cwd, id)?;
    crate::update_agent_config(cwd, |config| {
        config.mcp_servers.retain(|server| server.id != id);
        Ok(())
    })?;
    if server.oauth.is_some()
        && let Some(url) = server.url.as_deref()
    {
        store.delete(&oauth::canonical_resource(url)?)?;
    }
    writeln!(writer, "Removed MCP server `{id}`.")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;

    use crumb_mcp::oauth::DevicePrompt;

    use super::{
        GITHUB_MCP_URL, KNOWN_SERVERS, McpCommand, device_prompt_text, parse,
        uses_github_device_flow,
    };

    fn words(line: &str) -> Vec<OsString> {
        line.split_whitespace().map(OsString::from).collect()
    }

    #[test]
    fn parses_mcp_management_commands() {
        assert_eq!(parse(&words("mcp serve")).expect("parses"), None);
        assert_eq!(parse(&words("mcp")).expect("parses"), None);
        assert_eq!(parse(&words("auth login")).expect("parses"), None);
        assert_eq!(
            parse(&words("mcp list")).expect("parses"),
            Some(McpCommand::List)
        );
        assert_eq!(
            parse(&words("mcp login linear")).expect("parses"),
            Some(McpCommand::Login("linear".to_owned()))
        );
        assert_eq!(
            parse(&words("mcp disable linear")).expect("parses"),
            Some(McpCommand::Disable("linear".to_owned()))
        );
        assert_eq!(
            parse(&words("mcp enable linear")).expect("parses"),
            Some(McpCommand::Enable("linear".to_owned()))
        );
        assert_eq!(
            parse(&words(
                "mcp add linear https://mcp.linear.app/mcp --scope read --scope write"
            ))
            .expect("parses"),
            Some(McpCommand::Add {
                id: "linear".to_owned(),
                url: "https://mcp.linear.app/mcp".to_owned(),
                scopes: vec!["read".to_owned(), "write".to_owned()],
            })
        );
        assert_eq!(
            parse(&words("mcp add sentry --scope org:read")).expect("parses"),
            Some(McpCommand::Add {
                id: "sentry".to_owned(),
                url: "https://mcp.sentry.dev/mcp".to_owned(),
                scopes: vec!["org:read".to_owned()],
            }),
            "known servers need no URL"
        );
        assert_eq!(
            parse(&words("mcp add cloudflare")).expect("parses"),
            Some(McpCommand::Add {
                id: "cloudflare".to_owned(),
                url: "https://bindings.mcp.cloudflare.com/mcp".to_owned(),
                scopes: Vec::new(),
            })
        );
        assert_eq!(
            parse(&words("mcp add github --scope public_repo")).expect("parses"),
            Some(McpCommand::Add {
                id: "github".to_owned(),
                url: GITHUB_MCP_URL.to_owned(),
                scopes: vec!["public_repo".to_owned()],
            })
        );
        for invalid in [
            "mcp add unknown-service",
            "mcp add linear -x",
            "mcp add linear org:read",
            "mcp add linear https://x.test --scope",
            "mcp add linear https://x.test --token abc",
            "mcp login",
            "mcp sign-in linear",
        ] {
            assert!(parse(&words(invalid)).is_err(), "{invalid}");
        }
    }

    #[test]
    fn known_servers_are_https_and_unique() {
        let mut ids = KNOWN_SERVERS.iter().map(|(id, _)| *id).collect::<Vec<_>>();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), KNOWN_SERVERS.len());
        for (id, url) in KNOWN_SERVERS {
            assert!(
                crumb_mcp::oauth::canonical_resource(url).is_ok(),
                "{id} has a valid HTTPS URL"
            );
        }
    }

    #[test]
    fn only_github_signs_in_with_the_device_flow() {
        assert!(uses_github_device_flow(GITHUB_MCP_URL));
        assert!(uses_github_device_flow(
            "https://API.githubcopilot.com/mcp/#x"
        ));
        for (id, url) in KNOWN_SERVERS.iter().filter(|(id, _)| *id != "github") {
            assert!(!uses_github_device_flow(url), "{id}");
        }
        assert!(!uses_github_device_flow("not a url"));
    }

    #[test]
    fn the_device_prompt_shows_the_page_and_code() {
        let text = device_prompt_text(&DevicePrompt {
            user_code: "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            verification_uri_complete: None,
        });
        assert!(text.contains("open https://github.com/login/device and enter this code"));
        assert!(text.contains("\n  ABCD-1234\n"));
    }
}
