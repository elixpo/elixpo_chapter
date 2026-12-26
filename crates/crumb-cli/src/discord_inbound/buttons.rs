//! Approve, Edit and Reject on a draft, and the edit modal's submit.
//!
//! Only the owner may act; anyone else gets a private refusal. Every
//! interaction is acknowledged first (within Discord's 3 seconds) and the
//! slow part, posting, follows by editing the original message.

use serde_json::json;

use super::drafts::{DraftAction, MAX_POST_CHARS, closed_review, edit_modal, review_message};
use super::events::{Interaction, InteractionKind};
use super::fencing::sanitize_reply;
use super::{InboundService, callback, post_reply};

const GONE: &str = "This draft expired or was already handled.";

impl InboundService {
    /// Handles a press or submit on a draft. Components that are not ours
    /// are left alone.
    pub(super) fn on_draft_interaction(&self, interaction: &Interaction) {
        let (custom_id, edited) = match &interaction.kind {
            InteractionKind::Button { custom_id } => (custom_id, None),
            InteractionKind::ModalSubmit { custom_id, fields } => (
                custom_id,
                Some(
                    fields
                        .iter()
                        .find(|(name, _)| name == "text")
                        .map_or_else(String::new, |(_, value)| value.clone()),
                ),
            ),
            _ => return,
        };
        let Some((action, draft_id)) = DraftAction::parse(custom_id) else {
            return;
        };
        let owner = self
            .load_config()
            .map(|config| self.owner_id(&config))
            .unwrap_or_default();
        if owner.is_empty() || interaction.user.id != owner {
            self.reply_ephemeral(
                &interaction.handle,
                "Only the bot owner can approve, edit or reject drafts.",
            );
            return;
        }
        match (action, edited) {
            (DraftAction::Approve, None) => {
                self.publish(interaction, draft_id, None);
            }
            (DraftAction::Edited, Some(text)) => {
                self.publish(interaction, draft_id, Some(text));
            }
            (DraftAction::Edit, None) => self.open_editor(interaction, draft_id),
            (DraftAction::Reject, None) => self.reject(interaction, draft_id),
            _ => {}
        }
    }

    fn open_editor(&self, interaction: &Interaction, draft_id: &str) {
        // A modal must be the first response, so it cannot be deferred.
        if let Ok(Some(draft)) = self.store.get(draft_id, self.clock.now_unix()) {
            let response = json!({"type": callback::MODAL, "data": edit_modal(&draft)});
            let _ = self
                .channel
                .respond_to_interaction(&interaction.handle, &response);
        } else {
            self.reply_ephemeral(&interaction.handle, GONE);
        }
    }

    fn reject(&self, interaction: &Interaction, draft_id: &str) {
        let taken = self
            .store
            .take(draft_id, self.clock.now_unix())
            .ok()
            .flatten();
        let text = if taken.is_some() {
            "Draft rejected. Nothing was posted."
        } else {
            GONE
        };
        let response = json!({"type": callback::UPDATE_MESSAGE, "data": closed_review(text)});
        let _ = self
            .channel
            .respond_to_interaction(&interaction.handle, &response);
    }

    /// Acknowledges, then posts the draft (or its edited text) as a reply in
    /// the original channel and closes the review message.
    fn publish(&self, interaction: &Interaction, draft_id: &str, edited: Option<String>) {
        let ack = json!({"type": callback::DEFERRED_UPDATE});
        if self
            .channel
            .respond_to_interaction(&interaction.handle, &ack)
            .is_err()
        {
            return;
        }
        let now = self.clock.now_unix();
        let close = |text: &str| {
            let _ = self
                .channel
                .edit_original_response(&interaction.handle, &closed_review(text));
        };
        let Some(draft) = self.store.take(draft_id, now).ok().flatten() else {
            close(GONE);
            return;
        };
        let (text, rule) = match edited {
            Some(text) => (sanitize_reply(&text, MAX_POST_CHARS), "draft-edited"),
            None => (draft.text.clone(), "draft-approved"),
        };
        if text.is_empty() {
            let _ = self.store.insert(draft, now);
            close("The edited reply was empty, so nothing was posted. The draft is still pending.");
            return;
        }
        let posted = post_reply(
            self.channel.as_ref(),
            self.audit.as_ref(),
            &draft.target(),
            &text,
            rule,
            now,
        );
        if posted.is_ok() {
            close(&format!(
                "Posted in <#{}>. {}",
                draft.channel_id,
                draft.link()
            ));
        } else {
            // Put it back so the owner can try again.
            let mut review = review_message(&draft);
            review["content"] = json!(format!(
                "Posting failed; try again.\n{}",
                review["content"].as_str().unwrap_or_default()
            ));
            let _ = self.store.insert(draft, now);
            let _ = self
                .channel
                .edit_original_response(&interaction.handle, &review);
        }
    }
}
