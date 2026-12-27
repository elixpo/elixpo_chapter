//! `crumb discord login|logout|status|setup|init|serve|post|drafts|draft|approve|reject`.

use std::io::{self, BufRead, IsTerminal, Write};

use anyhow::{Context, Result, anyhow, bail};
use crumb_agent::CredentialReference;
use tokio::sync::watch;
use zeroize::Zeroizing;

use super::bot::{self, Project};
use super::bridge::{AuditLog, RestBridge};
use super::config::DiscordConfig;
use super::gateway::{Event, Status, Update};
use super::instance_lock::{self, Claim};
use super::rest::{Application, Rest, RestError};
use super::store::{self, Saved};
use super::{BotToken, DEVELOPER_PORTAL_URL, invite_permission_names, invite_url};
use crate::discord_inbound::drafts::content_hash;
use crate::discord_inbound::ports::{Clock as _, DraftChannel, PostAudit, PostRecord, SystemClock};
use crate::discord_inbound::terminal::{DraftDesk, discord_subcommand};
use crate::discord_init::{self, InitOptions};
use crate::discord_rules::persist::{DigestLedger, ledger_path};

pub(crate) const USAGE: &str = "usage: crumb discord login|logout|status|setup|serve [--background]\n       crumb discord init [--force] [--owner ID] [--server ID] [--channel ID]\n       crumb discord post CHANNEL_ID TEXT\n       crumb discord drafts | draft ID | approve ID | reject ID";

/// A parsed `crumb discord` command.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum DiscordCommand {
    Login,
    Logout,
    Status,
    Setup,
    /// Write a starter `.crumb/discord.json` from the template.
    Init(InitOptions),
    /// Run the bot in the foreground.
    Serve,
    /// Let the interactive shell start the client by itself.
    ServeBackground,
    /// `drafts`, `draft ID`, `approve ID` or `reject ID`.
    Drafts(Vec<String>),
    /// Send a message the user typed to a listed channel.
    Post {
        channel_id: String,
        text: String,
    },
}

/// Parses `init`'s flags: `--force`, and `--owner`, `--server` and
/// `--channel` with an id each.
fn parse_init(words: &[&str]) -> Result<InitOptions> {
    let mut options = InitOptions::default();
    let mut words = words.iter();
    while let Some(word) = words.next() {
        let slot = match *word {
            "--force" => {
                options.force = true;
                continue;
            }
            "--owner" => &mut options.owner_id,
            "--server" => &mut options.server_id,
            "--channel" => &mut options.channel_id,
            _ => bail!("{USAGE}"),
        };
        let value = words
            .next()
            .with_context(|| format!("{word} needs an id"))?;
        *slot = Some((*value).to_owned());
    }
    Ok(options)
}

/// Parses the words after `crumb discord`; `None` for other commands.
///
/// # Errors
///
/// Fails on an unknown `discord` action.
pub(crate) fn parse(arguments: &[std::ffi::OsString]) -> Result<Option<DiscordCommand>> {
    let Some((group, rest)) = arguments.split_first() else {
        return Ok(None);
    };
    if group != "discord" {
        return Ok(None);
    }
    let words = rest
        .iter()
        .map(|word| {
            word.to_str()
                .context("discord arguments must be valid UTF-8")
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(Some(match words.as_slice() {
        ["login"] => DiscordCommand::Login,
        ["logout"] => DiscordCommand::Logout,
        ["status"] => DiscordCommand::Status,
        ["setup"] => DiscordCommand::Setup,
        ["serve"] => DiscordCommand::Serve,
        ["serve", "--background"] => DiscordCommand::ServeBackground,
        ["init", rest @ ..] => DiscordCommand::Init(parse_init(rest)?),
        ["drafts"] | ["draft" | "approve" | "reject", _] => {
            DiscordCommand::Drafts(words.iter().map(|word| (*word).to_owned()).collect())
        }
        ["post", channel_id, text @ ..] if !text.is_empty() => DiscordCommand::Post {
            channel_id: (*channel_id).to_owned(),
            text: text.join(" "),
        },
        _ => bail!("{USAGE}"),
    }))
}

/// Runs a `crumb discord` command.
///
/// # Errors
///
/// Fails when the command fails; `serve` fails on a fatal close code, so the
/// process exits non-zero.
pub(crate) fn run(command: DiscordCommand, writer: &mut dyn Write) -> Result<()> {
    match command {
        DiscordCommand::Login => login(writer),
        DiscordCommand::Logout => {
            if store::delete_token()? {
                writeln!(writer, "✓ Removed the Discord bot token from this computer")?;
            } else {
                writeln!(writer, "No Discord bot token was stored.")?;
            }
            Ok(())
        }
        DiscordCommand::Status => status(writer, None),
        DiscordCommand::Setup => setup(writer),
        DiscordCommand::Init(options) => {
            let workspace = std::env::current_dir().context("no current folder")?;
            write!(writer, "{}", discord_init::run_init(&workspace, options)?)?;
            Ok(())
        }
        DiscordCommand::Drafts(words) => {
            let words: Vec<&str> = words.iter().map(String::as_str).collect();
            match drafts(&words) {
                Some(result) => writeln!(writer, "{}", result?)?,
                None => bail!("{USAGE}"),
            }
            Ok(())
        }
        DiscordCommand::Post { channel_id, text } => post(writer, &channel_id, &text),
        DiscordCommand::Serve => {
            // The folder's discord.json decides who can drive the bot.
            crate::workspace_trust::require(
                &std::env::current_dir().context("no current folder")?,
            )?;
            serve(writer)
        }
        DiscordCommand::ServeBackground => {
            store::set_autostart(true)?;
            writeln!(
                writer,
                "✓ The interactive shell will now hold the Discord connection as a background job.\n  Start `crumb` to bring the bot online; `/discord off` stops it. For an always-on bot, run `crumb discord serve` under systemd."
            )?;
            Ok(())
        }
    }
}

/// A single-threaded runtime for one command.
pub(crate) fn runtime() -> Result<tokio::runtime::Runtime> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .context("could not start the async runtime")
}

/// Reads the token without echoing it: raw keys from a terminal, or one
/// line from standard input (`crumb discord login < token-file`).
fn read_token(writer: &mut dyn Write) -> Result<Zeroizing<String>> {
    let stdin = io::stdin();
    if !stdin.is_terminal() {
        let mut line = Zeroizing::new(String::new());
        stdin.lock().read_line(&mut line)?;
        return Ok(line);
    }
    write!(writer, "Paste the bot token (it is not shown): ")?;
    writer.flush()?;
    crossterm::terminal::enable_raw_mode()?;
    let typed = read_hidden_line();
    let _ = crossterm::terminal::disable_raw_mode();
    writeln!(writer)?;
    typed
}

fn read_hidden_line() -> Result<Zeroizing<String>> {
    use crossterm::event::{Event, KeyCode, KeyEventKind, KeyModifiers, read};
    let mut typed = Zeroizing::new(String::new());
    loop {
        match read()? {
            Event::Key(key) if key.kind != KeyEventKind::Release => match key.code {
                KeyCode::Enter => return Ok(typed),
                KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                    bail!("cancelled");
                }
                KeyCode::Backspace => {
                    typed.pop();
                }
                KeyCode::Char(character) => typed.push(character),
                _ => {}
            },
            Event::Paste(text) => typed.push_str(&text),
            _ => {}
        }
    }
}

fn login(writer: &mut dyn Write) -> Result<()> {
    let typed = read_token(writer)?;
    let token = BotToken::parse(&typed).context(
        "that does not look like a bot token; copy it from the Developer Portal (Bot → Reset Token)",
    )?;
    drop(typed);
    let rest = Rest::new(token.clone())?;
    let (user, application) = runtime()?.block_on(async {
        let user = rest.current_user().await?;
        // Bot users share their application's id, but ask to be sure.
        let application = rest.application().await.ok();
        Ok::<_, RestError>((user, application))
    })?;
    let saved = store::save_token(&token)?;
    let name = super::one_line(user.display_name(), 64);
    writeln!(writer, "✓ Logged in as {name} (bot {})", user.id)?;
    match saved {
        Saved::Keyring => writeln!(writer, "  The token is in the system keyring.")?,
        Saved::File => writeln!(
            writer,
            "  No keyring here, so the token is in ~/.crumb/discord/bot-token (readable by you only)."
        )?,
    }
    if application
        .as_ref()
        .is_some_and(|application| !application.message_content_enabled())
    {
        writeln!(
            writer,
            "  ⚠ Message Content Intent looks off: enable it in the Developer Portal (Bot → Privileged Gateway Intents)."
        )?;
    }
    let application_id = application.map_or(user.id, |application| application.id);
    writeln!(
        writer,
        "  Invite it to a server:\n  {}",
        invite_url(&application_id)
    )?;
    Ok(())
}

fn describe_reference(reference: &CredentialReference) -> String {
    match reference {
        CredentialReference::Keyring { .. } => "the system keyring".to_owned(),
        CredentialReference::File { path } => path.display().to_string(),
        CredentialReference::Environment { name } => format!("the {name} environment variable"),
    }
}

/// Prints `crumb discord status`; `shell` is the background job's line when
/// asked from inside the interactive shell.
///
/// # Errors
///
/// Fails only when writing fails.
pub(crate) fn status(writer: &mut dyn Write, shell: Option<String>) -> Result<()> {
    let Some(reference) = store::credential_reference() else {
        writeln!(
            writer,
            "No Discord bot token stored. Run `crumb discord setup` to create a bot, then `crumb discord login`."
        )?;
        for line in config_lines() {
            writeln!(writer, "{line}")?;
        }
        return Ok(());
    };
    writeln!(
        writer,
        "Token: stored in {}",
        describe_reference(&reference)
    )?;
    let token = match store::load_token() {
        Ok(Some(token)) => token,
        Ok(None) => {
            writeln!(writer, "  ✗ the stored token could not be found")?;
            return Ok(());
        }
        Err(error) => {
            writeln!(writer, "  ✗ {error:#}")?;
            return Ok(());
        }
    };
    let report = Rest::new(token)
        .map_err(anyhow::Error::from)
        .and_then(|rest| {
            runtime()?
                .block_on(async {
                    let user = rest.current_user().await?;
                    let guilds = rest.guilds().await.unwrap_or_default();
                    let application = rest.application().await.ok();
                    Ok::<_, RestError>((user, guilds, application))
                })
                .map_err(anyhow::Error::from)
        });
    match report {
        Ok((user, guilds, application)) => {
            writeln!(
                writer,
                "Bot: ✓ {} ({})",
                super::one_line(user.display_name(), 64),
                user.id
            )?;
            writeln!(writer, "Servers: {}", guilds.len())?;
            for guild in &guilds {
                writeln!(
                    writer,
                    "  {} ({})",
                    super::one_line(&guild.name, 64),
                    guild.id
                )?;
            }
            let content = match application
                .as_ref()
                .map(Application::message_content_enabled)
            {
                Some(true) => "enabled",
                Some(false) => {
                    "off — enable it in the Developer Portal (Bot → Privileged Gateway Intents)"
                }
                None => "unknown",
            };
            writeln!(writer, "Message Content Intent: {content}")?;
        }
        Err(error) => writeln!(writer, "Bot: ✗ {error:#}")?,
    }
    for line in config_lines() {
        writeln!(writer, "{line}")?;
    }
    match shell {
        Some(line) => writeln!(writer, "This shell: {line}")?,
        None => writeln!(
            writer,
            "Autostart in the interactive shell: {}",
            if store::autostart() { "on" } else { "off" }
        )?,
    }
    Ok(())
}

fn setup(writer: &mut dyn Write) -> Result<()> {
    writeln!(
        writer,
        "Crumb runs as your own Discord bot. Nothing is hosted for you: the bot is online while `crumb discord serve` (or the interactive shell) runs.

1. Create an application at {DEVELOPER_PORTAL_URL} (New Application).
2. Open Bot, press Reset Token and copy the token. Treat it like a password.
3. On the same page, under Privileged Gateway Intents, enable Message Content Intent.
4. Run `crumb discord login` and paste the token. It goes to your system keyring.
5. Open the invite link it prints and pick a server. The link asks for:
   {}.
6. Run `crumb discord serve`, or `crumb discord serve --background` to let the shell keep it online.",
        invite_permission_names()
    )?;
    if crate::device_auth::open_browser(DEVELOPER_PORTAL_URL) {
        writeln!(writer, "\nOpened the Developer Portal in your browser.")?;
    }
    Ok(())
}

fn serve(writer: &mut dyn Write) -> Result<()> {
    let token = store::load_token()?
        .ok_or_else(|| anyhow!("no Discord bot token stored; run `crumb discord login`"))?;
    let instance = match instance_lock::acquire(&token)? {
        Claim::Held(instance) => instance,
        Claim::Busy(holder) => bail!("{}", holder.refusal()),
    };
    let workspace = std::env::current_dir().context("no current folder")?;
    let (stop_sender, stop) = watch::channel(false);
    if crate::agent_runtime::on_interrupt(move || {
        let _ = stop_sender.send(true);
    })
    .is_err()
    {
        writeln!(
            writer,
            "warning: Ctrl+C handling is unavailable; stop with SIGTERM"
        )?;
    }
    writeln!(writer, "Discord: starting; Ctrl+C stops.")?;
    for line in config_lines() {
        writeln!(writer, "{line}")?;
    }
    if crate::discord_relay::RelaySettings::load().relay {
        writeln!(
            writer,
            "Discord: relay routing is on (`discord.relay`); other people's mentions go to their own Crumb."
        )?;
    }
    let log = |update: &Update| {
        if let Some(line) = serve_log_line(update) {
            let _ = writeln!(io::stdout().lock(), "{line}");
        }
    };
    let notify: crate::discord_inbound::Notify = std::sync::Arc::new(|text: &str| {
        let time = chrono::Local::now().format("%H:%M:%S");
        let _ = writeln!(io::stdout().lock(), "{time} {}", super::one_line(text, 300));
    });
    match bot::run(token, instance, stop, &workspace, log, &notify) {
        Ok(()) => {
            writeln!(writer, "Discord: stopped.")?;
            Ok(())
        }
        Err(fatal) => Err(anyhow!(fatal)),
    }
}

/// Posts `text` to a channel listed in this folder's `discord.json`.
/// Mentions never ping, and the audit log keeps a hash, not the text.
fn post(writer: &mut dyn Write, channel_id: &str, text: &str) -> Result<()> {
    let workspace = std::env::current_dir().context("no current folder")?;
    let (config, crumb_dir) = DiscordConfig::find(&workspace)?
        .context("no .crumb/discord.json here; `crumb discord init` writes one")?;
    let guild_id = config
        .servers
        .iter()
        .find(|(_, server)| server.channels.contains_key(channel_id))
        .map(|(id, _)| id.clone())
        .with_context(|| format!("channel {channel_id} is not listed in discord.json"))?;
    if text.trim().is_empty() || text.chars().count() > 2000 {
        bail!("a Discord message needs 1 to 2000 characters");
    }
    let token = store::load_token()?
        .ok_or_else(|| anyhow!("no Discord bot token stored; run `crumb discord login`"))?;
    let body = serde_json::json!({"content": text, "allowed_mentions": {"parse": []}});
    let sent = RestBridge::new(token)?.post_message(channel_id, &body)?;
    writeln!(
        writer,
        "✓ Posted https://discord.com/channels/{guild_id}/{}/{}",
        sent.channel_id, sent.message_id
    )?;
    AuditLog::new(crumb_dir).record_post(&PostRecord {
        guild_id: Some(guild_id),
        channel_id: sent.channel_id,
        message_id: Some(sent.message_id),
        rule: "terminal-post",
        content_sha256: content_hash(text),
        at_unix: SystemClock.now_unix(),
    });
    Ok(())
}

/// Runs a draft subcommand (`drafts`, `draft ID`, `approve ID`,
/// `reject ID`) for this folder's project; `None` for other words. The bot
/// token is only read to approve or reject.
pub(crate) fn drafts(words: &[&str]) -> Option<Result<String>> {
    if !matches!(
        words.first(),
        Some(&("drafts" | "draft" | "approve" | "reject"))
    ) {
        return None;
    }
    let workspace = match std::env::current_dir() {
        Ok(workspace) => workspace,
        Err(error) => return Some(Err(error.into())),
    };
    let project = Project::find(&workspace);
    let store = project.drafts();
    let audit = AuditLog::new(project.crumb_dir.clone());
    let bridge = matches!(words.first(), Some(&("approve" | "reject")))
        .then(|| store::load_token().ok().flatten())
        .flatten()
        .and_then(|token| RestBridge::new(token).ok());
    let desk = DraftDesk {
        store: &store,
        channel: bridge.as_ref().map(|bridge| bridge as &dyn DraftChannel),
        audit: &audit,
        now: SystemClock.now_unix(),
    };
    discord_subcommand(words, &desk)
}

/// Lines about `.crumb/discord.json`, its rules and digests, and the
/// drafts waiting, for `crumb discord status` and `/discord status`.
pub(crate) fn config_lines() -> Vec<String> {
    let Ok(workspace) = std::env::current_dir() else {
        return Vec::new();
    };
    let (config, crumb) = match DiscordConfig::find(&workspace) {
        Ok(Some(found)) => found,
        Ok(None) => {
            return vec![
                "Config: no .crumb/discord.json here, so the bot does nothing; `crumb discord init` writes one.".to_owned(),
            ];
        }
        Err(error) => {
            return vec![format!(
                "Config: ✗ {error:#}\n  The bot does nothing until this is fixed."
            )];
        }
    };
    let channels: usize = config
        .servers
        .values()
        .map(|server| server.channels.len())
        .sum();
    let mut lines = vec![format!(
        "Config: {} · {} server(s), {channels} channel(s) allowed",
        crumb.join(super::config::CONFIG_FILE).display(),
        config.servers.len()
    )];
    for (id, server) in &config.servers {
        if server.channels.is_empty() {
            lines.push(format!(
                "  server {id}: no channels listed, so none are allowed"
            ));
        }
    }
    let project = Project::find(&workspace);
    let ledger = DigestLedger::load(&ledger_path(&project.root));
    lines.extend(crate::discord_rules::status_lines(
        &config.rules,
        &ledger,
        chrono::Utc::now(),
    ));
    if let Ok(pending) = project.drafts().pending(SystemClock.now_unix())
        && !pending.is_empty()
    {
        lines.push(format!(
            "Drafts waiting: {} (`crumb discord drafts`, or /discord drafts)",
            pending.len()
        ));
    }
    lines
}

/// A `serve` log line: a time, then ids only, never names or message text.
/// Raw payloads are not logged.
fn serve_log_line(update: &Update) -> Option<String> {
    let what = match update {
        Update::Status(Status::Connecting) => "connecting".to_owned(),
        Update::Status(Status::Connected) => "connected".to_owned(),
        Update::Status(Status::SessionLimit(wait)) => {
            format!("session start limit reached; waiting {} s", wait.as_secs())
        }
        Update::Status(Status::Retrying { delay, reason }) => {
            format!("{reason}; reconnecting in {} s", delay.as_secs().max(1))
        }
        Update::Event(Event::Raw(_)) => return None,
        Update::Event(event) => event.log_line(),
    };
    Some(format!(
        "{} {what}",
        chrono::Local::now().format("%H:%M:%S")
    ))
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;

    use super::{DiscordCommand, parse};

    fn words(line: &str) -> Vec<OsString> {
        line.split_whitespace().map(OsString::from).collect()
    }

    #[test]
    fn parses_discord_commands() {
        assert_eq!(
            parse(&words("discord login")).unwrap(),
            Some(DiscordCommand::Login)
        );
        assert_eq!(
            parse(&words("discord serve --background")).unwrap(),
            Some(DiscordCommand::ServeBackground)
        );
        assert_eq!(parse(&words("mcp list")).unwrap(), None);
        assert_eq!(
            parse(&words("discord init --force --server 222222222222222222")).unwrap(),
            Some(DiscordCommand::Init(crate::discord_init::InitOptions {
                force: true,
                server_id: Some("222222222222222222".to_owned()),
                ..crate::discord_init::InitOptions::default()
            }))
        );
        assert!(parse(&words("discord init --owner")).is_err());
        assert_eq!(
            parse(&words("discord approve abc123")).unwrap(),
            Some(DiscordCommand::Drafts(vec![
                "approve".to_owned(),
                "abc123".to_owned()
            ]))
        );
        assert_eq!(
            parse(&words("discord post 123 hello there")).unwrap(),
            Some(DiscordCommand::Post {
                channel_id: "123".to_owned(),
                text: "hello there".to_owned()
            })
        );
        assert!(parse(&words("discord post 123")).is_err());
        assert!(parse(&words("discord")).is_err());
        assert!(parse(&words("discord nope")).is_err());
    }
}
