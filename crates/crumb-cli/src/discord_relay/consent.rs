//! The bots a user lets send them mentions: `discord.allowed_bots` in
//! `~/.crumb/settings.json`, a list of `{bot_user_id, label, added_at}`.
//!
//! Only the user changes it, with the consent prompt or `/discord bots`.
//! No tool reads or writes it, and routed turns get no write tools at all,
//! so a model cannot add a bot.

use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::protocol::valid_discord_id;

/// The settings key.
const KEY: &str = "allowed_bots";
/// The most bots kept.
pub(crate) const MAX_ALLOWED_BOTS: usize = 50;
/// The longest label kept.
const MAX_LABEL_CHARS: usize = 64;

/// One allowed bot.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct AllowedBot {
    pub bot_user_id: String,
    #[serde(default)]
    pub label: String,
    /// RFC 3339.
    #[serde(default)]
    pub added_at: String,
}

impl AllowedBot {
    /// A new entry, with the label cleaned for the terminal. `None` when
    /// `bot_user_id` is not a Discord id.
    pub(crate) fn new(bot_user_id: &str, label: &str) -> Option<Self> {
        valid_discord_id(bot_user_id).then(|| Self {
            bot_user_id: bot_user_id.to_owned(),
            label: super::shown(label, MAX_LABEL_CHARS),
            added_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        })
    }
}

/// The allow list.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct AllowList(Vec<AllowedBot>);

impl AllowList {
    /// Reads the list from a `"discord"` settings object. Entries that are
    /// not Discord ids are skipped.
    pub(crate) fn from_section(section: &Map<String, Value>) -> Self {
        let bots = section
            .get(KEY)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|entry| serde_json::from_value::<AllowedBot>(entry.clone()).ok())
            .filter(|bot| valid_discord_id(&bot.bot_user_id))
            .take(MAX_ALLOWED_BOTS)
            .collect();
        Self(bots)
    }

    /// The list saved in `~/.crumb/settings.json`.
    pub(crate) fn load() -> Self {
        Self::from_section(&crate::discord::store::settings_section())
    }

    /// Saves the list to `~/.crumb/settings.json`.
    ///
    /// # Errors
    ///
    /// Fails when the settings file cannot be written.
    pub(crate) fn save(&self) -> Result<()> {
        crate::discord::store::set_setting(KEY, Some(serde_json::to_value(&self.0)?))
    }

    pub(crate) fn contains(&self, bot_user_id: &str) -> bool {
        self.0.iter().any(|bot| bot.bot_user_id == bot_user_id)
    }

    pub(crate) fn bots(&self) -> &[AllowedBot] {
        &self.0
    }

    /// Adds a bot; `false` when it was already there or the list is full.
    pub(crate) fn allow(&mut self, bot: AllowedBot) -> bool {
        if self.contains(&bot.bot_user_id) || self.0.len() >= MAX_ALLOWED_BOTS {
            return false;
        }
        self.0.push(bot);
        true
    }

    /// Removes a bot; `false` when it was not there.
    pub(crate) fn remove(&mut self, bot_user_id: &str) -> bool {
        let before = self.0.len();
        self.0.retain(|bot| bot.bot_user_id != bot_user_id);
        self.0.len() != before
    }
}

/// The consent question for a bot not on the list.
pub(crate) fn consent_question(bot: &str, origin: &str) -> String {
    format!("Bot {bot} in {origin} wants to send you mentions. Allow? [y/N]")
}

/// Whether an answer to [`consent_question`] allows: only `y` or `yes`.
pub(crate) fn consent_answer(answer: &str) -> bool {
    matches!(answer.trim().to_ascii_lowercase().as_str(), "y" | "yes")
}
