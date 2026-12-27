//! Per-channel rules and scheduled digests for the self-hosted Discord bot.
//!
//! Rules are written by the user in `.crumb/discord.json` and validated
//! strictly by the one loader, [`crate::discord::config`]; an invalid rule
//! refuses the whole file. The model can never create or change them. See
//! `docs/guides/discord-config.md` for the format.
//!
//! - [`parse`] reads and validates the `rules` arrays.
//! - [`evaluate`] matches Gateway events against rules, with loop protection,
//!   cooldowns and daily caps, and finds due digests.
//! - [`execute`] carries out what a rule asks for through two traits that
//!   the inbound-turn code implements.
//! - [`persist`] keeps the digest ledger under `.crumb/discord/`.
//! - [`timing`] parses schedules, UTC offsets and durations.

pub(crate) mod evaluate;
pub(crate) mod execute;
pub(crate) mod parse;
pub(crate) mod persist;
pub(crate) mod timing;

use chrono::{DateTime, Utc};

use parse::{RuleSet, Trigger};
use persist::DigestLedger;

const STATUS_TIME: &str = "%Y-%m-%d %H:%M UTC";

/// Lines for `crumb discord status` and `/discord status`: the rule count
/// and each digest's next run. Invalid rules never get here: the loader
/// refuses the whole file and status shows that error instead.
pub(crate) fn status_lines(
    set: &RuleSet,
    ledger: &DigestLedger,
    now: DateTime<Utc>,
) -> Vec<String> {
    let mut lines = vec![format!("rules: {} active", set.rules.len())];
    for rule in &set.rules {
        let Trigger::Schedule(schedule) = &rule.trigger else {
            continue;
        };
        let next = schedule.next_due(now).format(STATUS_TIME);
        let last = ledger.last_run(&rule.id).map_or_else(
            || "never".to_owned(),
            |time| time.format(STATUS_TIME).to_string(),
        );
        lines.push(format!(
            "  digest \"{}\": {}, next {next}, last {last}",
            rule.id,
            schedule.describe()
        ));
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_lists_rules_and_digests() {
        let document = serde_json::json!({"servers": {"100000000000000001": {"channels": {
        "100000000000000002": {"auto_post": false, "rules": [
            {"name": "morning", "trigger": {"schedule": {"daily": "09:00", "tz": "+05:30"}},
             "action": {"digest": {"channels": ["100000000000000002"], "to": "owner_dm"}}},
            {"trigger": "mention", "action": "draft_reply"}
        ]}}}}});
        let set = parse::parse_rules(&document);
        assert!(set.errors.is_empty(), "{:?}", set.errors);
        let now = DateTime::parse_from_rfc3339("2026-12-22T00:00:00Z")
            .expect("valid timestamp")
            .with_timezone(&Utc);
        let lines = status_lines(&set, &DigestLedger::default(), now);
        assert_eq!(lines[0], "rules: 2 active");
        assert_eq!(
            lines[1],
            "  digest \"morning\": daily 09:00 +05:30, next 2026-12-22 03:30 UTC, last never"
        );
    }
}
