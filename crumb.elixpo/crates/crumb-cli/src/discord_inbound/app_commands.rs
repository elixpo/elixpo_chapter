//! The `/ask` and `/summarize` application commands: their global
//! registration and the parsing of an invocation.
//!
//! Without an interactions endpoint URL, Discord delivers invocations over
//! the Gateway as `INTERACTION_CREATE`, so `crumb discord serve` needs no
//! public address.

use anyhow::{Result, bail};
use serde_json::{Value, json};

use super::ports::CommandRegistry;

/// Longest `/summarize` span: one week.
const MAX_SINCE_MINUTES: u64 = 7 * 24 * 60;
/// Longest `/ask` question Discord will accept from the command.
const MAX_QUESTION_CHARS: u64 = 1_500;

/// A parsed `/ask` or `/summarize`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SlashCommand {
    Ask { question: String },
    Summarize { since_minutes: Option<u64> },
}

/// The global command definitions, for `PUT /applications/{id}/commands`.
/// They work in servers (context 0) and in DMs with the bot (context 1).
#[must_use]
pub fn global_command_definitions() -> Value {
    json!([
        {
            "name": "ask",
            "type": 1,
            "description": "Ask Crumb. The answer is a draft the bot owner approves.",
            "contexts": [0, 1],
            "integration_types": [0],
            "options": [{
                "type": 3,
                "name": "question",
                "description": "What to ask",
                "required": true,
                "max_length": MAX_QUESTION_CHARS
            }]
        },
        {
            "name": "summarize",
            "type": 1,
            "description": "Summarise this channel. The summary is a draft the bot owner approves.",
            "contexts": [0, 1],
            "integration_types": [0],
            "options": [{
                "type": 3,
                "name": "since",
                "description": "How far back, such as 30m, 2h or 1d (default: the last messages)",
                "required": false,
                "max_length": 8
            }]
        }
    ])
}

/// Registers (overwrites) the global commands. `crumb discord setup` calls
/// this once the bot token works; re-running it is harmless.
///
/// # Errors
///
/// Returns an error when Discord refuses the registration.
pub fn register_global_commands(
    registry: &dyn CommandRegistry,
    application_id: &str,
) -> Result<()> {
    if application_id.is_empty() || !application_id.bytes().all(|byte| byte.is_ascii_digit()) {
        bail!("the Discord application id must be a number");
    }
    registry.put_global_commands(application_id, &global_command_definitions())
}

/// Parses an invocation. `Ok(None)` for a command that is not ours; `Err`
/// carries a short message for the invoker.
///
/// # Errors
///
/// Returns a user-facing message for a missing question or a bad span.
pub fn parse_command(
    name: &str,
    options: &[(String, String)],
) -> std::result::Result<Option<SlashCommand>, String> {
    let option = |wanted: &str| {
        options
            .iter()
            .find(|(name, _)| name == wanted)
            .map(|(_, value)| value.trim())
            .filter(|value| !value.is_empty())
    };
    match name {
        "ask" => {
            let question = option("question").ok_or("Add a question, like `/ask what changed?`")?;
            Ok(Some(SlashCommand::Ask {
                question: question.to_owned(),
            }))
        }
        "summarize" => {
            let since_minutes = option("since").map(parse_span).transpose()?;
            Ok(Some(SlashCommand::Summarize { since_minutes }))
        }
        _ => Ok(None),
    }
}

/// `30m`, `2h`, `1d`, or a bare number of minutes, up to one week.
fn parse_span(text: &str) -> std::result::Result<u64, String> {
    let text = text.to_ascii_lowercase();
    let (digits, unit) = match text.char_indices().find(|(_, c)| !c.is_ascii_digit()) {
        Some((index, _)) => text.split_at(index),
        None => (text.as_str(), "m"),
    };
    let factor = match unit.trim() {
        "m" | "min" => 1,
        "h" => 60,
        "d" => 24 * 60,
        _ => return Err(span_help()),
    };
    let amount: u64 = digits.parse().map_err(|_| span_help())?;
    let minutes = amount.saturating_mul(factor);
    if minutes == 0 || minutes > MAX_SINCE_MINUTES {
        return Err(span_help());
    }
    Ok(minutes)
}

fn span_help() -> String {
    "Use a span like `30m`, `2h` or `1d` (at most 7 days).".to_owned()
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    fn options(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect()
    }

    #[test]
    fn ask_needs_a_question() {
        assert_eq!(
            parse_command("ask", &options(&[("question", " why? ")])),
            Ok(Some(SlashCommand::Ask {
                question: "why?".to_owned()
            }))
        );
        assert!(parse_command("ask", &options(&[("question", "  ")])).is_err());
        assert!(parse_command("ask", &[]).is_err());
        assert_eq!(parse_command("other", &[]), Ok(None));
    }

    #[test]
    fn summarize_spans() {
        let since = |text: &str| parse_command("summarize", &options(&[("since", text)]));
        let minutes = |value: Option<u64>| -> std::result::Result<Option<SlashCommand>, String> {
            Ok(Some(SlashCommand::Summarize {
                since_minutes: value,
            }))
        };
        assert_eq!(parse_command("summarize", &[]), minutes(None));
        assert_eq!(since("30m"), minutes(Some(30)));
        assert_eq!(since("2H"), minutes(Some(120)));
        assert_eq!(since("1d"), minutes(Some(1_440)));
        assert_eq!(since("45"), minutes(Some(45)));
        assert!(since("0m").is_err());
        assert!(since("8d").is_err());
        assert!(since("soon").is_err());
        assert!(since("2w").is_err());
    }

    struct Recorder(RefCell<Vec<(String, Value)>>);

    impl CommandRegistry for Recorder {
        fn put_global_commands(&self, application_id: &str, commands: &Value) -> Result<()> {
            self.0
                .borrow_mut()
                .push((application_id.to_owned(), commands.clone()));
            Ok(())
        }

        fn application_owner_id(&self) -> Result<String> {
            Ok("1".to_owned())
        }
    }

    #[test]
    fn registration_overwrites_both_global_commands() {
        let recorder = Recorder(RefCell::new(Vec::new()));
        register_global_commands(&recorder, "123").expect("registers");
        assert!(register_global_commands(&recorder, "../x").is_err());
        let calls = recorder.0.borrow();
        assert_eq!(calls.len(), 1);
        let names: Vec<_> = calls[0]
            .1
            .as_array()
            .expect("array")
            .iter()
            .map(|command| command["name"].as_str().expect("name"))
            .collect();
        assert_eq!(names, ["ask", "summarize"]);
    }
}
