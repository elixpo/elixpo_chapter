//! Rules and digests in the inbound loop: matching events against the rules
//! of `.crumb/discord.json`, finding due digests, and carrying out what a
//! rule asks for with the same turns, drafts and auto-post limits as a
//! mention.

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde_json::json;

use super::drafts::{Draft, MAX_POST_CHARS, new_draft_id};
use super::events::{InboundMessage, ThreadInfo};
use super::fencing::sanitize_reply;
use super::runner::{TurnRequest, TurnRunner};
use super::{InboundService, PostTarget, Work, locked, post_reply};
use crate::discord::config::DiscordConfig;
use crate::discord::file_lock::FileLock;
use crate::discord_rules::evaluate::{self, Dispatch, Evaluation};
use crate::discord_rules::execute::{self, DiscordOutbox, Outcome, UnattendedTurns, execute};
use crate::discord_rules::persist::DigestLedger;

impl InboundService {
    fn now_utc(&self) -> DateTime<Utc> {
        DateTime::from_timestamp(i64::try_from(self.now()).unwrap_or(i64::MAX), 0)
            .unwrap_or_default()
    }

    /// Matches a message from the owner or an allowed member in an allowed
    /// channel (`home` is the channel, or a thread's parent).
    pub(super) fn evaluate_message(
        &self,
        config: &DiscordConfig,
        home: &str,
        message: &InboundMessage,
        bot: &str,
    ) -> Evaluation {
        let event = evaluate::InboundMessage {
            server: message.guild_id.clone(),
            channel: message.channel_id.clone(),
            parent: (home != message.channel_id).then(|| home.to_owned()),
            message: message.id.clone(),
            author: evaluate::Author {
                id: message.author.id.clone(),
                is_bot: message.author.bot,
                allowed: true,
            },
            content: message.content.clone(),
            mentions_bot: message.mentions.iter().any(|id| id == bot),
        };
        let mut engine = locked(&self.rules);
        engine.set_rules(&config.rules, bot);
        engine.on_message(&event, self.now_utc())
    }

    /// A new thread in an allowed channel, created by the owner or an
    /// allowed member.
    pub(super) fn on_thread_created(&self, thread: &ThreadInfo) -> Vec<Work> {
        let bot = self.identity().bot_user_id;
        let Some(config) = self.load_config() else {
            return Vec::new();
        };
        if !thread.newly_created || !config.channel_allowed(&thread.guild_id, &thread.parent_id) {
            return Vec::new();
        }
        let owner = self.owner_id(&config);
        let allowed = thread.owner_id == owner
            || config.allows_member(Some(&thread.guild_id), &thread.owner_id);
        let event = evaluate::ThreadCreated {
            server: thread.guild_id.clone(),
            parent: thread.parent_id.clone(),
            thread: thread.id.clone(),
            creator: evaluate::Author {
                id: thread.owner_id.clone(),
                is_bot: thread.owner_id == bot,
                allowed,
            },
        };
        if !allowed {
            return Vec::new();
        }
        let mut engine = locked(&self.rules);
        engine.set_rules(&config.rules, &bot);
        engine
            .on_thread_created(&event, self.now_utc())
            .dispatches
            .into_iter()
            .map(Work::Rule)
            .collect()
    }

    /// Digests due now. The ledger is read and saved under a lock file, so
    /// a shell job and `crumb discord serve` never run the same digest
    /// twice.
    pub fn due_digests(&self) -> Vec<Dispatch> {
        let Some(config) = self.load_config() else {
            return Vec::new();
        };
        if config.rules.rules.is_empty() {
            return Vec::new();
        }
        let Ok(_lock) = FileLock::acquire(&self.ledger) else {
            return Vec::new();
        };
        let mut ledger = DigestLedger::load(&self.ledger);
        let due = {
            let mut engine = locked(&self.rules);
            engine.set_rules(&config.rules, &self.identity().bot_user_id);
            engine.due_digests(&mut ledger, self.now_utc())
        };
        if let Err(error) = ledger.save_if_changed(&self.ledger) {
            (self.notify)(&format!(
                "Discord: could not save the digest ledger: {error}"
            ));
        }
        due
    }

    /// Carries out a rule's dispatch on the worker thread.
    pub(super) fn complete_rule(&self, dispatch: &Dispatch, runner: &mut dyn TurnRunner) {
        let Some(config) = self.load_config() else {
            return;
        };
        let mut turns = RuleTurns {
            runner,
            config: &config,
        };
        let mut outbox = RuleOutbox {
            service: self,
            config: &config,
            dispatch,
        };
        let rule = &dispatch.rule;
        match execute(dispatch, &mut turns, &mut outbox) {
            Ok(Outcome::Posted { channel }) => {
                (self.notify)(&format!(
                    "Discord: rule \"{rule}\" posted in channel {channel}"
                ));
            }
            Ok(Outcome::Drafted { channel }) => (self.notify)(&format!(
                "Discord: rule \"{rule}\" drafted a reply for channel {channel}; see /discord drafts"
            )),
            Ok(Outcome::MessagedOwner | Outcome::Notified | Outcome::Empty) => {}
            Err(error) => (self.notify)(&format!("Discord: rule \"{rule}\" failed: {error:#}")),
        }
    }

    /// Sends the owner a DM with no approval step.
    fn message_owner(&self, config: &DiscordConfig, text: &str) -> Result<()> {
        let owner = self.owner_id(config);
        if owner.is_empty() {
            anyhow::bail!("the bot owner is unknown; set owner_id in .crumb/discord.json");
        }
        let body = json!({
            "content": sanitize_reply(text, MAX_POST_CHARS),
            "allowed_mentions": {"parse": []},
        });
        self.channel
            .send_direct_message(&owner, &body)
            .map(drop)
            .context("could not send the owner a DM")
    }
}

/// Rule turns run like mention turns: read-only, unattended, with the
/// file's connectors and personal-context setting.
struct RuleTurns<'a> {
    runner: &'a mut dyn TurnRunner,
    config: &'a DiscordConfig,
}

impl UnattendedTurns for RuleTurns<'_> {
    fn run_readonly(&mut self, request: &execute::TurnRequest) -> Result<String> {
        self.runner.run(&TurnRequest {
            session_key: format!("discord-rule:{}", request.rule),
            session_label: format!("discord rule: {}", request.rule)
                .chars()
                .take(80)
                .collect(),
            prompt: request.prompt.clone(),
            connectors: self.config.connectors.clone(),
            personal_context: self.config.include_personal_memory,
        })
    }
}

/// Posting, drafting and notifying for one dispatch.
struct RuleOutbox<'a> {
    service: &'a InboundService,
    config: &'a DiscordConfig,
    dispatch: &'a Dispatch,
}

impl DiscordOutbox for RuleOutbox<'_> {
    fn auto_post_permit(&mut self, channel: &str) -> bool {
        let server = self.dispatch.server.as_str();
        let Some(home) = self.service.home_channel(self.config, server, channel) else {
            return false;
        };
        let Some(limits) = self.config.auto_post(Some(server), &home) else {
            return false;
        };
        self.service
            .store
            .claim_auto_post(&home, limits, self.service.now())
            .unwrap_or(false)
    }

    fn post(&mut self, channel: &str, reply_to: Option<&str>, text: &str) -> Result<()> {
        let target = PostTarget {
            guild_id: Some(&self.dispatch.server),
            channel_id: channel,
            reply_to,
        };
        post_reply(
            self.service.channel.as_ref(),
            self.service.audit.as_ref(),
            &target,
            text,
            "rule-auto-post",
            self.service.now(),
        )
        .map(drop)
    }

    fn draft_for_owner(&mut self, draft: &execute::Draft) -> Result<()> {
        let now = self.service.now();
        let draft = Draft {
            id: new_draft_id(now),
            guild_id: Some(self.dispatch.server.clone()),
            channel_id: draft.channel.clone(),
            reply_to: draft.reply_to.clone(),
            asked_by_id: String::new(),
            asked_by_name: format!("rule \"{}\"", draft.rule),
            text: sanitize_reply(&draft.text, super::drafts::MAX_DRAFT_CHARS),
            created_at: now,
            expires_at: now.saturating_add(self.config.draft_ttl_seconds()),
            review_message: None,
        };
        self.service.send_draft(&draft, self.config)
    }

    fn message_owner(&mut self, text: &str) -> Result<()> {
        self.service.message_owner(self.config, text)
    }

    fn notify_owner(&mut self, text: &str) -> Result<()> {
        (self.service.notify)(text);
        self.service.message_owner(self.config, text)
    }
}
