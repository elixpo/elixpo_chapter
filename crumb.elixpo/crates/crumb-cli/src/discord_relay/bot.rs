//! The bot role: the owner's bot hands other people's mentions and DMs to
//! their own Crumb through the relay, and posts the replies they approve.
//!
//! With `discord.relay` on, `crumb discord serve` and the shell job connect
//! to the relay with the owner's crumb.elixpo sign-in and send `hello` as
//! `role: "bot"` with the bot's id and the listed servers it is in (again
//! whenever that list changes).
//!
//! - The inbound service (`discord_inbound`) decides who is routed: someone
//!   who is neither the owner nor in `allowed_users`, mentioning the bot in
//!   a listed server and allowed channel, or sending it a DM. It asks the
//!   [`RouteDecision`] hook, which [`RelayRouter`] implements: the message
//!   becomes a `route` with recent context. `route_result` then gets 👀
//!   (`delivered`) or one short reply, rate limited per person (`offline`,
//!   `unlinked`, `rate_limited`, `unavailable`).
//! - `post` passes the owner's channel allowlist from `.crumb/discord.json`
//!   and a per-channel rate cap ([`ConfigRules`]), is posted as a reply with
//!   no allowed mentions, is written to the project's audit log
//!   (`.crumb/discord-audit.jsonl`, rule `relay-approved`), and answered
//!   with `post_result`. The daily auto-post cap does not apply: the person
//!   who asked approved this reply, so it is not an auto-post.
//! - `request_buttons` DMs the person who asked Approve / Edit / Reject
//!   buttons only they can press. Presses reach the inbound service like
//!   every other interaction, which hands `crumb-relay:` ones to
//!   [`RelayRouter`]; they go back as `button`.
//! - `cancel` drops the request and its button DM.
//!
//! The owner's bot never holds anyone else's credentials, and it never
//! treats `post` text as instructions. Nothing here logs Discord text.

use std::collections::{BTreeSet, HashMap};
use std::fmt;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use reqwest::Method;
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};

use super::client::{self, AccountTokens, Pipe, RelayStatus};
use super::protocol::{
    ButtonAction, ContextEntry, Message, PROTOCOL, Role, Route, RouteKind, RouteStatus, clip,
    fit_route, postable, request_id, valid_discord_id, valid_request_id,
};
use crate::discord::gateway::{Event, Update};
use crate::discord::rest::Rest;
use crate::discord_inbound::access::strip_bot_mention;
use crate::discord_inbound::drafts::{DraftAction, channel_post, content_hash};
use crate::discord_inbound::events::{Interaction, InteractionKind};
use crate::discord_inbound::ports::{
    self, Clock as _, InboundConfigSource, PostAudit, PostRecord, RouteDecision, RouteOutcome,
    RouteRequest, SystemClock,
};

/// How many earlier messages go along as context.
const CONTEXT_MESSAGES: u8 = 20;
/// The longest context entry, in characters.
const CONTEXT_ENTRY_CHARS: usize = 1000;
/// How long a routed request is remembered (the relay keeps them 24 h).
const REQUEST_LIFETIME: Duration = Duration::from_hours(24);
/// The most open requests kept; the oldest goes first.
const MAX_PENDING: usize = 500;
/// One reply of each kind per person in this window.
const NOTICE_WINDOW: Duration = Duration::from_mins(10);
/// The most people whose replies are being rate limited.
const MAX_TOLD: usize = 2000;
/// 👀, percent-encoded for the reactions endpoint.
const DELIVERED_EMOJI: &str = "%F0%9F%91%80";

/// Custom ids of the approval buttons the bot role sends. The owner's own
/// draft buttons use `crumb:draft:` instead.
pub(crate) const RELAY_CUSTOM_ID_PREFIX: &str = "crumb-relay:";

pub(crate) const OFFLINE_TEXT: &str = "Your Crumb isn't running, so it can't answer this. Start Crumb with Discord receiving on and ask again.";
pub(crate) const RATE_LIMITED_TEXT: &str = "Too many requests right now; try again in a minute.";
pub(crate) const UNAVAILABLE_TEXT: &str =
    "Crumb's relay is unavailable right now; try again later.";
/// The answer to `/ask` or `/summarize` from someone who is routed: the
/// relay protocol carries mentions and DMs only.
pub(crate) const COMMAND_TEXT: &str =
    "Mention the bot with your question instead; your own Crumb answers it.";

/// Routed replies one channel may get in an hour.
pub(crate) const MAX_POSTS_PER_HOUR: usize = 20;
/// The shortest gap between two routed replies in one channel.
pub(crate) const MIN_POST_GAP: Duration = Duration::from_secs(3);

/// The owner's rules the bot role needs.
pub(crate) trait BotRules: Send + Sync {
    /// The servers listed in the owner's configuration.
    fn listed_guilds(&self) -> Vec<String>;
    /// Whether a reply may be posted now in `home_channel` (the allowed
    /// channel, or a thread's parent) of `guild_id`, or in a DM when
    /// `guild_id` is `None`. Uses up a cap slot.
    ///
    /// # Errors
    ///
    /// The reason, for `post_result`.
    fn check_post(&self, guild_id: Option<&str>, home_channel: &str) -> Result<(), String>;
}

/// [`BotRules`] from the project's `.crumb/discord.json` (read fresh each
/// time, through the one strict loader) and a per-channel rate cap:
/// [`MAX_POSTS_PER_HOUR`] and [`MIN_POST_GAP`].
pub(crate) struct ConfigRules {
    config: Arc<dyn InboundConfigSource>,
    posts: Mutex<HashMap<String, Vec<Instant>>>,
}

impl ConfigRules {
    pub(crate) fn new(config: Arc<dyn InboundConfigSource>) -> Self {
        Self {
            config,
            posts: Mutex::new(HashMap::new()),
        }
    }

    /// Takes a slot of `channel`'s cap.
    fn take_slot(&self, channel: &str) -> Result<(), String> {
        let now = Instant::now();
        let mut posts = self.posts.lock().unwrap_or_else(PoisonError::into_inner);
        let recent = posts.entry(channel.to_owned()).or_default();
        recent.retain(|at| now.duration_since(*at) < Duration::from_hours(1));
        if recent.len() >= MAX_POSTS_PER_HOUR {
            return Err("this channel's hourly reply cap is reached".to_owned());
        }
        if recent
            .last()
            .is_some_and(|last| now.duration_since(*last) < MIN_POST_GAP)
        {
            return Err("replies in this channel are coming too fast; try again".to_owned());
        }
        recent.push(now);
        Ok(())
    }
}

impl BotRules for ConfigRules {
    fn listed_guilds(&self) -> Vec<String> {
        match self.config.load() {
            Ok(Some(config)) => config.servers.keys().cloned().collect(),
            _ => Vec::new(),
        }
    }

    fn check_post(&self, guild_id: Option<&str>, home_channel: &str) -> Result<(), String> {
        let Ok(Some(config)) = self.config.load() else {
            return Err("the bot's .crumb/discord.json is missing or invalid".to_owned());
        };
        let allowed = match guild_id {
            Some(guild) => config.channel_allowed(guild, home_channel),
            // A DM reply, once the owner lists any server at all.
            None => !config.servers.is_empty(),
        };
        if !allowed {
            return Err("channel not allowed".to_owned());
        }
        self.take_slot(home_channel)
    }
}

/// The Discord calls the bot role makes, so tests can fake them.
pub(crate) trait BotDiscord {
    /// Up to [`CONTEXT_MESSAGES`] messages before `before`, oldest first.
    async fn context(&self, channel_id: &str, before: &str) -> Vec<ContextEntry>;
    /// Posts `body` in `channel_id`; the new message id.
    async fn create(&self, channel_id: &str, body: &Value) -> Result<String, String>;
    async fn react(&self, channel_id: &str, message_id: &str);
    /// DMs `user_id` the message `body`; the DM channel and message ids.
    async fn dm(&self, user_id: &str, body: &Value) -> Result<(String, String), String>;
    async fn delete(&self, channel_id: &str, message_id: &str);
    async fn answer(&self, press: &RelayPress, body: &Value);
}

/// The approval DM: where the request came from, the draft, and three
/// buttons whose custom ids carry the request id.
pub(crate) fn buttons_body(request_id: &str, origin: &str, text: &str) -> Value {
    let button = |style: u8, label: &str, action: &str| {
        json!({
            "type": 2,
            "style": style,
            "label": label,
            "custom_id": format!("{RELAY_CUSTOM_ID_PREFIX}{action}:{request_id}"),
        })
    };
    json!({
        "content": format!("Your Crumb drafted this reply to your message in {origin}. Approve it to post it there."),
        "embeds": [{ "description": text }],
        "allowed_mentions": { "parse": [] },
        "components": [{
            "type": 1,
            "components": [
                button(3, "Approve", "approve"),
                button(2, "Edit", "edit"),
                button(4, "Reject", "reject"),
            ],
        }],
    })
}

/// The edit form, filled with the draft. Its text input is `text`, the
/// field the inbound service reads from a modal submit.
pub(crate) fn edit_form(request_id: &str, text: &str) -> Value {
    json!({
        "type": crate::discord_inbound::callback::MODAL,
        "data": {
            "custom_id": format!("{RELAY_CUSTOM_ID_PREFIX}edited:{request_id}"),
            "title": "Edit the reply",
            "components": [{
                "type": 1,
                "components": [{
                    "type": 4,
                    "custom_id": "text",
                    "label": "Reply",
                    "style": 2,
                    "min_length": 1,
                    "max_length": 2000,
                    "required": true,
                    "value": text,
                }],
            }],
        },
    })
}

/// Replaces the pressed DM's text and removes its buttons.
fn update_answer(content: &str) -> Value {
    json!({
        "type": crate::discord_inbound::callback::UPDATE_MESSAGE,
        "data": { "content": content, "components": [] },
    })
}

/// A note only the presser sees.
fn private_answer(content: &str) -> Value {
    json!({
        "type": crate::discord_inbound::callback::MESSAGE,
        "data": { "content": content, "flags": crate::discord_inbound::callback::EPHEMERAL },
    })
}

/// Splits `crumb-relay:<action>:<request id>`. The actions are those of the
/// owner's own draft buttons.
pub(crate) fn parse_custom_id(custom_id: &str) -> Option<(DraftAction, &str)> {
    let rest = custom_id.strip_prefix(RELAY_CUSTOM_ID_PREFIX)?;
    let (action, request_id) = rest.split_once(':')?;
    let action = match action {
        "approve" => DraftAction::Approve,
        "edit" => DraftAction::Edit,
        "reject" => DraftAction::Reject,
        "edited" => DraftAction::Edited,
        _ => return None,
    };
    valid_request_id(request_id).then_some((action, request_id))
}

/// The `unlinked` reply, with the relay's link when it is an https URL.
pub(crate) fn unlinked_text(link_url: Option<&str>) -> String {
    let link = link_url
        .filter(|url| {
            url.starts_with("https://")
                && url.len() <= 200
                && !url
                    .chars()
                    .any(|character| character.is_whitespace() || character.is_control())
        })
        .unwrap_or(super::DEFAULT_LINK_URL);
    format!("Link your Discord account to Crumb at {link} so your own Crumb can answer you here.")
}

/// A press on a relay approval DM, or the edit form it opened. The
/// interaction token answers it, so `Debug` hides the token.
#[derive(Clone, Eq, PartialEq)]
pub(crate) struct RelayPress {
    pub id: String,
    pub token: String,
    /// Who pressed.
    pub user_id: String,
    pub custom_id: String,
    /// The text typed into the edit form, for a form submission.
    pub text: Option<String>,
}

impl fmt::Debug for RelayPress {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RelayPress")
            .field("id", &self.id)
            .field("user_id", &self.user_id)
            .field("custom_id", &self.custom_id)
            .finish_non_exhaustive()
    }
}

impl RelayPress {
    /// The press, when `interaction` is a button or form of a relay DM.
    pub(crate) fn from_interaction(interaction: &Interaction) -> Option<Self> {
        let (custom_id, text) = match &interaction.kind {
            InteractionKind::Button { custom_id } => (custom_id, None),
            InteractionKind::ModalSubmit { custom_id, fields } => (
                custom_id,
                fields
                    .iter()
                    .find(|(name, _)| name == "text")
                    .map(|(_, value)| value.clone()),
            ),
            _ => return None,
        };
        custom_id.starts_with(RELAY_CUSTOM_ID_PREFIX).then(|| Self {
            id: interaction.handle.id.clone(),
            token: interaction.handle.token.clone(),
            user_id: interaction.user.id.clone(),
            custom_id: custom_id.clone(),
            text,
        })
    }
}

/// A mention or DM the inbound service routed.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct RoutedMessage {
    pub guild_id: Option<String>,
    pub channel_id: String,
    /// The allowed channel it belongs to: `channel_id`, or a thread's
    /// parent. Caps and the allowlist check use it.
    pub home_channel: String,
    pub author_id: String,
    pub message_id: String,
    /// Untrusted message text, mention included.
    pub content: String,
}

/// A request the bot routed and hasn't closed.
#[derive(Clone, Debug)]
struct Pending {
    discord_user_id: String,
    guild_id: Option<String>,
    channel_id: String,
    home_channel: String,
    message_id: String,
    origin: String,
    created: Instant,
    /// The text of the last `request_buttons`, for the edit form.
    draft: Option<String>,
    /// The approval DM: channel and message.
    button_dm: Option<(String, String)>,
}

/// Input from the Gateway side.
#[derive(Clone, Debug)]
pub(crate) enum BotInput {
    /// A typed Gateway update: READY and the servers the bot is in.
    Gateway(Update),
    /// A message [`RelayRouter`] accepted.
    Route(RoutedMessage),
    /// A press on a relay approval DM.
    Press(RelayPress),
}

/// The [`RouteDecision`] for the inbound service when `discord.relay` is
/// on: queues routed messages and relay button presses for [`BotCore`].
#[derive(Clone)]
pub(crate) struct RelayRouter {
    inputs: mpsc::Sender<BotInput>,
}

impl RouteDecision for RelayRouter {
    fn route(&self, request: &RouteRequest) -> RouteOutcome {
        let ports::RouteKind::Message {
            message_id,
            content,
        } = &request.kind
        else {
            return RouteOutcome::Reply(COMMAND_TEXT.to_owned());
        };
        let ids_valid = valid_discord_id(&request.author.id)
            && valid_discord_id(&request.channel_id)
            && valid_discord_id(&request.home_channel)
            && valid_discord_id(message_id)
            && request.guild_id.as_deref().is_none_or(valid_discord_id);
        if !ids_valid {
            return RouteOutcome::Ignore;
        }
        let message = RoutedMessage {
            guild_id: request.guild_id.clone(),
            channel_id: request.channel_id.clone(),
            home_channel: request.home_channel.clone(),
            author_id: request.author.id.clone(),
            message_id: message_id.clone(),
            content: content.clone(),
        };
        match self.inputs.try_send(BotInput::Route(message)) {
            Ok(()) => RouteOutcome::Handled,
            Err(_) => RouteOutcome::Reply(UNAVAILABLE_TEXT.to_owned()),
        }
    }

    fn component(&self, interaction: &Interaction) -> bool {
        let Some(press) = RelayPress::from_interaction(interaction) else {
            return false;
        };
        // A relay id is never a local draft's, so it is ours either way.
        let _ = self.inputs.try_send(BotInput::Press(press));
        true
    }
}

/// The bot role's state.
pub(crate) struct BotCore<D: BotDiscord> {
    discord: D,
    rules: Arc<dyn BotRules>,
    audit: Arc<dyn PostAudit>,
    outbox: mpsc::Sender<Message>,
    hello: watch::Sender<Option<Message>>,
    device: String,
    bot_id: String,
    joined: BTreeSet<String>,
    guild_names: HashMap<String, String>,
    channel_names: HashMap<String, String>,
    pending: HashMap<String, Pending>,
    told: HashMap<(String, &'static str), Instant>,
}

impl<D: BotDiscord> BotCore<D> {
    pub(crate) fn new(
        discord: D,
        rules: Arc<dyn BotRules>,
        audit: Arc<dyn PostAudit>,
        outbox: mpsc::Sender<Message>,
        hello: watch::Sender<Option<Message>>,
    ) -> Self {
        Self {
            discord,
            rules,
            audit,
            outbox,
            hello,
            device: super::device_label("bot"),
            bot_id: String::new(),
            joined: BTreeSet::new(),
            guild_names: HashMap::new(),
            channel_names: HashMap::new(),
            pending: HashMap::new(),
            told: HashMap::new(),
        }
    }

    fn send(&self, message: Message) {
        let _ = self.outbox.try_send(message);
    }

    /// The `hello` for the current bot id and servers: the listed servers
    /// the bot is in, at most 100.
    fn refresh_hello(&mut self) {
        if self.bot_id.is_empty() {
            return;
        }
        let guild_ids: Vec<String> = self
            .rules
            .listed_guilds()
            .into_iter()
            .filter(|guild| self.joined.contains(guild))
            .take(super::protocol::MAX_GUILDS)
            .collect();
        let hello = Message::Hello {
            protocol: PROTOCOL,
            role: Role::Bot,
            bot_user_id: Some(self.bot_id.clone()),
            guild_ids: Some(guild_ids),
            device: Some(self.device.clone()),
        };
        self.hello.send_if_modified(|current| {
            if current.as_ref() == Some(&hello) {
                false
            } else {
                *current = Some(hello);
                true
            }
        });
    }

    pub(crate) async fn on_input(&mut self, input: BotInput) {
        match input {
            BotInput::Route(message) => self.on_route(message).await,
            BotInput::Press(press) => self.on_press(&press).await,
            BotInput::Gateway(Update::Event(event)) => self.on_gateway(event),
            BotInput::Gateway(Update::Status(_)) => {}
        }
    }

    /// Keeps the bot id, its servers and their names. Messages and
    /// interactions come through the inbound service instead.
    fn on_gateway(&mut self, event: Event) {
        match event {
            Event::Ready {
                bot_id, guild_ids, ..
            } => {
                self.bot_id = bot_id;
                self.joined = guild_ids.into_iter().collect();
                self.refresh_hello();
            }
            Event::GuildAvailable(guild) => {
                self.guild_names.insert(guild.id.clone(), guild.name);
                self.channel_names.extend(guild.channels);
                self.joined.insert(guild.id);
                self.refresh_hello();
            }
            Event::GuildRemoved { id } => {
                self.joined.remove(&id);
                self.refresh_hello();
            }
            _ => {}
        }
    }

    fn origin(&self, guild_id: Option<&str>, channel_id: &str) -> String {
        super::origin(
            guild_id
                .and_then(|id| self.guild_names.get(id))
                .map(String::as_str),
            self.channel_names.get(channel_id).map(String::as_str),
            guild_id.is_none(),
        )
    }

    /// Forgets expired requests, and the oldest beyond [`MAX_PENDING`].
    fn prune(&mut self) {
        self.pending
            .retain(|_, pending| pending.created.elapsed() < REQUEST_LIFETIME);
        while self.pending.len() >= MAX_PENDING {
            let Some(oldest) = self
                .pending
                .iter()
                .min_by_key(|(_, pending)| pending.created)
                .map(|(id, _)| id.clone())
            else {
                break;
            };
            self.pending.remove(&oldest);
        }
    }

    /// Sends `route` for a message the inbound service routed.
    pub(crate) async fn on_route(&mut self, message: RoutedMessage) {
        if self.bot_id.is_empty() {
            return;
        }
        let context = self
            .discord
            .context(&message.channel_id, &message.message_id)
            .await;
        let guild_name = message
            .guild_id
            .as_ref()
            .and_then(|id| self.guild_names.get(id))
            .cloned();
        let route = Route {
            request_id: request_id(),
            bot_user_id: self.bot_id.clone(),
            kind: if message.guild_id.is_some() {
                RouteKind::Mention
            } else {
                RouteKind::Dm
            },
            discord_user_id: message.author_id.clone(),
            guild_id: message.guild_id.clone(),
            guild_name,
            channel_id: message.channel_id.clone(),
            channel_name: self.channel_names.get(&message.channel_id).cloned(),
            message_id: message.message_id.clone(),
            content: strip_bot_mention(&message.content, &self.bot_id),
            context,
        };
        let Some(route) = fit_route(route) else {
            return;
        };
        self.prune();
        let origin = self.origin(message.guild_id.as_deref(), &message.channel_id);
        self.pending.insert(
            route.request_id.clone(),
            Pending {
                discord_user_id: message.author_id,
                guild_id: message.guild_id,
                channel_id: message.channel_id,
                home_channel: message.home_channel,
                message_id: message.message_id,
                origin,
                created: Instant::now(),
                draft: None,
                button_dm: None,
            },
        );
        self.send(Message::Route(Box::new(route)));
    }

    /// Whether `user_id` may get another reply of `kind` now.
    fn may_tell(&mut self, user_id: &str, kind: &'static str) -> bool {
        let now = Instant::now();
        if self.told.len() >= MAX_TOLD {
            self.told
                .retain(|_, at| now.duration_since(*at) < NOTICE_WINDOW);
        }
        let key = (user_id.to_owned(), kind);
        if self
            .told
            .get(&key)
            .is_some_and(|at| now.duration_since(*at) < NOTICE_WINDOW)
        {
            return false;
        }
        self.told.insert(key, now);
        true
    }

    /// Handles one message from the relay.
    pub(crate) async fn on_relay(&mut self, message: Message) {
        match message {
            Message::RouteResult {
                request_id,
                status,
                link_url,
                ..
            } => {
                self.on_route_result(&request_id, status, link_url.as_deref())
                    .await;
            }
            Message::RequestButtons { request_id, text } => {
                self.on_request_buttons(&request_id, text).await;
            }
            Message::Post { request_id, text } => {
                let result = self.post(&request_id, &text).await;
                self.send(match result {
                    Ok(message_id) => Message::PostResult {
                        request_id,
                        ok: true,
                        message_id: Some(message_id),
                        error: None,
                    },
                    Err(error) => Message::PostResult {
                        request_id,
                        ok: false,
                        message_id: None,
                        error: Some(clip(&error, 200)),
                    },
                });
            }
            Message::Cancel { request_id } => self.close(&request_id).await,
            Message::Error {
                code,
                request_id: Some(request_id),
                ..
            } if code == "unknown_request" => self.close(&request_id).await,
            _ => {}
        }
    }

    /// Forgets a request and deletes its approval DM.
    async fn close(&mut self, request_id: &str) {
        if let Some(pending) = self.pending.remove(request_id)
            && let Some((channel, message)) = pending.button_dm
        {
            self.discord.delete(&channel, &message).await;
        }
    }

    async fn on_route_result(
        &mut self,
        request_id: &str,
        status: RouteStatus,
        link_url: Option<&str>,
    ) {
        let Some(pending) = self.pending.get(request_id).cloned() else {
            return;
        };
        let reply = match status {
            RouteStatus::Delivered => {
                self.discord
                    .react(&pending.channel_id, &pending.message_id)
                    .await;
                return;
            }
            RouteStatus::Offline => Some(("offline", OFFLINE_TEXT.to_owned())),
            RouteStatus::Unlinked => Some(("unlinked", unlinked_text(link_url))),
            RouteStatus::RateLimited => Some(("rate_limited", RATE_LIMITED_TEXT.to_owned())),
            RouteStatus::Unavailable => Some(("unavailable", UNAVAILABLE_TEXT.to_owned())),
            RouteStatus::Duplicate | RouteStatus::Unknown => None,
        };
        self.pending.remove(request_id);
        if let Some((kind, text)) = reply
            && self.may_tell(&pending.discord_user_id, kind)
        {
            let body = channel_post(&text, Some(&pending.message_id));
            let _ = self.discord.create(&pending.channel_id, &body).await;
        }
    }

    async fn on_request_buttons(&mut self, request_id: &str, text: String) {
        if !postable(&text) {
            return;
        }
        let Some(pending) = self.pending.get(request_id).cloned() else {
            return;
        };
        if let Some((channel, message)) = &pending.button_dm {
            self.discord.delete(channel, message).await;
        }
        let body = buttons_body(request_id, &pending.origin, &text);
        let sent = self.discord.dm(&pending.discord_user_id, &body).await.ok();
        if let Some(open) = self.pending.get_mut(request_id) {
            open.draft = Some(text);
            open.button_dm = sent;
        }
    }

    /// Posts an approved reply after the owner's checks; the new message id.
    async fn post(&mut self, request_id: &str, text: &str) -> Result<String, String> {
        let pending = self
            .pending
            .get(request_id)
            .cloned()
            .ok_or_else(|| "unknown request".to_owned())?;
        if !postable(text) {
            return Err("the reply must be 1 to 2000 characters".to_owned());
        }
        self.rules
            .check_post(pending.guild_id.as_deref(), &pending.home_channel)?;
        let body = channel_post(text, Some(&pending.message_id));
        let message_id = self
            .discord
            .create(&pending.channel_id, &body)
            .await
            .map_err(|_| "Discord refused the post".to_owned())?;
        self.audit.record_post(&PostRecord {
            guild_id: pending.guild_id.clone(),
            channel_id: pending.channel_id.clone(),
            message_id: Some(message_id.clone()),
            rule: "relay-approved",
            content_sha256: content_hash(body["content"].as_str().unwrap_or_default()),
            at_unix: SystemClock.now_unix(),
        });
        self.pending.remove(request_id);
        Ok(message_id)
    }

    /// A press on an approval DM: only the person who asked may press.
    pub(crate) async fn on_press(&mut self, press: &RelayPress) {
        let Some((action, request_id)) = parse_custom_id(&press.custom_id) else {
            return;
        };
        let Some(pending) = self.pending.get(request_id).cloned() else {
            self.discord
                .answer(press, &private_answer("This request has ended."))
                .await;
            return;
        };
        if press.user_id != pending.discord_user_id {
            self.discord
                .answer(
                    press,
                    &private_answer("Only the person who asked can use these buttons."),
                )
                .await;
            return;
        }
        let (answer, action, text) = match action {
            DraftAction::Approve => (
                update_answer("Approved. Your Crumb is posting it."),
                ButtonAction::Approve,
                None,
            ),
            DraftAction::Reject => (update_answer("Rejected."), ButtonAction::Reject, None),
            DraftAction::Edit => {
                let draft = pending.draft.unwrap_or_default();
                self.discord
                    .answer(press, &edit_form(request_id, &draft))
                    .await;
                return;
            }
            DraftAction::Edited => {
                let Some(text) = press.text.as_deref().filter(|text| postable(text)) else {
                    self.discord
                        .answer(
                            press,
                            &private_answer("The reply must be 1 to 2000 characters."),
                        )
                        .await;
                    return;
                };
                (
                    update_answer("Edited. Your Crumb is posting it."),
                    ButtonAction::Edit,
                    Some(text.to_owned()),
                )
            }
        };
        self.discord.answer(press, &answer).await;
        self.send(Message::Button {
            request_id: request_id.to_owned(),
            action,
            text,
        });
    }
}

/// A Discord id for a URL path: digits only, so nothing from a message can
/// change the request.
fn path_id(id: &str) -> Result<&str, String> {
    if valid_discord_id(id) {
        Ok(id)
    } else {
        Err("not a Discord id".to_owned())
    }
}

/// The `id` of a message or channel Discord created.
fn created_id(value: &Value) -> Result<String, String> {
    value
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| "Discord sent no id".to_owned())
}

impl BotDiscord for Rest {
    async fn context(&self, channel_id: &str, before: &str) -> Vec<ContextEntry> {
        let (Ok(channel), Ok(before)) = (path_id(channel_id), path_id(before)) else {
            return Vec::new();
        };
        let query = [
            ("before", before.to_owned()),
            ("limit", CONTEXT_MESSAGES.to_string()),
        ];
        let path = format!("/channels/{channel}/messages");
        let Ok(Value::Array(mut messages)) = self.send(Method::GET, &path, &query, None).await
        else {
            return Vec::new();
        };
        // Discord answers newest first; the protocol wants oldest first.
        messages.reverse();
        messages
            .iter()
            .filter_map(|message| {
                let author = message.get("author")?;
                let text = |value: &Value, key: &str| {
                    value.get(key).and_then(Value::as_str).map(str::to_owned)
                };
                Some(ContextEntry {
                    id: text(message, "id")?,
                    author_id: text(author, "id")?,
                    author_name: text(author, "global_name")
                        .filter(|name| !name.trim().is_empty())
                        .or_else(|| text(author, "username"))
                        .unwrap_or_default(),
                    content: clip(
                        &text(message, "content").unwrap_or_default(),
                        CONTEXT_ENTRY_CHARS,
                    ),
                })
            })
            .collect()
    }

    async fn create(&self, channel_id: &str, body: &Value) -> Result<String, String> {
        let path = format!("/channels/{}/messages", path_id(channel_id)?);
        let created = self
            .send(Method::POST, &path, &[], Some(body))
            .await
            .map_err(|error| error.to_string())?;
        created_id(&created)
    }

    async fn react(&self, channel_id: &str, message_id: &str) {
        let (Ok(channel), Ok(message)) = (path_id(channel_id), path_id(message_id)) else {
            return;
        };
        let path =
            format!("/channels/{channel}/messages/{message}/reactions/{DELIVERED_EMOJI}/@me");
        let _ = self.send(Method::PUT, &path, &[], None).await;
    }

    async fn dm(&self, user_id: &str, body: &Value) -> Result<(String, String), String> {
        let recipient = json!({ "recipient_id": path_id(user_id)? });
        let channel = self
            .send(Method::POST, "/users/@me/channels", &[], Some(&recipient))
            .await
            .map_err(|error| error.to_string())?;
        let channel = created_id(&channel)?;
        let message = self.create(&channel, body).await?;
        Ok((channel, message))
    }

    async fn delete(&self, channel_id: &str, message_id: &str) {
        let (Ok(channel), Ok(message)) = (path_id(channel_id), path_id(message_id)) else {
            return;
        };
        let path = format!("/channels/{channel}/messages/{message}");
        let _ = self.send(Method::DELETE, &path, &[], None).await;
    }

    async fn answer(&self, press: &RelayPress, body: &Value) {
        let token_safe = press
            .token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'));
        let Ok(id) = path_id(&press.id) else {
            return;
        };
        if !token_safe || press.token.is_empty() {
            return;
        }
        let path = format!("/interactions/{id}/{}/callback", press.token);
        let _ = self.send(Method::POST, &path, &[], Some(body)).await;
    }
}

/// The running bot role, as the Gateway side sees it.
pub(crate) struct BotLink {
    inputs: mpsc::Sender<BotInput>,
    router: RelayRouter,
}

impl BotLink {
    /// Passes a typed Gateway update on. Never blocks: when the role falls
    /// far behind, updates are dropped.
    pub(crate) fn gateway(&self, update: &Update) {
        if matches!(
            update,
            Update::Event(
                Event::Ready { .. } | Event::GuildAvailable(_) | Event::GuildRemoved { .. }
            )
        ) {
            let _ = self.inputs.try_send(BotInput::Gateway(update.clone()));
        }
    }

    /// The [`RouteDecision`] for the inbound service
    /// (`InboundParts::router`).
    pub(crate) fn router(&self) -> Arc<dyn RouteDecision> {
        Arc::new(self.router.clone())
    }
}

/// What [`start`] needs besides the relay URL.
pub(crate) struct BotParts {
    pub rest: Rest,
    pub rules: Arc<dyn BotRules>,
    pub audit: Arc<dyn PostAudit>,
}

/// Starts the bot role: returns the link for the Gateway side and the
/// future that runs the relay client and the role until `stop` fires or the
/// relay refuses the bot. `report` hears statuses and the fatal reason.
pub(crate) fn start(
    parts: BotParts,
    url: url::Url,
    stop: watch::Receiver<bool>,
    mut report: Box<dyn FnMut(Report) + Send>,
) -> (BotLink, impl Future<Output = ()>) {
    let (inputs, mut input_receiver) = mpsc::channel(256);
    let link = BotLink {
        inputs: inputs.clone(),
        router: RelayRouter { inputs },
    };
    let task = async move {
        let (hello_sender, hello) = watch::channel(None);
        let (outbox_sender, outbox) = mpsc::channel(256);
        let (inbox, mut relay_messages) = mpsc::channel(256);
        let mut core = BotCore::new(
            parts.rest,
            parts.rules,
            parts.audit,
            outbox_sender,
            hello_sender,
        );
        let mut client_stop = stop.clone();
        let mut core_stop = stop;
        let (status_sender, mut statuses) = mpsc::unbounded_channel();
        let client = async move {
            let mut pipe = Pipe {
                hello,
                outbox,
                inbox,
            };
            let mut tokens = AccountTokens::default();
            let mut status = |status: RelayStatus| {
                let _ = status_sender.send(Report::Status(status));
            };
            let result =
                client::run(&url, &mut tokens, &mut pipe, &mut client_stop, &mut status).await;
            if let Err(fatal) = result {
                let _ = status_sender.send(Report::Stopped(fatal));
            }
        };
        let role = async move {
            loop {
                tokio::select! {
                    input = input_receiver.recv() => match input {
                        Some(input) => core.on_input(input).await,
                        None => break,
                    },
                    message = relay_messages.recv() => match message {
                        Some(message) => core.on_relay(message).await,
                        None => break,
                    },
                    _ = core_stop.changed() => break,
                }
            }
        };
        let reports = async move {
            while let Some(note) = statuses.recv().await {
                report(note);
            }
        };
        tokio::join!(client, role, reports);
    };
    (link, task)
}

/// What a relay role reports to `serve` or the shell.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum Report {
    Status(RelayStatus),
    /// The client stopped for good.
    Stopped(client::RelayFatal),
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use serde_json::Value;
    use tokio::sync::{mpsc, watch};

    use super::{
        BotCore, BotDiscord, BotInput, BotRules, COMMAND_TEXT, ConfigRules, OFFLINE_TEXT,
        RelayPress, RelayRouter, RoutedMessage, parse_custom_id, unlinked_text,
    };
    use crate::discord::config::DiscordConfig;
    use crate::discord::gateway::{Event, Update};
    use crate::discord_inbound::drafts::{DraftAction, channel_post};
    use crate::discord_inbound::events::{Author, Interaction, InteractionHandle, InteractionKind};
    use crate::discord_inbound::ports::{
        InboundConfigSource, PostAudit, PostRecord, RouteDecision, RouteKind as Asked,
        RouteOutcome, RouteRequest,
    };
    use crate::discord_relay::protocol::{
        ButtonAction, ContextEntry, Message, Role, RouteKind, RouteStatus,
    };

    #[derive(Default)]
    struct FakeDiscord {
        calls: Mutex<Vec<String>>,
    }

    impl FakeDiscord {
        fn log(&self, line: String) {
            self.calls.lock().expect("calls").push(line);
        }
    }

    impl BotDiscord for Arc<FakeDiscord> {
        fn context(
            &self,
            channel_id: &str,
            before: &str,
        ) -> impl Future<Output = Vec<ContextEntry>> {
            self.log(format!("context {channel_id} {before}"));
            std::future::ready(vec![ContextEntry {
                id: "119".to_owned(),
                author_id: "300".to_owned(),
                author_name: "bo".to_owned(),
                content: "earlier".to_owned(),
            }])
        }

        fn create(
            &self,
            channel_id: &str,
            body: &Value,
        ) -> impl Future<Output = Result<String, String>> {
            assert_eq!(body["allowed_mentions"]["parse"], serde_json::json!([]));
            self.log(format!(
                "reply {channel_id} {} {}",
                body["message_reference"]["message_id"]
                    .as_str()
                    .unwrap_or("-"),
                body["content"].as_str().unwrap_or_default()
            ));
            std::future::ready(Ok("130".to_owned()))
        }

        async fn react(&self, channel_id: &str, message_id: &str) {
            self.log(format!("react {channel_id} {message_id}"));
        }

        fn dm(
            &self,
            user_id: &str,
            body: &Value,
        ) -> impl Future<Output = Result<(String, String), String>> {
            let custom_id = body["components"][0]["components"][0]["custom_id"]
                .as_str()
                .unwrap_or_default()
                .to_owned();
            self.log(format!("dm {user_id} {custom_id}"));
            std::future::ready(Ok(("dm1".to_owned(), "dm2".to_owned())))
        }

        async fn delete(&self, channel_id: &str, message_id: &str) {
            self.log(format!("delete {channel_id} {message_id}"));
        }

        async fn answer(&self, press: &RelayPress, body: &Value) {
            self.log(format!("answer {} type {}", press.id, body["type"]));
        }
    }

    struct FakeRules {
        refuse_posts: bool,
    }

    impl BotRules for FakeRules {
        fn listed_guilds(&self) -> Vec<String> {
            vec!["100".to_owned(), "101".to_owned()]
        }

        fn check_post(&self, _guild_id: Option<&str>, home_channel: &str) -> Result<(), String> {
            assert_eq!(home_channel, "110");
            if self.refuse_posts {
                Err("channel not allowed".to_owned())
            } else {
                Ok(())
            }
        }
    }

    #[derive(Default)]
    struct Recorded(Mutex<Vec<PostRecord>>);

    impl PostAudit for Recorded {
        fn record_post(&self, record: &PostRecord) {
            self.0.lock().expect("audit").push(record.clone());
        }
    }

    struct Fixture {
        core: BotCore<Arc<FakeDiscord>>,
        discord: Arc<FakeDiscord>,
        audit: Arc<Recorded>,
        sent: mpsc::Receiver<Message>,
        hello: watch::Receiver<Option<Message>>,
    }

    impl Fixture {
        fn new(refuse_posts: bool) -> Self {
            let discord = Arc::new(FakeDiscord::default());
            let audit = Arc::new(Recorded::default());
            let (outbox, sent) = mpsc::channel(32);
            let (hello_sender, hello) = watch::channel(None);
            let core = BotCore::new(
                Arc::clone(&discord),
                Arc::new(FakeRules { refuse_posts }),
                Arc::clone(&audit) as Arc<dyn PostAudit>,
                outbox,
                hello_sender,
            );
            Self {
                core,
                discord,
                audit,
                sent,
                hello,
            }
        }

        fn calls(&self) -> Vec<String> {
            self.discord.calls.lock().expect("calls").clone()
        }

        fn drain(&mut self) -> Vec<Message> {
            let mut messages = Vec::new();
            while let Ok(message) = self.sent.try_recv() {
                messages.push(message);
            }
            messages
        }

        /// READY, then a mention from 200; returns the routed request id.
        fn route_mention(&mut self, author: &str) -> String {
            block_on(
                self.core
                    .on_input(BotInput::Gateway(Update::Event(Event::Ready {
                        bot_id: "900".to_owned(),
                        bot_name: "Crumb".to_owned(),
                        guild_ids: vec!["100".to_owned(), "555".to_owned()],
                    }))),
            );
            block_on(self.core.on_input(BotInput::Route(routed(author))));
            match self.drain().pop() {
                Some(Message::Route(route)) => route.request_id,
                other => panic!("expected a route, got {other:?}"),
            }
        }
    }

    fn routed(author: &str) -> RoutedMessage {
        RoutedMessage {
            guild_id: Some("100".to_owned()),
            channel_id: "110".to_owned(),
            home_channel: "110".to_owned(),
            author_id: author.to_owned(),
            message_id: "120".to_owned(),
            content: "<@900> summarise this".to_owned(),
        }
    }

    fn press(user: &str, custom_id: &str, text: Option<&str>) -> RelayPress {
        RelayPress {
            id: "1".to_owned(),
            token: "token".to_owned(),
            user_id: user.to_owned(),
            custom_id: custom_id.to_owned(),
            text: text.map(str::to_owned),
        }
    }

    fn block_on<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("runtime")
            .block_on(future)
    }

    #[test]
    fn hello_lists_the_listed_servers_the_bot_is_in() {
        let mut fixture = Fixture::new(false);
        fixture.route_mention("200");
        let hello = fixture.hello.borrow().clone();
        assert_eq!(
            hello,
            Some(Message::Hello {
                protocol: 2,
                role: Role::Bot,
                bot_user_id: Some("900".to_owned()),
                guild_ids: Some(vec!["100".to_owned()]),
                device: Some(crate::discord_relay::device_label("bot")),
            })
        );
        block_on(
            fixture
                .core
                .on_input(BotInput::Gateway(Update::Event(Event::GuildRemoved {
                    id: "100".to_owned(),
                }))),
        );
        assert!(matches!(
            fixture.hello.borrow().clone(),
            Some(Message::Hello { guild_ids: Some(ids), .. }) if ids.is_empty()
        ));
    }

    #[test]
    fn mentions_from_others_are_routed_with_context() {
        let mut fixture = Fixture::new(false);
        block_on(
            fixture
                .core
                .on_input(BotInput::Gateway(Update::Event(Event::Ready {
                    bot_id: "900".to_owned(),
                    bot_name: "Crumb".to_owned(),
                    guild_ids: vec!["100".to_owned()],
                }))),
        );
        block_on(fixture.core.on_route(routed("200")));
        let Some(Message::Route(route)) = fixture.drain().pop() else {
            panic!("expected a route");
        };
        assert_eq!(route.kind, RouteKind::Mention);
        assert_eq!(route.content, "summarise this");
        assert_eq!(route.discord_user_id, "200");
        assert_eq!(route.bot_user_id, "900");
        assert_eq!(route.context.len(), 1);
        assert_eq!(fixture.calls(), vec!["context 110 120".to_owned()]);
    }

    fn request(kind: Asked) -> RouteRequest {
        RouteRequest {
            guild_id: Some("100".to_owned()),
            channel_id: "111".to_owned(),
            home_channel: "110".to_owned(),
            author: Author {
                id: "200".to_owned(),
                name: "ana".to_owned(),
                bot: false,
            },
            kind,
        }
    }

    fn interaction(kind: InteractionKind) -> Interaction {
        Interaction {
            handle: InteractionHandle {
                id: "1".to_owned(),
                token: "token".to_owned(),
                application_id: "5".to_owned(),
            },
            guild_id: None,
            channel_id: Some("7".to_owned()),
            user: Author {
                id: "200".to_owned(),
                name: "ana".to_owned(),
                bot: false,
            },
            kind,
        }
    }

    #[test]
    fn the_router_queues_mentions_and_answers_commands() {
        let (inputs, mut queued) = mpsc::channel(4);
        let router = RelayRouter { inputs };
        let outcome = router.route(&request(Asked::Message {
            message_id: "120".to_owned(),
            content: "<@900> hi".to_owned(),
        }));
        assert_eq!(outcome, RouteOutcome::Handled);
        let Ok(BotInput::Route(message)) = queued.try_recv() else {
            panic!("expected a routed message");
        };
        assert_eq!(message.channel_id, "111");
        assert_eq!(message.home_channel, "110");
        assert_eq!(message.author_id, "200");
        let command = router.route(&request(Asked::Command {
            name: "ask".to_owned(),
        }));
        assert_eq!(command, RouteOutcome::Reply(COMMAND_TEXT.to_owned()));
        let bad = router.route(&request(Asked::Message {
            message_id: "not an id".to_owned(),
            content: "hi".to_owned(),
        }));
        assert_eq!(bad, RouteOutcome::Ignore);
        assert!(queued.try_recv().is_err());
    }

    #[test]
    fn relay_presses_take_the_inbound_path_and_draft_presses_do_not() {
        let (inputs, mut queued) = mpsc::channel(4);
        let router = RelayRouter { inputs };
        let id = "6f1c0a52-aaaa-4bbb";
        assert!(router.component(&interaction(InteractionKind::Button {
            custom_id: format!("crumb-relay:approve:{id}"),
        })));
        let Ok(BotInput::Press(press)) = queued.try_recv() else {
            panic!("expected a press");
        };
        assert_eq!(press.user_id, "200");
        assert_eq!(press.text, None);
        assert!(!format!("{press:?}").contains("token"));
        assert!(router.component(&interaction(InteractionKind::ModalSubmit {
            custom_id: format!("crumb-relay:edited:{id}"),
            fields: vec![("text".to_owned(), "Shorter".to_owned())],
        })));
        let Ok(BotInput::Press(form)) = queued.try_recv() else {
            panic!("expected a form");
        };
        assert_eq!(form.text.as_deref(), Some("Shorter"));
        // The owner's own draft buttons stay with the inbound service.
        assert!(!router.component(&interaction(InteractionKind::Button {
            custom_id: "crumb:draft:approve:abc123".to_owned(),
        })));
        assert!(queued.try_recv().is_err());
    }

    #[test]
    fn delivered_reacts_and_offline_replies_once_per_person() {
        let mut fixture = Fixture::new(false);
        let first = fixture.route_mention("200");
        block_on(fixture.core.on_relay(Message::RouteResult {
            request_id: first,
            status: RouteStatus::Delivered,
            devices: Some(1),
            link_url: None,
        }));
        assert!(fixture.calls().contains(&"react 110 120".to_owned()));
        for _ in 0..2 {
            let id = fixture.route_mention("200");
            block_on(fixture.core.on_relay(Message::RouteResult {
                request_id: id,
                status: RouteStatus::Offline,
                devices: None,
                link_url: None,
            }));
        }
        let replies: Vec<String> = fixture
            .calls()
            .into_iter()
            .filter(|call| call.starts_with("reply"))
            .collect();
        assert_eq!(replies, vec![format!("reply 110 120 {OFFLINE_TEXT}")]);
    }

    #[test]
    fn unlinked_people_get_the_link() {
        let mut fixture = Fixture::new(false);
        let id = fixture.route_mention("200");
        block_on(fixture.core.on_relay(Message::RouteResult {
            request_id: id,
            status: RouteStatus::Unlinked,
            devices: None,
            link_url: Some("https://crumb.elixpo.com/connect/discord".to_owned()),
        }));
        assert!(fixture.calls().iter().any(|call| call.contains(
            "Link your Discord account to Crumb at https://crumb.elixpo.com/connect/discord"
        )));
        assert!(
            unlinked_text(Some("javascript:alert(1)"))
                .contains(crate::discord_relay::DEFAULT_LINK_URL)
        );
        assert!(
            unlinked_text(Some("https://x y")).contains(crate::discord_relay::DEFAULT_LINK_URL)
        );
    }

    #[test]
    fn posts_are_refused_outside_the_allowlist() {
        let mut fixture = Fixture::new(true);
        let id = fixture.route_mention("200");
        block_on(fixture.core.on_relay(Message::Post {
            request_id: id.clone(),
            text: "Here's a summary".to_owned(),
        }));
        assert_eq!(
            fixture.drain(),
            vec![Message::PostResult {
                request_id: id,
                ok: false,
                message_id: None,
                error: Some("channel not allowed".to_owned()),
            }]
        );
        assert!(!fixture.calls().iter().any(|call| call.starts_with("reply")));
        assert!(fixture.audit.0.lock().expect("audit").is_empty());
    }

    #[test]
    fn approved_posts_are_replies_audited_and_answered() {
        let mut fixture = Fixture::new(false);
        let id = fixture.route_mention("200");
        block_on(fixture.core.on_relay(Message::Post {
            request_id: id.clone(),
            text: "Here's a summary".to_owned(),
        }));
        assert_eq!(
            fixture.drain(),
            vec![Message::PostResult {
                request_id: id.clone(),
                ok: true,
                message_id: Some("130".to_owned()),
                error: None,
            }]
        );
        assert!(
            fixture
                .calls()
                .contains(&"reply 110 120 Here's a summary".to_owned())
        );
        let audit = fixture.audit.0.lock().expect("audit").clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(audit[0].message_id.as_deref(), Some("130"));
        assert_eq!(audit[0].rule, "relay-approved");
        assert_eq!(audit[0].content_sha256.len(), 64);
        // The request is closed: a second post is refused.
        block_on(fixture.core.on_relay(Message::Post {
            request_id: id,
            text: "again".to_owned(),
        }));
        assert!(matches!(
            fixture.drain().pop(),
            Some(Message::PostResult { ok: false, .. })
        ));
    }

    #[test]
    fn replies_ping_nobody() {
        let body = channel_post("@everyone hi", Some("120"));
        assert_eq!(body["allowed_mentions"]["parse"], serde_json::json!([]));
        assert_eq!(body["message_reference"]["message_id"], "120");
    }

    #[test]
    fn button_dms_only_answer_the_person_who_asked() {
        let mut fixture = Fixture::new(false);
        let id = fixture.route_mention("200");
        block_on(fixture.core.on_relay(Message::RequestButtons {
            request_id: id.clone(),
            text: "Here's a summary".to_owned(),
        }));
        assert!(
            fixture
                .calls()
                .contains(&format!("dm 200 crumb-relay:approve:{id}"))
        );
        // Someone else presses: refused privately, nothing sent.
        block_on(
            fixture
                .core
                .on_press(&press("666", &format!("crumb-relay:approve:{id}"), None)),
        );
        assert_eq!(
            fixture.drain(),
            [] as [crate::discord_relay::protocol::Message; 0]
        );
        assert!(fixture.calls().contains(&"answer 1 type 4".to_owned()));
        // Edit opens the form; submitting it sends `button` edit.
        block_on(
            fixture
                .core
                .on_press(&press("200", &format!("crumb-relay:edit:{id}"), None)),
        );
        assert!(fixture.calls().contains(&"answer 1 type 9".to_owned()));
        block_on(fixture.core.on_press(&press(
            "200",
            &format!("crumb-relay:edited:{id}"),
            Some("Shorter"),
        )));
        assert_eq!(
            fixture.drain(),
            vec![Message::Button {
                request_id: id.clone(),
                action: ButtonAction::Edit,
                text: Some("Shorter".to_owned()),
            }]
        );
        block_on(
            fixture
                .core
                .on_press(&press("200", &format!("crumb-relay:approve:{id}"), None)),
        );
        assert_eq!(
            fixture.drain(),
            vec![Message::Button {
                request_id: id.clone(),
                action: ButtonAction::Approve,
                text: None,
            }]
        );
        // Cancel drops the request and its DM.
        block_on(fixture.core.on_relay(Message::Cancel {
            request_id: id.clone(),
        }));
        assert!(fixture.calls().contains(&"delete dm1 dm2".to_owned()));
        block_on(
            fixture
                .core
                .on_press(&press("200", &format!("crumb-relay:approve:{id}"), None)),
        );
        assert_eq!(
            fixture.drain(),
            [] as [crate::discord_relay::protocol::Message; 0]
        );
    }

    #[test]
    fn custom_ids_and_mentions_parse() {
        let id = "6f1c0a52-aaaa-4bbb";
        assert_eq!(
            parse_custom_id(&format!("crumb-relay:edited:{id}")),
            Some((DraftAction::Edited, id))
        );
        assert_eq!(parse_custom_id("crumb-relay:launch:6f1c0a52-aaaa"), None);
        assert_eq!(parse_custom_id("other:approve:6f1c0a52-aaaa"), None);
        assert_eq!(parse_custom_id("crumb-relay:approve:bad id"), None);
    }

    struct Fixed(String);

    impl InboundConfigSource for Fixed {
        fn load(&self) -> anyhow::Result<Option<DiscordConfig>> {
            Ok(Some(DiscordConfig::parse(&self.0)?))
        }
    }

    #[test]
    fn config_rules_use_the_allowlist_and_a_channel_cap() {
        const SERVER: &str = "100000000000000011";
        const CHANNEL: &str = "100000000000000110";
        let rules = ConfigRules::new(Arc::new(Fixed(format!(
            r#"{{"servers": {{"{SERVER}": {{"channels": {{"{CHANNEL}": {{}}}}}}}}}}"#
        ))));
        assert_eq!(rules.listed_guilds(), vec![SERVER.to_owned()]);
        assert!(rules.check_post(Some(SERVER), CHANNEL).is_ok());
        // Too fast after the last post.
        assert!(rules.check_post(Some(SERVER), CHANNEL).is_err());
        assert_eq!(
            rules.check_post(Some(SERVER), "100000000000000111"),
            Err("channel not allowed".to_owned())
        );
        assert!(rules.check_post(None, "100000000000000222").is_ok());
        let empty = ConfigRules::new(Arc::new(Fixed("{}".to_owned())));
        assert!(empty.check_post(None, "100000000000000222").is_err());
        assert_eq!(empty.listed_guilds(), [] as [String; 0]);
    }
}
