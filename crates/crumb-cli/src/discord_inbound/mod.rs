//! Inbound Discord turns, rules and digests (#572).
//!
//! A mention of the bot, a DM, `/ask` or `/summarize` from the owner or an
//! allowlisted member becomes a Crumb turn with read-only tools. The reply
//! is a draft the owner approves, edits or rejects with buttons in a DM (or
//! from the terminal with `/discord drafts|approve|reject`), unless the owner
//! switched auto-posting on for that channel.
//!
//! This module depends on the Gateway client and the Discord tools only
//! through the small traits in [`ports`], so it can be wired to them in a
//! few lines and tested without a network.
//!
//! Approving drafts from VS Code is not part of this milestone. The ACP
//! client can later list and act on the same [`drafts::DraftStore`] through
//! [`terminal::discord_subcommand`].

pub mod access;
pub mod app_commands;
mod buttons;
mod delivery;
pub mod drafts;
pub mod events;
pub mod fencing;
pub mod ports;
mod rules;
pub mod runner;
pub mod terminal;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::mpsc::{SyncSender, TrySendError, sync_channel};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use serde_json::json;

use access::{Caller, addresses_bot, classify, strip_bot_mention};
use app_commands::{SlashCommand, parse_command};
use drafts::{Draft, DraftStore, channel_post, content_hash};
use events::{
    Author, InboundEvent, InboundMessage, Interaction, InteractionHandle, InteractionKind,
};
use fencing::TurnTask;
use ports::{
    Clock, ContextReader, DraftChannel, InboundConfigSource, InboundSource, Next, PostAudit,
    PostRecord, RouteDecision, RouteKind, RouteOutcome, RouteRequest, SentMessage,
};
use runner::TurnRunner;

use crate::discord::config::DiscordConfig;
use crate::discord_rules::evaluate::{Dispatch, RuleEngine};

/// Turns waiting for the worker; further triggers get a "busy" answer.
const MAX_QUEUED_TURNS: usize = 8;
/// How often due digests are looked for.
const DIGEST_INTERVAL: Duration = Duration::from_mins(1);
/// One route reply per person per hour at most, so a stranger cannot make
/// the bot spam a channel.
const ROUTE_REPLY_COOLDOWN_SECONDS: u64 = 3600;

/// Interaction callback types used here.
pub(crate) mod callback {
    /// Reply now.
    pub const MESSAGE: u8 = 4;
    /// "Thinking…" now, the reply later.
    pub const DEFERRED_MESSAGE: u8 = 5;
    /// Acknowledge a button or modal; edit its message later.
    pub const DEFERRED_UPDATE: u8 = 6;
    /// Replace the button's message now.
    pub const UPDATE_MESSAGE: u8 = 7;
    /// Open a modal.
    pub const MODAL: u8 = 9;
    /// Message flag: only the invoker sees it.
    pub const EPHEMERAL: u64 = 1 << 6;
}

/// Who the bot is and who owns it.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct BotIdentity {
    pub bot_user_id: String,
    pub application_id: String,
    /// From `GET /applications/@me`; `owner_id` in the config overrides it.
    pub owner: String,
}

/// Shows a notice to the owner at the terminal (or in the `serve` log).
pub type Notify = Arc<dyn Fn(&str) + Send + Sync>;

/// What the service is built from.
pub struct InboundParts {
    pub channel: Arc<dyn DraftChannel>,
    pub reader: Arc<dyn ContextReader>,
    pub config: Arc<dyn InboundConfigSource>,
    pub audit: Arc<dyn PostAudit>,
    pub clock: Arc<dyn Clock>,
    pub store: DraftStore,
    /// Decides about people the owner's Crumb does not serve.
    pub router: Arc<dyn RouteDecision>,
    pub notify: Notify,
    /// The digest ledger, `.crumb/discord/digests.json`.
    pub ledger: PathBuf,
}

/// Why a turn runs and where its answer goes.
#[derive(Clone, Debug)]
pub enum Origin {
    /// A mention or DM; the answer replies to this message.
    Message { message_id: String },
    /// `/ask` or `/summarize`, already acknowledged with an ephemeral defer.
    Slash { interaction: InteractionHandle },
}

/// One accepted trigger, waiting for its turn.
#[derive(Clone, Debug)]
pub struct TurnJob {
    pub guild_id: Option<String>,
    pub channel_id: String,
    /// The allowed channel the trigger belongs to: `channel_id`, or the
    /// parent channel of a thread. Auto-posting follows its setting.
    pub home_channel: String,
    pub asker: Author,
    pub caller: Caller,
    pub task: TurnTask,
    pub origin: Origin,
}

/// Work for the turn worker.
#[derive(Clone, Debug)]
pub enum Work {
    /// A mention, DM or slash command.
    Turn(TurnJob),
    /// What a rule or a digest asks for.
    Rule(Dispatch),
}

/// Inbound turns and rules for one bot.
pub struct InboundService {
    channel: Arc<dyn DraftChannel>,
    reader: Arc<dyn ContextReader>,
    config: Arc<dyn InboundConfigSource>,
    audit: Arc<dyn PostAudit>,
    clock: Arc<dyn Clock>,
    store: DraftStore,
    router: Arc<dyn RouteDecision>,
    notify: Notify,
    ledger: PathBuf,
    identity: Mutex<BotIdentity>,
    rules: Mutex<RuleEngine>,
    /// When each person last got a route reply.
    route_replies: Mutex<HashMap<String, u64>>,
    /// The last config error shown, so it is shown once.
    config_error: Mutex<Option<String>>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl InboundService {
    #[must_use]
    pub fn new(parts: InboundParts, identity: BotIdentity) -> Self {
        let rules = RuleEngine::new(&crate::discord_rules::parse::RuleSet::default(), "");
        Self {
            channel: parts.channel,
            reader: parts.reader,
            config: parts.config,
            audit: parts.audit,
            clock: parts.clock,
            store: parts.store,
            router: parts.router,
            notify: parts.notify,
            ledger: parts.ledger,
            identity: Mutex::new(identity),
            rules: Mutex::new(rules),
            route_replies: Mutex::new(HashMap::new()),
            config_error: Mutex::new(None),
        }
    }

    fn identity(&self) -> BotIdentity {
        locked(&self.identity).clone()
    }

    /// The config, or `None` when there is none or it is invalid: then the
    /// bot does nothing. An invalid file is reported once.
    fn load_config(&self) -> Option<DiscordConfig> {
        match self.config.load() {
            Ok(config) => {
                *locked(&self.config_error) = None;
                config
            }
            Err(error) => {
                let message = format!("Discord: the bot is idle: {error:#}");
                let mut shown = locked(&self.config_error);
                if shown.as_deref() != Some(message.as_str()) {
                    (self.notify)(&message);
                    *shown = Some(message);
                }
                None
            }
        }
    }

    /// The effective owner: the config override, else the discovered owner.
    fn owner_id(&self, config: &DiscordConfig) -> String {
        config.owner(&self.identity().owner)
    }

    fn now(&self) -> u64 {
        self.clock.now_unix()
    }

    /// The allowed channel `channel_id` belongs to in `guild_id`: itself, or
    /// the parent of a thread. `None` when neither is allowed.
    fn home_channel(
        &self,
        config: &DiscordConfig,
        guild_id: &str,
        channel_id: &str,
    ) -> Option<String> {
        if config.channel_allowed(guild_id, channel_id) {
            return Some(channel_id.to_owned());
        }
        self.reader
            .parent_of(channel_id)
            .filter(|parent| config.channel_allowed(guild_id, parent))
    }

    /// Handles one event on the Gateway thread. Interactions are
    /// acknowledged here, within Discord's 3 seconds; returned work is the
    /// slow part, for the turn worker.
    pub fn handle_event(&self, event: InboundEvent) -> Vec<Work> {
        match event {
            InboundEvent::Ready {
                bot_user_id,
                application_id,
            } => {
                let mut identity = locked(&self.identity);
                identity.bot_user_id = bot_user_id;
                identity.application_id = application_id;
                Vec::new()
            }
            InboundEvent::Message(message) => self.on_message(message),
            InboundEvent::ThreadCreated(thread) => self.on_thread_created(&thread),
            InboundEvent::Interaction(interaction) => match &interaction.kind {
                InteractionKind::Command { name, options } => self
                    .on_command(&interaction, name, options)
                    .map(Work::Turn)
                    .into_iter()
                    .collect(),
                InteractionKind::Button { .. } | InteractionKind::ModalSubmit { .. } => {
                    if !self.router.component(&interaction) {
                        self.on_draft_interaction(&interaction);
                    }
                    Vec::new()
                }
                InteractionKind::Other => Vec::new(),
            },
        }
    }

    fn on_message(&self, message: InboundMessage) -> Vec<Work> {
        let bot = self.identity().bot_user_id;
        if message.webhook_id.is_some() || bot.is_empty() {
            return Vec::new();
        }
        let Some(config) = self.load_config() else {
            return Vec::new();
        };
        let owner = self.owner_id(&config);
        let guild = message.guild_id.as_deref();
        let caller = classify(&config, &owner, &bot, &message.author, guild);
        if matches!(caller, Caller::Unlisted | Caller::Automated) {
            return Vec::new();
        }
        let home = match guild {
            Some(guild) => match self.home_channel(&config, guild, &message.channel_id) {
                Some(home) => home,
                None => return Vec::new(),
            },
            None => message.channel_id.clone(),
        };
        if caller.is_allowed() && guild.is_some() {
            let evaluation = self.evaluate_message(&config, &home, &message, &bot);
            if evaluation.matched {
                return evaluation.dispatches.into_iter().map(Work::Rule).collect();
            }
        }
        if !addresses_bot(&message, &bot) {
            if message.content.contains("<@&") {
                (self.notify)(
                    "Discord: ignored a role mention; mention the bot user (APP) instead",
                );
            }
            return Vec::new();
        }
        if caller == Caller::Denied {
            self.route_message(&message, &home);
            return Vec::new();
        }
        let request = strip_bot_mention(&message.content, &bot);
        if request.is_empty() {
            return Vec::new();
        }
        (self.notify)(&format!(
            "Discord: answering a message in channel {}",
            message.channel_id
        ));
        vec![Work::Turn(TurnJob {
            guild_id: message.guild_id,
            channel_id: message.channel_id,
            home_channel: home,
            asker: message.author,
            caller,
            task: TurnTask::Answer { request },
            origin: Origin::Message {
                message_id: message.id,
            },
        })]
    }

    fn on_command(
        &self,
        interaction: &Interaction,
        name: &str,
        options: &[(String, String)],
    ) -> Option<TurnJob> {
        let config = self.load_config()?;
        let owner = self.owner_id(&config);
        let bot = self.identity().bot_user_id;
        let guild = interaction.guild_id.as_deref();
        let caller = classify(&config, &owner, &bot, &interaction.user, guild);
        let channel_id = interaction.channel_id.clone()?;
        match caller {
            Caller::Automated => return None,
            Caller::Unlisted => {
                self.reply_ephemeral(&interaction.handle, "Crumb is not enabled in this server.");
                return None;
            }
            Caller::Denied => {
                self.route_command(interaction, name, &channel_id);
                return None;
            }
            Caller::Owner | Caller::Member => {}
        }
        let home = match guild {
            Some(guild) => self.home_channel(&config, guild, &channel_id),
            None => Some(channel_id.clone()),
        };
        let Some(home) = home else {
            self.reply_ephemeral(&interaction.handle, "Crumb is not enabled in this channel.");
            return None;
        };
        let command = match parse_command(name, options) {
            Ok(Some(command)) => command,
            Ok(None) => return None,
            Err(message) => {
                self.reply_ephemeral(&interaction.handle, &message);
                return None;
            }
        };
        let defer = json!({
            "type": callback::DEFERRED_MESSAGE,
            "data": {"flags": callback::EPHEMERAL}
        });
        self.channel
            .respond_to_interaction(&interaction.handle, &defer)
            .ok()?;
        let task = match command {
            SlashCommand::Ask { question } => TurnTask::Answer { request: question },
            SlashCommand::Summarize { since_minutes } => TurnTask::Summarize { since_minutes },
        };
        Some(TurnJob {
            guild_id: interaction.guild_id.clone(),
            channel_id,
            home_channel: home,
            asker: interaction.user.clone(),
            caller,
            task,
            origin: Origin::Slash {
                interaction: interaction.handle.clone(),
            },
        })
    }

    /// Whether `user_id` may get a route reply now; records it when so.
    fn route_reply_due(&self, user_id: &str) -> bool {
        let now = self.now();
        let mut replies = locked(&self.route_replies);
        let due = replies
            .get(user_id)
            .is_none_or(|last| now.saturating_sub(*last) >= ROUTE_REPLY_COOLDOWN_SECONDS);
        if due {
            replies.insert(user_id.to_owned(), now);
        }
        due
    }

    /// A mention or DM from someone the owner does not serve: asks the route
    /// hook, and replies (at most once an hour per person) when it says so.
    fn route_message(&self, message: &InboundMessage, home: &str) {
        let request = RouteRequest {
            guild_id: message.guild_id.clone(),
            channel_id: message.channel_id.clone(),
            home_channel: home.to_owned(),
            author: message.author.clone(),
            kind: RouteKind::Message {
                message_id: message.id.clone(),
                content: message.content.clone(),
            },
        };
        let RouteOutcome::Reply(text) = self.router.route(&request) else {
            return;
        };
        if !self.route_reply_due(&message.author.id) {
            return;
        }
        let target = PostTarget {
            guild_id: message.guild_id.as_deref(),
            channel_id: &message.channel_id,
            reply_to: Some(&message.id),
        };
        let _ = post_reply(
            self.channel.as_ref(),
            self.audit.as_ref(),
            &target,
            &text,
            "route-reply",
            self.now(),
        );
    }

    /// `/ask` or `/summarize` from someone the owner does not serve.
    fn route_command(&self, interaction: &Interaction, name: &str, channel_id: &str) {
        let request = RouteRequest {
            guild_id: interaction.guild_id.clone(),
            channel_id: channel_id.to_owned(),
            home_channel: channel_id.to_owned(),
            author: interaction.user.clone(),
            kind: RouteKind::Command {
                name: name.to_owned(),
            },
        };
        match self.router.route(&request) {
            RouteOutcome::Reply(text) => self.reply_ephemeral(&interaction.handle, &text),
            RouteOutcome::Handled | RouteOutcome::Ignore => {}
        }
    }

    /// Answers an interaction at once with a message only the presser sees.
    fn reply_ephemeral(&self, interaction: &InteractionHandle, text: &str) {
        let response = json!({
            "type": callback::MESSAGE,
            "data": {
                "content": text,
                "flags": callback::EPHEMERAL,
                "allowed_mentions": {"parse": []}
            }
        });
        let _ = self.channel.respond_to_interaction(interaction, &response);
    }

    /// Tells a slash-command invoker the queue is full; mentions are dropped.
    fn report_busy(&self, job: &TurnJob) {
        if let Origin::Slash { interaction } = &job.origin {
            let _ = self.channel.edit_original_response(
                interaction,
                &json!({"content": "Crumb is busy with other questions. Try again in a minute."}),
            );
        }
    }

    /// Hands `work` to the worker, or reports that it is busy.
    fn enqueue(&self, jobs: &SyncSender<Work>, work: Work) {
        if let Err(TrySendError::Full(work) | TrySendError::Disconnected(work)) =
            jobs.try_send(work)
        {
            match work {
                Work::Turn(job) => self.report_busy(&job),
                Work::Rule(dispatch) => (self.notify)(&format!(
                    "Discord: rule \"{}\" was skipped because Crumb is busy",
                    dispatch.rule
                )),
            }
        }
    }

    /// Runs one piece of work on the worker thread.
    pub fn complete(&self, work: &Work, runner: &mut dyn TurnRunner) {
        match work {
            Work::Turn(job) => self.complete_turn(job, runner),
            Work::Rule(dispatch) => self.complete_rule(dispatch, runner),
        }
    }

    /// Pending drafts.
    #[must_use]
    #[cfg(test)]
    pub fn store(&self) -> &DraftStore {
        &self.store
    }
}

/// Where a reply goes.
pub struct PostTarget<'a> {
    pub guild_id: Option<&'a str>,
    pub channel_id: &'a str,
    /// The message to reply to, if any.
    pub reply_to: Option<&'a str>,
}

impl Draft {
    /// Where this draft is posted once approved.
    #[must_use]
    pub fn target(&self) -> PostTarget<'_> {
        PostTarget {
            guild_id: self.guild_id.as_deref(),
            channel_id: &self.channel_id,
            reply_to: self.reply_to.as_deref(),
        }
    }
}

/// Posts `text` to `target` and writes the audit record (ids and a hash).
/// The text is cleaned and capped; mentions never ping.
///
/// # Errors
///
/// Returns an error when Discord refuses the post.
pub fn post_reply(
    channel: &dyn DraftChannel,
    audit: &dyn PostAudit,
    target: &PostTarget<'_>,
    text: &str,
    rule: &'static str,
    now: u64,
) -> Result<SentMessage> {
    let body = channel_post(text, target.reply_to);
    let sent = channel.post_message(target.channel_id, &body)?;
    audit.record_post(&PostRecord {
        guild_id: target.guild_id.map(str::to_owned),
        channel_id: target.channel_id.to_owned(),
        message_id: Some(sent.message_id.clone()),
        rule,
        content_sha256: content_hash(body["content"].as_str().unwrap_or_default()),
        at_unix: now,
    });
    Ok(sent)
}

/// Runs the service until `source` ends: events are handled on the calling
/// thread and turns on one worker thread, so a slow turn never delays an
/// acknowledgement. About once a minute, due digests are queued too. The
/// interactive shell runs this inside its background job; `crumb discord
/// serve` runs it in the foreground.
///
/// # Errors
///
/// Returns an error when the turn worker cannot start.
pub fn serve(
    service: &Arc<InboundService>,
    source: &mut dyn InboundSource,
    runner: impl TurnRunner + Send + 'static,
) -> Result<()> {
    let (jobs, queue) = sync_channel::<Work>(MAX_QUEUED_TURNS);
    let worker_service = Arc::clone(service);
    let worker = thread::Builder::new()
        .name("crumb-discord-turns".to_owned())
        .spawn(move || {
            let mut runner = runner;
            for work in queue {
                worker_service.complete(&work, &mut runner);
            }
        })
        .context("failed to start the Discord turn worker")?;
    let mut next_digests = Instant::now() + DIGEST_INTERVAL;
    loop {
        match source.next_event(DIGEST_INTERVAL) {
            Next::Event(event) => {
                for work in service.handle_event(*event) {
                    service.enqueue(&jobs, work);
                }
            }
            Next::Idle => {}
            Next::Closed => break,
        }
        if Instant::now() >= next_digests {
            next_digests = Instant::now() + DIGEST_INTERVAL;
            for dispatch in service.due_digests() {
                service.enqueue(&jobs, Work::Rule(dispatch));
            }
        }
    }
    drop(jobs);
    let _ = worker.join();
    Ok(())
}

#[cfg(test)]
mod tests;
