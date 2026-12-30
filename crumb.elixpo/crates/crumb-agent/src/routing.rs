//! Deterministic, zero-AI routing between the native shell and agent runtime.

use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

/// Destination selected for one input line.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum InputRoute {
    Native,
    Agent,
    Negotiate,
}

/// Stable reason for a routing decision.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RouteReason {
    Empty,
    ExplicitAgentPrefix,
    ShellSyntax,
    ResolvedCommand,
    PossibleCommandTypo,
    SingleUnknownToken,
    NaturalLanguageCandidate,
    PolicyFallback,
}

/// Policy for input whose first word is not a known command.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UnknownInputPolicy {
    #[default]
    Agent,
    Negotiate,
    Native,
}

/// Configurable deterministic router policy.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct RoutePolicy {
    pub unknown_input: UnknownInputPolicy,
    pub typo_distance: usize,
}

impl Default for RoutePolicy {
    fn default() -> Self {
        Self {
            unknown_input: UnknownInputPolicy::Agent,
            typo_distance: 1,
        }
    }
}

/// Auditable result produced without a model or network call.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RouteDecision {
    pub route: InputRoute,
    pub reason: RouteReason,
    pub payload: String,
    pub suggestion: Option<String>,
}

/// Commands visible through `PATH` plus caller-supplied shell built-ins.
#[derive(Clone, Debug, Default)]
pub struct CommandCatalog {
    commands: BTreeSet<String>,
    powershell_commands: bool,
}

impl CommandCatalog {
    /// Discovers executable names from the current process environment.
    #[must_use]
    pub fn discover() -> Self {
        let mut catalog = Self::default();
        if let Some(path) = env::var_os("PATH") {
            for directory in env::split_paths(&path) {
                catalog.add_directory(&directory);
            }
        }
        catalog
    }

    #[must_use]
    pub fn with_commands(commands: impl IntoIterator<Item = String>) -> Self {
        Self {
            commands: commands
                .into_iter()
                .map(|command| normalize_command(&command))
                .collect(),
            powershell_commands: false,
        }
    }

    /// Recognizes PowerShell's `Verb-Noun` command form as native shell input.
    pub fn enable_powershell_commands(&mut self) {
        self.powershell_commands = true;
    }

    pub fn extend(&mut self, commands: impl IntoIterator<Item = String>) {
        self.commands.extend(
            commands
                .into_iter()
                .map(|command| normalize_command(&command)),
        );
    }

    fn add_directory(&mut self, directory: &Path) {
        let Ok(entries) = fs::read_dir(directory) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if is_executable(&path)
                && let Some(name) = path.file_name().and_then(|name| name.to_str())
            {
                self.commands.insert(normalize_command(name));
            }
        }
    }

    /// Routes input using only syntax, executable discovery, and configured policy.
    #[must_use]
    pub fn route(&self, input: &str, policy: &RoutePolicy) -> RouteDecision {
        let trimmed = input.trim();
        if trimmed.is_empty() {
            return decision(InputRoute::Native, RouteReason::Empty, input, None);
        }
        if let Some(payload) = trimmed.strip_prefix(':')
            && !payload.trim().is_empty()
        {
            return decision(
                InputRoute::Agent,
                RouteReason::ExplicitAgentPrefix,
                payload.trim_start(),
                None,
            );
        }
        // A URL is data for the agent, not an executable path. Route it before
        // the path and shell-syntax checks so pasted issue/page URLs cannot be
        // handed to the user's shell.
        if first_word_is_http_url(trimmed) {
            return decision(
                InputRoute::Agent,
                RouteReason::NaturalLanguageCandidate,
                input,
                None,
            );
        }
        // A sentence that starts with a word that is not a command is a
        // request even when it quotes code with shell characters, for
        // example "add a function fn f() -> String to main.rs".
        if let Some(command) = command_word(trimmed)
            && !self.is_command(command)
            && (looks_like_sentence(trimmed)
                || asks_for_help(trimmed)
                || asks_with_verb(trimmed)
                || reads_like_prose(trimmed))
        {
            let route = route_for_unknown(policy.unknown_input);
            return decision(
                route,
                if matches!(route, InputRoute::Agent) {
                    RouteReason::NaturalLanguageCandidate
                } else {
                    RouteReason::PolicyFallback
                },
                input,
                None,
            );
        }
        if has_unambiguous_shell_syntax(trimmed) {
            return decision(InputRoute::Native, RouteReason::ShellSyntax, input, None);
        }
        let Some(command) = command_word(trimmed) else {
            return decision(InputRoute::Native, RouteReason::ShellSyntax, input, None);
        };
        if looks_like_sentence(trimmed) {
            let route = route_for_unknown(policy.unknown_input);
            return decision(
                route,
                if matches!(route, InputRoute::Agent) {
                    RouteReason::NaturalLanguageCandidate
                } else {
                    RouteReason::PolicyFallback
                },
                input,
                None,
            );
        }
        if has_shell_syntax(trimmed) {
            return decision(InputRoute::Native, RouteReason::ShellSyntax, input, None);
        }
        if looks_like_path(command)
            || (self.powershell_commands && looks_like_powershell_command(command))
            || self.contains(command)
        {
            return decision(
                InputRoute::Native,
                RouteReason::ResolvedCommand,
                input,
                None,
            );
        }
        let single_token = trimmed.split_whitespace().count() == 1;
        let suggestion = self.suggest(command, policy.typo_distance);
        if let Some(suggestion) = &suggestion
            && !single_token
        {
            return decision(
                InputRoute::Native,
                RouteReason::PossibleCommandTypo,
                input,
                Some(suggestion.clone()),
            );
        }
        let route = route_for_unknown(policy.unknown_input);
        decision(
            route,
            if single_token {
                RouteReason::SingleUnknownToken
            } else if matches!(route, InputRoute::Agent) {
                RouteReason::NaturalLanguageCandidate
            } else {
                RouteReason::PolicyFallback
            },
            input,
            suggestion,
        )
    }

    /// Whether `command` runs something: a path, a known executable, or a
    /// PowerShell verb-noun command.
    fn is_command(&self, command: &str) -> bool {
        looks_like_path(command)
            || (self.powershell_commands && looks_like_powershell_command(command))
            || self.contains(command)
    }

    fn contains(&self, command: &str) -> bool {
        self.commands.contains(&normalize_command(command))
    }

    fn suggest(&self, command: &str, maximum_distance: usize) -> Option<String> {
        let normalized = normalize_command(command);
        self.commands
            .iter()
            .filter_map(|candidate| {
                let distance = edit_distance(&normalized, candidate);
                (distance <= maximum_distance).then_some((distance, candidate))
            })
            .min_by(std::cmp::Ord::cmp)
            .map(|(_, candidate)| candidate.clone())
    }
}

const fn route_for_unknown(policy: UnknownInputPolicy) -> InputRoute {
    match policy {
        UnknownInputPolicy::Agent => InputRoute::Agent,
        UnknownInputPolicy::Negotiate => InputRoute::Negotiate,
        UnknownInputPolicy::Native => InputRoute::Native,
    }
}

fn bare_word(word: &str) -> String {
    word.trim_matches(sentence_punctuation)
        .replace('’', "'")
        .to_ascii_lowercase()
}

/// Chat openers such as "nice, can you ..." that may collide with a command name.
fn looks_conversational(words: &[&str]) -> bool {
    let comma_lead = words.first().is_some_and(|word| {
        word.strip_suffix(',')
            .is_some_and(|lead| !lead.is_empty() && lead.chars().all(char::is_alphabetic))
    });
    if words.len() >= 3 && comma_lead {
        return true;
    }
    let filler = words
        .iter()
        .take_while(|word| {
            matches!(
                bare_word(word).as_str(),
                "nice"
                    | "ok"
                    | "okay"
                    | "hey"
                    | "hi"
                    | "hello"
                    | "thanks"
                    | "cool"
                    | "great"
                    | "good"
                    | "awesome"
                    | "perfect"
                    | "alright"
                    | "sure"
                    | "yes"
                    | "no"
                    | "well"
                    | "so"
                    | "now"
                    | "also"
                    | "and"
                    | "then"
            )
        })
        .count();
    let rest = &words[filler..];
    let Some(first) = rest.first().map(|word| bare_word(word)) else {
        return false;
    };
    let second = rest.get(1).map(|word| bare_word(word)).unwrap_or_default();
    let opener = matches!(first.as_str(), "please" | "pls" | "let's" | "lets")
        || matches!(
            (first.as_str(), second.as_str()),
            ("can" | "could" | "would" | "will", "you" | "we") | ("i", "want" | "need")
        );
    (opener && rest.len() >= 2) || (filler > 0 && looks_like_agent_imperative(&first, rest))
}

/// A polite request anywhere in a line that does not start with a command.
fn asks_for_help(input: &str) -> bool {
    let words = input.split_whitespace().collect::<Vec<_>>();
    if words.len() < 4 || words.iter().any(|word| is_flag(word)) {
        return false;
    }
    let words = words.iter().map(|word| bare_word(word)).collect::<Vec<_>>();
    words.iter().any(|word| word == "please")
        || words
            .windows(2)
            .any(|pair| matches!(pair[0].as_str(), "can" | "could" | "would") && pair[1] == "you")
}

/// A request verb that is not installed, followed by plain words or prose.
fn asks_with_verb(input: &str) -> bool {
    let words = input.split_whitespace().collect::<Vec<_>>();
    let Some((first, rest)) = words.split_first() else {
        return false;
    };
    let verb = matches!(
        bare_word(first).as_str(),
        "run"
            | "execute"
            | "open"
            | "read"
            | "find"
            | "make"
            | "build"
            | "use"
            | "get"
            | "give"
            | "list"
            | "count"
            | "print"
            | "start"
            | "stop"
            | "delete"
            | "move"
            | "copy"
            | "generate"
            | "launch"
            | "send"
            | "message"
            | "reply"
            | "share"
    );
    // Quoted text belongs to a command's argument, so it is not prose.
    let prose = !input.contains(['"', '\''])
        && rest.iter().any(|word| {
            matches!(
                bare_word(word).as_str(),
                "a" | "an" | "the" | "me" | "my" | "this" | "these" | "then" | "please"
            )
        });
    verb && !rest.is_empty() && (prose || !looks_like_shell_arguments(rest))
}

/// Three or more words of plain English, so never a mistyped command.
fn reads_like_prose(input: &str) -> bool {
    let words = input.split_whitespace().collect::<Vec<_>>();
    words.len() >= 3
        && !has_unambiguous_shell_syntax(input)
        && !looks_like_shell_arguments(&words[1..])
        && words[1..].iter().any(|word| {
            matches!(
                bare_word(word).as_str(),
                "a" | "an"
                    | "the"
                    | "me"
                    | "my"
                    | "this"
                    | "that"
                    | "these"
                    | "those"
                    | "please"
                    | "you"
                    | "your"
                    | "our"
                    | "with"
                    | "from"
                    | "about"
                    | "to"
            )
        })
}

fn looks_like_sentence(input: &str) -> bool {
    let words = input.split_whitespace().collect::<Vec<_>>();
    if looks_conversational(&words) {
        return true;
    }
    let first = words
        .first()
        .map_or("", |word| word.trim_matches(sentence_punctuation));
    let first = first.to_ascii_lowercase();
    let question_lead = matches!(
        first.as_str(),
        "what"
            | "what's"
            | "whats"
            | "who"
            | "where"
            | "when"
            | "why"
            | "how"
            | "can"
            | "could"
            | "would"
            | "should"
            | "is"
            | "are"
            | "do"
            | "does"
            | "search"
            | "explain"
            | "describe"
            | "review"
            | "summarize"
    );
    if looks_like_agent_imperative(&first, &words) {
        return true;
    }
    if words.len() >= 3 && (input.ends_with('?') || question_lead) {
        return true;
    }
    if words.len() < 5
        || words.iter().any(|word| {
            word.starts_with('-')
                || word.contains('=')
                || !word
                    .trim_matches(sentence_punctuation)
                    .chars()
                    .all(|character| character.is_alphabetic() || character == '\'')
        })
    {
        return false;
    }
    let lengths = words
        .iter()
        .map(|word| word.trim_matches(sentence_punctuation).chars().count());
    lengths.clone().filter(|length| *length <= 3).count() >= 2
        && lengths.filter(|length| *length >= 5).count() >= 2
}

fn looks_like_agent_imperative(first: &str, words: &[&str]) -> bool {
    let direct_lead = matches!(
        first,
        "ask"
            | "fetch"
            | "search"
            | "explain"
            | "tell"
            | "show"
            | "check"
            | "inspect"
            | "investigate"
            | "fix"
            | "edit"
            | "modify"
            | "change"
            | "replace"
            | "rename"
            | "write"
            | "implement"
            | "refactor"
            | "debug"
            | "update"
            | "add"
            | "remove"
            | "wait"
            | "watch"
            | "monitor"
            | "compare"
            | "summarize"
            | "describe"
            | "review"
            | "create"
            | "commit"
            | "merge"
            | "push"
            | "cherry-pick"
    );
    if words.len() >= 2 && direct_lead && !looks_like_shell_arguments(&words[1..]) {
        return true;
    }
    let ambiguous_lead = matches!(
        first,
        "find"
            | "make"
            | "open"
            | "read"
            | "get"
            | "run"
            | "build"
            | "use"
            | "test"
            | "which"
            | "list"
            | "count"
            | "sort"
            | "split"
            | "kill"
            | "start"
            | "stop"
            | "install"
            | "print"
            | "time"
            | "help"
            | "look"
    );
    let conversational_glue = words.iter().skip(1).any(|word| {
        matches!(
            word.trim_matches(sentence_punctuation)
                .to_ascii_lowercase()
                .as_str(),
            "a" | "an"
                | "the"
                | "me"
                | "my"
                | "this"
                | "that"
                | "these"
                | "those"
                | "please"
                | "current"
                | "currently"
        )
    });
    words.len() >= 3
        && ambiguous_lead
        && conversational_glue
        && !looks_like_shell_arguments(&words[1..])
}

fn first_word_is_http_url(input: &str) -> bool {
    input
        .split_whitespace()
        .next()
        .is_some_and(|word| word.starts_with("https://") || word.starts_with("http://"))
}

fn looks_like_shell_arguments(arguments: &[&str]) -> bool {
    arguments.iter().any(|argument| {
        is_flag(argument)
            || argument == &"."
            || argument == &".."
            || argument.starts_with("./")
            || argument.starts_with("../")
            || argument.starts_with("~/")
            || argument.starts_with('/')
            || argument.contains('=')
            || argument.contains('*')
    })
}

/// `-x`, `--long` or `-1`, but not prose arrows or dashes such as `->`.
fn is_flag(argument: &str) -> bool {
    argument
        .strip_prefix('-')
        .and_then(|rest| rest.chars().next())
        .is_some_and(|next| next.is_ascii_alphanumeric() || next == '-')
}

fn sentence_punctuation(character: char) -> bool {
    matches!(
        character,
        '.' | ',' | '!' | '?' | ':' | '(' | ')' | '[' | ']'
    )
}

fn has_unambiguous_shell_syntax(input: &str) -> bool {
    input
        .chars()
        .any(|character| matches!(character, '|' | '&' | ';' | '<' | '>' | '$' | '`' | '\n'))
        || input.starts_with(['.', '/', '~'])
}

fn decision(
    route: InputRoute,
    reason: RouteReason,
    payload: impl Into<String>,
    suggestion: Option<String>,
) -> RouteDecision {
    RouteDecision {
        route,
        reason,
        payload: payload.into(),
        suggestion,
    }
}

fn command_word(input: &str) -> Option<&str> {
    input
        .split_whitespace()
        .find(|word| !is_environment_assignment(word))
}

fn is_environment_assignment(word: &str) -> bool {
    let Some((name, _)) = word.split_once('=') else {
        return false;
    };
    !name.is_empty()
        && name.chars().enumerate().all(|(index, character)| {
            character == '_'
                || character.is_ascii_alphanumeric() && (index > 0 || !character.is_ascii_digit())
        })
}

fn has_shell_syntax(input: &str) -> bool {
    input.chars().any(|character| {
        matches!(
            character,
            '|' | '&' | ';' | '<' | '>' | '$' | '`' | '(' | ')' | '\n'
        )
    }) || input.starts_with(['.', '/', '~'])
}

fn looks_like_path(command: &str) -> bool {
    command.contains('/') || command.contains('\\') || Path::new(command).is_absolute()
}

fn looks_like_powershell_command(command: &str) -> bool {
    let Some((verb, noun)) = command.split_once('-') else {
        return false;
    };
    !verb.is_empty()
        && !noun.is_empty()
        && verb
            .chars()
            .all(|character| character.is_ascii_alphabetic())
        && noun
            .chars()
            .all(|character| character.is_ascii_alphanumeric())
}

fn normalize_command(command: &str) -> String {
    let command = command.trim_matches(['\'', '"']);
    #[cfg(windows)]
    {
        let path = Path::new(command);
        return path
            .file_stem()
            .and_then(|name| name.to_str())
            .unwrap_or(command)
            .to_ascii_lowercase();
    }
    #[cfg(not(windows))]
    command.to_owned()
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
}

#[cfg(windows)]
fn is_executable(path: &Path) -> bool {
    path.is_file()
        && path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| {
                matches!(
                    extension.to_ascii_lowercase().as_str(),
                    "exe" | "cmd" | "bat" | "com"
                )
            })
}

fn edit_distance(left: &str, right: &str) -> usize {
    let left = left.chars().collect::<Vec<_>>();
    let right = right.chars().collect::<Vec<_>>();
    let mut distance = vec![vec![0; right.len() + 1]; left.len() + 1];
    for (index, row) in distance.iter_mut().enumerate() {
        row[0] = index;
    }
    for (index, cell) in distance[0].iter_mut().enumerate() {
        *cell = index;
    }
    for (left_index, left_character) in left.iter().enumerate() {
        for (right_index, right_character) in right.iter().enumerate() {
            let row = left_index + 1;
            let column = right_index + 1;
            distance[row][column] = (distance[row - 1][column] + 1)
                .min(distance[row][column - 1] + 1)
                .min(
                    distance[row - 1][column - 1] + usize::from(left_character != right_character),
                );
            if row > 1
                && column > 1
                && left[row - 1] == right[column - 2]
                && left[row - 2] == right[column - 1]
            {
                distance[row][column] =
                    distance[row][column].min(distance[row - 2][column - 2] + 1);
            }
        }
    }
    distance[left.len()][right.len()]
}

#[cfg(test)]
mod tests {
    use super::{
        CommandCatalog, InputRoute, RoutePolicy, RouteReason, UnknownInputPolicy, edit_distance,
    };

    fn catalog() -> CommandCatalog {
        CommandCatalog::with_commands([
            "git".to_owned(),
            "cargo".to_owned(),
            "curl".to_owned(),
            "echo".to_owned(),
            "find".to_owned(),
            "make".to_owned(),
        ])
    }

    #[test]
    fn resolved_commands_always_remain_native() {
        let decision = catalog().route("git status", &RoutePolicy::default());
        assert_eq!(decision.route, InputRoute::Native);
        assert_eq!(decision.reason, RouteReason::ResolvedCommand);
    }

    #[test]
    fn sentence_shape_wins_over_an_accidental_executable_name_collision() {
        let catalog = CommandCatalog::with_commands(["what".to_owned(), "edit".to_owned()]);
        for request in [
            "what is the folder about",
            "edit the readme file and change the top line from Crumb to Crumb CLI",
        ] {
            let decision = catalog.route(request, &RoutePolicy::default());
            assert_eq!(decision.route, InputRoute::Agent, "{request}");
            assert_eq!(
                decision.reason,
                RouteReason::NaturalLanguageCandidate,
                "{request}"
            );
        }
    }

    #[test]
    fn conversational_questions_never_fall_through_to_shell_typo_recovery() {
        let catalog = CommandCatalog::with_commands(["whatis".to_owned(), "date".to_owned()]);
        for question in [
            "what's the time in Kolkata now?",
            "what is the time in Kolkata now",
            "how can I inspect this project",
            "search about ayushman bhattacharya (elixpo) and tell me what you find?",
        ] {
            let decision = catalog.route(question, &RoutePolicy::default());
            assert_eq!(decision.route, InputRoute::Agent, "{question}");
            assert_eq!(decision.reason, RouteReason::NaturalLanguageCandidate);
        }
    }

    #[test]
    fn requests_that_quote_code_still_reach_the_agent() {
        for request in [
            "Add a function fn greeting() -> String to src/main.rs that returns the number 5, and call it from main",
            "fix the parser so a < b and c > d both work",
            "explain what `ls | grep foo` does",
        ] {
            let decision = catalog().route(request, &RoutePolicy::default());
            assert_eq!(decision.route, InputRoute::Agent, "{request}");
        }
        for command in [
            "ls | grep foo",
            "echo hello > notes.txt",
            "git log --oneline | head",
        ] {
            let decision = catalog().route(command, &RoutePolicy::default());
            assert_eq!(decision.route, InputRoute::Native, "{command}");
        }
    }

    #[test]
    fn chat_openers_reach_the_agent_even_when_they_name_a_command() {
        let catalog =
            CommandCatalog::with_commands(["nice", "yes", "make", "echo"].map(str::to_owned));
        for request in [
            "nice, can you create a file .md with my name \"ayushman bhattacharya\" in it and then commit",
            "nice can you commit it",
            "ok now commit the changes",
            "great, add a README",
            "the tests in test_calc.py fail, can you fix them",
        ] {
            let decision = catalog.route(request, &RoutePolicy::default());
            assert_eq!(decision.route, InputRoute::Agent, "{request}");
        }
        for command in [
            "nice -n 5 make",
            "yes | head",
            "echo can you hear me",
            "nice make",
        ] {
            let decision = catalog.route(command, &RoutePolicy::default());
            assert_eq!(decision.route, InputRoute::Native, "{command}");
        }
    }

    #[test]
    fn natural_language_routes_without_a_prefix() {
        let decision = catalog().route("explain this error", &RoutePolicy::default());
        assert_eq!(decision.route, InputRoute::Agent);
        assert_eq!(decision.payload, "explain this error");
        assert_eq!(decision.reason, RouteReason::NaturalLanguageCandidate);
    }

    #[test]
    fn urls_and_imperative_requests_route_to_the_agent() {
        for request in [
            "https://github.com/elixpo/crumb.elixpo/issues/148",
            "https://github.com/elixpo/crumb.elixpo/issues/148 this is the issue",
            "fetch issue elixpo/crumb.elixpo#148",
            "find me the elixpo_projects folder",
            "make the default mode smarter",
            "wait for the checks to pass",
            "merge the pull request now",
            "commit the README update",
        ] {
            let decision = catalog().route(request, &RoutePolicy::default());
            assert_eq!(decision.route, InputRoute::Agent, "{request}");
            assert_eq!(decision.reason, RouteReason::NaturalLanguageCandidate);
        }
    }

    #[test]
    fn real_commands_with_arguments_stay_native() {
        for command in [
            "find . -name Cargo.toml",
            "git status --short",
            "curl https://example.com",
            "make test",
        ] {
            assert_eq!(
                catalog().route(command, &RoutePolicy::default()).route,
                InputRoute::Native,
                "{command}"
            );
        }
    }

    #[test]
    fn colon_forces_agent_routing_and_is_removed_from_payload() {
        let decision = catalog().route(": run git status", &RoutePolicy::default());

        assert_eq!(decision.route, InputRoute::Agent);
        assert_eq!(decision.reason, RouteReason::ExplicitAgentPrefix);
        assert_eq!(decision.payload, "run git status");
    }

    #[test]
    fn conversational_single_word_uses_the_unknown_input_policy() {
        let catalog = CommandCatalog::with_commands(["help".to_owned()]);
        let decision = catalog.route("hello", &RoutePolicy::default());

        assert_eq!(decision.route, InputRoute::Agent);
        assert_eq!(decision.reason, RouteReason::SingleUnknownToken);
        assert!(decision.suggestion.is_none());
    }

    #[test]
    fn ambiguous_single_word_typo_uses_the_unknown_input_policy() {
        let catalog = CommandCatalog::with_commands(["help".to_owned()]);
        let decision = catalog.route("helo", &RoutePolicy::default());

        assert_eq!(decision.route, InputRoute::Agent);
        assert_eq!(decision.reason, RouteReason::SingleUnknownToken);
        assert_eq!(decision.suggestion.as_deref(), Some("help"));
    }

    #[test]
    fn slash_namespace_never_routes_to_agent() {
        let decision = catalog().route("/connectors pollinations", &RoutePolicy::default());
        assert_eq!(decision.route, InputRoute::Native);
        assert_eq!(decision.reason, RouteReason::ShellSyntax);
    }

    #[test]
    fn likely_typo_stays_native_and_carries_suggestion() {
        let decision = catalog().route("gti status", &RoutePolicy::default());
        assert_eq!(decision.route, InputRoute::Native);
        assert_eq!(decision.reason, RouteReason::PossibleCommandTypo);
        assert_eq!(decision.suggestion.as_deref(), Some("git"));
    }

    #[test]
    fn unresolved_phrase_uses_configured_policy() {
        let policy = RoutePolicy {
            unknown_input: UnknownInputPolicy::Negotiate,
            ..RoutePolicy::default()
        };
        assert_eq!(
            catalog().route("explain this project", &policy).route,
            InputRoute::Negotiate
        );
    }

    #[test]
    fn shell_operators_never_route_to_agent() {
        assert_eq!(
            catalog()
                .route("unknown | less", &RoutePolicy::default())
                .route,
            InputRoute::Native
        );
    }

    #[test]
    fn powershell_command_shape_is_platform_opt_in() {
        let mut catalog = catalog();
        assert_eq!(
            catalog
                .route("Get-ChildItem files", &RoutePolicy::default())
                .route,
            InputRoute::Agent
        );
        catalog.enable_powershell_commands();
        assert_eq!(
            catalog
                .route("Get-ChildItem files", &RoutePolicy::default())
                .route,
            InputRoute::Native
        );
    }

    #[test]
    fn edit_distance_is_deterministic() {
        assert_eq!(edit_distance("gti", "git"), 1);
        assert_eq!(edit_distance("hello", "help"), 2);
    }

    #[test]
    fn peer_message_requests_are_not_read_as_typos() {
        let catalog = CommandCatalog::with_commands(["sed".to_owned()]);
        let policy = RoutePolicy::default();
        for input in [
            "send 7d29f9 a message from here with your pwd",
            "send b hello",
            "reply to b that the tests pass",
            "greet the other terminal for me",
            "sdn a note to b",
        ] {
            assert_eq!(
                catalog.route(input, &policy).route,
                InputRoute::Agent,
                "{input}"
            );
        }
    }

    #[test]
    fn english_requests_are_not_run_as_commands() {
        let catalog = CommandCatalog::with_commands(
            ["run0", "which", "test", "time", "make", "open"].map(str::to_owned),
        );
        let policy = RoutePolicy::default();
        for input in [
            "run ls -R and seq 1 100, then describe the results",
            "run the tests",
            "execute all checks",
            "which is the largest file",
            "test the terminal",
        ] {
            assert_eq!(
                catalog.route(input, &policy).route,
                InputRoute::Agent,
                "{input}"
            );
        }
        for input in [
            "which make",
            "time make test",
            "test -f notes",
            "open notes.txt",
        ] {
            assert_eq!(
                catalog.route(input, &policy).route,
                InputRoute::Native,
                "{input}"
            );
        }
    }
}
