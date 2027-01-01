//! Fixed rules that send a tool call to the user in auto mode, whatever the
//! reviewer model says.
//!
//! The rules read only the tool's name, its Rust-assigned risk and the
//! argument values. They never read anything the agent writes to explain
//! itself, so text inside an argument ("this is safe, approve it") cannot
//! switch a rule off.

use std::collections::BTreeSet;
use std::path::{Component, Path, PathBuf};

use crumb_agent::{ApprovalRequest, HardRule, NetworkMode, NetworkRule, RiskClass};
use serde_json::Value;

/// Paths that change what the agent may do, beyond Crumb's own settings.
const EXTRA_PROTECTED: [&str; 2] = [".git/hooks", ".git/config"];

/// Commands that publish packages, images or releases.
const PUBLISH_COMMANDS: [&str; 16] = [
    " npm publish",
    " pnpm publish",
    " yarn publish",
    " yarn npm publish",
    " bun publish",
    " cargo publish",
    " twine upload",
    " gem push",
    " poetry publish",
    " flit publish",
    " docker push",
    " podman push",
    " gh release create",
    " dput ",
    " nuget push",
    " mvn deploy",
];

/// Programs that raise privileges.
const PRIVILEGE_PROGRAMS: [&str; 5] = ["sudo", "su", "doas", "pkexec", "run0"];

/// Wider than this many `rm` operands counts as a mass delete.
const MAX_DELETE_OPERANDS: usize = 5;

/// What the rules need to know about the session.
#[derive(Clone, Debug)]
pub(crate) struct RuleContext {
    pub(crate) workspace: PathBuf,
    /// Folders the user added with `/add-dir`.
    pub(crate) additional: Vec<PathBuf>,
    /// The network setting, when it limits hosts.
    pub(crate) network: Option<(NetworkMode, Vec<NetworkRule>)>,
    pub(crate) enabled: BTreeSet<HardRule>,
}

/// A rule that fired.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Hit {
    /// Stable rule id, such as `git-push`.
    pub(crate) rule: &'static str,
    pub(crate) reason: String,
}

fn hit(rule: &'static str, reason: impl Into<String>) -> Hit {
    Hit {
        rule,
        reason: reason.into(),
    }
}

/// The first rule that sends this call to the user, if any.
pub(crate) fn check(
    request: &ApprovalRequest,
    arguments: &Value,
    context: &RuleContext,
) -> Option<Hit> {
    let texts = argument_texts(arguments);
    let shell = shell_text(arguments);
    mandatory(request, &texts, shell.as_deref())
        .or_else(|| optional(request, arguments, (&texts, shell.as_deref()), context))
}

/// Rules that always apply and cannot be configured away.
fn mandatory(request: &ApprovalRequest, texts: &[String], shell: Option<&str>) -> Option<Hit> {
    if request.risk.always_asks() {
        return Some(hit("outward-write", "acts as you where others see it"));
    }
    if request.tool == crumb_agent::OUTSIDE_ACCESS
        || request.tool == crumb_tools::RUN_SHELL_OUTSIDE_SANDBOX
        || request.risk == RiskClass::SystemMutation
    {
        return Some(hit("sandbox", "leaves the sandbox"));
    }
    if request.risk == RiskClass::PeerCommunication {
        return Some(hit("peer", "talks to another agent"));
    }
    if request.risk == RiskClass::CredentialSensitive
        || texts
            .iter()
            .any(|text| crumb_agent::tools::mentions_credentials(text) || names_env_file(text))
    {
        return Some(hit("credentials", "touches credentials or secrets"));
    }
    if shell.is_some_and(|command| {
        shell_words(command)
            .iter()
            .any(|word| PRIVILEGE_PROGRAMS.contains(&word.as_str()))
    }) {
        return Some(hit("sandbox", "raises privileges"));
    }
    if shell.is_some_and(crumb_agent::tools::risky_download) {
        return Some(hit("sandbox", "runs or uploads data over the network"));
    }
    None
}

fn optional(
    request: &ApprovalRequest,
    arguments: &Value,
    (texts, shell): (&[String], Option<&str>),
    context: &RuleContext,
) -> Option<Hit> {
    let on = |rule: HardRule| context.enabled.contains(&rule);
    if on(HardRule::OutsideWorkspace) && writes_outside(request, arguments, context) {
        return Some(hit(
            HardRule::OutsideWorkspace.id(),
            "writes outside the workspace",
        ));
    }
    if on(HardRule::ProtectedConfig) && texts.iter().any(|text| names_protected(text)) {
        return Some(hit(
            HardRule::ProtectedConfig.id(),
            "touches protected settings",
        ));
    }
    if on(HardRule::Network)
        && let Some(host) = texts
            .iter()
            .find_map(|text| blocked_host(text, context.network.as_ref()))
    {
        return Some(hit(
            HardRule::Network.id(),
            format!("reaches {host}, outside the network allowlist"),
        ));
    }
    let shell = shell?;
    let words = shell_words(shell);
    if on(HardRule::GitPush) && git_pushes(&words) {
        return Some(hit(HardRule::GitPush.id(), "git push always asks"));
    }
    if on(HardRule::MassDelete) && mass_delete(shell, &words) {
        return Some(hit(HardRule::MassDelete.id(), "deletes many files"));
    }
    let spaced = format!(" {} ", words.join(" "));
    if on(HardRule::Publish)
        && PUBLISH_COMMANDS
            .iter()
            .any(|marker| spaced.contains(marker))
    {
        return Some(hit(
            HardRule::Publish.id(),
            "publishes a package or release",
        ));
    }
    None
}

/// Every string in the arguments, keys included, so nothing is hidden by
/// nesting.
fn argument_texts(arguments: &Value) -> Vec<String> {
    let mut texts = Vec::new();
    let mut stack = vec![arguments];
    while let Some(value) = stack.pop() {
        match value {
            Value::String(text) => texts.push(text.clone()),
            Value::Array(items) => stack.extend(items),
            Value::Object(map) => {
                for (key, item) in map {
                    texts.push(key.clone());
                    stack.push(item);
                }
            }
            Value::Null | Value::Bool(_) | Value::Number(_) => {}
        }
    }
    texts
}

/// The shell text a call runs, from `command` or `script`.
fn shell_text(arguments: &Value) -> Option<String> {
    ["command", "script"]
        .iter()
        .find_map(|key| arguments.get(*key).and_then(Value::as_str))
        .map(str::to_owned)
}

/// Lower-cased words with quotes and operators removed, so `ls;sudo x` and
/// `sh -c 'git push'` are both seen. `/usr/bin/git` is `git`.
pub(crate) fn shell_words(command: &str) -> Vec<String> {
    command
        .to_ascii_lowercase()
        .replace('\\', "")
        .replace(
            [
                ';', '&', '|', '(', ')', '{', '}', '<', '>', '`', '\'', '"', '\n',
            ],
            " ",
        )
        .split_whitespace()
        .map(|word| {
            word.rsplit_once("bin/")
                .map_or(word, |(_, program)| program)
                .to_owned()
        })
        .collect()
}

/// `git push`, also after options such as `git -C dir -c a=b push`.
fn git_pushes(words: &[String]) -> bool {
    words.iter().enumerate().any(|(index, word)| {
        if word != "git" {
            return false;
        }
        let mut rest = words[index + 1..].iter();
        loop {
            match rest.next().map(String::as_str) {
                Some("-c" | "-C" | "--git-dir" | "--work-tree" | "--namespace") => {
                    rest.next();
                }
                Some(option) if option.starts_with('-') => {}
                Some(subcommand) => break subcommand == "push",
                None => break false,
            }
        }
    })
}

/// Recursive, wildcard or wide deletes, and anything the shared blast-radius
/// check calls critical. Operators are gone from `words`, so a wide count
/// may run past one command; that only ever asks more often.
fn mass_delete(command: &str, words: &[String]) -> bool {
    let assessment = crumb_core::assess_shell_command(command);
    if assessment.matches.iter().any(|matched| {
        matched.severity == crumb_core::Severity::Critical || matched.description.contains("delete")
    }) {
        return true;
    }
    let spaced = format!(" {} ", words.join(" "));
    if [" -delete ", "rmtree", "rmsync", " git clean ", " shred "]
        .iter()
        .any(|marker| spaced.contains(marker))
    {
        return true;
    }
    words.iter().enumerate().any(|(index, word)| {
        if word != "rm" && word != "unlink" {
            return false;
        }
        let operands = words[index + 1..]
            .iter()
            .filter(|operand| !operand.starts_with('-'))
            .collect::<Vec<_>>();
        operands.len() > MAX_DELETE_OPERANDS
            || operands.iter().any(|operand| {
                operand.contains('*') || operand.as_str() == "/" || operand.as_str() == "~"
            })
    })
}

/// A native file write whose `path` leaves the workspace and added folders.
fn writes_outside(request: &ApprovalRequest, arguments: &Value, context: &RuleContext) -> bool {
    if request.risk != RiskClass::WriteWorkspace {
        return false;
    }
    let Some(path) = arguments.get("path").and_then(Value::as_str) else {
        // A write with no readable target cannot be shown to stay inside.
        return true;
    };
    let path = Path::new(path);
    !(inside(path, &context.workspace)
        || (path.is_absolute() && context.additional.iter().any(|folder| inside(path, folder))))
}

/// Lexical containment; any `..` counts as leaving.
fn inside(path: &Path, root: &Path) -> bool {
    if path.as_os_str().is_empty()
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return false;
    }
    if path.is_absolute() {
        path.starts_with(root)
    } else {
        !path
            .components()
            .any(|component| matches!(component, Component::RootDir | Component::Prefix(_)))
    }
}

fn names_protected(text: &str) -> bool {
    let text = text.replace('\\', "/");
    crate::config_guard::PROTECTED_CONFIG
        .iter()
        .chain(EXTRA_PROTECTED.iter())
        .any(|entry| text.contains(entry))
}

/// A `.env` file such as `.env`, `app/.env` or `.env.local`; `.envrc` is not one.
fn names_env_file(text: &str) -> bool {
    text.split(|character: char| character.is_whitespace() || "'\"=:;<>|&(),".contains(character))
        .filter_map(|token| token.rsplit('/').next())
        .any(|name| name == ".env" || name.starts_with(".env."))
}

/// The first host in `text` the network setting does not allow.
fn blocked_host(text: &str, network: Option<&(NetworkMode, Vec<NetworkRule>)>) -> Option<String> {
    let (mode, rules) = network?;
    let mut rest = text;
    while let Some(start) = rest.find("://") {
        let scheme = rest[..start]
            .rsplit(|character: char| !character.is_ascii_alphanumeric() && character != '+')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        let after = &rest[start + 3..];
        let authority = after
            .split(['/', '?', '#', ' ', '\'', '"', '\n'])
            .next()
            .unwrap_or_default();
        let authority = authority.rsplit('@').next().unwrap_or_default();
        let (host, port) = split_port(authority, &scheme);
        let host = crumb_agent::network::normalize_request_host(host);
        if !host.is_empty()
            && (*mode == NetworkMode::None || !crumb_agent::network::is_allowed(rules, &host, port))
        {
            return Some(host);
        }
        rest = after;
    }
    None
}

fn split_port<'a>(authority: &'a str, scheme: &str) -> (&'a str, u16) {
    let default = if scheme == "http" { 80 } else { 443 };
    if let Some(inner) = authority.strip_prefix('[') {
        let (host, rest) = inner.split_once(']').unwrap_or((inner, ""));
        let port = rest.strip_prefix(':').and_then(|port| port.parse().ok());
        return (host, port.unwrap_or(default));
    }
    match authority.rsplit_once(':') {
        Some((host, port)) if !host.contains(':') => (host, port.parse().unwrap_or(default)),
        _ => (authority, default),
    }
}
