//! The Discord client as a background job of the interactive shell.
//!
//! With a stored token and `discord.autostart` on (`/discord on`, or
//! `crumb discord serve --background`), the shell starts the Gateway client
//! on its own thread once the first prompt is up, so startup never waits on
//! the network or the keyring. `CRUMB_DISCORD=0` keeps it off for a session.
//!
//! A mention of the bot or a DM to it becomes a one-line notice: the prompt
//! shows a `Discord ●` badge at once, and the notices are printed with the
//! next output. Failures give one quiet notice per kind, and the terminal
//! stays usable whatever happens. The last [`RECENT_EVENTS`] events are kept
//! in memory only. The job runs the whole bot ([`bot::run`]): inbound turns,
//! drafts, rules and digests for the folder the shell started in.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::Write;
use std::sync::{LazyLock, Mutex, MutexGuard, Once};
use std::thread;
use std::time::Instant;

use anyhow::Result;
use crumb_ui::Renderer;
use tokio::sync::watch;

use super::gateway::{Event, Status, Update};
use super::instance_lock::{self, Claim};
use super::{Attention, BotToken, attention, bot, command, notice_text, store};

/// How many recent events are kept for later milestones.
pub(crate) const RECENT_EVENTS: usize = 20;
/// The most notices waiting to be printed.
const MAX_PENDING: usize = 20;

/// A notable event, kept in memory.
#[derive(Clone, Debug)]
pub(crate) struct RecentEvent {
    pub attention: Attention,
    pub message_id: String,
    pub channel_id: String,
    pub guild_id: Option<String>,
    pub author_id: String,
    /// The sanitised, shortened notice.
    pub notice: String,
}

type Repaint = Box<dyn Fn() + Send>;

#[derive(Default)]
struct State {
    stop: Option<watch::Sender<bool>>,
    started: Option<Instant>,
    status: String,
    bot_id: String,
    bot_name: String,
    guilds: BTreeMap<String, String>,
    channels: BTreeMap<String, String>,
    recent: VecDeque<RecentEvent>,
    pending: Vec<String>,
    failures_shown: BTreeSet<&'static str>,
    repaint: Option<Repaint>,
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(|| Mutex::new(State::default()));
static AUTOSTART: Once = Once::new();

fn state() -> MutexGuard<'static, State> {
    STATE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl State {
    fn running(&self) -> bool {
        self.stop.is_some()
    }

    fn notify(&mut self, notice: String) {
        if self.pending.len() >= MAX_PENDING {
            self.pending.remove(0);
        }
        self.pending.push(notice);
        if let Some(repaint) = &self.repaint {
            repaint();
        }
    }

    /// One quiet notice per failure kind for the life of the job.
    fn notify_failure(&mut self, kind: &'static str, notice: String) {
        if self.failures_shown.insert(kind) {
            self.notify(notice);
        }
    }

    fn apply(&mut self, update: &Update) {
        match update {
            Update::Status(Status::Connecting) => "connecting".clone_into(&mut self.status),
            Update::Status(Status::Connected) => {
                self.status = format!(
                    "online as {} in {} server(s)",
                    super::one_line(&self.bot_name, 32),
                    self.guilds.len()
                );
            }
            Update::Status(Status::SessionLimit(wait)) => {
                self.status = format!(
                    "waiting {} min for Discord's session limit",
                    wait.as_secs() / 60
                );
                self.notify_failure(
                    "session-limit",
                    "Discord: the bot's daily session limit is used up; it reconnects when it resets".to_owned(),
                );
            }
            Update::Status(Status::Retrying { delay, reason }) => {
                self.status = format!("reconnecting in {} s", delay.as_secs().max(1));
                self.notify_failure(
                    "retry",
                    format!(
                        "Discord: {}; reconnecting in the background",
                        super::one_line(reason, 80)
                    ),
                );
            }
            Update::Event(event) => self.apply_event(event),
        }
    }

    fn apply_event(&mut self, event: &Event) {
        match event {
            Event::Ready {
                bot_id, bot_name, ..
            } => {
                bot_id.clone_into(&mut self.bot_id);
                bot_name.clone_into(&mut self.bot_name);
            }
            Event::GuildAvailable(guild) => {
                self.guilds.insert(guild.id.clone(), guild.name.clone());
                self.channels.extend(guild.channels.iter().cloned());
            }
            Event::GuildRemoved { id } => {
                self.guilds.remove(id);
            }
            Event::Message(message) => {
                let Some(kind) = attention(message, &self.bot_id) else {
                    return;
                };
                let notice = notice_text(
                    kind,
                    &message.author_name,
                    &self.bot_name,
                    self.channels.get(&message.channel_id).map(String::as_str),
                    &message.content,
                );
                if self.recent.len() >= RECENT_EVENTS {
                    self.recent.pop_front();
                }
                self.recent.push_back(RecentEvent {
                    attention: kind,
                    message_id: message.id.clone(),
                    channel_id: message.channel_id.clone(),
                    guild_id: message.guild_id.clone(),
                    author_id: message.author_id.clone(),
                    notice: notice.clone(),
                });
                self.notify(notice);
            }
            Event::Resumed | Event::Interaction { .. } | Event::Raw(_) => {}
        }
    }
}

/// Queues a notice for the prompt, from the Discord relay roles.
pub(crate) fn push_notice(text: String) {
    state().notify(text);
}

/// Whether `CRUMB_DISCORD` turns the background job off for this session.
fn disabled_by_environment(value: Option<&str>) -> bool {
    value.is_some_and(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "0" | "off" | "false" | "no"
        )
    })
}

/// Starts the background job once per shell, after the first prompt is up,
/// when a token is stored and autostart is on. Returns at once: the
/// settings and keyring are read on the job's own thread.
pub(crate) fn autostart_once() {
    AUTOSTART.call_once(|| {
        if disabled_by_environment(std::env::var("CRUMB_DISCORD").ok().as_deref()) {
            return;
        }
        let spawned = thread::Builder::new()
            .name("crumb-discord-start".to_owned())
            .spawn(|| {
                // The relay's user role (`discord.receive`) runs whether or
                // not this computer also runs a bot.
                crate::discord_relay::shell::start_user_role("shell", true);
                if !store::autostart() {
                    return;
                }
                match store::load_token() {
                    Ok(Some(token)) => start(token),
                    Ok(None) => {}
                    Err(error) => state().notify_failure(
                        "token",
                        format!("Discord: could not read the bot token ({error})"),
                    ),
                }
            });
        drop(spawned);
    });
}

/// Lends the composer's repaint handle while the job runs, so a notice
/// badge shows without a keypress. Dropped when no job runs, which keeps
/// the composer blocking on input instead of polling.
pub(crate) fn attach_repaint(repaint: Repaint) {
    let mut state = state();
    state.repaint = state.running().then_some(repaint);
}

/// Starts the job unless it already runs.
fn start(token: BotToken) {
    let (stop_sender, stop) = watch::channel(false);
    {
        let mut state = state();
        if state.running() {
            return;
        }
        state.stop = Some(stop_sender);
        state.started = Some(Instant::now());
        "starting".clone_into(&mut state.status);
        state.failures_shown.clear();
    }
    let spawned = thread::Builder::new()
        .name("crumb-discord".to_owned())
        .spawn(move || run_job(token, stop));
    if spawned.is_err() {
        let mut state = state();
        state.stop = None;
        state.notify_failure(
            "thread",
            "Discord: could not start the background job".to_owned(),
        );
    }
}

/// Claims the token's [`instance_lock`]. When another Crumb already runs
/// the bot, the job stays off with one quiet notice; `None` then.
fn claim(token: &BotToken) -> Option<instance_lock::InstanceLock> {
    let claim = instance_lock::acquire(token);
    let mut state = state();
    match claim {
        Ok(Claim::Held(instance)) => return Some(instance),
        Ok(Claim::Busy(holder)) => {
            "off (another Crumb runs the bot)".clone_into(&mut state.status);
            state.notify_failure("instance", format!("Discord: {}", holder.refusal()));
        }
        Err(error) => {
            state.status = format!("stopped: {error:#}");
            state.notify_failure("fatal", format!("Discord: stopped — {error:#}"));
        }
    }
    state.stop = None;
    state.repaint = None;
    None
}

fn run_job(token: BotToken, stop: watch::Receiver<bool>) {
    let Some(instance) = claim(&token) else {
        return;
    };
    let notify: crate::discord_inbound::Notify =
        std::sync::Arc::new(|text: &str| state().notify(super::one_line(text, 200)));
    let result = match std::env::current_dir() {
        Ok(workspace) => bot::run(
            token,
            instance,
            stop,
            &workspace,
            |update| state().apply(update),
            &notify,
        ),
        Err(error) => Err(error.to_string()),
    };
    let mut state = state();
    state.stop = None;
    state.repaint = None;
    match result {
        Ok(()) => "stopped".clone_into(&mut state.status),
        Err(reason) => {
            state.status = format!("stopped: {reason}");
            state.notify_failure("fatal", format!("Discord: stopped — {reason}"));
        }
    }
}

/// Stops the job; `true` when one was running.
fn stop() -> bool {
    let mut state = state();
    match state.stop.take() {
        Some(sender) => {
            let _ = sender.send(true);
            "stopping".clone_into(&mut state.status);
            true
        }
        None => false,
    }
}

/// Prefixes the prompt status with a badge while notices wait.
pub(crate) fn decorate_status(status: &str) -> Cow<'_, str> {
    let waiting = STATE.try_lock().map_or(0, |state| state.pending.len());
    if waiting == 0 {
        Cow::Borrowed(status)
    } else {
        Cow::Owned(format!("Discord ●{waiting}  {status}"))
    }
}

/// Prints and clears the waiting notices.
///
/// # Errors
///
/// Fails when writing fails.
pub(crate) fn write_pending_notices(renderer: Renderer, writer: &mut dyn Write) -> Result<()> {
    let pending = std::mem::take(&mut state().pending);
    for notice in pending {
        writeln!(writer, "{}", renderer.agent_notice(&notice))?;
    }
    Ok(())
}

/// The job's line for `/jobs`, when it runs.
pub(crate) fn jobs_line() -> Option<String> {
    let state = state();
    let started = state.started?;
    state.running().then(|| {
        format!(
            "discord  gateway  {} · started {} min ago · {} recent event(s)",
            state.status,
            started.elapsed().as_secs() / 60,
            state.recent.len()
        )
    })
}

fn shell_line() -> String {
    let state = state();
    if state.running() {
        format!(
            "background job {} · {} recent event(s)",
            state.status,
            state.recent.len()
        )
    } else if state.status.is_empty() {
        "no background job (`/discord on` starts it)".to_owned()
    } else {
        format!("no background job ({})", state.status)
    }
}

/// A recent event with its ids, for `/discord recent`.
fn recent_line(event: &RecentEvent) -> String {
    let kind = match event.attention {
        Attention::Mention => "mention",
        Attention::DirectMessage => "DM",
    };
    format!(
        "{}\n    {kind} · message {} · channel {} · {} · from {}",
        event.notice,
        event.message_id,
        event.channel_id,
        event
            .guild_id
            .as_deref()
            .map_or_else(|| "DM".to_owned(), |guild| format!("server {guild}")),
        event.author_id
    )
}

/// Runs `/discord`, `/discord status`, `/discord on`, `/discord off` or
/// `/discord recent`.
///
/// # Errors
///
/// Fails when writing or saving the setting fails.
pub(crate) fn handle_command(command: &str, writer: &mut dyn Write) -> Result<()> {
    match command.trim().strip_prefix("/discord").map(str::trim) {
        Some("" | "status") => {
            command::status(writer, Some(shell_line()))?;
            writeln!(writer, "{}", crate::discord_relay::shell::status_line())?;
            Ok(())
        }
        Some("on") => {
            store::set_autostart(true)?;
            match store::load_token()? {
                Some(token) => {
                    start(token);
                    writeln!(
                        writer,
                        "◆ Discord on: the bot connects in the background and starts with every shell"
                    )?;
                }
                None => writeln!(
                    writer,
                    "◆ Discord autostart on, but no bot token is stored: run `crumb discord setup`"
                )?,
            }
            Ok(())
        }
        Some("recent") => {
            let recent = state().recent.clone();
            if recent.is_empty() {
                writeln!(writer, "No Discord mentions or DMs yet in this shell.")?;
            }
            for event in &recent {
                writeln!(writer, "{}", recent_line(event))?;
            }
            Ok(())
        }
        Some("off") => {
            store::set_autostart(false)?;
            crate::discord_relay::shell::stop_user_role();
            let stopped = stop();
            writeln!(
                writer,
                "◆ Discord off{}",
                if stopped {
                    ": the bot is going offline"
                } else {
                    ""
                }
            )?;
            Ok(())
        }
        Some(rest) => {
            let words: Vec<&str> = rest.split_whitespace().collect();
            // Relay drafts (`r1`, `r2`, …) and `/discord bots` first; the
            // project's own drafts otherwise.
            if crate::discord_relay::shell::handle_command(&words, writer)? {
                return Ok(());
            }
            match command::drafts(&words) {
                Some(Ok(text)) => writeln!(writer, "{text}")?,
                Some(Err(error)) => writeln!(writer, "◆ {error:#}")?,
                None => writeln!(
                    writer,
                    "usage: /discord [status|on|off|recent|bots|drafts|draft ID|approve ID|reject ID|edit rN TEXT]"
                )?,
            }
            if words.first() == Some(&"drafts") {
                crate::discord_relay::shell::list_drafts(writer)?;
            }
            Ok(())
        }
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::{RECENT_EVENTS, State, disabled_by_environment};
    use crate::discord::MessageInfo;
    use crate::discord::gateway::{Event, GuildInfo, Status, Update};

    fn ready(state: &mut State) {
        state.apply(&Update::Event(Event::Ready {
            bot_id: "42".to_owned(),
            bot_name: "Crumb".to_owned(),
            guild_ids: vec!["g1".to_owned()],
        }));
        state.apply(&Update::Event(Event::GuildAvailable(GuildInfo {
            id: "g1".to_owned(),
            name: "Home".to_owned(),
            channels: vec![("c1".to_owned(), "general".to_owned())],
        })));
    }

    fn mention(id: &str) -> Update {
        Update::Event(Event::Message(MessageInfo {
            id: id.to_owned(),
            channel_id: "c1".to_owned(),
            guild_id: Some("g1".to_owned()),
            author_id: "u1".to_owned(),
            author_name: "alice".to_owned(),
            mention_ids: vec!["42".to_owned()],
            content: "<@42> can you look?".to_owned(),
            ..MessageInfo::default()
        }))
    }

    #[test]
    fn mentions_become_notices_and_recent_events() {
        let mut state = State::default();
        ready(&mut state);
        state.apply(&mention("m1"));
        assert_eq!(
            state.pending,
            vec![
                "Discord: @alice mentioned Crumb in #general — \"<@42> can you look?\"".to_owned()
            ]
        );
        for index in 0..30 {
            state.apply(&mention(&format!("m{index}")));
        }
        assert_eq!(state.recent.len(), RECENT_EVENTS);
        assert_eq!(
            state.recent.back().map(|event| event.message_id.as_str()),
            Some("m29")
        );
        assert!(state.pending.len() <= 20);
    }

    #[test]
    fn failures_notify_once_per_kind() {
        let mut state = State::default();
        let retry = Update::Status(Status::Retrying {
            delay: std::time::Duration::from_secs(2),
            reason: "could not reach Discord".to_owned(),
        });
        state.apply(&retry);
        state.apply(&retry);
        assert_eq!(state.pending.len(), 1);
        assert_eq!(state.status, "reconnecting in 2 s");
    }

    #[test]
    fn environment_switch() {
        assert!(disabled_by_environment(Some("0")));
        assert!(disabled_by_environment(Some("off")));
        assert!(!disabled_by_environment(Some("1")));
        assert!(!disabled_by_environment(None));
    }
}
