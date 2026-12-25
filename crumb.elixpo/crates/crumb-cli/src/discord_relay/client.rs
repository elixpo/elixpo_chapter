//! The relay WebSocket client, shared by the bot and user roles.
//!
//! It signs in with the crumb.elixpo access token (`Authorization: Bearer`
//! on the upgrade), sends the role's `hello` (again whenever it changes),
//! sends the exact `{"type":"ping"}` every [`PING_EVERY`], and passes
//! messages between the socket and the role through a [`Pipe`]. TLS, the
//! socket and the backoff are the Gateway client's (`discord::gateway`).
//!
//! - 4001 or a 401 on the upgrade: refresh the sign-in and reconnect.
//! - 4003 (bot taken), 4004 (too many bots), 4002 and `unsupported_protocol`:
//!   stop with one clear notice ([`RelayFatal`]).
//! - 4005 (replaced by a newer connection of the same bot): stop quietly.
//! - Anything else: reconnect with jittered backoff, 1 s doubling to 5 min.

use std::fmt;
use std::time::Duration;

use crumb_auth::SecretString;
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::handshake::client::Request;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::http::header::AUTHORIZATION;
use url::Url;
use zeroize::Zeroizing;

use super::protocol::{MAX_RECEIVE_BYTES, Message, PING, decode, encode};
use crate::discord::gateway::{self, Incoming, OpenError, Transport};
use crate::discord::jitter;

/// How often the keepalive goes out.
pub(crate) const PING_EVERY: Duration = Duration::from_secs(30);
/// The close code Crumb sends when it stops.
const NORMAL_CLOSE: u16 = 1000;

/// Why the client stopped for good.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum RelayFatal {
    /// No crumb.elixpo account is signed in on this computer.
    SignedOut,
    /// 4003: the bot id is bound to another crumb.elixpo account.
    BotTaken,
    /// 4004: the account already has two other bots connected.
    TooManyBots,
    /// 4002: the relay refused the `hello`.
    Protocol,
    /// `unsupported_protocol`: the relay doesn't speak protocol 2.
    UnsupportedProtocol,
    /// 4005: a newer connection of the same bot took over. Quiet.
    Replaced,
}

impl RelayFatal {
    /// Whether the user needs to hear about it.
    pub(crate) fn is_quiet(self) -> bool {
        self == Self::Replaced
    }
}

impl fmt::Display for RelayFatal {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::SignedOut => {
                "the Discord relay needs your crumb.elixpo sign-in; run `/auth login`"
            }
            Self::BotTaken => {
                "this bot is registered to another crumb.elixpo account on the relay, so routing is off"
            }
            Self::TooManyBots => {
                "your crumb.elixpo account already has two other bots on the relay; stop one, then restart this one"
            }
            Self::Protocol => "the Discord relay refused this client; update Crumb",
            Self::UnsupportedProtocol => {
                "the Discord relay doesn't accept relay protocol 2; update Crumb"
            }
            Self::Replaced => "a newer connection of this bot replaced this one",
        })
    }
}

/// What the client is doing, for notices and `serve` logs.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum RelayStatus {
    Connecting,
    /// `hello_ok` arrived.
    Connected,
    /// Waiting to reconnect; `reason` is short and has no secrets.
    Retrying {
        delay: Duration,
        reason: String,
    },
}

/// How one connection ended.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum End {
    Stopped,
    /// 4001, or a 401 on the upgrade: refresh the sign-in first.
    Refresh,
    Fatal(RelayFatal),
    /// Reconnect after a backoff. `connected` when it got to `hello_ok`,
    /// which resets the backoff.
    Retry {
        reason: String,
        connected: bool,
    },
}

/// What a close code means. `connected` says whether `hello_ok` arrived.
pub(crate) fn close_end(code: Option<u16>, connected: bool) -> End {
    match code {
        Some(4001) => End::Refresh,
        Some(4002) => End::Fatal(RelayFatal::Protocol),
        Some(4003) => End::Fatal(RelayFatal::BotTaken),
        Some(4004) => End::Fatal(RelayFatal::TooManyBots),
        Some(4005) => End::Fatal(RelayFatal::Replaced),
        Some(1011) => End::Retry {
            reason: "the Discord relay is unavailable".to_owned(),
            connected,
        },
        _ => End::Retry {
            reason: "the Discord relay connection closed".to_owned(),
            connected,
        },
    }
}

/// The channels between the client and a role.
pub(crate) struct Pipe {
    /// The role's current `hello`; `None` until it has one (a bot waits for
    /// Discord's READY).
    pub hello: watch::Receiver<Option<Message>>,
    /// Messages the role wants sent.
    pub outbox: mpsc::Receiver<Message>,
    /// Messages from the relay for the role.
    pub inbox: mpsc::Sender<Message>,
}

/// Why no token could be had.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum TokenError {
    SignedOut,
    /// Try again later; short and without secrets.
    Failed(String),
}

/// Where the crumb.elixpo access token comes from, so tests can fake it.
pub(crate) trait TokenSource {
    /// A token; with `refresh`, a newly fetched one.
    async fn token(&mut self, refresh: bool) -> Result<SecretString, TokenError>;
}

/// The real token source: the saved crumb.elixpo sign-in in the OS
/// credential store, refreshed through Accounts. The access token is kept
/// in memory only.
#[derive(Default)]
pub(crate) struct AccountTokens {
    cached: Option<SecretString>,
}

impl TokenSource for AccountTokens {
    async fn token(&mut self, refresh: bool) -> Result<SecretString, TokenError> {
        if !refresh && let Some(token) = &self.cached {
            return Ok(SecretString::new(token.expose()));
        }
        self.cached = None;
        let fetched = off_runtime(|| {
            let store = crumb_auth::OsCredentialStore::account().map_err(|_| {
                TokenError::Failed("the credential store is unavailable".to_owned())
            })?;
            match crate::device_auth::account_access_token(&store) {
                Ok(Some(token)) => Ok(token),
                Ok(None) => Err(TokenError::SignedOut),
                // The top-level message only: short and without secrets.
                Err(error) => Err(TokenError::Failed(error.to_string())),
            }
        })
        .await
        .unwrap_or_else(|| {
            Err(TokenError::Failed(
                "could not start a worker thread".to_owned(),
            ))
        })?;
        self.cached = Some(SecretString::new(fetched.expose()));
        Ok(fetched)
    }
}

/// Runs blocking work (the blocking HTTP client, a model turn) on its own
/// thread and waits for it without blocking the runtime. `None` when the
/// thread could not start or panicked.
pub(crate) async fn off_runtime<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let spawned = std::thread::Builder::new()
        .name("crumb-relay-work".to_owned())
        .spawn(move || {
            let _ = sender.send(work());
        });
    if spawned.is_err() {
        return None;
    }
    receiver.await.ok()
}

/// The upgrade request with the access token as a sensitive header.
fn relay_request(url: &Url, token: &SecretString) -> Result<Request, String> {
    let mut request = url
        .as_str()
        .into_client_request()
        .map_err(|_| "the Discord relay URL cannot be used".to_owned())?;
    let header = Zeroizing::new(format!("Bearer {}", token.expose()));
    let mut value = HeaderValue::from_str(&header)
        .map_err(|_| "the crumb.elixpo sign-in is malformed".to_owned())?;
    value.set_sensitive(true);
    request.headers_mut().insert(AUTHORIZATION, value);
    Ok(request)
}

enum Wake {
    Incoming(Incoming),
    Ping,
    Outgoing(Option<Message>),
    Hello(bool),
    Stop,
}

/// Sends one message; `false` when the socket is broken. A message over the
/// frame limit is dropped (the role clips text before it gets here).
async fn send<T: Transport>(transport: &mut T, message: &Message) -> bool {
    match encode(message) {
        Ok(text) => transport.send(&text).await,
        Err(_) => true,
    }
}

fn broken() -> End {
    End::Retry {
        reason: "the Discord relay connection broke".to_owned(),
        connected: false,
    }
}

/// Runs one connection: sends `hello`, then passes messages both ways and
/// keeps it alive until it closes or `stop` fires.
pub(crate) async fn drive<T: Transport>(
    transport: &mut T,
    pipe: &mut Pipe,
    stop: &mut watch::Receiver<bool>,
    status: &mut dyn FnMut(RelayStatus),
) -> End {
    drive_with(transport, pipe, stop, status, PING_EVERY).await
}

/// [`drive`] with another keepalive interval, for tests.
pub(crate) async fn drive_with<T: Transport>(
    transport: &mut T,
    pipe: &mut Pipe,
    stop: &mut watch::Receiver<bool>,
    status: &mut dyn FnMut(RelayStatus),
    ping_every: Duration,
) -> End {
    let hello = pipe.hello.borrow_and_update().clone();
    if let Some(hello) = hello
        && !send(transport, &hello).await
    {
        return broken();
    }
    let mut ping = tokio::time::interval_at(Instant::now() + ping_every, ping_every);
    let mut connected = false;
    loop {
        let wake = tokio::select! {
            incoming = transport.next() => Wake::Incoming(incoming),
            _ = ping.tick() => Wake::Ping,
            outgoing = pipe.outbox.recv() => Wake::Outgoing(outgoing),
            changed = pipe.hello.changed() => Wake::Hello(changed.is_ok()),
            _ = stop.changed() => Wake::Stop,
        };
        match wake {
            Wake::Incoming(Incoming::Text(text)) => {
                let Some(message) = decode(&text) else {
                    continue;
                };
                match &message {
                    Message::Pong => continue,
                    Message::Error { code, .. } if code == "unsupported_protocol" => {
                        transport.close(NORMAL_CLOSE).await;
                        return End::Fatal(RelayFatal::UnsupportedProtocol);
                    }
                    Message::HelloOk { .. } => {
                        connected = true;
                        status(RelayStatus::Connected);
                    }
                    _ => {}
                }
                // A role that falls far behind loses messages rather than
                // stalling the keepalive.
                let _ = pipe.inbox.try_send(message);
            }
            Wake::Incoming(Incoming::Closed(code)) => return close_end(code, connected),
            Wake::Ping => {
                if !transport.send(PING).await {
                    return broken();
                }
            }
            Wake::Outgoing(Some(message)) => {
                if !send(transport, &message).await {
                    return broken();
                }
            }
            Wake::Hello(true) => {
                let hello = pipe.hello.borrow_and_update().clone();
                if let Some(hello) = hello
                    && !send(transport, &hello).await
                {
                    return broken();
                }
            }
            Wake::Outgoing(None) | Wake::Hello(false) | Wake::Stop => {
                transport.close(NORMAL_CLOSE).await;
                return End::Stopped;
            }
        }
    }
}

/// Waits until the role has a `hello`; `false` when stopped first.
async fn wait_for_hello(pipe: &mut Pipe, stop: &mut watch::Receiver<bool>) -> bool {
    loop {
        if *stop.borrow() {
            return false;
        }
        if pipe.hello.borrow_and_update().is_some() {
            return true;
        }
        tokio::select! {
            changed = pipe.hello.changed() => {
                if changed.is_err() {
                    return false;
                }
            }
            _ = stop.changed() => return false,
        }
    }
}

/// Sleeps for `delay` unless `stop` fires first; `true` when stopped.
async fn sleep_or_stop(delay: Duration, stop: &mut watch::Receiver<bool>) -> bool {
    tokio::select! {
        () = tokio::time::sleep(delay) => false,
        _ = stop.changed() => true,
    }
}

/// Connects once with `token` and drives the connection.
async fn connect_once(
    url: &Url,
    token: &SecretString,
    pipe: &mut Pipe,
    stop: &mut watch::Receiver<bool>,
    status: &mut dyn FnMut(RelayStatus),
) -> End {
    let request = match relay_request(url, token) {
        Ok(request) => request,
        Err(reason) => {
            return End::Retry {
                reason,
                connected: false,
            };
        }
    };
    let opened = tokio::select! {
        opened = gateway::open_socket(request, MAX_RECEIVE_BYTES) => opened,
        _ = stop.changed() => return End::Stopped,
    };
    match opened {
        Ok(mut socket) => drive(&mut socket, pipe, stop, status).await,
        Err(OpenError::Status(401)) => End::Refresh,
        Err(OpenError::Status(429)) => End::Retry {
            reason: "your account has too many Crumb connections to the relay".to_owned(),
            connected: false,
        },
        Err(error) => End::Retry {
            reason: format!("could not reach the Discord relay ({error})"),
            connected: false,
        },
    }
}

/// Keeps a role connected until `stop` fires (`Ok`) or the relay refuses it
/// for good (`Err`).
///
/// # Errors
///
/// Returns the [`RelayFatal`] reason.
pub(crate) async fn run<S: TokenSource>(
    url: &Url,
    tokens: &mut S,
    pipe: &mut Pipe,
    stop: &mut watch::Receiver<bool>,
    status: &mut dyn FnMut(RelayStatus),
) -> Result<(), RelayFatal> {
    let mut attempt = 0_u32;
    let mut refresh = false;
    loop {
        if !wait_for_hello(pipe, stop).await {
            return Ok(());
        }
        status(RelayStatus::Connecting);
        let token = tokio::select! {
            token = tokens.token(refresh) => token,
            _ = stop.changed() => return Ok(()),
        };
        refresh = false;
        let reason = match token {
            Err(TokenError::SignedOut) => return Err(RelayFatal::SignedOut),
            Err(TokenError::Failed(reason)) => reason,
            Ok(token) => match connect_once(url, &token, pipe, stop, status).await {
                End::Stopped => return Ok(()),
                End::Fatal(fatal) => return Err(fatal),
                End::Refresh => {
                    refresh = true;
                    "the relay sign-in expired".to_owned()
                }
                End::Retry { reason, connected } => {
                    if connected {
                        attempt = 0;
                    }
                    reason
                }
            },
        };
        let delay = gateway::backoff(attempt, jitter());
        attempt = attempt.saturating_add(1);
        status(RelayStatus::Retrying { delay, reason });
        if sleep_or_stop(delay, stop).await {
            return Ok(());
        }
    }
}
