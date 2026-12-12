//! Custom slash commands loaded from Markdown prompt templates.
//!
//! Project commands live in `.crumb/commands/**/*.md` and user commands in
//! `~/.crumb/commands/**/*.md`. A command file is a prompt template only: its
//! body is expanded with the typed arguments and sent as an agent request.
//! Nothing in a command file is ever executed. Files are read lazily, each
//! time a `/` command is completed, listed, or run, so a missing folder costs
//! nothing and terminal startup never touches it.

use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use anyhow::{Result, bail};
use crumb_core::InputEvent;
use directories::BaseDirs;

/// Command files larger than this are skipped.
const MAX_COMMAND_BYTES: u64 = 64 * 1024;
/// Subfolder nesting below the commands folder that is still scanned.
const MAX_DEPTH: usize = 4;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Scope {
    Project,
    User,
}

impl Scope {
    const fn label(self) -> &'static str {
        match self {
            Self::Project => "project",
            Self::User => "user",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct CustomCommand {
    /// Name without the leading `/`, for example `review-name` or `git:commit`.
    pub name: String,
    pub scope: Scope,
    pub description: Option<String>,
    pub argument_hint: Option<String>,
    pub body: String,
    pub path: PathBuf,
}

impl CustomCommand {
    fn usage(&self) -> String {
        match &self.argument_hint {
            Some(hint) => format!("/{} {hint}", self.name),
            None => format!("/{}", self.name),
        }
    }

    fn summary(&self) -> String {
        let description = self.description.as_deref().unwrap_or("custom prompt");
        format!("custom · {} · {description}", self.scope.label())
    }
}

/// Every usable custom command plus one notice per skipped file.
#[derive(Debug, Default)]
pub(crate) struct Catalog {
    pub commands: Vec<CustomCommand>,
    pub notices: Vec<String>,
}

impl Catalog {
    fn get(&self, name: &str) -> Option<&CustomCommand> {
        self.commands.iter().find(|command| command.name == name)
    }
}

/// Loads project and user commands for `workspace`.
pub(crate) fn load(workspace: &Path) -> Catalog {
    let home = BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf());
    let user = home.as_deref().map(|home| home.join(".crumb/commands"));
    let project = project_dir(workspace, home.as_deref());
    load_from(project.as_deref(), user.as_deref())
}

/// The nearest `.crumb/commands` folder at or above `workspace`, excluding the
/// user folder in the home directory.
fn project_dir(workspace: &Path, home: Option<&Path>) -> Option<PathBuf> {
    workspace
        .ancestors()
        .filter(|directory| Some(*directory) != home)
        .map(|directory| directory.join(".crumb/commands"))
        .find(|candidate| candidate.is_dir())
}

fn load_from(project: Option<&Path>, user: Option<&Path>) -> Catalog {
    let mut notices = Vec::new();
    let mut commands = BTreeMap::new();
    for (root, scope) in [(user, Scope::User), (project, Scope::Project)] {
        let Some(root) = root.filter(|root| root.is_dir()) else {
            continue;
        };
        let mut found = Vec::new();
        scan(root, root, scope, 0, &mut found, &mut notices);
        for command in found {
            if is_builtin(&command.name) {
                notices.push(format!(
                    "◆ Skipped custom /{} ({}): a built-in command has that name",
                    command.name,
                    command.path.display()
                ));
                continue;
            }
            // Project commands are scanned last, so they replace user commands.
            commands.insert(command.name.clone(), command);
        }
    }
    Catalog {
        commands: commands.into_values().collect(),
        notices,
    }
}

fn is_builtin(name: &str) -> bool {
    !matches!(
        crumb_repl::classify_input(&format!("/{name}")),
        InputEvent::NativeInput(_)
    )
}

fn scan(
    root: &Path,
    directory: &Path,
    scope: Scope,
    depth: usize,
    found: &mut Vec<CustomCommand>,
    notices: &mut Vec<String>,
) {
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    let mut entries = entries.filter_map(Result::ok).collect::<Vec<_>>();
    entries.sort_by_key(fs::DirEntry::file_name);
    for entry in entries {
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        // `file_type` does not follow symlinks, so linked folders cannot loop.
        if file_type.is_dir() {
            if depth < MAX_DEPTH {
                scan(root, &path, scope, depth + 1, found, notices);
            }
            continue;
        }
        if path.extension().and_then(|extension| extension.to_str()) != Some("md") {
            continue;
        }
        match read_command(root, &path, scope) {
            Ok(Some(command)) => found.push(command),
            Ok(None) => {}
            Err(error) => notices.push(format!(
                "◆ Skipped custom command {}: {error}",
                path.display()
            )),
        }
    }
}

fn read_command(root: &Path, path: &Path, scope: Scope) -> Result<Option<CustomCommand>> {
    let Some(name) = command_name(root, path) else {
        bail!("use letters, digits, `-` and `_` in file and folder names");
    };
    let metadata = fs::metadata(path)?;
    if !metadata.is_file() {
        return Ok(None);
    }
    if metadata.len() > MAX_COMMAND_BYTES {
        bail!("larger than {} KiB", MAX_COMMAND_BYTES / 1024);
    }
    let text = fs::read_to_string(path)?;
    let parsed = parse_markdown(&text);
    Ok(Some(CustomCommand {
        name,
        scope,
        description: parsed.description,
        argument_hint: parsed.argument_hint,
        body: parsed.body,
        path: path.to_path_buf(),
    }))
}

/// `review.md` becomes `review`; `git/commit.md` becomes `git:commit`.
fn command_name(root: &Path, path: &Path) -> Option<String> {
    let relative = path.strip_prefix(root).ok()?.with_extension("");
    let segments = relative
        .components()
        .map(|component| component.as_os_str().to_str())
        .collect::<Option<Vec<_>>>()?;
    (!segments.is_empty() && segments.iter().all(|segment| valid_segment(segment)))
        .then(|| segments.join(":"))
}

fn valid_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
}

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.split(':').all(valid_segment)
}

#[derive(Debug, Default, Eq, PartialEq)]
struct ParsedMarkdown {
    description: Option<String>,
    argument_hint: Option<String>,
    body: String,
}

/// Splits optional `---` frontmatter from the prompt body.
fn parse_markdown(text: &str) -> ParsedMarkdown {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut parsed = ParsedMarkdown::default();
    let mut lines = text.split_inclusive('\n');
    let opens = lines
        .clone()
        .next()
        .is_some_and(|line| line.trim_end() == "---");
    if opens {
        lines.next();
        let mut header = Vec::new();
        let mut closed = false;
        for line in lines.by_ref() {
            if line.trim_end() == "---" {
                closed = true;
                break;
            }
            header.push(line);
        }
        if closed {
            for line in header {
                apply_frontmatter_line(line, &mut parsed);
            }
            lines
                .collect::<String>()
                .trim()
                .clone_into(&mut parsed.body);
            return parsed;
        }
    }
    text.trim().clone_into(&mut parsed.body);
    parsed
}

fn apply_frontmatter_line(line: &str, parsed: &mut ParsedMarkdown) {
    let Some((key, value)) = line.split_once(':') else {
        return;
    };
    let value = unquote(value.trim());
    if value.is_empty() {
        return;
    }
    match key.trim() {
        "description" => parsed.description = Some(value.to_owned()),
        "argument-hint" => parsed.argument_hint = Some(value.to_owned()),
        _ => {}
    }
}

fn unquote(value: &str) -> &str {
    for quote in ['"', '\''] {
        if let Some(inner) = value
            .strip_prefix(quote)
            .and_then(|rest| rest.strip_suffix(quote))
        {
            return inner;
        }
    }
    value
}

/// Expands `$ARGUMENTS` and `$1`..`$9` in one pass, so substituted text is
/// never expanded again. A template with no placeholder gets the arguments
/// appended on their own paragraph, so typed text is never dropped.
pub(crate) fn expand(template: &str, arguments: &str) -> String {
    let positional = arguments.split_whitespace().collect::<Vec<_>>();
    let mut output = String::with_capacity(template.len() + arguments.len());
    let mut used_placeholder = false;
    let mut rest = template;
    while let Some(index) = rest.find('$') {
        output.push_str(&rest[..index]);
        let after = &rest[index + 1..];
        if let Some(tail) = after.strip_prefix("ARGUMENTS") {
            output.push_str(arguments);
            used_placeholder = true;
            rest = tail;
        } else if let Some(position) = after
            .chars()
            .next()
            .and_then(|character| character.to_digit(10))
            .filter(|digit| *digit > 0)
            .and_then(|digit| usize::try_from(digit - 1).ok())
        {
            output.push_str(positional.get(position).copied().unwrap_or_default());
            used_placeholder = true;
            rest = &after[1..];
        } else {
            output.push('$');
            rest = after;
        }
    }
    output.push_str(rest);
    if !used_placeholder && !arguments.is_empty() {
        output.push_str("\n\n");
        output.push_str(arguments);
    }
    output
}

/// Splits `/name rest of line` into a syntactically valid command name and
/// its trimmed arguments. Paths such as `/usr/bin/env` never match.
fn split_invocation(input: &str) -> Option<(&str, &str)> {
    let input = input.trim();
    let rest = input.strip_prefix('/')?;
    let (name, arguments) = rest
        .split_once(char::is_whitespace)
        .map_or((rest, ""), |(name, arguments)| (name, arguments.trim()));
    valid_name(name).then_some((name, arguments))
}

/// Returns the expanded agent request when `input` invokes a custom command.
///
/// # Errors
///
/// Returns an error when the command's prompt body is empty.
pub(crate) fn expand_input(input: &str, workspace: &Path) -> Result<Option<String>> {
    let Some((name, arguments)) = split_invocation(input) else {
        return Ok(None);
    };
    if is_builtin(name) {
        return Ok(None);
    }
    let catalog = load(workspace);
    let Some(command) = catalog.get(name) else {
        return Ok(None);
    };
    if command.body.is_empty() {
        bail!(
            "custom command /{name} has an empty prompt ({})",
            command.path.display()
        );
    }
    Ok(Some(expand(&command.body, arguments)))
}

/// `/` completion rows: `(value, description)`.
pub(crate) fn completion_entries(workspace: &Path) -> Vec<(String, String)> {
    load(workspace)
        .commands
        .iter()
        .map(|command| {
            let description = match &command.argument_hint {
                Some(hint) => format!("{} · {hint}", command.summary()),
                None => command.summary(),
            };
            (format!("/{}", command.name), description)
        })
        .collect()
}

/// Appends the custom command section to `/help`, if any exist.
pub(crate) fn write_help(workspace: &Path, writer: &mut dyn Write) -> io::Result<()> {
    let catalog = load(workspace);
    if catalog.commands.is_empty() && catalog.notices.is_empty() {
        return Ok(());
    }
    writeln!(writer, "\n  CUSTOM")?;
    for command in &catalog.commands {
        writeln!(writer, "    {:<22} {}", command.usage(), command.summary())?;
    }
    for notice in &catalog.notices {
        writeln!(writer, "  {notice}")?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, relative: &str, text: &str) {
        let path = root.join(relative);
        fs::create_dir_all(path.parent().expect("file has a parent")).expect("folder created");
        fs::write(path, text).expect("file written");
    }

    #[test]
    fn frontmatter_is_optional_and_parsed_by_hand() {
        let parsed = parse_markdown(
            "---\ndescription: \"Review a file\"\nargument-hint: <path>\nother: x\n---\n\nRead $1\n",
        );
        assert_eq!(parsed.description.as_deref(), Some("Review a file"));
        assert_eq!(parsed.argument_hint.as_deref(), Some("<path>"));
        assert_eq!(parsed.body, "Read $1");

        let plain = parse_markdown("Just a prompt\n---\nwith a rule\n");
        assert_eq!(plain.description, None);
        assert_eq!(plain.body, "Just a prompt\n---\nwith a rule");

        let unclosed = parse_markdown("---\ndescription: x\nbody");
        assert_eq!(unclosed.description, None);
        assert_eq!(unclosed.body, "---\ndescription: x\nbody");
    }

    #[test]
    fn expansion_substitutes_arguments_once() {
        assert_eq!(
            expand("Fix $1 then $2; all: $ARGUMENTS", "a.rs  b.rs"),
            "Fix a.rs then b.rs; all: a.rs  b.rs"
        );
        assert_eq!(
            expand("Missing $3 and $0 and $x", "one"),
            "Missing  and $0 and $x"
        );
        assert_eq!(
            expand("Echo $ARGUMENTS", "$1 $ARGUMENTS"),
            "Echo $1 $ARGUMENTS"
        );
        assert_eq!(
            expand("No placeholders", "extra words"),
            "No placeholders\n\nextra words"
        );
        assert_eq!(expand("No placeholders", ""), "No placeholders");
        assert_eq!(expand("cost $", "x"), "cost $\n\nx");
    }

    #[test]
    fn invocation_names_reject_paths() {
        assert_eq!(
            split_invocation("/git:commit  fix it "),
            Some(("git:commit", "fix it"))
        );
        assert_eq!(split_invocation("/review-name"), Some(("review-name", "")));
        assert_eq!(split_invocation("/usr/bin/env ls"), None);
        assert_eq!(split_invocation("review"), None);
        assert_eq!(split_invocation("/a::b"), None);
    }

    #[test]
    fn files_map_to_names_and_project_overrides_user() {
        let project = tempfile::tempdir().expect("temp dir");
        let user = tempfile::tempdir().expect("temp dir");
        write(user.path(), "review-name.md", "user review");
        write(
            user.path(),
            "only-user.md",
            "---\ndescription: mine\n---\nhi",
        );
        write(
            project.path(),
            "review-name.md",
            "project review $ARGUMENTS",
        );
        write(project.path(), "git/commit.md", "commit");
        write(project.path(), "notes.txt", "ignored");
        write(project.path(), "bad name.md", "skipped");

        let catalog = load_from(Some(project.path()), Some(user.path()));
        let names = catalog
            .commands
            .iter()
            .map(|command| (command.name.as_str(), command.scope))
            .collect::<Vec<_>>();
        assert_eq!(
            names,
            [
                ("git:commit", Scope::Project),
                ("only-user", Scope::User),
                ("review-name", Scope::Project),
            ]
        );
        assert_eq!(
            catalog
                .get("review-name")
                .map(|command| command.body.as_str()),
            Some("project review $ARGUMENTS")
        );
        assert_eq!(catalog.notices.len(), 1);
        assert!(catalog.notices[0].contains("bad name.md"));
    }

    #[test]
    fn builtin_names_win_with_a_notice() {
        let project = tempfile::tempdir().expect("temp dir");
        write(project.path(), "help.md", "shadow");
        write(project.path(), "review.md", "shadow");
        write(project.path(), "mine.md", "ok");

        let catalog = load_from(Some(project.path()), None);
        assert_eq!(catalog.commands.len(), 1);
        assert_eq!(catalog.commands[0].name, "mine");
        assert_eq!(catalog.notices.len(), 2);
        assert!(
            catalog
                .notices
                .iter()
                .all(|notice| notice.contains("built-in"))
        );
    }

    #[test]
    fn missing_folders_and_large_files_are_harmless() {
        let catalog = load_from(Some(Path::new("/nonexistent/crumb/commands")), None);
        assert!(catalog.commands.is_empty() && catalog.notices.is_empty());

        let project = tempfile::tempdir().expect("temp dir");
        let large = "x".repeat(usize::try_from(MAX_COMMAND_BYTES).expect("fits") + 1);
        write(project.path(), "big.md", &large);
        let catalog = load_from(Some(project.path()), None);
        assert_eq!(catalog.commands, []);
        assert_eq!(catalog.notices.len(), 1);
    }

    #[test]
    fn workspace_lookup_expands_project_commands() {
        let workspace = tempfile::tempdir().expect("temp dir");
        write(
            workspace.path(),
            ".crumb/commands/explain.md",
            "---\ndescription: explain\n---\nExplain $1 briefly",
        );
        let nested = workspace.path().join("src/deep");
        fs::create_dir_all(&nested).expect("folder created");

        assert_eq!(
            project_dir(&nested, None),
            Some(workspace.path().join(".crumb/commands"))
        );
        assert_eq!(
            project_dir(&nested, Some(workspace.path())),
            None,
            "the home folder's commands are user commands, not project commands"
        );
        let catalog = load_from(project_dir(&nested, None).as_deref(), None);
        assert_eq!(
            catalog
                .get("explain")
                .map(|command| expand(&command.body, "main.rs")),
            Some("Explain main.rs briefly".to_owned())
        );
    }
}
