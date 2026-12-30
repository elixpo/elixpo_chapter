//! Strict parsing of the user-written `rules` arrays in `.crumb/discord.json`.
//!
//! Rules live under `servers.<id>.rules` (server-wide) and
//! `servers.<id>.channels.<id>.rules` (one channel). Only the `rules` arrays
//! are read here; the rest of the file belongs to the Discord config loader.
//! Every rule is validated on its own: an unknown key, trigger or action
//! makes that rule invalid, it is reported and skipped, and the other rules
//! still load. Nothing is guessed.

use std::collections::HashSet;

use chrono::TimeDelta;
use serde_json::{Map, Value};

use super::timing::{Schedule, parse_duration};

/// Cooldown per rule and channel when a rule sets none.
pub(crate) const DEFAULT_COOLDOWN: TimeDelta = TimeDelta::minutes(5);
/// Firings per rule per UTC day when a rule sets no `daily_cap`.
pub(crate) const DEFAULT_DAILY_CAP: u32 = 20;
/// Look-back of a digest when its action sets no `since`.
pub(crate) const DEFAULT_DIGEST_SINCE: TimeDelta = TimeDelta::hours(24);
/// Largest allowed `daily_cap`.
const MAX_DAILY_CAP: u64 = 500;
/// Most keywords one rule may list.
const MAX_KEYWORDS: usize = 50;

const RULE_KEYS: &[&str] = &[
    "name",
    "trigger",
    "action",
    "continue",
    "cooldown",
    "daily_cap",
];

/// One validated rule.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Rule {
    /// The rule's `name`, or `<server>/<channel or *>#<index>` without one.
    pub(crate) id: String,
    pub(crate) server: String,
    /// `None` for a server-wide rule.
    pub(crate) channel: Option<String>,
    pub(crate) trigger: Trigger,
    pub(crate) action: Action,
    pub(crate) cooldown: TimeDelta,
    pub(crate) daily_cap: u32,
    /// Keep evaluating later rules after this one fires.
    pub(crate) keep_going: bool,
}

/// What makes a rule fire.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Trigger {
    /// The bot is mentioned. A non-empty list narrows it to those authors.
    Mention { authors: Vec<String> },
    /// Any of these phrases appears as whole words, ignoring case. Each
    /// phrase is stored as its lower-case words.
    Keyword(Vec<Vec<String>>),
    /// A thread is created in the channel.
    NewThread,
    /// A digest schedule.
    Schedule(Schedule),
}

/// What a rule does when it fires.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Action {
    /// A read-only turn whose reply is a draft for the owner.
    DraftReply,
    /// A read-only turn whose reply is posted if the channel auto-posts,
    /// and is a draft otherwise.
    Reply,
    /// A summary of the thread or recent messages for another channel,
    /// posted or drafted like `Reply`.
    SummarizeTo { channel: String },
    /// A notice to the owner, with no turn.
    NotifyOnly,
    /// A scheduled digest of several channels.
    Digest(DigestSpec),
}

/// The options of a `digest` action.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DigestSpec {
    pub(crate) channels: Vec<String>,
    pub(crate) to: DigestTarget,
    /// The longest look-back, used on the first run and after long gaps.
    pub(crate) since: TimeDelta,
}

/// Where a digest goes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum DigestTarget {
    Channel(String),
    OwnerDm,
}

/// A rule that failed validation and was skipped.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RuleError {
    /// Where the rule is, e.g. `servers.1.channels.2.rules[0]`.
    pub(crate) location: String,
    pub(crate) message: String,
}

/// All valid rules, in evaluation order, and the invalid ones.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct RuleSet {
    pub(crate) rules: Vec<Rule>,
    pub(crate) errors: Vec<RuleError>,
}

impl RuleSet {
    fn reject(&mut self, location: String, message: impl Into<String>) {
        self.errors.push(RuleError {
            location,
            message: message.into(),
        });
    }
}

/// Reads the `rules` arrays from a parsed `.crumb/discord.json` document.
pub(crate) fn parse_rules(document: &Value) -> RuleSet {
    let mut set = RuleSet::default();
    let Some(servers) = document.get("servers").and_then(Value::as_object) else {
        return set;
    };
    for (server, body) in servers {
        let Some(body) = body.as_object() else {
            continue;
        };
        if let Some(rules) = body.get("rules") {
            parse_list(&mut set, server, None, rules);
        }
        if let Some(channels) = body.get("channels").and_then(Value::as_object) {
            for (channel, channel_body) in channels {
                if let Some(rules) = channel_body.get("rules") {
                    parse_list(&mut set, server, Some(channel), rules);
                }
            }
        }
    }
    set
}

fn parse_list(set: &mut RuleSet, server: &str, channel: Option<&str>, rules: &Value) {
    let base = match channel {
        Some(channel) => format!("servers.{server}.channels.{channel}.rules"),
        None => format!("servers.{server}.rules"),
    };
    if !is_snowflake(server) || channel.is_some_and(|channel| !is_snowflake(channel)) {
        set.reject(base, "server and channel keys must be Discord ids");
        return;
    }
    let Some(list) = rules.as_array() else {
        set.reject(base, "rules must be an array");
        return;
    };
    let mut names: HashSet<String> = set.rules.iter().map(|rule| rule.id.clone()).collect();
    for (index, value) in list.iter().enumerate() {
        let location = format!("{base}[{index}]");
        let fallback_id = format!("{server}/{}#{index}", channel.unwrap_or("*"));
        match parse_rule(value, server, channel, fallback_id) {
            Ok(rule) if !names.insert(rule.id.clone()) => {
                set.reject(location, format!("duplicate rule name \"{}\"", rule.id));
            }
            Ok(rule) => set.rules.push(rule),
            Err(message) => set.reject(location, message),
        }
    }
}

fn parse_rule(
    value: &Value,
    server: &str,
    channel: Option<&str>,
    fallback_id: String,
) -> Result<Rule, String> {
    let object = value.as_object().ok_or("a rule must be an object")?;
    if object.contains_key("from") {
        return Err(
            "\"from\" was removed: only the owner and the server's allowed_users \
                    trigger rules; narrow a mention rule with {\"mention\": {\"from\": [ids]}}"
                .to_owned(),
        );
    }
    reject_unknown(object, RULE_KEYS, "rule")?;
    let name = match object.get("name") {
        None => None,
        Some(name) => Some(parse_name(name)?),
    };
    let trigger = parse_trigger(object.get("trigger").ok_or("missing \"trigger\"")?)?;
    let action = parse_action(object.get("action").ok_or("missing \"action\"")?)?;
    let scheduled = matches!(trigger, Trigger::Schedule(_));
    if scheduled != matches!(action, Action::Digest(_)) {
        return Err("a schedule trigger goes with a digest action, and only with it".to_owned());
    }
    if scheduled {
        if name.is_none() {
            return Err(
                "a schedule rule needs a \"name\" so its last run is remembered".to_owned(),
            );
        }
        if let Some(key) = ["continue", "cooldown", "daily_cap"]
            .into_iter()
            .find(|key| object.contains_key(*key))
        {
            return Err(format!("\"{key}\" does not apply to a schedule rule"));
        }
    }
    let keep_going = match object.get("continue") {
        None => false,
        Some(value) => value
            .as_bool()
            .ok_or("\"continue\" must be true or false")?,
    };
    let cooldown = match object.get("cooldown") {
        None => DEFAULT_COOLDOWN,
        Some(value) => parse_duration(
            value
                .as_str()
                .ok_or("\"cooldown\" must be a string like \"5m\"")?,
        )?,
    };
    let daily_cap = match object.get("daily_cap") {
        None => DEFAULT_DAILY_CAP,
        Some(value) => value
            .as_u64()
            .filter(|cap| (1..=MAX_DAILY_CAP).contains(cap))
            .and_then(|cap| u32::try_from(cap).ok())
            .ok_or(format!(
                "\"daily_cap\" must be a whole number from 1 to {MAX_DAILY_CAP}"
            ))?,
    };
    Ok(Rule {
        id: name.unwrap_or(fallback_id),
        server: server.to_owned(),
        channel: channel.map(str::to_owned),
        trigger,
        action,
        cooldown,
        daily_cap,
        keep_going,
    })
}

fn parse_name(value: &Value) -> Result<String, String> {
    let name = value.as_str().ok_or("\"name\" must be a string")?.trim();
    if name.is_empty() || name.chars().count() > 64 || name.chars().any(char::is_control) {
        return Err("\"name\" must be 1 to 64 printable characters".to_owned());
    }
    Ok(name.to_owned())
}

/// Splits a trigger or action into its name and options. A bare string has
/// no options; an object must have exactly one key.
fn split_variant<'a>(value: &'a Value, what: &str) -> Result<(&'a str, Option<&'a Value>), String> {
    match value {
        Value::String(name) => Ok((name.as_str(), None)),
        Value::Object(object) if object.len() == 1 => {
            let (name, options) = object.iter().next().ok_or("empty object")?;
            Ok((name.as_str(), Some(options)))
        }
        _ => Err(format!(
            "{what} must be a name like \"mention\" or an object with one key"
        )),
    }
}

fn parse_trigger(value: &Value) -> Result<Trigger, String> {
    match split_variant(value, "trigger")? {
        ("mention", None) => Ok(Trigger::Mention {
            authors: Vec::new(),
        }),
        ("mention", Some(options)) => {
            let object = options
                .as_object()
                .ok_or("mention options must be an object like {\"from\": [\"<user id>\"]}")?;
            reject_unknown(object, &["from"], "mention")?;
            let authors = id_list(
                object.get("from").ok_or("mention options need \"from\"")?,
                "mention from",
            )?;
            Ok(Trigger::Mention { authors })
        }
        ("new_thread", None) => Ok(Trigger::NewThread),
        ("keyword", Some(options)) => parse_keywords(options).map(Trigger::Keyword),
        ("schedule", Some(options)) => Schedule::parse(options).map(Trigger::Schedule),
        ("new_thread", Some(_)) => Err("new_thread takes no options".to_owned()),
        ("keyword" | "schedule", None) => {
            Err("keyword and schedule triggers need options".to_owned())
        }
        (other, _) => Err(format!(
            "unknown trigger \"{other}\"; expected mention, keyword, new_thread or schedule"
        )),
    }
}

fn parse_keywords(value: &Value) -> Result<Vec<Vec<String>>, String> {
    let list = value
        .as_array()
        .filter(|list| !list.is_empty() && list.len() <= MAX_KEYWORDS)
        .ok_or(format!("keyword needs a list of 1 to {MAX_KEYWORDS} words"))?;
    list.iter()
        .map(|entry| {
            let text = entry.as_str().ok_or("each keyword must be a string")?;
            if !text.chars().all(|c| is_word_char(c) || c == ' ') {
                return Err(format!(
                    "keyword \"{text}\" may contain only letters, digits, _ and spaces"
                ));
            }
            let words = words(text);
            if words.is_empty() {
                return Err("a keyword cannot be empty".to_owned());
            }
            Ok(words)
        })
        .collect()
}

fn parse_action(value: &Value) -> Result<Action, String> {
    match split_variant(value, "action")? {
        ("draft_reply", None) => Ok(Action::DraftReply),
        ("reply", None) => Ok(Action::Reply),
        ("notify_only", None) => Ok(Action::NotifyOnly),
        ("summarize_to", Some(options)) => {
            let object = options
                .as_object()
                .ok_or("summarize_to needs {\"channel\": \"<id>\"}")?;
            reject_unknown(object, &["channel"], "summarize_to")?;
            let channel = id(
                object
                    .get("channel")
                    .ok_or("summarize_to needs \"channel\"")?,
                "summarize_to channel",
            )?;
            Ok(Action::SummarizeTo { channel })
        }
        ("digest", Some(options)) => parse_digest(options).map(Action::Digest),
        ("draft_reply" | "reply" | "notify_only", Some(_)) => {
            Err("draft_reply, reply and notify_only take no options".to_owned())
        }
        ("summarize_to" | "digest", None) => Err("summarize_to and digest need options".to_owned()),
        (other, _) => Err(format!(
            "unknown action \"{other}\"; expected draft_reply, reply, summarize_to, notify_only or digest"
        )),
    }
}

fn parse_digest(value: &Value) -> Result<DigestSpec, String> {
    let object = value
        .as_object()
        .ok_or("digest needs {\"channels\": [...], \"to\": ...}")?;
    reject_unknown(object, &["channels", "to", "since"], "digest")?;
    let channels = id_list(
        object.get("channels").ok_or("digest needs \"channels\"")?,
        "digest channels",
    )?;
    let to = match object.get("to").ok_or("digest needs \"to\"")?.as_str() {
        Some("owner_dm") => DigestTarget::OwnerDm,
        Some(channel) if is_snowflake(channel) => DigestTarget::Channel(channel.to_owned()),
        _ => return Err("digest \"to\" must be a channel id or \"owner_dm\"".to_owned()),
    };
    let since = match object.get("since") {
        None => DEFAULT_DIGEST_SINCE,
        Some(value) => parse_duration(
            value
                .as_str()
                .ok_or("digest \"since\" must be a string like \"24h\"")?,
        )?,
    };
    Ok(DigestSpec {
        channels,
        to,
        since,
    })
}

fn reject_unknown(object: &Map<String, Value>, allowed: &[&str], what: &str) -> Result<(), String> {
    match object.keys().find(|key| !allowed.contains(&key.as_str())) {
        Some(key) => Err(format!(
            "unknown {what} key \"{key}\"; expected one of {}",
            allowed.join(", ")
        )),
        None => Ok(()),
    }
}

fn id(value: &Value, what: &str) -> Result<String, String> {
    match value.as_str() {
        Some(text) if is_snowflake(text) => Ok(text.to_owned()),
        _ => Err(format!("{what} must be a Discord id (digits, as a string)")),
    }
}

fn id_list(value: &Value, what: &str) -> Result<Vec<String>, String> {
    let list = value
        .as_array()
        .filter(|list| !list.is_empty())
        .ok_or(format!("{what} must be a non-empty list of Discord ids"))?;
    list.iter().map(|entry| id(entry, what)).collect()
}

/// Whether `text` is a Discord id: 17 to 20 digits, as everywhere else.
pub(crate) fn is_snowflake(text: &str) -> bool {
    crumb_tools::is_discord_snowflake(text)
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// The lower-case words of `text`; anything but letters, digits and `_`
/// separates words.
pub(crate) fn words(text: &str) -> Vec<String> {
    text.split(|c: char| !is_word_char(c))
        .filter(|word| !word.is_empty())
        .map(str::to_lowercase)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn with_rules(rules: &Value) -> Value {
        json!({"servers": {"100000000000000100": {"channels": {"100000000000000200": {"auto_post": true, "rules": rules}}}}})
    }

    #[test]
    fn parses_every_trigger_and_action() {
        let document = json!({"servers": {"100000000000000100": {
            "rules": [{"trigger": "new_thread", "action": "notify_only"}],
            "channels": {"100000000000000200": {"rules": [
                {"name": "deploys", "trigger": {"keyword": ["deploy", "build failed"]}, "action": "reply",
                 "cooldown": "10m", "daily_cap": 5, "continue": true},
                {"trigger": {"mention": {"from": ["100000000000000300"]}}, "action": {"summarize_to": {"channel": "100000000000000400"}}},
                {"trigger": "mention", "action": "draft_reply"},
                {"name": "morning", "trigger": {"schedule": {"daily": "09:00", "tz": "+05:30"}},
                 "action": {"digest": {"channels": ["100000000000000200", "100000000000000201"], "to": "owner_dm", "since": "12h"}}}
            ]}}
        }}});
        let set = parse_rules(&document);
        assert_eq!(set.errors, Vec::new());
        assert_eq!(set.rules.len(), 5);
        let deploys = &set.rules[1];
        assert_eq!(deploys.id, "deploys");
        assert_eq!(
            deploys.trigger,
            Trigger::Keyword(vec![
                vec!["deploy".to_owned()],
                vec!["build".to_owned(), "failed".to_owned()]
            ])
        );
        assert_eq!(deploys.cooldown, TimeDelta::minutes(10));
        assert_eq!(deploys.daily_cap, 5);
        assert!(deploys.keep_going);
        assert_eq!(set.rules[0].id, "100000000000000100/*#0");
        assert_eq!(set.rules[0].channel, None);
        assert_eq!(set.rules[3].cooldown, DEFAULT_COOLDOWN);
        assert_eq!(set.rules[3].daily_cap, DEFAULT_DAILY_CAP);
        let Action::Digest(digest) = &set.rules[4].action else {
            panic!("expected a digest");
        };
        assert_eq!(digest.to, DigestTarget::OwnerDm);
        assert_eq!(digest.since, TimeDelta::hours(12));
    }

    fn single_error(rule: &Value) -> String {
        let set = parse_rules(&with_rules(&json!([rule])));
        assert!(set.rules.is_empty(), "rule should be skipped: {rule}");
        assert_eq!(set.errors.len(), 1);
        assert_eq!(
            set.errors[0].location,
            "servers.100000000000000100.channels.100000000000000200.rules[0]"
        );
        set.errors[0].message.clone()
    }

    #[test]
    fn rejects_unknown_keys_and_names() {
        let unknown_key =
            single_error(&json!({"trigger": "mention", "action": "reply", "priority": 1}));
        assert!(unknown_key.contains("unknown rule key \"priority\""));
        let unknown_trigger = single_error(&json!({"trigger": "reaction", "action": "reply"}));
        assert!(unknown_trigger.contains("unknown trigger \"reaction\""));
        let unknown_action = single_error(&json!({"trigger": "mention", "action": "ban"}));
        assert!(unknown_action.contains("unknown action \"ban\""));
        let digest_key = single_error(
            &json!({"name": "d", "trigger": {"schedule": {"daily": "09:00"}},
            "action": {"digest": {"channels": ["100000000000000001"], "to": "owner_dm", "format": "long"}}}),
        );
        assert!(digest_key.contains("unknown digest key \"format\""));
        let summarize_key = single_error(&json!({"trigger": "mention",
            "action": {"summarize_to": {"channel": "100000000000000001", "ping": true}}}));
        assert!(summarize_key.contains("unknown summarize_to key"));
    }

    #[test]
    fn rejects_bad_shapes() {
        assert!(single_error(&json!({"action": "reply"})).contains("missing \"trigger\""));
        assert!(
            single_error(&json!({"trigger": "mention", "action": "reply", "from": "anyone"}))
                .contains("\"from\" was removed")
        );
        assert!(
            single_error(&json!({"trigger": {"keyword": ["c++"]}, "action": "reply"}))
                .contains("only letters")
        );
        assert!(
            single_error(&json!({"trigger": {"keyword": []}, "action": "reply"}))
                .contains("keyword needs")
        );
        assert!(
            single_error(&json!({"trigger": "mention", "action": "reply", "daily_cap": 0}))
                .contains("daily_cap")
        );
        assert!(
            single_error(
                &json!({"trigger": "mention", "action": {"summarize_to": {"channel": "general"}}})
            )
            .contains("Discord id")
        );
        assert!(
            single_error(&json!({"trigger": {"mention": {}, "keyword": ["x"]}, "action": "reply"}))
                .contains("one key")
        );
        // Schedules need a digest, a name, and none of the per-message options.
        assert!(single_error(&json!({"name": "d", "trigger": {"schedule": {"daily": "09:00"}}, "action": "reply"})).contains("digest"));
        assert!(
            single_error(&json!({"trigger": {"schedule": {"daily": "09:00"}},
            "action": {"digest": {"channels": ["100000000000000001"], "to": "owner_dm"}}}))
            .contains("needs a \"name\"")
        );
        assert!(
            single_error(
                &json!({"name": "d", "trigger": {"schedule": {"daily": "09:00"}},
            "action": {"digest": {"channels": ["100000000000000001"], "to": "owner_dm"}}, "cooldown": "5m"})
            )
            .contains("does not apply")
        );
        assert!(single_error(&json!({"trigger": "mention", "action": {"digest": {"channels": ["100000000000000001"], "to": "owner_dm"}}})).contains("schedule"));
    }

    #[test]
    fn invalid_rules_are_skipped_and_valid_ones_kept() {
        let set = parse_rules(&with_rules(&json!([
            {"trigger": "mention", "action": "nope"},
            {"name": "a", "trigger": "mention", "action": "reply"},
            {"name": "a", "trigger": "new_thread", "action": "reply"}
        ])));
        assert_eq!(set.rules.len(), 1);
        assert_eq!(set.rules[0].id, "a");
        assert_eq!(set.errors.len(), 2);
        assert!(set.errors[1].message.contains("duplicate rule name"));
    }

    #[test]
    fn rejects_rules_under_non_id_keys() {
        let set = parse_rules(
            &json!({"servers": {"main": {"rules": [{"trigger": "mention", "action": "reply"}]}}}),
        );
        assert_eq!(set.rules, [] as [crate::discord_rules::parse::Rule; 0]);
        assert!(set.errors[0].message.contains("Discord ids"));
    }

    #[test]
    fn ignores_documents_without_rules() {
        assert_eq!(parse_rules(&json!({})), RuleSet::default());
        assert_eq!(
            parse_rules(
                &json!({"servers": {"100000000000000001": {"channels": {"100000000000000002": {"auto_post": true}}}}})
            ),
            RuleSet::default()
        );
    }

    #[test]
    fn splits_words() {
        assert_eq!(
            words("Deploy-now, PLEASE!"),
            vec!["deploy", "now", "please"]
        );
        assert_eq!(words("snake_case ok"), vec!["snake_case", "ok"]);
    }
}
