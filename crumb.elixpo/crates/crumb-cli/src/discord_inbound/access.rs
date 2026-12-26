//! Who may start an inbound turn.
//!
//! Nothing happens in a server that is not listed in `.crumb/discord.json`,
//! for the owner too. In a listed server (and by DM) the owner may, and
//! another member only when the owner put them in that server's
//! `allowed_users`; a DM from them is accepted when any server lists them.
//! Bots, webhooks and the bot itself never trigger anything, so two bots
//! cannot talk each other into a loop. Everyone else goes to the
//! [`RouteDecision`](super::ports::RouteDecision) hook.

use super::events::{Author, InboundMessage};
use crate::discord::config::DiscordConfig;

/// The result of the trigger rules.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Caller {
    Owner,
    /// Allowlisted by the owner.
    Member,
    /// Someone the owner did not allow; their event goes to the route hook.
    Denied,
    /// The server is not listed: the event is ignored without a reply.
    Unlisted,
    /// A bot, a webhook or the bot itself: ignored without a reply.
    Automated,
}

impl Caller {
    #[must_use]
    pub const fn is_allowed(self) -> bool {
        matches!(self, Self::Owner | Self::Member)
    }
}

/// Applies the trigger rules to one author.
#[must_use]
pub fn classify(
    config: &DiscordConfig,
    owner_id: &str,
    bot_user_id: &str,
    author: &Author,
    guild_id: Option<&str>,
) -> Caller {
    if author.bot || author.id == bot_user_id || author.id.is_empty() {
        return Caller::Automated;
    }
    if guild_id.is_some_and(|guild| !config.server_listed(guild)) {
        return Caller::Unlisted;
    }
    if !owner_id.is_empty() && author.id == owner_id {
        return Caller::Owner;
    }
    if config.allows_member(guild_id, &author.id) {
        Caller::Member
    } else {
        Caller::Denied
    }
}

/// Whether a message addresses the bot: a DM, or a mention of the bot.
/// Webhook messages are never addressed to it.
#[must_use]
pub fn addresses_bot(message: &InboundMessage, bot_user_id: &str) -> bool {
    if message.webhook_id.is_some() || bot_user_id.is_empty() {
        return false;
    }
    message.guild_id.is_none() || message.mentions.iter().any(|id| id == bot_user_id)
}

/// The message text without the bot's own mention.
#[must_use]
pub fn strip_bot_mention(content: &str, bot_user_id: &str) -> String {
    content
        .replace(&format!("<@{bot_user_id}>"), "")
        .replace(&format!("<@!{bot_user_id}>"), "")
        .trim()
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWNER: &str = "100000000000000100";
    const BOT: &str = "100000000000000900";
    const MEMBER: &str = "100000000000000200";
    const G1: &str = "100000000000000011";
    const G9: &str = "100000000000000019";

    fn config() -> DiscordConfig {
        DiscordConfig::parse(&format!(
            r#"{{"servers": {{"{G1}": {{"allowed_users": ["{MEMBER}"]}}}}}}"#
        ))
        .expect("config parses")
    }

    fn author(id: &str, bot: bool) -> Author {
        Author {
            id: id.to_owned(),
            name: "someone".to_owned(),
            bot,
        }
    }

    #[test]
    fn owner_allowlisted_stranger_and_bots() {
        let config = config();
        let check = |who: &Author, guild| classify(&config, OWNER, BOT, who, guild);
        assert_eq!(check(&author(OWNER, false), Some(G1)), Caller::Owner);
        // An unlisted server is out of bounds for the owner too.
        assert_eq!(check(&author(OWNER, false), Some(G9)), Caller::Unlisted);
        assert_eq!(check(&author(MEMBER, false), Some(G1)), Caller::Member);
        assert_eq!(check(&author(MEMBER, false), Some(G9)), Caller::Unlisted);
        assert_eq!(check(&author("300", false), Some(G1)), Caller::Denied);
        assert_eq!(check(&author("400", true), Some(G1)), Caller::Automated);
        assert_eq!(check(&author(BOT, false), Some(G1)), Caller::Automated);
    }

    #[test]
    fn direct_messages_only_from_owner_and_allowlisted() {
        let config = config();
        let check = |who: &Author| classify(&config, OWNER, BOT, who, None);
        assert_eq!(check(&author(OWNER, false)), Caller::Owner);
        assert_eq!(check(&author(MEMBER, false)), Caller::Member);
        assert_eq!(check(&author("300", false)), Caller::Denied);
    }

    #[test]
    fn an_unknown_owner_matches_nobody() {
        let caller = classify(&DiscordConfig::default(), "", BOT, &author("", false), None);
        assert_eq!(caller, Caller::Automated);
        let caller = classify(
            &DiscordConfig::default(),
            "",
            BOT,
            &author("5", false),
            None,
        );
        assert_eq!(caller, Caller::Denied);
    }

    #[test]
    fn mentions_dms_and_webhooks() {
        let mut message = InboundMessage {
            guild_id: Some(G1.to_owned()),
            content: format!("<@{BOT}> hi"),
            mentions: vec![BOT.to_owned()],
            ..InboundMessage::default()
        };
        assert!(addresses_bot(&message, BOT));
        message.webhook_id = Some("w".to_owned());
        assert!(!addresses_bot(&message, BOT));
        message.webhook_id = None;
        message.mentions.clear();
        assert!(!addresses_bot(&message, BOT));
        message.guild_id = None;
        assert!(addresses_bot(&message, BOT));
        assert_eq!(strip_bot_mention(&format!("<@!{BOT}> what?"), BOT), "what?");
    }
}
