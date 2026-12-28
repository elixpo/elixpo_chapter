//! A Discord Gateway v10 client over tokio-tungstenite.
//!
//! [`Session`] is the protocol as a plain state machine: it turns incoming
//! frames, heartbeat ticks and closes into [`Step`]s, so it can be tested
//! without a network. [`drive`] runs one connection over any [`Transport`],
//! and [`run`] keeps a bot online: it asks `GET /gateway/bot` where to
//! connect (respecting `session_start_limit`), resumes dropped sessions, and
//! reconnects with exponential backoff and jitter, capped at five minutes.
//!
//! Close codes 4004 (bad token), 4010–4012 (sharding, API version) and
//! 4013/4014 (intents) are fatal; anything else resumes or reconnects.
//! Frames larger than [`MAX_FRAME_BYTES`] are refused.

use std::collections::VecDeque;
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::Value;
use tokio::net::TcpStream;
use tokio::sync::watch;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::protocol::frame::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::{Connector, MaybeTlsStream, WebSocketStream};
use zeroize::Zeroizing;

use super::rest::{Rest, RestError};
use super::{BotToken, INTENTS, MessageInfo, jitter};

/// The query every Gateway URL needs.
const GATEWAY_QUERY: &str = "?v=10&encoding=json";
/// The largest frame or message Crumb accepts.
pub(crate) const MAX_FRAME_BYTES: usize = 1 << 20;
/// The first reconnect waits about this long.
const BACKOFF_BASE: Duration = Duration::from_secs(1);
/// Reconnects never wait longer than this.
const BACKOFF_CAP: Duration = Duration::from_mins(5);
/// How long a TLS and WebSocket handshake may take.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a close handshake may take before the socket is dropped.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
/// The close code Crumb sends when it wants to resume: anything but
/// 1000/1001 keeps the session alive.
const RESUMABLE_CLOSE: u16 = 4000;
/// The close code Crumb sends when it stops for good.
const NORMAL_CLOSE: u16 = 1000;

/// An outgoing Gateway frame. IDENTIFY and RESUME carry the token, so
/// `Debug` shows only the opcode and the text is zeroed when dropped.
pub(crate) struct Outgoing {
    op: u8,
    text: Zeroizing<String>,
}

impl Outgoing {
    fn new(op: u8, payload: &impl Serialize) -> Self {
        Self {
            op,
            text: Zeroizing::new(serde_json::to_string(payload).unwrap_or_default()),
        }
    }

    pub(crate) fn text(&self) -> &str {
        &self.text
    }
}

impl fmt::Debug for Outgoing {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "Outgoing(op {})", self.op)
    }
}

/// Why the bot cannot connect until the user changes something.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Fatal {
    /// 4004 or a 401: the token is wrong or was reset.
    BadToken,
    /// 4013/4014: the intents are invalid or not enabled.
    Intents,
    /// 4010/4011: sharding is wrong or required (over 2,500 servers).
    Sharding,
    /// 4012: the Gateway no longer accepts this API version.
    ApiVersion,
    /// The HTTPS client could not be set up.
    Http,
}

impl fmt::Display for Fatal {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::BadToken => {
                "Discord rejected the bot token; reset it in the Developer Portal (Bot → Reset Token) and run `crumb discord login`"
            }
            Self::Intents => {
                "Discord refused the bot's intents; enable Message Content Intent in the Developer Portal (Bot → Privileged Gateway Intents)"
            }
            Self::Sharding => "this bot is in too many servers for one connection (sharding is not supported)",
            Self::ApiVersion => "Discord no longer accepts this Gateway version; update Crumb",
            Self::Http => "Crumb could not set up its HTTPS client",
        })
    }
}

impl std::error::Error for Fatal {}

/// How the next connection starts.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Reconnect {
    /// RESUME the session, replaying missed events.
    Resume,
    /// IDENTIFY again: the session is gone.
    Fresh,
}

/// A server, from `GUILD_CREATE`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct GuildInfo {
    pub id: String,
    pub name: String,
    /// Channel and thread names by id, for notices.
    pub channels: Vec<(String, String)>,
}

/// What the Gateway told Crumb.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum Event {
    Ready {
        bot_id: String,
        bot_name: String,
        guild_ids: Vec<String>,
    },
    Resumed,
    GuildAvailable(GuildInfo),
    GuildRemoved {
        id: String,
    },
    Message(MessageInfo),
    /// A button, modal or slash command; the inbound service reads it from
    /// the matching [`Event::Raw`].
    Interaction {
        id: String,
    },
    /// The whole payload of a dispatch the inbound service decodes itself
    /// (`events::parse_dispatch`): READY, `MESSAGE_CREATE`, `INTERACTION_CREATE`
    /// and `THREAD_CREATE`. It follows the typed event for the same dispatch.
    Raw(RawDispatch),
}

/// Dispatches the inbound service decodes from their raw payload.
pub(crate) const RAW_DISPATCHES: [&str; 4] = [
    "READY",
    "MESSAGE_CREATE",
    "INTERACTION_CREATE",
    "THREAD_CREATE",
];

/// A dispatch's name (`t`) and payload (`d`). `Debug` shows the name only:
/// the payload holds message text and interaction tokens.
#[derive(Clone, Eq, PartialEq)]
pub(crate) struct RawDispatch {
    pub name: String,
    pub data: Value,
}

impl fmt::Debug for RawDispatch {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RawDispatch")
            .field("name", &self.name)
            .finish_non_exhaustive()
    }
}

impl Event {
    /// A log line with ids only: no names or message text.
    pub(crate) fn log_line(&self) -> String {
        match self {
            Self::Ready {
                bot_id, guild_ids, ..
            } => format!("READY bot={bot_id} servers={}", guild_ids.len()),
            Self::Resumed => "RESUMED".to_owned(),
            Self::GuildAvailable(guild) => format!("GUILD_CREATE id={}", guild.id),
            Self::GuildRemoved { id } => format!("GUILD_DELETE id={id}"),
            Self::Message(message) => format!(
                "MESSAGE_CREATE id={} channel={} guild={} author={}",
                message.id,
                message.channel_id,
                message.guild_id.as_deref().unwrap_or("dm"),
                message.author_id
            ),
            Self::Interaction { id } => format!("INTERACTION_CREATE id={id}"),
            Self::Raw(raw) => format!("{} (payload)", raw.name),
        }
    }
}

/// What the connection should do next.
#[derive(Debug)]
pub(crate) enum Step {
    Send(Outgoing),
    /// Start heartbeating at this interval (from HELLO).
    Heartbeat(Duration),
    Event(Event),
    Reconnect(Reconnect),
    Fatal(Fatal),
}

#[derive(Serialize)]
struct Payload<'a, D: Serialize> {
    op: u8,
    d: &'a D,
}

#[derive(Serialize)]
struct IdentifyData<'a> {
    token: &'a str,
    intents: u64,
    properties: Properties,
}

#[derive(Serialize)]
struct Properties {
    os: &'static str,
    browser: &'static str,
    device: &'static str,
}

#[derive(Serialize)]
struct ResumeData<'a> {
    token: &'a str,
    session_id: &'a str,
    seq: Option<u64>,
}

/// The Gateway protocol for one bot, kept across connections so a dropped
/// connection can resume.
pub(crate) struct Session {
    token: BotToken,
    intents: u64,
    seq: Option<u64>,
    /// The Gateway `session_id` from READY.
    id: Option<String>,
    resume_url: Option<String>,
    awaiting_ack: bool,
}

impl fmt::Debug for Session {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Session")
            .field("token", &self.token)
            .field("seq", &self.seq)
            .field("resumable", &self.can_resume())
            .finish_non_exhaustive()
    }
}

impl Session {
    pub(crate) fn new(token: BotToken) -> Self {
        Self {
            token,
            intents: INTENTS,
            seq: None,
            id: None,
            resume_url: None,
            awaiting_ack: false,
        }
    }

    /// Whether the next connection can RESUME instead of IDENTIFY.
    pub(crate) fn can_resume(&self) -> bool {
        self.id.is_some() && self.resume_url.is_some()
    }

    /// The URL for the next connection: the session's resume URL when it
    /// can resume, else `gateway_url` from `GET /gateway/bot`.
    pub(crate) fn connect_url(&self, gateway_url: &str) -> String {
        let base = match (&self.resume_url, self.can_resume()) {
            (Some(resume), true) => resume.as_str(),
            _ => gateway_url,
        };
        format!("{}/{GATEWAY_QUERY}", base.trim_end_matches('/'))
    }

    /// Resets the per-connection state when a socket opens.
    pub(crate) fn on_open(&mut self) {
        self.awaiting_ack = false;
    }

    fn forget(&mut self) {
        self.seq = None;
        self.id = None;
        self.resume_url = None;
    }

    fn heartbeat(&self) -> Outgoing {
        Outgoing::new(
            1,
            &Payload {
                op: 1,
                d: &self.seq,
            },
        )
    }

    fn hello_reply(&self) -> Outgoing {
        match (&self.id, self.can_resume()) {
            (Some(session_id), true) => Outgoing::new(
                6,
                &Payload {
                    op: 6,
                    d: &ResumeData {
                        token: self.token.expose(),
                        session_id,
                        seq: self.seq,
                    },
                },
            ),
            _ => Outgoing::new(
                2,
                &Payload {
                    op: 2,
                    d: &IdentifyData {
                        token: self.token.expose(),
                        intents: self.intents,
                        properties: Properties {
                            os: std::env::consts::OS,
                            browser: "crumb",
                            device: "crumb",
                        },
                    },
                },
            ),
        }
    }

    /// Handles one text frame. Oversized or unreadable frames are dropped.
    pub(crate) fn on_text(&mut self, text: &str) -> Vec<Step> {
        if text.len() > MAX_FRAME_BYTES {
            return Vec::new();
        }
        let Ok(payload) = serde_json::from_str::<Value>(text) else {
            return Vec::new();
        };
        let data = payload.get("d").unwrap_or(&Value::Null);
        match payload.get("op").and_then(Value::as_u64) {
            Some(0) => {
                if let Some(seq) = payload.get("s").and_then(Value::as_u64) {
                    self.seq = Some(seq);
                }
                let name = payload.get("t").and_then(Value::as_str).unwrap_or_default();
                let mut steps: Vec<Step> = self
                    .dispatch(name, data)
                    .map(Step::Event)
                    .into_iter()
                    .collect();
                if RAW_DISPATCHES.contains(&name) {
                    steps.push(Step::Event(Event::Raw(RawDispatch {
                        name: name.to_owned(),
                        data: data.clone(),
                    })));
                }
                steps
            }
            Some(1) => vec![Step::Send(self.heartbeat())],
            Some(7) => vec![Step::Reconnect(Reconnect::Resume)],
            Some(9) => {
                if data.as_bool() == Some(true) && self.can_resume() {
                    vec![Step::Reconnect(Reconnect::Resume)]
                } else {
                    self.forget();
                    vec![Step::Reconnect(Reconnect::Fresh)]
                }
            }
            Some(10) => {
                let interval = data
                    .get("heartbeat_interval")
                    .and_then(Value::as_u64)
                    .unwrap_or(41_250)
                    .max(1);
                vec![
                    Step::Heartbeat(Duration::from_millis(interval)),
                    Step::Send(self.hello_reply()),
                ]
            }
            Some(11) => {
                self.awaiting_ack = false;
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn dispatch(&mut self, name: &str, data: &Value) -> Option<Event> {
        match name {
            "READY" => {
                self.id = string(data, "session_id");
                self.resume_url = string(data, "resume_gateway_url");
                let user = data.get("user").unwrap_or(&Value::Null);
                Some(Event::Ready {
                    bot_id: string(user, "id").unwrap_or_default(),
                    bot_name: display_name(user, None),
                    guild_ids: ids(data.get("guilds")),
                })
            }
            "RESUMED" => Some(Event::Resumed),
            "GUILD_CREATE" => Some(Event::GuildAvailable(guild(data))),
            "GUILD_DELETE" => Some(Event::GuildRemoved {
                id: string(data, "id").unwrap_or_default(),
            }),
            "MESSAGE_CREATE" => Some(Event::Message(message(data))),
            "INTERACTION_CREATE" => Some(Event::Interaction {
                id: string(data, "id").unwrap_or_default(),
            }),
            _ => None,
        }
    }

    /// The heartbeat timer fired: send a heartbeat, or, when the last one
    /// was never acknowledged, treat the connection as a zombie.
    pub(crate) fn heartbeat_due(&mut self) -> Step {
        if self.awaiting_ack {
            return Step::Reconnect(Reconnect::Resume);
        }
        self.awaiting_ack = true;
        Step::Send(self.heartbeat())
    }

    /// The socket closed, with Discord's close code when it sent one.
    pub(crate) fn on_close(&mut self, code: Option<u16>) -> Step {
        match code {
            Some(4004) => Step::Fatal(Fatal::BadToken),
            Some(4010 | 4011) => Step::Fatal(Fatal::Sharding),
            Some(4012) => Step::Fatal(Fatal::ApiVersion),
            Some(4013 | 4014) => Step::Fatal(Fatal::Intents),
            // Invalid sequence, session timed out, or not authenticated.
            Some(4003 | 4007 | 4009) => {
                self.forget();
                Step::Reconnect(Reconnect::Fresh)
            }
            _ if self.can_resume() => Step::Reconnect(Reconnect::Resume),
            _ => Step::Reconnect(Reconnect::Fresh),
        }
    }
}

fn string(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn ids(list: Option<&Value>) -> Vec<String> {
    list.and_then(Value::as_array)
        .map(|items| items.iter().filter_map(|item| string(item, "id")).collect())
        .unwrap_or_default()
}

/// A member's server nickname, else the user's display name, else their
/// username.
fn display_name(user: &Value, member: Option<&Value>) -> String {
    [
        member.and_then(|member| member.get("nick")),
        user.get("global_name"),
        user.get("username"),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_str)
    .find(|name| !name.trim().is_empty())
    .unwrap_or("someone")
    .to_owned()
}

fn guild(data: &Value) -> GuildInfo {
    let channels = ["channels", "threads"]
        .into_iter()
        .filter_map(|key| data.get(key).and_then(Value::as_array))
        .flatten()
        .filter_map(|channel| Some((string(channel, "id")?, string(channel, "name")?)))
        .collect();
    GuildInfo {
        id: string(data, "id").unwrap_or_default(),
        name: string(data, "name").unwrap_or_default(),
        channels,
    }
}

fn message(data: &Value) -> MessageInfo {
    let author = data.get("author").unwrap_or(&Value::Null);
    MessageInfo {
        id: string(data, "id").unwrap_or_default(),
        channel_id: string(data, "channel_id").unwrap_or_default(),
        guild_id: string(data, "guild_id"),
        author_id: string(author, "id").unwrap_or_default(),
        author_name: display_name(author, data.get("member")),
        author_is_bot: author.get("bot").and_then(Value::as_bool) == Some(true),
        webhook_id: string(data, "webhook_id"),
        mention_ids: ids(data.get("mentions")),
        content: string(data, "content").unwrap_or_default(),
    }
}

/// How long to wait before reconnect attempt `attempt` (from 0): one
/// second doubling up to [`BACKOFF_CAP`], then scaled by 50–100 % with
/// `jitter` in `[0, 1)`.
pub(crate) fn backoff(attempt: u32, jitter: f64) -> Duration {
    let exponential = BACKOFF_BASE
        .saturating_mul(1_u32 << attempt.min(16))
        .min(BACKOFF_CAP);
    exponential.mul_f64(0.5 + jitter.clamp(0.0, 1.0) / 2.0)
}

/// What one connection hears from the network.
#[derive(Debug, Eq, PartialEq)]
pub(crate) enum Incoming {
    Text(String),
    /// The socket closed, with the peer's close code when it sent one.
    Closed(Option<u16>),
}

/// A WebSocket as [`drive`] sees it, so tests can use a fake.
pub(crate) trait Transport {
    /// Sends a text frame; `false` when the socket is broken.
    async fn send(&mut self, text: &str) -> bool;
    /// The next text frame or the close. Must be cancel-safe.
    async fn next(&mut self) -> Incoming;
    /// Closes with `code`, best effort.
    async fn close(&mut self, code: u16);
}

/// What the bot is doing, for `serve` and the shell job.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum Status {
    Connecting,
    /// READY or RESUMED arrived.
    Connected,
    /// Discord's daily session limit is used up.
    SessionLimit(Duration),
    /// Waiting to reconnect; `reason` is short and has no secrets.
    Retrying {
        delay: Duration,
        reason: String,
    },
}

/// Receives what the client sees.
pub(crate) trait Observer {
    fn status(&mut self, status: &Status);
    fn event(&mut self, event: &Event);
}

/// How one connection ended.
#[derive(Debug, Eq, PartialEq)]
pub(crate) enum ConnectionEnd {
    Reconnect(Reconnect),
    Fatal(Fatal),
    Stopped,
}

enum Wake {
    Incoming(Incoming),
    Heartbeat,
    Stop,
}

async fn sleep_until(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

/// Runs one connection until it closes, needs a reconnect, hits a fatal
/// close code, or `stop` fires. Returns how it ended and whether it got as
/// far as READY or RESUMED.
pub(crate) async fn drive<T: Transport>(
    transport: &mut T,
    session: &mut Session,
    stop: &mut watch::Receiver<bool>,
    observer: &mut dyn Observer,
) -> (ConnectionEnd, bool) {
    session.on_open();
    let mut heartbeat: Option<(Duration, Instant)> = None;
    let mut connected = false;
    let mut steps = VecDeque::new();
    loop {
        if steps.is_empty() {
            let wake = tokio::select! {
                incoming = transport.next() => Wake::Incoming(incoming),
                () = sleep_until(heartbeat.map(|(_, due)| due)) => Wake::Heartbeat,
                _ = stop.changed() => Wake::Stop,
            };
            match wake {
                Wake::Incoming(Incoming::Text(text)) => steps.extend(session.on_text(&text)),
                Wake::Incoming(Incoming::Closed(code)) => {
                    return match session.on_close(code) {
                        Step::Fatal(fatal) => (ConnectionEnd::Fatal(fatal), connected),
                        Step::Reconnect(kind) => (ConnectionEnd::Reconnect(kind), connected),
                        _ => (ConnectionEnd::Reconnect(Reconnect::Resume), connected),
                    };
                }
                Wake::Heartbeat => {
                    if let Some((interval, due)) = &mut heartbeat {
                        *due += *interval;
                    }
                    steps.push_back(session.heartbeat_due());
                }
                Wake::Stop => {
                    transport.close(NORMAL_CLOSE).await;
                    return (ConnectionEnd::Stopped, connected);
                }
            }
            continue;
        }
        let Some(next_step) = steps.pop_front() else {
            continue;
        };
        match next_step {
            Step::Send(frame) => {
                if !transport.send(frame.text()).await {
                    let end = match session.on_close(None) {
                        Step::Reconnect(kind) => ConnectionEnd::Reconnect(kind),
                        _ => ConnectionEnd::Reconnect(Reconnect::Resume),
                    };
                    return (end, connected);
                }
            }
            Step::Heartbeat(interval) => {
                heartbeat = Some((interval, Instant::now() + interval.mul_f64(jitter())));
            }
            Step::Event(event) => {
                if matches!(event, Event::Ready { .. } | Event::Resumed) {
                    connected = true;
                    observer.status(&Status::Connected);
                }
                observer.event(&event);
            }
            Step::Reconnect(kind) => {
                transport.close(RESUMABLE_CLOSE).await;
                return (ConnectionEnd::Reconnect(kind), connected);
            }
            Step::Fatal(fatal) => return (ConnectionEnd::Fatal(fatal), connected),
        }
    }
}

/// A real Gateway socket.
pub(crate) struct WebSocket(WebSocketStream<MaybeTlsStream<TcpStream>>);

impl Transport for WebSocket {
    async fn send(&mut self, text: &str) -> bool {
        self.0.send(Message::text(text)).await.is_ok()
    }

    async fn next(&mut self) -> Incoming {
        loop {
            match self.0.next().await {
                Some(Ok(Message::Text(text))) => return Incoming::Text(text.as_str().to_owned()),
                Some(Ok(Message::Close(frame))) => {
                    return Incoming::Closed(frame.map(|frame| u16::from(frame.code)));
                }
                // Pings are answered by tungstenite; binary frames are not
                // used with JSON encoding.
                Some(Ok(_)) => {}
                Some(Err(_)) | None => return Incoming::Closed(None),
            }
        }
    }

    async fn close(&mut self, code: u16) {
        let frame = CloseFrame {
            code: CloseCode::from(code),
            reason: "".into(),
        };
        let _ = tokio::time::timeout(CLOSE_TIMEOUT, self.0.close(Some(frame))).await;
    }
}

/// TLS for the Gateway: rustls on the aws-lc-rs provider reqwest already
/// uses, trusting the system's root certificates.
fn tls_config() -> Result<rustls::ClientConfig, String> {
    let mut roots = rustls::RootCertStore::empty();
    let _ = roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
    if roots.is_empty() {
        return Err("no trusted root certificates were found on this system".to_owned());
    }
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    Ok(rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|error| error.to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth())
}

/// Why a WebSocket could not be opened.
#[derive(Debug, Eq, PartialEq)]
pub(crate) enum OpenError {
    /// The server answered the upgrade with this HTTP status.
    Status(u16),
    /// Anything else; short and without secrets.
    Other(String),
}

impl fmt::Display for OpenError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Status(status) => write!(formatter, "the server answered HTTP {status}"),
            Self::Other(reason) => formatter.write_str(reason),
        }
    }
}

/// Opens a WebSocket for `request` over the same rustls setup as the
/// Gateway, accepting messages of at most `max_bytes`. The Discord relay
/// client uses it too, with its `Authorization` header on `request`.
pub(crate) async fn open_socket(
    request: tokio_tungstenite::tungstenite::handshake::client::Request,
    max_bytes: usize,
) -> Result<WebSocket, OpenError> {
    let config = WebSocketConfig::default()
        .max_message_size(Some(max_bytes))
        .max_frame_size(Some(max_bytes));
    let connector = Connector::Rustls(Arc::new(tls_config().map_err(OpenError::Other)?));
    let handshake = tokio_tungstenite::connect_async_tls_with_config(
        request,
        Some(config),
        true,
        Some(connector),
    );
    match tokio::time::timeout(CONNECT_TIMEOUT, handshake).await {
        Ok(Ok((socket, _response))) => Ok(WebSocket(socket)),
        Ok(Err(tokio_tungstenite::tungstenite::Error::Http(response))) => {
            Err(OpenError::Status(response.status().as_u16()))
        }
        // Errors name the URL at most, never a header.
        Ok(Err(error)) => Err(OpenError::Other(error.to_string())),
        Err(_) => Err(OpenError::Other("timed out connecting".to_owned())),
    }
}

/// Opens a Gateway socket at `url`.
async fn connect(url: &str) -> Result<WebSocket, String> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let request = url
        .into_client_request()
        .map_err(|error| error.to_string())?;
    open_socket(request, MAX_FRAME_BYTES)
        .await
        .map_err(|error| error.to_string())
}

/// Sleeps for `delay` unless `stop` fires first; `true` when stopped.
async fn sleep_or_stop(delay: Duration, stop: &mut watch::Receiver<bool>) -> bool {
    tokio::select! {
        () = tokio::time::sleep(delay) => false,
        _ = stop.changed() => true,
    }
}

/// Keeps the bot online until `stop` fires (`Ok`) or Discord refuses it for
/// good (`Err`).
///
/// # Errors
///
/// Returns the [`Fatal`] reason when the token or intents are refused.
pub(crate) async fn run(
    token: BotToken,
    mut stop: watch::Receiver<bool>,
    observer: &mut dyn Observer,
) -> Result<(), Fatal> {
    let rest = Rest::new(token.clone()).map_err(|_| Fatal::Http)?;
    let mut session = Session::new(token);
    let mut gateway_url = String::new();
    let mut attempt = 0_u32;
    loop {
        let outcome = if !session.can_resume() || gateway_url.is_empty() {
            match prepare_identify(&rest, &mut stop, observer).await {
                Ok(Some(url)) => {
                    gateway_url = url;
                    Attempt::Ready
                }
                Ok(None) => return Ok(()),
                Err(RestError::Unauthorized) => return Err(Fatal::BadToken),
                Err(error) => Attempt::Failed(error.to_string()),
            }
        } else {
            Attempt::Ready
        };
        let outcome = match outcome {
            Attempt::Ready => connect_once(&mut session, &gateway_url, &mut stop, observer).await,
            failed => failed,
        };
        let reason = match outcome {
            Attempt::Stopped => return Ok(()),
            Attempt::Fatal(fatal) => return Err(fatal),
            Attempt::Connected(reason) => {
                attempt = 0;
                reason
            }
            Attempt::Failed(reason) => reason,
            Attempt::Ready => String::new(),
        };
        let delay = backoff(attempt, jitter());
        attempt = attempt.saturating_add(1);
        observer.status(&Status::Retrying { delay, reason });
        if sleep_or_stop(delay, &mut stop).await {
            return Ok(());
        }
    }
}

/// How one round of [`run`] went.
enum Attempt {
    Ready,
    /// It got to READY or RESUMED before ending for this reason.
    Connected(String),
    Failed(String),
    Fatal(Fatal),
    Stopped,
}

/// Connects once and drives the connection until it ends.
async fn connect_once(
    session: &mut Session,
    gateway_url: &str,
    stop: &mut watch::Receiver<bool>,
    observer: &mut dyn Observer,
) -> Attempt {
    observer.status(&Status::Connecting);
    let url = session.connect_url(gateway_url);
    let connected = tokio::select! {
        connected = connect(&url) => connected,
        _ = stop.changed() => return Attempt::Stopped,
    };
    let mut socket = match connected {
        Ok(socket) => socket,
        Err(reason) => return Attempt::Failed(reason),
    };
    let (end, reached_ready) = drive(&mut socket, session, stop, observer).await;
    match end {
        ConnectionEnd::Stopped => Attempt::Stopped,
        ConnectionEnd::Fatal(fatal) => Attempt::Fatal(fatal),
        ConnectionEnd::Reconnect(_) if reached_ready => {
            Attempt::Connected("the connection closed".to_owned())
        }
        ConnectionEnd::Reconnect(_) => Attempt::Failed("the connection closed".to_owned()),
    }
}

/// Asks `GET /gateway/bot` where to connect before an IDENTIFY, waiting out
/// an exhausted `session_start_limit`. `Ok(None)` when stopped meanwhile.
async fn prepare_identify(
    rest: &Rest,
    stop: &mut watch::Receiver<bool>,
    observer: &mut dyn Observer,
) -> Result<Option<String>, RestError> {
    let gateway = tokio::select! {
        gateway = rest.gateway_bot() => gateway?,
        _ = stop.changed() => return Ok(None),
    };
    let limit = gateway.session_start_limit;
    if limit.remaining == 0 {
        let wait = Duration::from_millis(limit.reset_after.max(1_000));
        observer.status(&Status::SessionLimit(wait));
        if sleep_or_stop(wait, stop).await {
            return Ok(None);
        }
    }
    Ok(Some(gateway.url))
}

/// Everything the client reports, for a consumer on another task or thread.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum Update {
    Status(Status),
    Event(Event),
}

/// Forwards updates into a bounded channel, so a separate inbound service
/// can consume Gateway events. When the consumer falls behind, updates are
/// dropped rather than stalling the heartbeat.
pub(crate) struct ChannelObserver(pub tokio::sync::mpsc::Sender<Update>);

impl Observer for ChannelObserver {
    fn status(&mut self, status: &Status) {
        let _ = self.0.try_send(Update::Status(status.clone()));
    }

    fn event(&mut self, event: &Event) {
        let _ = self.0.try_send(Update::Event(event.clone()));
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::time::Duration;

    use serde_json::{Value, json};
    use tokio::sync::watch;

    use super::{
        ConnectionEnd, Event, Fatal, Incoming, MAX_FRAME_BYTES, Observer, Reconnect, Session,
        Status, Step, Transport, backoff, drive,
    };
    use crate::discord::BotToken;

    const TOKEN: &str = "test.token.value";

    fn session() -> Session {
        Session::new(BotToken::parse(TOKEN).expect("token"))
    }

    fn frame(value: &Value) -> String {
        value.to_string()
    }

    fn hello(interval: u64) -> String {
        frame(&json!({"op": 10, "d": {"heartbeat_interval": interval}}))
    }

    fn ready() -> String {
        frame(&json!({
            "op": 0, "s": 1, "t": "READY",
            "d": {
                "session_id": "abc",
                "resume_gateway_url": "wss://resume.discord.gg",
                "user": {"id": "42", "username": "crumb", "global_name": "Crumb"},
                "guilds": [{"id": "g1", "unavailable": true}]
            }
        }))
    }

    fn sent(step: &Step) -> Value {
        match step {
            Step::Send(frame) => serde_json::from_str(frame.text()).expect("json frame"),
            other => panic!("expected a frame, got {other:?}"),
        }
    }

    #[test]
    fn hello_starts_heartbeats_and_identifies() {
        let mut session = session();
        let steps = session.on_text(&hello(41_250));
        assert!(
            matches!(steps[0], Step::Heartbeat(interval) if interval == Duration::from_millis(41_250))
        );
        let identify = sent(&steps[1]);
        assert_eq!(identify["op"], 2);
        assert_eq!(identify["d"]["token"], TOKEN);
        assert_eq!(identify["d"]["intents"], 37_377);
        assert!(!format!("{steps:?}").contains(TOKEN));
    }

    #[test]
    fn heartbeats_need_acks_or_the_connection_is_a_zombie() {
        let mut session = session();
        session.on_text(&ready());
        let beat = sent(&session.heartbeat_due());
        assert_eq!(beat, json!({"op": 1, "d": 1}));
        session.on_text(&frame(&json!({"op": 11})));
        assert!(matches!(session.heartbeat_due(), Step::Send(_)));
        assert!(matches!(
            session.heartbeat_due(),
            Step::Reconnect(Reconnect::Resume)
        ));
        // The server may ask for a beat at any time.
        assert_eq!(
            sent(&session.on_text(&frame(&json!({"op": 1})))[0])["op"],
            1
        );
    }

    #[test]
    fn a_dropped_connection_resumes() {
        let mut session = session();
        session.on_text(&hello(1_000));
        let steps = session.on_text(&ready());
        assert!(
            matches!(&steps[0], Step::Event(Event::Ready { bot_id, bot_name, guild_ids })
            if bot_id == "42" && bot_name == "Crumb" && guild_ids == &["g1".to_owned()])
        );
        session.on_text(&frame(
            &json!({"op": 0, "s": 5, "t": "TYPING_START", "d": {}}),
        ));
        assert!(matches!(
            session.on_close(Some(1006)),
            Step::Reconnect(Reconnect::Resume)
        ));
        assert_eq!(
            session.connect_url("wss://gateway.discord.gg"),
            "wss://resume.discord.gg/?v=10&encoding=json"
        );
        let steps = session.on_text(&hello(1_000));
        let resume = sent(&steps[1]);
        assert_eq!(resume["op"], 6);
        assert_eq!(resume["d"]["session_id"], "abc");
        assert_eq!(resume["d"]["seq"], 5);
    }

    #[test]
    fn reconnect_and_invalid_session_opcodes() {
        let mut session = session();
        session.on_text(&ready());
        assert!(matches!(
            session.on_text(&frame(&json!({"op": 7, "d": null})))[0],
            Step::Reconnect(Reconnect::Resume)
        ));
        assert!(matches!(
            session.on_text(&frame(&json!({"op": 9, "d": true})))[0],
            Step::Reconnect(Reconnect::Resume)
        ));
        assert!(matches!(
            session.on_text(&frame(&json!({"op": 9, "d": false})))[0],
            Step::Reconnect(Reconnect::Fresh)
        ));
        assert!(!session.can_resume());
        assert_eq!(
            session.connect_url("wss://gateway.discord.gg/"),
            "wss://gateway.discord.gg/?v=10&encoding=json"
        );
        assert_eq!(sent(&session.on_text(&hello(1_000))[1])["op"], 2);
    }

    #[test]
    fn close_codes() {
        let mut session = session();
        assert!(matches!(
            session.on_close(Some(4004)),
            Step::Fatal(Fatal::BadToken)
        ));
        assert!(matches!(
            session.on_close(Some(4013)),
            Step::Fatal(Fatal::Intents)
        ));
        assert!(matches!(
            session.on_close(Some(4014)),
            Step::Fatal(Fatal::Intents)
        ));
        assert!(matches!(
            session.on_close(Some(4011)),
            Step::Fatal(Fatal::Sharding)
        ));
        assert!(
            Fatal::Intents
                .to_string()
                .contains("enable Message Content Intent")
        );
        session.on_text(&ready());
        assert!(matches!(
            session.on_close(Some(4000)),
            Step::Reconnect(Reconnect::Resume)
        ));
        assert!(matches!(
            session.on_close(Some(4009)),
            Step::Reconnect(Reconnect::Fresh)
        ));
        assert!(!session.can_resume());
    }

    #[test]
    fn oversized_and_broken_frames_are_dropped() {
        let mut session = session();
        let huge = format!(
            "{{\"op\":0,\"s\":9,\"t\":\"MESSAGE_CREATE\",\"d\":{{\"content\":\"{}\"}}}}",
            "x".repeat(MAX_FRAME_BYTES)
        );
        assert!(session.on_text(&huge).is_empty());
        assert!(session.on_text("not json").is_empty());
        assert!(session.on_text(&frame(&json!({"op": 99}))).is_empty());
    }

    #[test]
    fn messages_and_guilds_are_parsed() {
        let mut session = session();
        let steps = session.on_text(&frame(&json!({
            "op": 0, "s": 2, "t": "MESSAGE_CREATE",
            "d": {
                "id": "m1", "channel_id": "c1", "guild_id": "g1", "content": "<@42> hi",
                "author": {"id": "u1", "username": "alice", "global_name": null},
                "member": {"nick": "Al"},
                "mentions": [{"id": "42"}]
            }
        })));
        let Step::Event(Event::Message(message)) = &steps[0] else {
            panic!("expected a message");
        };
        assert_eq!(message.author_name, "Al");
        assert_eq!(message.mention_ids, vec!["42".to_owned()]);
        assert!(!message.author_is_bot);
        let steps = session.on_text(&frame(&json!({
            "op": 0, "s": 3, "t": "GUILD_CREATE",
            "d": {"id": "g1", "name": "Home", "channels": [{"id": "c1", "name": "general"}], "threads": []}
        })));
        let Step::Event(Event::GuildAvailable(guild)) = &steps[0] else {
            panic!("expected a guild");
        };
        assert_eq!(
            guild.channels,
            vec![("c1".to_owned(), "general".to_owned())]
        );
        let steps = session.on_text(&frame(
            &json!({"op": 0, "s": 4, "t": "INTERACTION_CREATE", "d": {"id": "i1"}}),
        ));
        assert!(matches!(&steps[0], Step::Event(Event::Interaction { id }) if id == "i1"));
    }

    #[test]
    fn backoff_doubles_with_jitter_and_caps() {
        assert_eq!(backoff(0, 0.0), Duration::from_millis(500));
        assert_eq!(backoff(1, 0.0), Duration::from_secs(1));
        assert!(backoff(0, 0.999) < Duration::from_secs(1));
        assert_eq!(backoff(30, 0.0), Duration::from_secs(150));
        assert!(backoff(30, 0.999) <= Duration::from_mins(5));
        assert!(backoff(u32::MAX, 0.5) <= Duration::from_mins(5));
    }

    /// Replays frames, records what is sent, then reports a close or hangs.
    struct FakeTransport {
        incoming: VecDeque<Incoming>,
        hang_when_empty: bool,
        sent: Vec<String>,
        closed_with: Option<u16>,
    }

    impl FakeTransport {
        fn new(frames: &[String], hang_when_empty: bool) -> Self {
            Self {
                incoming: frames.iter().cloned().map(Incoming::Text).collect(),
                hang_when_empty,
                sent: Vec::new(),
                closed_with: None,
            }
        }

        fn sent_ops(&self) -> Vec<u64> {
            self.sent
                .iter()
                .filter_map(|text| serde_json::from_str::<Value>(text).ok())
                .filter_map(|value| value["op"].as_u64())
                .collect()
        }
    }

    impl Transport for FakeTransport {
        fn send(&mut self, text: &str) -> impl Future<Output = bool> {
            self.sent.push(text.to_owned());
            std::future::ready(true)
        }

        async fn next(&mut self) -> Incoming {
            match self.incoming.pop_front() {
                Some(incoming) => incoming,
                None if self.hang_when_empty => std::future::pending().await,
                None => Incoming::Closed(None),
            }
        }

        async fn close(&mut self, code: u16) {
            self.closed_with = Some(code);
        }
    }

    #[derive(Default)]
    struct Recorder {
        statuses: Vec<Status>,
        events: Vec<Event>,
    }

    impl Observer for Recorder {
        fn status(&mut self, status: &Status) {
            self.statuses.push(status.clone());
        }

        fn event(&mut self, event: &Event) {
            self.events.push(event.clone());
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
    fn drive_identifies_then_resumes_after_a_drop() {
        let mut session = session();
        let (_stop_sender, mut stop) = watch::channel(false);
        let mut recorder = Recorder::default();
        let mut first = FakeTransport::new(&[hello(41_250), ready()], false);
        let (end, connected) = block_on(drive(&mut first, &mut session, &mut stop, &mut recorder));
        assert_eq!(end, ConnectionEnd::Reconnect(Reconnect::Resume));
        assert!(connected);
        assert_eq!(first.sent_ops(), vec![2]);
        assert_eq!(recorder.statuses, vec![Status::Connected]);

        let resumed = frame(&json!({"op": 0, "s": 2, "t": "RESUMED", "d": null}));
        let mut second = FakeTransport::new(&[hello(41_250), resumed], false);
        let (_, connected) = block_on(drive(&mut second, &mut session, &mut stop, &mut recorder));
        assert!(connected);
        assert_eq!(second.sent_ops(), vec![6]);
        assert!(recorder.events.contains(&Event::Resumed));
    }

    #[test]
    fn drive_reconnects_a_zombie_connection() {
        let mut session = session();
        let (_stop_sender, mut stop) = watch::channel(false);
        let mut recorder = Recorder::default();
        let mut transport = FakeTransport::new(&[hello(5), ready()], true);
        let (end, _) = block_on(drive(
            &mut transport,
            &mut session,
            &mut stop,
            &mut recorder,
        ));
        assert_eq!(end, ConnectionEnd::Reconnect(Reconnect::Resume));
        // IDENTIFY, one unanswered heartbeat, then the resumable close.
        assert_eq!(transport.sent_ops(), vec![2, 1]);
        assert_eq!(transport.closed_with, Some(4000));
    }

    #[test]
    fn drive_obeys_reconnect_and_fatal_closes() {
        let mut session = session();
        let (_stop_sender, mut stop) = watch::channel(false);
        let mut recorder = Recorder::default();
        let reconnect = frame(&json!({"op": 7, "d": null}));
        let mut transport = FakeTransport::new(&[hello(41_250), ready(), reconnect], true);
        let (end, _) = block_on(drive(
            &mut transport,
            &mut session,
            &mut stop,
            &mut recorder,
        ));
        assert_eq!(end, ConnectionEnd::Reconnect(Reconnect::Resume));
        assert_eq!(transport.closed_with, Some(4000));

        let mut transport = FakeTransport::new(&[hello(41_250)], false);
        transport.incoming.push_back(Incoming::Closed(Some(4014)));
        let (end, connected) = block_on(drive(
            &mut transport,
            &mut session,
            &mut stop,
            &mut recorder,
        ));
        assert_eq!(end, ConnectionEnd::Fatal(Fatal::Intents));
        assert!(!connected);
    }

    #[test]
    fn drive_stops_cleanly() {
        let mut session = session();
        let (stop_sender, mut stop) = watch::channel(false);
        let mut recorder = Recorder::default();
        let mut transport = FakeTransport::new(&[], true);
        stop_sender.send(true).expect("receiver alive");
        let (end, _) = block_on(drive(
            &mut transport,
            &mut session,
            &mut stop,
            &mut recorder,
        ));
        assert_eq!(end, ConnectionEnd::Stopped);
        assert_eq!(transport.closed_with, Some(1000));
    }
}
