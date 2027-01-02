//! Deterministic triage for requests the user sends while the main agent is
//! busy: handle here, hand to a new sub-agent, or pass to the sub-agent that
//! already owns the files the request names.

use super::DelegateStatus;

/// Fewer words than this is a quick request the main agent takes itself.
const LARGE_REQUEST_WORDS: usize = 30;
/// Most characters of a generated title.
const TITLE_CHARS: usize = 48;

/// First words that refer to the work in progress: corrections, additions
/// and acknowledgements belong to the main agent.
const FOLLOW_UP_WORDS: [&str; 20] = [
    "no", "not", "don't", "dont", "stop", "wait", "actually", "instead", "also", "and", "but",
    "then", "yes", "ok", "okay", "thanks", "that", "it", "this", "keep",
];

/// Words that mark a self-contained piece of work worth its own agent.
const WORK_TERMS: [&str; 22] = [
    "implement",
    "refactor",
    "investigate",
    "migrate",
    "rewrite",
    "port",
    "audit",
    "review",
    "add support",
    "write tests",
    "add tests",
    "build",
    "design",
    "document",
    "benchmark",
    "profile",
    "set up",
    "create",
    "fix all",
    "update all",
    "research",
    "analyse",
];

/// Where a request sent while the main agent is busy goes.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Intake {
    /// The main agent handles it, between steps or when it is free.
    Here,
    /// A new sub-agent takes it, under this title.
    Delegate { title: String },
    /// The running sub-agent that owns the files it names takes it.
    Steer { id: String, title: String },
}

/// Decides where `request` goes, given the session's sub-agents. Cheap and
/// deterministic: file claims first, then size and wording.
#[must_use]
pub fn triage(request: &str, agents: &[DelegateStatus]) -> Intake {
    let request = request.trim();
    let paths = mentioned_paths(request);
    if !paths.is_empty()
        && let Some(owner) = agents
            .iter()
            .find(|agent| agent.state.is_active() && agent.touches(&paths))
    {
        return Intake::Steer {
            id: owner.id.clone(),
            title: owner.title.clone(),
        };
    }
    let words = request.split_whitespace().count();
    if words < LARGE_REQUEST_WORDS {
        return Intake::Here;
    }
    let lower = request.to_lowercase();
    let first = lower
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .trim_matches(|character: char| !character.is_alphanumeric() && character != '\'');
    if FOLLOW_UP_WORDS.contains(&first) {
        return Intake::Here;
    }
    // A question is answered quickly unless it is long.
    if request.ends_with('?') && words < LARGE_REQUEST_WORDS * 2 {
        return Intake::Here;
    }
    if WORK_TERMS.iter().any(|term| lower.contains(term)) {
        return Intake::Delegate {
            title: title_for(request),
        };
    }
    Intake::Here
}

/// File and folder paths `text` names, such as `src/lib.rs` or `docs/`.
#[must_use]
pub fn mentioned_paths(text: &str) -> Vec<String> {
    let mut paths = Vec::new();
    for word in text.split_whitespace() {
        let word = word
            .trim_matches(|character: char| {
                matches!(
                    character,
                    '`' | '"' | '\'' | '(' | ')' | ',' | ';' | ':' | '!' | '?'
                )
            })
            .trim_end_matches('.');
        if word.contains("://") || word.starts_with('@') || word.len() < 3 {
            continue;
        }
        let has_extension = word.rsplit_once('.').is_some_and(|(stem, extension)| {
            !stem.is_empty()
                && (1..=5).contains(&extension.len())
                && extension
                    .chars()
                    .all(|character| character.is_ascii_alphanumeric())
                && extension
                    .chars()
                    .any(|character| character.is_ascii_alphabetic())
        });
        if (word.contains('/') || has_extension) && !paths.iter().any(|path| path == word) {
            paths.push(word.to_owned());
        }
    }
    paths
}

/// A short title from the request's first line or sentence.
fn title_for(request: &str) -> String {
    let first = request
        .lines()
        .next()
        .unwrap_or_default()
        .split(". ")
        .next()
        .unwrap_or_default()
        .trim();
    if first.chars().count() <= TITLE_CHARS {
        return first.trim_end_matches('.').to_owned();
    }
    let mut title = String::new();
    for word in first.split_whitespace() {
        if title.chars().count() + word.chars().count() + 1 > TITLE_CHARS {
            break;
        }
        if !title.is_empty() {
            title.push(' ');
        }
        title.push_str(word);
    }
    if title.is_empty() {
        title = first.chars().take(TITLE_CHARS).collect();
    }
    title.push('…');
    title
}
