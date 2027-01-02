//! Matching Discord events against rules, with loop protection and limits.
//!
//! The engine is pure: it never touches the network. It turns an event into
//! a list of [`Dispatch`]es, which `execute` carries out.
//!
//! Order: the rules of the event's channel (a thread uses its parent
//! channel's rules) come first, in file order, then the server-wide rules.
//! The first rule that matches wins, unless it has `"continue": true`.
//! A rule that matches but is held back by its cooldown or daily cap still
//! counts as the match, so a later catch-all rule does not fire instead.

use std::collections::HashMap;

use chrono::{DateTime, NaiveDate, Utc};

use super::parse::{Action, DigestTarget, Rule, RuleSet, Trigger, words};
use super::persist::DigestLedger;

/// Who sent a message or created a thread.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Author {
    pub(crate) id: String,
    /// True for bot users, webhooks and system messages.
    pub(crate) is_bot: bool,
    /// True for the owner and the server's `allowed_users`.
    pub(crate) allowed: bool,
}

/// A message seen on the Gateway.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct InboundMessage {
    /// `None` for a direct message; rules never apply to those.
    pub(crate) server: Option<String>,
    pub(crate) channel: String,
    /// The parent channel when the message is in a thread.
    pub(crate) parent: Option<String>,
    pub(crate) message: String,
    pub(crate) author: Author,
    pub(crate) content: String,
    pub(crate) mentions_bot: bool,
}

/// A thread created in a channel.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ThreadCreated {
    pub(crate) server: String,
    pub(crate) parent: String,
    pub(crate) thread: String,
    pub(crate) creator: Author,
}

/// Work a rule asks for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Dispatch {
    pub(crate) rule: String,
    pub(crate) server: String,
    pub(crate) task: Task,
}

/// The kinds of work a rule can ask for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Task {
    /// Write a reply in `channel`, to `message` when there is one (a new
    /// thread has none). `may_post` is false for `draft_reply`.
    Reply {
        channel: String,
        message: Option<String>,
        may_post: bool,
    },
    /// Summarise `source` (a thread, or the messages before `message`) for
    /// the channel `to`.
    Summarize {
        source: String,
        message: Option<String>,
        to: String,
    },
    /// Tell the owner, without a turn.
    Notify {
        channel: String,
        message: Option<String>,
    },
    /// Summarise `channels` since `since` for `to`.
    Digest {
        channels: Vec<String>,
        to: DigestTarget,
        since: DateTime<Utc>,
    },
}

/// Why a matching rule did not fire.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Held {
    Cooldown {
        #[allow(dead_code, reason = "kept for tests and debugging output")]
        until: DateTime<Utc>,
    },
    DailyCap,
}

/// The result of one event.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Evaluation {
    pub(crate) dispatches: Vec<Dispatch>,
    /// Rules that matched but were held back, with the reason.
    pub(crate) held: Vec<(String, Held)>,
    /// Whether any rule matched. When a mention matches no rule, the
    /// default mention handling applies.
    pub(crate) matched: bool,
}

/// What happened, as far as matching is concerned.
enum Event<'a> {
    Message {
        words: Vec<String>,
        mentions_bot: bool,
        author: &'a Author,
        channel: &'a str,
        message: &'a str,
    },
    Thread {
        creator: &'a Author,
        thread: &'a str,
    },
}

/// Evaluates rules and keeps their cooldowns and daily counts in memory.
#[derive(Debug)]
pub(crate) struct RuleEngine {
    rules: Vec<Rule>,
    bot_user: String,
    last_fired: HashMap<(String, String), DateTime<Utc>>,
    fired_today: HashMap<String, (NaiveDate, u32)>,
}

impl RuleEngine {
    /// An engine for the valid rules of `set`, run by the bot user `bot_user`.
    pub(crate) fn new(set: &RuleSet, bot_user: &str) -> Self {
        Self {
            rules: set.rules.clone(),
            bot_user: bot_user.to_owned(),
            last_fired: HashMap::new(),
            fired_today: HashMap::new(),
        }
    }

    /// Takes the rules of a freshly loaded config and the bot's own user id.
    /// Cooldowns and daily counts of rules that keep their id survive, so a
    /// config edit does not reset them.
    pub(crate) fn set_rules(&mut self, set: &RuleSet, bot_user: &str) {
        if self.rules != set.rules {
            self.rules.clone_from(&set.rules);
            let ids: std::collections::HashSet<&str> =
                self.rules.iter().map(|rule| rule.id.as_str()).collect();
            self.last_fired
                .retain(|(rule, _), _| ids.contains(rule.as_str()));
            self.fired_today
                .retain(|rule, _| ids.contains(rule.as_str()));
        }
        if self.bot_user != bot_user {
            bot_user.clone_into(&mut self.bot_user);
        }
    }

    fn is_loop(&self, author: &Author) -> bool {
        author.is_bot || author.id == self.bot_user
    }

    /// Evaluates a message. Messages from bots, webhooks and this bot itself
    /// never match anything.
    pub(crate) fn on_message(
        &mut self,
        message: &InboundMessage,
        now: DateTime<Utc>,
    ) -> Evaluation {
        if self.is_loop(&message.author) {
            return Evaluation::default();
        }
        let Some(server) = message.server.as_deref() else {
            return Evaluation::default();
        };
        let home = message.parent.as_deref().unwrap_or(&message.channel);
        let event = Event::Message {
            words: words(&message.content),
            mentions_bot: message.mentions_bot,
            author: &message.author,
            channel: &message.channel,
            message: &message.message,
        };
        self.evaluate(server, home, &event, now)
    }

    /// Evaluates a new thread. Threads created by bots never match.
    pub(crate) fn on_thread_created(
        &mut self,
        thread: &ThreadCreated,
        now: DateTime<Utc>,
    ) -> Evaluation {
        if self.is_loop(&thread.creator) {
            return Evaluation::default();
        }
        let event = Event::Thread {
            creator: &thread.creator,
            thread: &thread.thread,
        };
        self.evaluate(&thread.server, &thread.parent, &event, now)
    }

    fn evaluate(
        &mut self,
        server: &str,
        home: &str,
        event: &Event<'_>,
        now: DateTime<Utc>,
    ) -> Evaluation {
        let mut evaluation = Evaluation::default();
        let order = self
            .rules
            .iter()
            .enumerate()
            .filter(|(_, rule)| rule.server == server && rule.channel.as_deref() == Some(home))
            .chain(
                self.rules
                    .iter()
                    .enumerate()
                    .filter(|(_, rule)| rule.server == server && rule.channel.is_none()),
            )
            .filter(|(_, rule)| matches_event(rule, event))
            .map(|(index, _)| index)
            .collect::<Vec<_>>();
        for index in order {
            let rule = &self.rules[index];
            let (id, keep_going) = (rule.id.clone(), rule.keep_going);
            evaluation.matched = true;
            match self.take_slot(index, home, now) {
                Ok(()) => {
                    let task = task_for(&self.rules[index], event);
                    evaluation.dispatches.push(Dispatch {
                        rule: id,
                        server: server.to_owned(),
                        task,
                    });
                }
                Err(held) => evaluation.held.push((id, held)),
            }
            if !keep_going {
                break;
            }
        }
        evaluation
    }

    /// Checks the rule's daily cap and its cooldown in `channel`, and
    /// records a firing when both allow it.
    fn take_slot(&mut self, index: usize, channel: &str, now: DateTime<Utc>) -> Result<(), Held> {
        let rule = &self.rules[index];
        let today = now.date_naive();
        let count = match self.fired_today.get(&rule.id) {
            Some((day, count)) if *day == today => *count,
            _ => 0,
        };
        if count >= rule.daily_cap {
            return Err(Held::DailyCap);
        }
        let key = (rule.id.clone(), channel.to_owned());
        if let Some(last) = self.last_fired.get(&key) {
            let until = *last + rule.cooldown;
            if now < until {
                return Err(Held::Cooldown { until });
            }
        }
        self.fired_today.insert(rule.id.clone(), (today, count + 1));
        self.last_fired.insert(key, now);
        Ok(())
    }

    /// Digests that are due at `now`. Each due digest is marked as run in
    /// `ledger` before it is returned, so a failed or interrupted run is not
    /// retried in a loop, and missed runs are caught up once, not once per
    /// missed day. Save the ledger afterwards.
    pub(crate) fn due_digests(
        &self,
        ledger: &mut DigestLedger,
        now: DateTime<Utc>,
    ) -> Vec<Dispatch> {
        let mut due = Vec::new();
        for rule in &self.rules {
            let (Trigger::Schedule(schedule), Action::Digest(spec)) = (&rule.trigger, &rule.action)
            else {
                continue;
            };
            if let Some(since) = ledger.take_due(&rule.id, schedule, spec.since, now) {
                due.push(Dispatch {
                    rule: rule.id.clone(),
                    server: rule.server.clone(),
                    task: Task::Digest {
                        channels: spec.channels.clone(),
                        to: spec.to.clone(),
                        since,
                    },
                });
            }
        }
        due
    }
}

fn matches_event(rule: &Rule, event: &Event<'_>) -> bool {
    let author = match event {
        Event::Message { author, .. } => author,
        Event::Thread { creator, .. } => creator,
    };
    // Only the owner and the server's `allowed_users` fire rules.
    if !author.allowed {
        return false;
    }
    match (&rule.trigger, event) {
        (
            Trigger::Mention { authors },
            Event::Message {
                mentions_bot,
                author,
                ..
            },
        ) => *mentions_bot && (authors.is_empty() || authors.contains(&author.id)),
        (Trigger::Keyword(phrases), Event::Message { words, .. }) => {
            phrases.iter().any(|phrase| contains_phrase(words, phrase))
        }
        (Trigger::NewThread, Event::Thread { .. }) => true,
        _ => false,
    }
}

/// Whether `phrase` appears as consecutive whole words in `words`.
fn contains_phrase(words: &[String], phrase: &[String]) -> bool {
    !phrase.is_empty() && words.windows(phrase.len()).any(|window| window == phrase)
}

fn task_for(rule: &Rule, event: &Event<'_>) -> Task {
    let (channel, message) = match event {
        Event::Message {
            channel, message, ..
        } => (*channel, Some((*message).to_owned())),
        Event::Thread { thread, .. } => (*thread, None),
    };
    match &rule.action {
        Action::Reply | Action::DraftReply => Task::Reply {
            channel: channel.to_owned(),
            message,
            may_post: rule.action == Action::Reply,
        },
        Action::SummarizeTo { channel: to } => Task::Summarize {
            source: channel.to_owned(),
            message,
            to: to.clone(),
        },
        // Digest actions only pair with schedule triggers, which never
        // match an event; notify is the harmless fallback.
        Action::NotifyOnly | Action::Digest(_) => Task::Notify {
            channel: channel.to_owned(),
            message,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::discord_rules::parse::parse_rules;
    use chrono::TimeDelta;
    use serde_json::{Value, json};

    const BOT: &str = "100000000000000999";

    fn engine(rules: &Value) -> RuleEngine {
        let set = parse_rules(
            &json!({"servers": {"100000000000000100": {"channels": {"100000000000000200": {"rules": rules}}}}}),
        );
        assert_eq!(set.errors, Vec::new());
        RuleEngine::new(&set, BOT)
    }

    fn owner() -> Author {
        Author {
            id: "100000000000000001".to_owned(),
            is_bot: false,
            allowed: true,
        }
    }

    fn message(author: Author, content: &str) -> InboundMessage {
        InboundMessage {
            server: Some("100000000000000100".to_owned()),
            channel: "100000000000000200".to_owned(),
            parent: None,
            message: "100000000000000500".to_owned(),
            author,
            content: content.to_owned(),
            mentions_bot: false,
        }
    }

    fn now() -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-12-22T10:00:00Z")
            .expect("valid timestamp")
            .with_timezone(&Utc)
    }

    fn fired(evaluation: &Evaluation) -> Vec<&str> {
        evaluation
            .dispatches
            .iter()
            .map(|d| d.rule.as_str())
            .collect()
    }

    #[test]
    fn keywords_match_whole_words_ignoring_case() {
        let mut engine = engine(&json!([
            {"name": "k", "trigger": {"keyword": ["deploy", "build failed"]}, "action": "draft_reply", "cooldown": "1s"}
        ]));
        let mut at = now();
        for (content, expected) in [
            ("DEPLOY now please", true),
            ("ready to deploy.", true),
            ("we redeployed it", false),
            ("deployment done", false),
            ("the Build  failed again", true),
            ("build was not failed", false),
        ] {
            at += TimeDelta::seconds(5);
            let evaluation = engine.on_message(&message(owner(), content), at);
            assert_eq!(evaluation.matched, expected, "{content}");
        }
    }

    #[test]
    fn first_match_wins_unless_continue() {
        let mut engine = engine(&json!([
            {"name": "a", "trigger": {"keyword": ["x"]}, "action": "notify_only", "continue": true},
            {"name": "b", "trigger": {"keyword": ["x"]}, "action": "draft_reply"},
            {"name": "c", "trigger": {"keyword": ["x"]}, "action": "reply"}
        ]));
        let evaluation = engine.on_message(&message(owner(), "x"), now());
        assert_eq!(fired(&evaluation), vec!["a", "b"]);
        assert_eq!(
            evaluation.dispatches[1].task,
            Task::Reply {
                channel: "100000000000000200".to_owned(),
                message: Some("100000000000000500".to_owned()),
                may_post: false,
            }
        );
    }

    #[test]
    fn channel_rules_come_before_server_rules() {
        let set = parse_rules(&json!({"servers": {"100000000000000100": {
            "rules": [{"name": "server", "trigger": {"keyword": ["x"]}, "action": "notify_only"}],
            "channels": {"100000000000000200": {"rules": [{"name": "channel", "trigger": {"keyword": ["x"]}, "action": "reply"}]}}
        }}}));
        let mut engine = RuleEngine::new(&set, BOT);
        assert_eq!(
            fired(&engine.on_message(&message(owner(), "x"), now())),
            vec!["channel"]
        );
        let mut elsewhere = message(owner(), "x");
        elsewhere.channel = "100000000000000201".to_owned();
        assert_eq!(fired(&engine.on_message(&elsewhere, now())), vec!["server"]);
    }

    #[test]
    fn threads_use_their_parent_channel_rules() {
        let mut engine = engine(&json!([{"trigger": {"keyword": ["x"]}, "action": "reply"}]));
        let mut in_thread = message(owner(), "x");
        in_thread.channel = "100000000000000700".to_owned();
        in_thread.parent = Some("100000000000000200".to_owned());
        let evaluation = engine.on_message(&in_thread, now());
        assert!(
            matches!(&evaluation.dispatches[0].task, Task::Reply { channel, .. } if channel == "100000000000000700")
        );
    }

    #[test]
    fn cooldown_and_daily_cap_hold_rules_back() {
        let mut engine = engine(&json!([
            {"name": "k", "trigger": {"keyword": ["x"]}, "action": "notify_only", "cooldown": "5m", "daily_cap": 2}
        ]));
        let start = now();
        assert_eq!(
            fired(&engine.on_message(&message(owner(), "x"), start)),
            vec!["k"]
        );
        let held = engine.on_message(&message(owner(), "x"), start + TimeDelta::minutes(1));
        assert!(held.matched);
        assert_eq!(
            held.dispatches,
            [] as [crate::discord_rules::evaluate::Dispatch; 0]
        );
        assert_eq!(
            held.held,
            vec![(
                "k".to_owned(),
                Held::Cooldown {
                    until: start + TimeDelta::minutes(5)
                }
            )]
        );
        assert_eq!(
            fired(&engine.on_message(&message(owner(), "x"), start + TimeDelta::minutes(5))),
            vec!["k"]
        );
        let capped = engine.on_message(&message(owner(), "x"), start + TimeDelta::minutes(20));
        assert_eq!(capped.held, vec![("k".to_owned(), Held::DailyCap)]);
        // The cap resets on the next UTC day.
        let tomorrow = start + TimeDelta::days(1);
        assert_eq!(
            fired(&engine.on_message(&message(owner(), "x"), tomorrow)),
            vec!["k"]
        );
    }

    #[test]
    fn cooldown_is_per_channel() {
        let set = parse_rules(&json!({"servers": {"100000000000000100": {
            "rules": [{"name": "k", "trigger": {"keyword": ["x"]}, "action": "notify_only"}]
        }}}));
        let mut engine = RuleEngine::new(&set, BOT);
        assert_ne!(
            engine.on_message(&message(owner(), "x"), now()).dispatches,
            [] as [crate::discord_rules::evaluate::Dispatch; 0]
        );
        let mut other = message(owner(), "x");
        other.channel = "100000000000000201".to_owned();
        assert_ne!(
            engine.on_message(&other, now()).dispatches,
            [] as [crate::discord_rules::evaluate::Dispatch; 0]
        );
        assert_eq!(
            engine.on_message(&message(owner(), "x"), now()).dispatches,
            [] as [crate::discord_rules::evaluate::Dispatch; 0]
        );
    }

    #[test]
    fn never_fires_on_bots_or_itself() {
        let mut engine = engine(&json!([
            {"trigger": {"keyword": ["x"]}, "action": "reply"},
            {"trigger": "new_thread", "action": "reply"}
        ]));
        let own = Author {
            id: BOT.to_owned(),
            is_bot: false,
            allowed: true,
        };
        let other_bot = Author {
            id: "100000000000000042".to_owned(),
            is_bot: true,
            allowed: true,
        };
        assert_eq!(
            engine.on_message(&message(own.clone(), "x"), now()),
            Evaluation::default()
        );
        assert_eq!(
            engine.on_message(&message(other_bot.clone(), "x"), now()),
            Evaluation::default()
        );
        for creator in [own, other_bot] {
            let thread = ThreadCreated {
                server: "100000000000000100".to_owned(),
                parent: "100000000000000200".to_owned(),
                thread: "100000000000000700".to_owned(),
                creator,
            };
            assert_eq!(
                engine.on_thread_created(&thread, now()),
                Evaluation::default()
            );
        }
    }

    #[test]
    fn audience_and_mentions() {
        let mut engine = engine(&json!([
            {"name": "m", "trigger": {"mention": {"from": ["100000000000000007"]}}, "action": "draft_reply"},
            {"name": "k", "trigger": {"keyword": ["help"]}, "action": "notify_only"}
        ]));
        let stranger = Author {
            id: "100000000000000008".to_owned(),
            is_bot: false,
            allowed: false,
        };
        // A stranger cannot fire an "allowed" rule.
        assert!(!engine.on_message(&message(stranger, "help"), now()).matched);
        let mut mention = message(owner(), "hi");
        mention.mentions_bot = true;
        // The owner is not in the mention rule's list, so it does not match.
        assert!(!engine.on_message(&mention, now()).matched);
        mention.author.id = "100000000000000007".to_owned();
        assert_eq!(fired(&engine.on_message(&mention, now())), vec!["m"]);
    }

    #[test]
    fn new_thread_summarizes_the_thread() {
        let mut engine = engine(&json!([
            {"name": "t", "trigger": "new_thread", "action": {"summarize_to": {"channel": "100000000000000300"}}}
        ]));
        let thread = ThreadCreated {
            server: "100000000000000100".to_owned(),
            parent: "100000000000000200".to_owned(),
            thread: "100000000000000700".to_owned(),
            creator: owner(),
        };
        let evaluation = engine.on_thread_created(&thread, now());
        assert_eq!(
            evaluation.dispatches[0].task,
            Task::Summarize {
                source: "100000000000000700".to_owned(),
                message: None,
                to: "100000000000000300".to_owned(),
            }
        );
    }

    #[test]
    fn direct_messages_never_match_rules() {
        let mut engine = engine(&json!([{"trigger": {"keyword": ["x"]}, "action": "reply"}]));
        let mut dm = message(owner(), "x");
        dm.server = None;
        assert!(!engine.on_message(&dm, now()).matched);
    }
}
