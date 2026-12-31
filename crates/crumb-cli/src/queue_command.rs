//! `/queue` and `/queued`: look at and change the follow-ups waiting behind
//! a running or paused turn.
//!
//! `/queue <message>` keeps queuing a message; only `/queue drop N` and
//! `/queue edit N` are commands, everything else lives under `/queued`.
//! Positions are 1-based for people and converted here.

use anyhow::{Result, bail};
use crumb_agent::SteeringQueue;

/// The longest preview of one queued message in the list.
const PREVIEW_CHARS: usize = 72;

const USAGE: &str = "usage: /queued [drop N | edit N [text] | move N M | clear]";

/// A parsed `/queued` command.
#[derive(Debug, Eq, PartialEq)]
pub(crate) enum QueueCommand {
    List,
    Drop(usize),
    /// Replace message N with the text, or load it for editing without one.
    Edit(usize, Option<String>),
    Move(usize, usize),
    Clear,
}

/// Answers a queue command typed at the prompt, when no turn is running.
///
/// # Errors
///
/// Returns an error when writing fails.
pub(crate) fn show_idle(writer: &mut dyn std::io::Write) -> std::io::Result<()> {
    writeln!(writer, "◇ No agent turn is running")?;
    writeln!(
        writer,
        "  `/queued` manages the follow-ups queued with Ctrl+Enter during a turn."
    )
}

/// What a queue command did.
#[derive(Debug, Eq, PartialEq)]
pub(crate) enum QueueOutcome {
    /// Lines to show, one notice each.
    Notices(Vec<String>),
    /// Put this queued message (zero-based index) into the follow-up line;
    /// submitting it replaces the message in place.
    Load(usize, String),
}

/// Recognises a queue command; `None` for any other input, including
/// `/queue <message>`.
pub(crate) fn parse(input: &str) -> Option<Result<QueueCommand>> {
    let input = input.trim();
    if input == "/queue" {
        return Some(Ok(QueueCommand::List));
    }
    if let Some(rest) = input.strip_prefix("/queue ") {
        return numbered_form(rest).map(Ok);
    }
    let rest = input.strip_prefix("/queued")?;
    if !rest.is_empty() && !rest.starts_with(char::is_whitespace) {
        return None;
    }
    Some(parse_arguments(rest.trim()))
}

/// `/queue drop N` or `/queue edit N`; `None` means a message to queue.
fn numbered_form(rest: &str) -> Option<QueueCommand> {
    let mut words = rest.split_whitespace();
    let (Some(verb), Some(number), None) = (words.next(), words.next(), words.next()) else {
        return None;
    };
    let index = position(number).ok()?;
    match verb {
        "drop" => Some(QueueCommand::Drop(index)),
        "edit" => Some(QueueCommand::Edit(index, None)),
        _ => None,
    }
}

fn parse_arguments(arguments: &str) -> Result<QueueCommand> {
    let (verb, rest) = arguments
        .split_once(char::is_whitespace)
        .map_or((arguments, ""), |(verb, rest)| (verb, rest.trim()));
    Ok(match verb {
        "" | "list" if rest.is_empty() => QueueCommand::List,
        "clear" if rest.is_empty() => QueueCommand::Clear,
        "drop" | "remove" => QueueCommand::Drop(position(rest)?),
        "edit" => {
            let (number, text) = rest
                .split_once(char::is_whitespace)
                .map_or((rest, None), |(number, text)| (number, Some(text.trim())));
            QueueCommand::Edit(
                position(number)?,
                text.filter(|text| !text.is_empty()).map(str::to_owned),
            )
        }
        "move" => {
            let mut numbers = rest.split_whitespace();
            let (Some(from), Some(to), None) = (numbers.next(), numbers.next(), numbers.next())
            else {
                bail!("{USAGE}");
            };
            QueueCommand::Move(position(from)?, position(to)?)
        }
        _ => bail!("{USAGE}"),
    })
}

/// A 1-based position typed by the user, as a zero-based index.
fn position(text: &str) -> Result<usize> {
    match text.parse::<usize>() {
        Ok(number) if number > 0 => Ok(number - 1),
        _ => bail!("{USAGE}"),
    }
}

/// Applies `command` to the queue.
///
/// # Errors
///
/// Returns an error for a position that is not in the queue or an edit the
/// queue's limits reject; the queue is then unchanged.
pub(crate) fn apply(command: &QueueCommand, queue: &mut SteeringQueue) -> Result<QueueOutcome> {
    let notice = |text: String| -> Result<QueueOutcome> { Ok(QueueOutcome::Notices(vec![text])) };
    match *command {
        QueueCommand::List => Ok(QueueOutcome::Notices(list(queue))),
        QueueCommand::Drop(index) => match queue.remove(index) {
            Some(_) => notice(format!(
                "Dropped queued message {} · {} waiting",
                index + 1,
                queue.len()
            )),
            None => bail!("{}", missing(index, queue)),
        },
        QueueCommand::Edit(index, Some(ref text)) => {
            if queue.get(index).is_none() {
                bail!("{}", missing(index, queue));
            }
            queue.replace_at(index, text)?;
            notice(format!("Queued message {} updated", index + 1))
        }
        QueueCommand::Edit(index, None) => match queue.get(index) {
            Some(text) => Ok(QueueOutcome::Load(index, text.to_owned())),
            None => bail!("{}", missing(index, queue)),
        },
        QueueCommand::Move(from, to) => {
            queue.move_item(from, to)?;
            notice(format!("Moved queued message {} to {}", from + 1, to + 1))
        }
        QueueCommand::Clear => {
            let cleared = queue.len();
            queue.clear();
            notice(format!(
                "Cleared {cleared} queued message{}",
                if cleared == 1 { "" } else { "s" }
            ))
        }
    }
}

fn missing(index: usize, queue: &SteeringQueue) -> String {
    if queue.is_empty() {
        "The queue is empty".to_owned()
    } else {
        format!(
            "No queued message {} · positions run from 1 to {}",
            index + 1,
            queue.len()
        )
    }
}

/// The queue as numbered one-line previews, led by a count.
fn list(queue: &SteeringQueue) -> Vec<String> {
    if queue.is_empty() {
        return vec!["The queue is empty · Ctrl+Enter queues a follow-up".to_owned()];
    }
    let mut lines = vec![format!(
        "Queue · {} waiting · /queued edit N, drop N, move N M, clear",
        queue.len()
    )];
    lines.extend(
        queue
            .iter()
            .enumerate()
            .map(|(index, message)| format!("{} ▸ {}", index + 1, preview(message))),
    );
    lines
}

/// The message on one line: line breaks shown as `⏎`, cut to fit.
pub(crate) fn preview(message: &str) -> String {
    let flat = message
        .split('\n')
        .collect::<Vec<_>>()
        .join(" ⏎ ")
        .replace(char::is_control, " ");
    if flat.chars().count() <= PREVIEW_CHARS {
        return flat;
    }
    let mut cut = flat
        .chars()
        .take(PREVIEW_CHARS.saturating_sub(1))
        .collect::<String>();
    cut.push('…');
    cut
}

#[cfg(test)]
mod tests {
    use crumb_agent::{SteeringAction, SteeringQueue};

    use super::{QueueCommand, QueueOutcome, apply, parse};

    fn queue_of(messages: &[&str]) -> SteeringQueue {
        let mut queue = SteeringQueue::new(8, 4096).expect("valid limits");
        for message in messages {
            queue
                .submit(SteeringAction::Queue, message)
                .expect("message queues");
        }
        queue
    }

    fn parsed(input: &str) -> QueueCommand {
        parse(input).expect("is a queue command").expect("parses")
    }

    #[test]
    fn queue_messages_are_not_mistaken_for_commands() {
        assert!(parse("/queue edit 2 files").is_none());
        assert!(parse("/queue drop the test").is_none());
        assert!(parse("/queuedx").is_none());
        assert!(parse("fix the build").is_none());
        assert_eq!(parsed("/queue"), QueueCommand::List);
        assert_eq!(parsed(" /queued "), QueueCommand::List);
        assert_eq!(parsed("/queue drop 2"), QueueCommand::Drop(1));
        assert_eq!(parsed("/queue edit 1"), QueueCommand::Edit(0, None));
        assert!(parse("/queue drop 0").is_none());
    }

    #[test]
    fn commands_parse_with_one_based_positions() {
        assert_eq!(parsed("/queued drop 2"), QueueCommand::Drop(1));
        assert_eq!(parsed("/queued remove 1"), QueueCommand::Drop(0));
        assert_eq!(parsed("/queued edit 3"), QueueCommand::Edit(2, None));
        assert_eq!(
            parsed("/queued edit 1  run the tests first "),
            QueueCommand::Edit(0, Some("run the tests first".to_owned()))
        );
        assert_eq!(parsed("/queued move 3 1"), QueueCommand::Move(2, 0));
        assert_eq!(parsed("/queued clear"), QueueCommand::Clear);
        for bad in [
            "/queued drop 0",
            "/queued drop x",
            "/queued move 1",
            "/queued move 1 2 3",
            "/queued clear now",
            "/queued shuffle",
        ] {
            assert!(
                parse(bad).expect("is a queue command").is_err(),
                "{bad} should be rejected"
            );
        }
    }

    #[test]
    fn list_numbers_and_flattens_messages() {
        let mut queue = queue_of(&["first", "second\nline", &"x".repeat(100)]);
        let QueueOutcome::Notices(lines) = apply(&QueueCommand::List, &mut queue).expect("lists")
        else {
            panic!("a list is notices");
        };
        assert_eq!(
            lines[0],
            "Queue · 3 waiting · /queued edit N, drop N, move N M, clear"
        );
        assert_eq!(lines[1], "1 ▸ first");
        assert_eq!(lines[2], "2 ▸ second ⏎ line");
        assert!(lines[3].ends_with('…'));
        assert_eq!(lines[3].chars().count(), "3 ▸ ".chars().count() + 72);

        let mut empty = queue_of(&[]);
        assert_eq!(
            apply(&QueueCommand::List, &mut empty).expect("lists"),
            QueueOutcome::Notices(vec![
                "The queue is empty · Ctrl+Enter queues a follow-up".to_owned()
            ])
        );
    }

    #[test]
    fn commands_change_the_queue() {
        let mut queue = queue_of(&["one", "two", "three"]);

        apply(&QueueCommand::Move(2, 0), &mut queue).expect("moves");
        apply(&QueueCommand::Edit(1, Some("uno".to_owned())), &mut queue).expect("edits");
        apply(&QueueCommand::Drop(2), &mut queue).expect("drops");
        assert_eq!(queue.iter().collect::<Vec<_>>(), ["three", "uno"]);

        assert_eq!(
            apply(&QueueCommand::Edit(0, None), &mut queue).expect("loads"),
            QueueOutcome::Load(0, "three".to_owned())
        );

        let error = apply(&QueueCommand::Drop(5), &mut queue).expect_err("out of range");
        assert_eq!(
            error.to_string(),
            "No queued message 6 · positions run from 1 to 2"
        );

        apply(&QueueCommand::Clear, &mut queue).expect("clears");
        assert_eq!(queue.len(), 0);
        let error = apply(&QueueCommand::Edit(0, None), &mut queue).expect_err("empty");
        assert_eq!(error.to_string(), "The queue is empty");
    }
}
