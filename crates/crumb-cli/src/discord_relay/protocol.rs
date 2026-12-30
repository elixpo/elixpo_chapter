//! Relay protocol version 2 (`workers/discord-bot/PROTOCOL.md`, #574) as
//! Rust types: one JSON object per text frame, tagged by `type`.
//!
//! [`encode`] refuses frames over [`MAX_SEND_BYTES`]; [`decode`] ignores
//! frames over [`MAX_RECEIVE_BYTES`], unreadable JSON and unknown types.
//! Unknown fields are ignored. Every Discord string in these messages
//! (`content`, `context`, names, draft text) is untrusted data.

use serde::{Deserialize, Serialize};

/// The protocol version this client speaks.
pub(crate) const PROTOCOL: u8 = 2;
/// The largest frame the relay accepts (64 KiB of UTF-8).
pub(crate) const MAX_SEND_BYTES: usize = 65_536;
/// The largest frame Crumb reads. The relay can add a little to a frame it
/// forwards, and PROTOCOL.md asks clients to accept at least 128 KiB.
pub(crate) const MAX_RECEIVE_BYTES: usize = 256 * 1024;
/// `content` of a `route`, in characters.
pub(crate) const MAX_CONTENT_CHARS: usize = 4000;
/// Entries of `context`.
pub(crate) const MAX_CONTEXT: usize = 50;
/// `text` of `post`, `request_buttons` and `button` (Discord's limit).
pub(crate) const MAX_TEXT_CHARS: usize = 2000;
/// `guild_name` and `channel_name`.
pub(crate) const MAX_NAME_CHARS: usize = 100;
/// `guild_ids` of a bot `hello`.
pub(crate) const MAX_GUILDS: usize = 100;
/// The exact keepalive frame, which the relay's runtime answers without
/// waking the relay.
pub(crate) const PING: &str = r#"{"type":"ping"}"#;

/// Which end of the relay a connection is.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Role {
    #[default]
    User,
    Bot,
}

/// Why a `route` was sent.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum RouteKind {
    Mention,
    Dm,
    Slash,
}

/// What a `route_result` says happened.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RouteStatus {
    Delivered,
    Offline,
    Unlinked,
    RateLimited,
    Duplicate,
    Unavailable,
    /// A status a newer relay added.
    #[serde(other)]
    Unknown,
}

/// A press on the approval buttons the bot DMs.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ButtonAction {
    Approve,
    Edit,
    Reject,
}

/// One recent message in `context`, oldest first.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct ContextEntry {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub author_id: String,
    #[serde(default)]
    pub author_name: String,
    #[serde(default)]
    pub content: String,
}

/// The bot that routed an `event`, with the names it sent. The relay does
/// not check the names.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct ViaBot {
    pub bot_user_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guild_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_name: Option<String>,
}

/// `route` (bot → relay).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct Route {
    pub request_id: String,
    pub bot_user_id: String,
    pub kind: RouteKind,
    pub discord_user_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guild_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guild_name: Option<String>,
    pub channel_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_name: Option<String>,
    pub message_id: String,
    pub content: String,
    #[serde(default)]
    pub context: Vec<ContextEntry>,
}

/// `event` (relay → user).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct RoutedEvent {
    pub request_id: String,
    pub kind: RouteKind,
    pub discord_user_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guild_id: Option<String>,
    pub channel_id: String,
    pub message_id: String,
    pub content: String,
    #[serde(default)]
    pub context: Vec<ContextEntry>,
    pub via_bot: ViaBot,
}

/// Every protocol-2 message, in both directions.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum Message {
    Hello {
        protocol: u8,
        #[serde(default)]
        role: Role,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bot_user_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        guild_ids: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        device: Option<String>,
    },
    HelloOk {
        #[serde(default)]
        protocol: u8,
        #[serde(default)]
        role: Role,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        discord_linked: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bot_user_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        guilds: Option<u32>,
    },
    Ping,
    Pong,
    Route(Box<Route>),
    RouteResult {
        request_id: String,
        status: RouteStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        devices: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        link_url: Option<String>,
    },
    Event(Box<RoutedEvent>),
    /// The bot receives it without `text`: the draft stays with the user.
    Draft {
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
    RequestButtons {
        request_id: String,
        text: String,
    },
    Button {
        request_id: String,
        action: ButtonAction,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
    Post {
        request_id: String,
        text: String,
    },
    PostResult {
        request_id: String,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Cancel {
        request_id: String,
    },
    Error {
        code: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
    },
}

/// Why a message was not sent.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum EncodeError {
    /// Over [`MAX_SEND_BYTES`]; the relay would close with 1009.
    TooLarge,
    Serialize,
}

/// One frame for the relay.
///
/// # Errors
///
/// Fails when the frame would be over [`MAX_SEND_BYTES`].
pub(crate) fn encode(message: &Message) -> Result<String, EncodeError> {
    if matches!(message, Message::Ping) {
        return Ok(PING.to_owned());
    }
    let text = serde_json::to_string(message).map_err(|_| EncodeError::Serialize)?;
    if text.len() > MAX_SEND_BYTES {
        return Err(EncodeError::TooLarge);
    }
    Ok(text)
}

/// A frame from the relay; `None` when it is too big, not JSON, or of a
/// type this client doesn't know.
pub(crate) fn decode(text: &str) -> Option<Message> {
    if text.len() > MAX_RECEIVE_BYTES {
        return None;
    }
    serde_json::from_str(text).ok()
}

/// Whether `id` is a request id the protocol accepts: 8–64 characters of
/// `[A-Za-z0-9_-]`.
pub(crate) fn valid_request_id(id: &str) -> bool {
    (8..=64).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

/// Whether `id` is a Discord id: decimal digits.
pub(crate) fn valid_discord_id(id: &str) -> bool {
    (1..=20).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit())
}

/// A fresh request id in the UUID v4 layout. Ids only need to be unique and
/// hard to guess, not secret, so the standard library's randomly keyed
/// hasher, a counter and the clock are enough.
pub(crate) fn request_id() -> String {
    use std::hash::{BuildHasher, Hasher};
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let count = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_nanos());
    let half = |salt: u64| {
        let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
        hasher.write_u128(nanos);
        hasher.write_u64(count);
        hasher.write_u64(salt);
        hasher.finish()
    };
    let bits = (u128::from(half(1)) << 64) | u128::from(half(2));
    // Version 4, RFC 4122 variant.
    let bits = (bits & !(0xF_u128 << 76) & !(0x3_u128 << 62)) | (0x4_u128 << 76) | (0x2_u128 << 62);
    let hex = format!("{bits:032x}");
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

/// At most `limit` characters of `text`, cut on a character boundary.
pub(crate) fn clip(text: &str, limit: usize) -> String {
    match text.char_indices().nth(limit) {
        Some((end, _)) => text[..end].to_owned(),
        None => text.to_owned(),
    }
}

/// Text a `post` or `request_buttons` may carry: some non-space character
/// and at most [`MAX_TEXT_CHARS`] characters.
pub(crate) fn postable(text: &str) -> bool {
    !text.trim().is_empty() && text.chars().count() <= MAX_TEXT_CHARS
}

/// `route` made to fit in one frame of [`MAX_SEND_BYTES`]: the oldest
/// context entries go first, then the content is shortened. Names are cut
/// to [`MAX_NAME_CHARS`] and the context to [`MAX_CONTEXT`] entries.
pub(crate) fn fit_route(mut route: Route) -> Option<Route> {
    route.content = clip(&route.content, MAX_CONTENT_CHARS);
    route.guild_name = route.guild_name.map(|name| clip(&name, MAX_NAME_CHARS));
    route.channel_name = route.channel_name.map(|name| clip(&name, MAX_NAME_CHARS));
    if route.context.len() > MAX_CONTEXT {
        let extra = route.context.len() - MAX_CONTEXT;
        route.context = route.context.split_off(extra);
    }
    loop {
        let message = Message::Route(Box::new(route));
        let encoded = encode(&message);
        let Message::Route(boxed) = message else {
            return None;
        };
        route = *boxed;
        match encoded {
            Ok(_) => return Some(route),
            Err(EncodeError::Serialize) => return None,
            Err(EncodeError::TooLarge) if !route.context.is_empty() => {
                route.context.remove(0);
            }
            Err(EncodeError::TooLarge) => {
                let half = route.content.chars().count() / 2;
                if half == 0 {
                    return None;
                }
                route.content = clip(&route.content, half);
            }
        }
    }
}
