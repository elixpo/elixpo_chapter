//! The slow half of a trigger, on the turn worker: read context, run the
//! turn, then auto-post or hand the owner a draft.

use anyhow::{Result, bail};
use serde_json::json;

use super::access::Caller;
use super::drafts::{Draft, MAX_DRAFT_CHARS, new_draft_id, review_message};
use super::fencing::{
    MAX_CONTEXT_MESSAGES, MAX_SUMMARY_MESSAGES, PromptScene, TurnTask, build_prompt, clean_name,
    sanitize_reply, sanitize_untrusted,
};
use super::ports::ContextMessage;
use super::runner::{TurnRequest, TurnRunner};
use super::{InboundService, Origin, PostTarget, TurnJob, post_reply};
use crate::discord::config::DiscordConfig;

/// Longest session label `/sessions` accepts.
const MAX_LABEL_CHARS: usize = 80;

impl InboundService {
    /// Runs the turn for `job` and delivers its answer. Failures stay quiet
    /// for mentions; a slash-command invoker is told the turn failed.
    pub fn complete_turn(&self, job: &TurnJob, runner: &mut dyn TurnRunner) {
        let Some(config) = self.load_config() else {
            self.tell_invoker(job, "Crumb is not set up for Discord here right now.");
            return;
        };
        let context = self.read_context(job);
        let scene = PromptScene {
            guild_id: job.guild_id.as_deref(),
            channel_id: &job.channel_id,
            asker_name: &job.asker.name,
            asker_is_owner: job.caller == Caller::Owner,
        };
        let request = TurnRequest {
            session_key: job.channel_id.clone(),
            session_label: self.session_label(job),
            prompt: build_prompt(&scene, &job.task, &context),
            connectors: config.connectors.clone(),
            personal_context: config.include_personal_memory,
        };
        let reply = match runner.run(&request) {
            Ok(reply) => sanitize_reply(&reply, MAX_DRAFT_CHARS),
            Err(error) => {
                (self.notify)(&format!("Discord: the turn failed: {error:#}"));
                String::new()
            }
        };
        if reply.is_empty() {
            self.tell_invoker(job, "Crumb could not answer this time.");
            return;
        }
        if self.reply_to_owner_dm(job, &reply) {
            return;
        }
        if self.try_auto_post(job, &config, &reply) {
            return;
        }
        self.deliver_draft(job, &config, reply);
    }

    /// Only the owner reads their own DM, so there is nothing to approve.
    fn reply_to_owner_dm(&self, job: &TurnJob, reply: &str) -> bool {
        if job.caller != Caller::Owner
            || job.guild_id.is_some()
            || !matches!(job.origin, Origin::Message { .. })
        {
            return false;
        }
        let reply_to = reply_target(job);
        let target = PostTarget {
            guild_id: None,
            channel_id: &job.channel_id,
            reply_to: reply_to.as_deref(),
        };
        post_reply(
            self.channel.as_ref(),
            self.audit.as_ref(),
            &target,
            reply,
            "owner-dm",
            self.clock.now_unix(),
        )
        .is_ok()
    }

    fn read_context(&self, job: &TurnJob) -> Vec<ContextMessage> {
        let (before, limit) = match (&job.task, &job.origin) {
            (TurnTask::Summarize { .. }, _) => (None, MAX_SUMMARY_MESSAGES),
            (TurnTask::Answer { .. }, Origin::Message { message_id }) => {
                (Some(message_id.as_str()), MAX_CONTEXT_MESSAGES)
            }
            (TurnTask::Answer { .. }, Origin::Slash { .. }) => (None, MAX_CONTEXT_MESSAGES),
        };
        let mut messages = self
            .reader
            .recent_messages(&job.channel_id, before, limit)
            .unwrap_or_default();
        if let TurnTask::Summarize {
            since_minutes: Some(minutes),
        } = job.task
        {
            let cutoff = self.clock.now_unix().saturating_sub(minutes * 60);
            messages.retain(|message| {
                chrono::DateTime::parse_from_rfc3339(&message.timestamp)
                    .ok()
                    .and_then(|time| u64::try_from(time.timestamp()).ok())
                    .is_some_and(|time| time >= cutoff)
            });
        }
        messages
    }

    /// `discord: #channel`, or `discord: DM with name`, at most 80 characters.
    fn session_label(&self, job: &TurnJob) -> String {
        let label = if job.guild_id.is_some() {
            let name = self
                .reader
                .channel_name(&job.channel_id)
                .unwrap_or_else(|| job.channel_id.clone());
            format!(
                "discord: #{}",
                sanitize_untrusted(&name, 60).replace('\n', " ")
            )
        } else {
            format!("discord: DM with {}", clean_name(&job.asker.name))
        };
        label.chars().take(MAX_LABEL_CHARS).collect()
    }

    /// Posts directly when the channel allows auto-posting and its limits
    /// have room. `false` means: make a draft instead.
    fn try_auto_post(&self, job: &TurnJob, config: &DiscordConfig, reply: &str) -> bool {
        let now = self.clock.now_unix();
        let Some(limits) = config.auto_post(job.guild_id.as_deref(), &job.home_channel) else {
            return false;
        };
        if !self
            .store
            .claim_auto_post(&job.home_channel, limits, now)
            .unwrap_or(false)
        {
            return false;
        }
        let reply_to = reply_target(job);
        let target = PostTarget {
            guild_id: job.guild_id.as_deref(),
            channel_id: &job.channel_id,
            reply_to: reply_to.as_deref(),
        };
        let posted = post_reply(
            self.channel.as_ref(),
            self.audit.as_ref(),
            &target,
            reply,
            "auto-post",
            now,
        )
        .is_ok();
        if posted {
            self.tell_invoker(job, "Posted the answer in the channel.");
        }
        posted
    }

    fn deliver_draft(&self, job: &TurnJob, config: &DiscordConfig, reply: String) {
        let now = self.clock.now_unix();
        let draft = Draft {
            id: new_draft_id(now),
            guild_id: job.guild_id.clone(),
            channel_id: job.channel_id.clone(),
            reply_to: reply_target(job),
            asked_by_id: job.asker.id.clone(),
            asked_by_name: clean_name(&job.asker.name),
            text: reply,
            created_at: now,
            expires_at: now.saturating_add(config.draft_ttl_seconds()),
            review_message: None,
        };
        if self.store.insert(draft.clone(), now).is_err() {
            self.tell_invoker(job, "Crumb could not save the draft.");
            return;
        }
        // The owner's own slash command: the private (ephemeral) reply is
        // the review, buttons included.
        if let (Caller::Owner, Origin::Slash { interaction }) = (job.caller, &job.origin) {
            let _ = self
                .channel
                .edit_original_response(interaction, &review_message(&draft));
            return;
        }
        // Without a DM the draft still waits in `/discord drafts`.
        if let Err(error) = self.send_review(&draft, config) {
            (self.notify)(&format!(
                "Discord: could not DM the draft, see /discord drafts: {error:#}"
            ));
        }
        self.tell_invoker(
            job,
            "Thanks. The bot owner reviews answers before they are posted.",
        );
    }

    /// Saves a draft and sends the owner its review DM with the buttons.
    ///
    /// # Errors
    ///
    /// Returns an error when the draft cannot be saved or the DM fails; a
    /// saved draft still waits in `/discord drafts`.
    pub(super) fn send_draft(&self, draft: &Draft, config: &DiscordConfig) -> Result<()> {
        self.store.insert(draft.clone(), self.clock.now_unix())?;
        self.send_review(draft, config)
    }

    /// DMs the owner a saved draft with its buttons.
    fn send_review(&self, draft: &Draft, config: &DiscordConfig) -> Result<()> {
        let owner = self.owner_id(config);
        if owner.is_empty() {
            bail!("the bot owner is unknown; set owner_id in .crumb/discord.json");
        }
        let sent = self
            .channel
            .send_direct_message(&owner, &review_message(draft))?;
        self.store
            .set_review_message(&draft.id, sent, self.clock.now_unix())
    }

    /// Edits the deferred reply of a slash command; mentions get nothing.
    fn tell_invoker(&self, job: &TurnJob, text: &str) {
        if let Origin::Slash { interaction } = &job.origin {
            let _ = self.channel.edit_original_response(
                interaction,
                &json!({"content": text, "allowed_mentions": {"parse": []}}),
            );
        }
    }
}

fn reply_target(job: &TurnJob) -> Option<String> {
    match &job.origin {
        Origin::Message { message_id } => Some(message_id.clone()),
        Origin::Slash { .. } => None,
    }
}
