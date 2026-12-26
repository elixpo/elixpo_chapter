//! Crumb as the user's own Discord bot (#572).
//!
//! Each server owner creates a Discord application, stores its bot token
//! with `crumb discord login` and runs `crumb discord serve`, or lets the
//! interactive shell hold the connection as a background job. Crumb itself
//! holds the Gateway connection, and turns run on the owner's own Crumb.
//!
//! - [`gateway`]: the Gateway v10 client (heartbeats, resume, backoff).
//! - [`rest`]: the REST calls, and [`bridge`]: the same behind the traits
//!   of the agent tools and the inbound service.
//! - [`config`]: `.crumb/discord.json`, its one schema and strict loader.
//! - [`bot`]: the Gateway client, inbound turns, rules and digests in one
//!   loop, for `serve` and the shell job.
//! - [`store`]: where the token reference and the autostart preference live.
//! - [`command`]: `crumb discord …`.
//! - [`shell`]: the background job, its notices and `/discord`.
//! - [`file_lock`]: the lock file for state two processes share.
//! - [`instance_lock`]: one running bot per token.

pub(crate) mod bot;
pub(crate) mod bridge;
pub(crate) mod command;
pub(crate) mod config;
#[cfg(test)]
mod e2e_tests;
pub(crate) mod file_lock;
pub(crate) mod gateway;
pub(crate) mod instance_lock;
pub(crate) mod rest;
pub(crate) mod shell;
pub(crate) mod store;

use std::fmt;

use crumb_auth::SecretString;

/// Gateway intents Crumb asks for: `GUILDS`, `GUILD_MESSAGES`,
/// `DIRECT_MESSAGES` and `MESSAGE_CONTENT`. Message Content is privileged and
/// must be switched on in the Developer Portal.
pub(crate) const INTENTS: u64 = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

/// Permission bits the invite link asks for.
const PERMISSION_BITS: &[(u32, &str)] = &[
    (10, "View Channels"),
    (11, "Send Messages"),
    (14, "Embed Links"),
    (16, "Read Message History"),
    (35, "Create Public Threads"),
    (38, "Send Messages in Threads"),
];

/// The permissions integer of the invite link: the sum of
/// [`PERMISSION_BITS`].
pub(crate) const INVITE_PERMISSIONS: u64 = 309_237_730_304;

/// Where a Discord application is created and its bot configured.
pub(crate) const DEVELOPER_PORTAL_URL: &str = "https://discord.com/developers/applications";

/// The invite link that adds the bot to a server with [`INVITE_PERMISSIONS`].
pub(crate) fn invite_url(application_id: &str) -> String {
    format!(
        "https://discord.com/oauth2/authorize?client_id={application_id}&scope=bot%20applications.commands&permissions={INVITE_PERMISSIONS}"
    )
}

/// The names of the permissions the invite link asks for.
pub(crate) fn invite_permission_names() -> String {
    PERMISSION_BITS
        .iter()
        .map(|(_, name)| *name)
        .collect::<Vec<_>>()
        .join(", ")
}

/// A Discord bot token. It is never printed: `Debug` is redacted, and the
/// value is zeroed when dropped.
pub(crate) struct BotToken(SecretString);

impl BotToken {
    /// Accepts a pasted token, tolerating surrounding space and a leading
    /// `Bot ` that some guides include. `None` when it cannot be a token.
    pub(crate) fn parse(input: &str) -> Option<Self> {
        let trimmed = input.trim();
        let token = trimmed.strip_prefix("Bot ").unwrap_or(trimmed).trim();
        let plausible = !token.is_empty()
            && token.len() <= 256
            && token
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'));
        plausible.then(|| Self(SecretString::new(token)))
    }

    /// The token itself, only for the `Authorization` header, IDENTIFY,
    /// RESUME and the credential store.
    pub(crate) fn expose(&self) -> &str {
        self.0.expose()
    }
}

impl Clone for BotToken {
    fn clone(&self) -> Self {
        Self(SecretString::new(self.expose()))
    }
}

impl fmt::Debug for BotToken {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("BotToken([REDACTED])")
    }
}

/// The parts of a `MESSAGE_CREATE` event that milestone 1 looks at.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct MessageInfo {
    pub id: String,
    pub channel_id: String,
    /// `None` for a DM.
    pub guild_id: Option<String>,
    pub author_id: String,
    /// The author's display name, or their username.
    pub author_name: String,
    pub author_is_bot: bool,
    pub webhook_id: Option<String>,
    /// Users mentioned in the message, by id.
    pub mention_ids: Vec<String>,
    pub content: String,
}

/// Why a message is worth a notice.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Attention {
    Mention,
    DirectMessage,
}

/// Whether a message mentions the bot or is a DM to it, from a person:
/// bots, webhooks and the bot itself are ignored.
pub(crate) fn attention(message: &MessageInfo, bot_id: &str) -> Option<Attention> {
    if message.author_is_bot || message.webhook_id.is_some() || message.author_id == bot_id {
        return None;
    }
    if message.guild_id.is_none() {
        return Some(Attention::DirectMessage);
    }
    message
        .mention_ids
        .iter()
        .any(|id| id == bot_id)
        .then_some(Attention::Mention)
}

/// How much of a message a notice quotes.
const NOTICE_QUOTE_CHARS: usize = 80;
/// The longest name a notice shows.
const NOTICE_NAME_CHARS: usize = 32;

/// One line for the terminal, such as
/// `Discord: @alice mentioned Crumb in #general — "first 80 chars…"`.
/// Every Discord string is stripped of terminal controls, put on one line
/// and shortened.
pub(crate) fn notice_text(
    attention: Attention,
    author: &str,
    bot_name: &str,
    channel_name: Option<&str>,
    content: &str,
) -> String {
    let author = one_line(author, NOTICE_NAME_CHARS);
    let bot = one_line(bot_name, NOTICE_NAME_CHARS);
    let quote = one_line(content, NOTICE_QUOTE_CHARS);
    let what = match (attention, channel_name) {
        (Attention::DirectMessage, _) => format!("sent {bot} a DM"),
        (Attention::Mention, Some(channel)) => format!(
            "mentioned {bot} in #{}",
            one_line(channel, NOTICE_NAME_CHARS)
        ),
        (Attention::Mention, None) => format!("mentioned {bot}"),
    };
    if quote.is_empty() {
        format!("Discord: @{author} {what}")
    } else {
        format!("Discord: @{author} {what} — \"{quote}\"")
    }
}

/// Strips terminal controls, folds whitespace (newlines included) into
/// single spaces and keeps at most `limit` characters, ending with `…` when
/// shortened.
pub(crate) fn one_line(text: &str, limit: usize) -> String {
    let clean = crate::sanitize_terminal_text(text, false);
    let folded = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    if folded.chars().count() <= limit {
        return folded;
    }
    let mut shortened = folded
        .chars()
        .take(limit.saturating_sub(1))
        .collect::<String>();
    shortened.truncate(shortened.trim_end().len());
    shortened.push('…');
    shortened
}

/// A number in `[0, 1)` for heartbeat and backoff jitter. Jitter needs no
/// cryptographic quality, so the standard library's randomly keyed hasher
/// is enough.
#[allow(clippy::cast_precision_loss)]
pub(crate) fn jitter() -> f64 {
    use std::hash::{BuildHasher, Hasher};
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_nanos()),
    );
    // The top 53 bits fill an f64 mantissa exactly.
    (hasher.finish() >> 11) as f64 / (1_u64 << 53) as f64
}

#[cfg(test)]
mod tests {
    use super::{
        Attention, BotToken, INTENTS, INVITE_PERMISSIONS, MessageInfo, PERMISSION_BITS, attention,
        invite_url, jitter, notice_text, one_line,
    };

    #[test]
    fn invite_permissions_match_their_bits() {
        let computed = PERMISSION_BITS
            .iter()
            .fold(0_u64, |bits, (bit, _)| bits | (1_u64 << bit));
        assert_eq!(computed, INVITE_PERMISSIONS);
        assert_eq!(INVITE_PERMISSIONS, 309_237_730_304);
        assert_eq!(
            invite_url("123"),
            "https://discord.com/oauth2/authorize?client_id=123&scope=bot%20applications.commands&permissions=309237730304"
        );
    }

    #[test]
    fn intents_are_guilds_messages_dms_and_content() {
        assert_eq!(INTENTS, 1 + 512 + 4096 + 32768);
    }

    #[test]
    fn token_debug_is_redacted() {
        let token = BotToken::parse("  Bot MTIz.abc-DEF_ghi  ").expect("plausible token");
        assert_eq!(token.expose(), "MTIz.abc-DEF_ghi");
        let shown = format!("{token:?} {:?}", token.clone());
        assert!(!shown.contains("MTIz"));
        assert!(shown.contains("REDACTED"));
        assert!(BotToken::parse("").is_none());
        assert!(BotToken::parse("two words").is_none());
        assert!(BotToken::parse("bad\u{1b}[31m").is_none());
    }

    fn message() -> MessageInfo {
        MessageInfo {
            id: "m1".to_owned(),
            channel_id: "c1".to_owned(),
            guild_id: Some("g1".to_owned()),
            author_id: "u1".to_owned(),
            author_name: "alice".to_owned(),
            mention_ids: vec!["bot".to_owned()],
            content: "<@bot> hi".to_owned(),
            ..MessageInfo::default()
        }
    }

    #[test]
    fn mentions_and_dms_from_people_need_attention() {
        assert_eq!(attention(&message(), "bot"), Some(Attention::Mention));
        let dm = MessageInfo {
            guild_id: None,
            mention_ids: Vec::new(),
            ..message()
        };
        assert_eq!(attention(&dm, "bot"), Some(Attention::DirectMessage));
        let unrelated = MessageInfo {
            mention_ids: vec!["someone".to_owned()],
            ..message()
        };
        assert_eq!(attention(&unrelated, "bot"), None);
    }

    #[test]
    fn bots_webhooks_and_itself_are_ignored() {
        let bot = MessageInfo {
            author_is_bot: true,
            ..message()
        };
        let webhook = MessageInfo {
            webhook_id: Some("w".to_owned()),
            ..message()
        };
        let itself = MessageInfo {
            author_id: "bot".to_owned(),
            guild_id: None,
            ..message()
        };
        for ignored in [bot, webhook, itself] {
            assert_eq!(attention(&ignored, "bot"), None);
        }
    }

    #[test]
    fn notices_are_sanitised_and_shortened() {
        let long = format!(
            "line one\nline\ttwo \u{1b}[31mred\u{1b}[0m {}",
            "x".repeat(200)
        );
        let text = notice_text(
            Attention::Mention,
            "ali\u{1b}]0;title\u{7}ce",
            "Crumb",
            Some("general"),
            &long,
        );
        assert!(text.starts_with(
            "Discord: @alice mentioned Crumb in #general — \"line one line two red x"
        ));
        assert!(text.ends_with("…\""));
        assert!(!text.contains('\u{1b}'));
        assert!(!text.contains('\n'));
        let quote = text.split('"').nth(1).expect("quoted text");
        assert_eq!(quote.chars().count(), 80);
        assert_eq!(
            notice_text(Attention::DirectMessage, "bob", "Crumb", None, "  "),
            "Discord: @bob sent Crumb a DM"
        );
    }

    #[test]
    fn one_line_keeps_short_text() {
        assert_eq!(one_line("  a \n b ", 10), "a b");
        assert_eq!(one_line("abcdef", 4), "abc…");
    }

    #[test]
    fn jitter_is_a_fraction() {
        for _ in 0..100 {
            let value = jitter();
            assert!((0.0..1.0).contains(&value));
        }
    }
}
