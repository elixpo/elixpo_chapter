//! The Gateway events inbound turns react to, decoded from dispatch payloads.
//!
//! Only the fields the trigger rules and drafts need are kept. Everything
//! here comes from Discord and stays untrusted.

use std::fmt;

use serde_json::Value;

/// One Gateway dispatch that matters to inbound turns.
#[derive(Debug)]
pub enum InboundEvent {
    /// `READY`: who the bot is.
    Ready {
        bot_user_id: String,
        application_id: String,
    },
    /// `MESSAGE_CREATE`.
    Message(InboundMessage),
    /// `INTERACTION_CREATE`: a slash command, button press or modal submit.
    Interaction(Interaction),
    /// `THREAD_CREATE` in a server.
    ThreadCreated(ThreadInfo),
}

/// A `THREAD_CREATE` payload, trimmed.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ThreadInfo {
    pub id: String,
    pub guild_id: String,
    /// The channel the thread belongs to.
    pub parent_id: String,
    /// Who created it.
    pub owner_id: String,
    /// False when the bot only learns of an older thread (joined or synced).
    pub newly_created: bool,
}

/// The author of a message or interaction.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Author {
    pub id: String,
    /// Display name as Discord sent it. Untrusted.
    pub name: String,
    pub bot: bool,
}

/// A `MESSAGE_CREATE` payload, trimmed.
#[derive(Clone, Debug, Default)]
pub struct InboundMessage {
    pub id: String,
    pub channel_id: String,
    /// `None` for a DM.
    pub guild_id: Option<String>,
    pub author: Author,
    /// Set when a webhook sent the message.
    pub webhook_id: Option<String>,
    /// Untrusted message text.
    pub content: String,
    /// User ids mentioned in the message.
    pub mentions: Vec<String>,
}

/// What an interaction asks for.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum InteractionKind {
    /// An application (slash) command with its string options.
    Command {
        name: String,
        options: Vec<(String, String)>,
    },
    /// A button press.
    Button { custom_id: String },
    /// A modal submit with its text inputs.
    ModalSubmit {
        custom_id: String,
        fields: Vec<(String, String)>,
    },
    /// Anything else (autocomplete, select menus).
    Other,
}

/// What is needed to answer an interaction. The token is a short-lived
/// secret, so `Debug` leaves it out.
#[derive(Clone, Eq, PartialEq)]
pub struct InteractionHandle {
    pub id: String,
    pub token: String,
    pub application_id: String,
}

impl fmt::Debug for InteractionHandle {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("InteractionHandle")
            .field("id", &self.id)
            .field("application_id", &self.application_id)
            .finish_non_exhaustive()
    }
}

/// An `INTERACTION_CREATE` payload, trimmed.
#[derive(Clone, Debug)]
pub struct Interaction {
    pub handle: InteractionHandle,
    pub guild_id: Option<String>,
    pub channel_id: Option<String>,
    pub user: Author,
    pub kind: InteractionKind,
}

/// Decodes one Gateway dispatch (`t` and `d`). Returns `None` for events
/// inbound turns ignore and for payloads missing required fields.
#[must_use]
pub fn parse_dispatch(event: &str, data: &Value) -> Option<InboundEvent> {
    match event {
        "READY" => Some(InboundEvent::Ready {
            bot_user_id: string_at(data, &["user", "id"])?,
            application_id: string_at(data, &["application", "id"])?,
        }),
        "MESSAGE_CREATE" => parse_message(data).map(InboundEvent::Message),
        "INTERACTION_CREATE" => parse_interaction(data).map(InboundEvent::Interaction),
        "THREAD_CREATE" => Some(InboundEvent::ThreadCreated(ThreadInfo {
            id: string_at(data, &["id"])?,
            guild_id: string_at(data, &["guild_id"])?,
            parent_id: string_at(data, &["parent_id"])?,
            owner_id: string_at(data, &["owner_id"]).unwrap_or_default(),
            newly_created: data.get("newly_created").and_then(Value::as_bool) == Some(true),
        })),
        _ => None,
    }
}

fn parse_message(data: &Value) -> Option<InboundMessage> {
    let author = data.get("author")?;
    Some(InboundMessage {
        id: string_at(data, &["id"])?,
        channel_id: string_at(data, &["channel_id"])?,
        guild_id: string_at(data, &["guild_id"]),
        author: parse_author(author, data.get("member"))?,
        webhook_id: string_at(data, &["webhook_id"]),
        content: string_at(data, &["content"]).unwrap_or_default(),
        mentions: data
            .get("mentions")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|mention| string_at(mention, &["id"]))
            .collect(),
    })
}

fn parse_author(user: &Value, member: Option<&Value>) -> Option<Author> {
    let name = member
        .and_then(|member| string_at(member, &["nick"]))
        .or_else(|| string_at(user, &["global_name"]))
        .or_else(|| string_at(user, &["username"]))
        .unwrap_or_default();
    Some(Author {
        id: string_at(user, &["id"])?,
        name,
        bot: user.get("bot").and_then(Value::as_bool).unwrap_or(false),
    })
}

fn parse_interaction(data: &Value) -> Option<Interaction> {
    // In a server the user is under `member`; in a DM it is `user`.
    let member = data.get("member");
    let user = member
        .and_then(|member| member.get("user"))
        .or_else(|| data.get("user"))?;
    let payload = data.get("data");
    let kind = match data.get("type").and_then(Value::as_u64) {
        Some(2) => InteractionKind::Command {
            name: payload.and_then(|value| string_at(value, &["name"]))?,
            options: command_options(payload),
        },
        Some(3) => InteractionKind::Button {
            custom_id: payload.and_then(|value| string_at(value, &["custom_id"]))?,
        },
        Some(5) => InteractionKind::ModalSubmit {
            custom_id: payload.and_then(|value| string_at(value, &["custom_id"]))?,
            fields: modal_fields(payload),
        },
        _ => InteractionKind::Other,
    };
    Some(Interaction {
        handle: InteractionHandle {
            id: string_at(data, &["id"])?,
            token: string_at(data, &["token"])?,
            application_id: string_at(data, &["application_id"])?,
        },
        guild_id: string_at(data, &["guild_id"]),
        channel_id: string_at(data, &["channel_id"])
            .or_else(|| string_at(data, &["channel", "id"])),
        user: parse_author(user, member)?,
        kind,
    })
}

fn command_options(payload: Option<&Value>) -> Vec<(String, String)> {
    let Some(options) = payload
        .and_then(|value| value.get("options"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    options
        .iter()
        .filter_map(|option| {
            let name = string_at(option, &["name"])?;
            let value = match option.get("value")? {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            Some((name, value))
        })
        .collect()
}

fn modal_fields(payload: Option<&Value>) -> Vec<(String, String)> {
    payload
        .and_then(|value| value.get("components"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|row| row.get("components").and_then(Value::as_array))
        .flatten()
        .filter_map(|input| {
            Some((
                string_at(input, &["custom_id"])?,
                string_at(input, &["value"]).unwrap_or_default(),
            ))
        })
        .collect()
}

fn string_at(value: &Value, path: &[&str]) -> Option<String> {
    let mut current = value;
    for key in path {
        current = current.get(key)?;
    }
    current.as_str().map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn message_create_keeps_author_mentions_and_guild() {
        let event = parse_dispatch(
            "MESSAGE_CREATE",
            &json!({
                "id": "10", "channel_id": "20", "guild_id": "30",
                "author": {"id": "40", "username": "ana", "global_name": "Ana"},
                "member": {"nick": "ana-nick"},
                "content": "<@99> hello",
                "mentions": [{"id": "99"}]
            }),
        );
        let Some(InboundEvent::Message(message)) = event else {
            panic!("expected a message");
        };
        assert_eq!(message.author.name, "ana-nick");
        assert_eq!(message.guild_id.as_deref(), Some("30"));
        assert_eq!(message.mentions, ["99"]);
        assert!(!message.author.bot);
    }

    #[test]
    fn interactions_decode_commands_buttons_and_modals() {
        let command = parse_dispatch(
            "INTERACTION_CREATE",
            &json!({
                "id": "1", "token": "secret-token", "application_id": "2", "type": 2,
                "guild_id": "3", "channel_id": "4",
                "member": {"user": {"id": "5", "username": "u"}},
                "data": {"name": "ask", "options": [{"name": "question", "type": 3, "value": "why?"}]}
            }),
        );
        let Some(InboundEvent::Interaction(command)) = command else {
            panic!("expected an interaction");
        };
        assert_eq!(
            command.kind,
            InteractionKind::Command {
                name: "ask".to_owned(),
                options: vec![("question".to_owned(), "why?".to_owned())],
            }
        );
        assert!(!format!("{command:?}").contains("secret-token"));

        let modal = parse_dispatch(
            "INTERACTION_CREATE",
            &json!({
                "id": "1", "token": "t", "application_id": "2", "type": 5,
                "user": {"id": "5", "username": "u"},
                "data": {"custom_id": "crumb:draft:edited:ab", "components": [
                    {"type": 1, "components": [{"type": 4, "custom_id": "text", "value": "new"}]}
                ]}
            }),
        );
        let Some(InboundEvent::Interaction(modal)) = modal else {
            panic!("expected a modal submit");
        };
        assert_eq!(modal.guild_id, None);
        assert_eq!(
            modal.kind,
            InteractionKind::ModalSubmit {
                custom_id: "crumb:draft:edited:ab".to_owned(),
                fields: vec![("text".to_owned(), "new".to_owned())],
            }
        );
    }

    #[test]
    fn ready_and_unknown_events() {
        assert!(matches!(
            parse_dispatch(
                "READY",
                &json!({"user": {"id": "7"}, "application": {"id": "8"}})
            ),
            Some(InboundEvent::Ready { .. })
        ));
        assert!(parse_dispatch("TYPING_START", &json!({})).is_none());
        let Some(InboundEvent::ThreadCreated(thread)) = parse_dispatch(
            "THREAD_CREATE",
            &json!({"id": "1", "guild_id": "2", "parent_id": "3", "owner_id": "4",
                    "newly_created": true, "type": 11}),
        ) else {
            panic!("expected a thread");
        };
        assert!(thread.newly_created);
        assert_eq!(thread.parent_id, "3");
    }
}
