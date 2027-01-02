//! Output styles: how the agent writes its replies, chosen with `/style`.
//!
//! A style is a few lines of guidance about tone, length and format that the
//! native harness adds to the system prompt. Crumb ships `default` (no extra
//! guidance), `concise` and `explanatory`. Custom styles are Markdown files
//! in `.crumb/styles/` (project) and `~/.crumb/styles/` (user):
//!
//! ```text
//! ---
//! name: reviewer-notes
//! description: Terse bullet points with file references
//! ---
//! Answer in short bullet points. Cite files as path:line.
//! ```
//!
//! Project styles replace user styles of the same name, and both replace
//! built-in ones; `default` cannot be replaced. Only `name` and `description`
//! are read from the front matter. A style never changes permissions, tools,
//! approvals or the model: the body is plain text for the model and the
//! harness labels it as such.
//!
//! The choice is saved as `"output_style"` in `~/.crumb/settings.json` and
//! applies in every workspace. Style folders are read when `/style` runs or a
//! request starts with a style other than `default`, never at startup.

use std::fmt::Write as _;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, PoisonError};

use anyhow::{Result, bail};
use directories::BaseDirs;

const SETTINGS_KEY: &str = "output_style";
/// The style that adds no instructions.
const DEFAULT_STYLE: &str = "default";
/// Style files larger than this are skipped: the text is sent every turn.
const MAX_STYLE_BYTES: u64 = 16 * 1024;
/// Most style files read from one folder.
const MAX_STYLES_PER_DIR: usize = 64;
const MAX_NAME_BYTES: usize = 32;
const MAX_DESCRIPTION_BYTES: usize = 200;

const CONCISE: &str = "Keep replies short and direct. Lead with the answer or the result. Skip preambles, step-by-step recaps of what you did, and closing summaries unless the user asks for them. Use a short list only when it is clearer than a sentence, and show code or commands only when they are needed. Never drop errors, failed checks, or anything the user has to act on.";

const EXPLANATORY: &str = "As you work, explain the reasoning behind your choices: why you picked an approach, which alternatives you considered, and the trade-offs. Point out the patterns and conventions in the code that shaped a decision, and briefly explain concepts the user may not know. Keep each explanation short and tied to the work at hand, and keep it accurate: say when you are unsure.";

/// Built-in styles: name, description, instructions.
const BUILT_IN: [(&str, &str, &str); 3] = [
    (
        DEFAULT_STYLE,
        "Crumb's usual replies, no extra instructions",
        "",
    ),
    ("concise", "Short answers, no recaps", CONCISE),
    (
        "explanatory",
        "Explains its choices as it works",
        EXPLANATORY,
    ),
];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Source {
    BuiltIn,
    User,
    Project,
}

impl Source {
    const fn label(self) -> &'static str {
        match self {
            Self::BuiltIn => "built-in",
            Self::User => "user",
            Self::Project => "project",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct OutputStyle {
    pub name: String,
    pub description: String,
    /// Text added to the system prompt; empty for `default`.
    pub instructions: String,
    pub source: Source,
}

/// Every usable style plus one notice per skipped file or ignored key.
#[derive(Debug, Default)]
pub(crate) struct Catalog {
    pub styles: Vec<OutputStyle>,
    pub notices: Vec<String>,
}

impl Catalog {
    /// Finds a style by name, ignoring ASCII case.
    fn get(&self, name: &str) -> Option<&OutputStyle> {
        self.styles
            .iter()
            .find(|style| style.name.eq_ignore_ascii_case(name))
    }
}

fn built_in() -> Vec<OutputStyle> {
    BUILT_IN
        .iter()
        .map(|(name, description, instructions)| OutputStyle {
            name: (*name).to_owned(),
            description: (*description).to_owned(),
            instructions: (*instructions).to_owned(),
            source: Source::BuiltIn,
        })
        .collect()
}

/// Loads the styles that apply to `workspace`.
pub(crate) fn load(workspace: &Path) -> Catalog {
    let home = BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf());
    let user = home
        .as_deref()
        .map(|home| home.join(".crumb").join("styles"));
    let project = project_dir(workspace, home.as_deref());
    load_from(project.as_deref(), user.as_deref())
}

/// The nearest `.crumb/styles` folder at or above `workspace`, excluding the
/// user folder in the home directory.
fn project_dir(workspace: &Path, home: Option<&Path>) -> Option<PathBuf> {
    workspace
        .ancestors()
        .filter(|directory| Some(*directory) != home)
        .map(|directory| directory.join(".crumb").join("styles"))
        .find(|candidate| candidate.is_dir())
}

/// Built-in styles, then user styles, then project styles; a later style
/// replaces an earlier one of the same name.
fn load_from(project: Option<&Path>, user: Option<&Path>) -> Catalog {
    let mut catalog = Catalog {
        styles: built_in(),
        notices: Vec::new(),
    };
    for (dir, source) in [(user, Source::User), (project, Source::Project)] {
        let Some(dir) = dir else {
            continue;
        };
        for style in load_dir(dir, source, &mut catalog.notices) {
            catalog
                .styles
                .retain(|existing| !existing.name.eq_ignore_ascii_case(&style.name));
            catalog.styles.push(style);
        }
    }
    catalog.styles.sort_by(|left, right| {
        let rank = |style: &OutputStyle| !style.name.eq_ignore_ascii_case(DEFAULT_STYLE);
        rank(left)
            .cmp(&rank(right))
            .then_with(|| left.name.cmp(&right.name))
    });
    catalog
}

/// Reads every `*.md` file in `dir`, in name order. Invalid files become a
/// notice; an absent folder yields nothing.
fn load_dir(dir: &Path, source: Source, notices: &mut Vec<String>) -> Vec<OutputStyle> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut paths = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|extension| extension == "md"))
        .collect::<Vec<_>>();
    paths.sort();
    let mut styles = Vec::new();
    for path in paths {
        if styles.len() == MAX_STYLES_PER_DIR {
            notices.push(format!(
                "◆ Skipped the rest of {}: more than {MAX_STYLES_PER_DIR} style files",
                dir.display()
            ));
            break;
        }
        match read_style(&path, source) {
            Ok(Some((style, ignored))) => {
                if !ignored.is_empty() {
                    notices.push(format!(
                        "◆ Style {} ({}): ignored {}; a style only changes how Crumb writes",
                        style.name,
                        path.display(),
                        ignored.join(", ")
                    ));
                }
                styles.push(style);
            }
            Ok(None) => {}
            Err(error) => notices.push(format!("◆ Skipped style file {}: {error}", path.display())),
        }
    }
    styles
}

/// Reads one style file. `Ok(None)` for something that is not a file.
fn read_style(path: &Path, source: Source) -> Result<Option<(OutputStyle, Vec<String>)>> {
    let metadata = fs::symlink_metadata(path)?;
    // A project folder is repository content: a link there could point the
    // model at any file on the machine.
    if metadata.file_type().is_symlink() && source == Source::Project {
        bail!("symbolic links are not followed in project style folders");
    }
    if !fs::metadata(path)?.is_file() {
        return Ok(None);
    }
    let mut text = String::new();
    fs::File::open(path)?
        .take(MAX_STYLE_BYTES + 1)
        .read_to_string(&mut text)?;
    if text.len() as u64 > MAX_STYLE_BYTES {
        bail!("larger than {} KiB", MAX_STYLE_BYTES / 1024);
    }
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or_default();
    let parsed = parse_style(stem, &text)?;
    if parsed.name.eq_ignore_ascii_case(DEFAULT_STYLE) {
        bail!("`default` is reserved for Crumb's usual replies");
    }
    Ok(Some((
        OutputStyle {
            name: parsed.name,
            description: parsed
                .description
                .unwrap_or_else(|| "custom style".to_owned()),
            instructions: parsed.body,
            source,
        },
        parsed.ignored,
    )))
}

#[derive(Debug, Default, Eq, PartialEq)]
struct ParsedStyle {
    name: String,
    description: Option<String>,
    body: String,
    /// Front matter keys other than `name` and `description`.
    ignored: Vec<String>,
}

/// Parses a style file; `stem` is the name when the front matter has none.
/// The front matter is optional.
fn parse_style(stem: &str, text: &str) -> Result<ParsedStyle> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let (front, body) = split_front_matter(text)?;
    let mut parsed = ParsedStyle::default();
    let mut name = None;
    for line in front.lines() {
        let line = line.trim();
        // Comments, and YAML list items that belong to an ignored key.
        if line.is_empty() || line.starts_with('#') || line.starts_with("- ") {
            continue;
        }
        let Some((key, value)) = line.split_once(':') else {
            bail!("front matter line `{line}` is not `key: value`");
        };
        let value = unquote(value.trim());
        match key.trim() {
            "name" => name = Some(value.to_owned()),
            "description" => parsed.description = Some(value.to_owned()),
            key => parsed.ignored.push(format!("`{key}`")),
        }
    }
    parsed.name = name
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| stem.to_owned());
    if !valid_name(&parsed.name) {
        bail!(
            "the name `{}` must be 1 to {MAX_NAME_BYTES} ASCII letters, digits, `-` or `_`",
            parsed.name
        );
    }
    parsed.description = parsed.description.filter(|value| !value.is_empty());
    if parsed.description.as_ref().is_some_and(|value| {
        value.len() > MAX_DESCRIPTION_BYTES || value.chars().any(char::is_control)
    }) {
        bail!("`description` must be one line of at most {MAX_DESCRIPTION_BYTES} bytes");
    }
    body.trim().clone_into(&mut parsed.body);
    if parsed.body.is_empty() {
        bail!("the body (the style's instructions) is empty");
    }
    Ok(parsed)
}

/// Splits `---` front matter from the body. Text without front matter is all
/// body; front matter that never closes is an error.
fn split_front_matter(text: &str) -> Result<(&str, &str)> {
    let mut lines = text.split_inclusive('\n');
    let first = lines.next().unwrap_or_default();
    if first.trim_end() != "---" {
        return Ok(("", text));
    }
    let start = first.len();
    let mut offset = start;
    for line in lines {
        if line.trim_end() == "---" {
            return Ok((&text[start..offset], &text[offset + line.len()..]));
        }
        offset += line.len();
    }
    bail!("the front matter is not closed with `---`")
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

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_NAME_BYTES
        && name
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
}

/// The selected style's name for this process, read from the settings file
/// the first time it is needed.
fn selected_cell() -> &'static Mutex<String> {
    static CELL: OnceLock<Mutex<String>> = OnceLock::new();
    CELL.get_or_init(|| {
        Mutex::new(
            crate::user_settings::read_string(SETTINGS_KEY)
                .filter(|name| valid_name(name))
                .unwrap_or_else(|| DEFAULT_STYLE.to_owned()),
        )
    })
}

fn selected() -> String {
    selected_cell()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
}

fn select(name: &str) {
    let mut guard = selected_cell()
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    name.clone_into(&mut *guard);
}

/// The selected style's text for the system prompt, or `None` when the style
/// is `default` or no longer exists. `default` costs no disk reads.
pub(crate) fn turn_instructions(workspace: &Path) -> Option<String> {
    let name = selected();
    if name.eq_ignore_ascii_case(DEFAULT_STYLE) {
        return None;
    }
    instructions_for(&load(workspace), &name)
}

/// Renders a style for the harness's output style section.
fn instructions_for(catalog: &Catalog, name: &str) -> Option<String> {
    let style = catalog.get(name)?;
    (!style.instructions.is_empty()).then(|| format!("### {}\n{}", style.name, style.instructions))
}

/// `/style <name>` entries for the `/` completion menu.
pub(crate) fn completion_entries(workspace: &Path) -> Vec<(String, String)> {
    let current = selected();
    load(workspace)
        .styles
        .into_iter()
        .map(|style| {
            let marker = if style.name.eq_ignore_ascii_case(&current) {
                "current · "
            } else {
                ""
            };
            (
                format!("/style {}", style.name),
                format!("{marker}{} · {}", style.source.label(), style.description),
            )
        })
        .collect()
}

/// Runs `/style` (list) or `/style <name>` (switch and save).
pub(crate) fn run_command(command: &str, workspace: &Path, writer: &mut dyn Write) -> Result<()> {
    let catalog = load(workspace);
    let argument = command.strip_prefix("/style").map_or("", str::trim);
    if argument.is_empty() {
        writeln!(writer, "{}", list_text(&catalog, &selected()))?;
        return Ok(());
    }
    let Some(style) = catalog.get(argument) else {
        writeln!(
            writer,
            "◆ No output style named `{argument}`. Run /style to list them."
        )?;
        return Ok(());
    };
    select(&style.name);
    writeln!(
        writer,
        "◆ Output style: {} · {}. Applies from your next request.",
        style.name, style.description
    )?;
    match crate::user_settings::path() {
        Some(path) => match crate::user_settings::save_string(&path, SETTINGS_KEY, &style.name) {
            Ok(()) => writeln!(writer, "  Saved to {}", path.display())?,
            Err(error) => writeln!(writer, "  Not saved, applies to this session: {error:#}")?,
        },
        None => writeln!(
            writer,
            "  Not saved, applies to this session: no home directory"
        )?,
    }
    Ok(())
}

/// The `/style` listing: every style with the current one marked, then
/// notices for skipped files.
fn list_text(catalog: &Catalog, current: &str) -> String {
    let mut text = format!("◆ Output styles · current: {current}");
    for style in &catalog.styles {
        let marker = if style.name.eq_ignore_ascii_case(current) {
            '●'
        } else {
            '○'
        };
        let _ = write!(
            text,
            "\n  {marker} {:<16} {} · {}",
            style.name,
            style.source.label(),
            style.description
        );
    }
    text.push_str("\n  /style <name> switches. Add your own in .crumb/styles or ~/.crumb/styles.");
    if catalog.get(current).is_none() {
        let _ = write!(
            text,
            "\n⚠ The saved style `{current}` is not available here, so replies use the default style."
        );
    }
    for notice in &catalog.notices {
        let _ = write!(text, "\n{notice}");
    }
    text
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use super::{
        Catalog, DEFAULT_STYLE, Source, instructions_for, list_text, load_from, parse_style,
    };

    fn write(dir: &Path, name: &str, text: &str) {
        fs::create_dir_all(dir).expect("create style folder");
        fs::write(dir.join(name), text).expect("write style file");
    }

    fn style<'a>(catalog: &'a Catalog, name: &str) -> &'a super::OutputStyle {
        catalog.get(name).expect("style is loaded")
    }

    #[test]
    fn built_in_styles_load_without_folders() {
        let catalog = load_from(None, None);
        let names = catalog
            .styles
            .iter()
            .map(|style| style.name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(names, ["default", "concise", "explanatory"]);
        assert_eq!(catalog.notices, Vec::<String>::new());
    }

    #[test]
    fn project_overrides_user_overrides_built_in() {
        let root = tempfile::tempdir().expect("temporary directory");
        let user = root.path().join("user");
        let project = root.path().join("project");
        write(
            &user,
            "concise.md",
            "---\ndescription: user concise\n---\nU",
        );
        write(
            &user,
            "terse.md",
            "---\ndescription: user terse\n---\nUser terse",
        );
        write(&user, "mine.md", "Only mine");
        write(&project, "terse.md", "---\ndescription: proj terse\n---\nP");
        write(
            &project,
            "renamed.md",
            "---\nname: Concise\n---\nProject concise",
        );

        let catalog = load_from(Some(&project), Some(&user));

        let concise = style(&catalog, "concise");
        assert_eq!(concise.source, Source::Project);
        assert_eq!(concise.instructions, "Project concise");
        assert_eq!(style(&catalog, "terse").instructions, "P");
        assert_eq!(style(&catalog, "terse").description, "proj terse");
        assert_eq!(style(&catalog, "mine").source, Source::User);
        assert_eq!(style(&catalog, "mine").description, "custom style");
        assert_eq!(style(&catalog, "explanatory").source, Source::BuiltIn);
        assert_eq!(
            catalog
                .styles
                .iter()
                .filter(|style| style.name.eq_ignore_ascii_case("concise"))
                .count(),
            1
        );
        assert_eq!(catalog.styles[0].name, DEFAULT_STYLE);
    }

    #[test]
    fn malformed_files_are_skipped_with_a_notice() {
        let root = tempfile::tempdir().expect("temporary directory");
        let dir = root.path().join("styles");
        write(&dir, "open.md", "---\ndescription: never closed\nBody");
        write(&dir, "empty.md", "---\ndescription: no body\n---\n   \n");
        write(&dir, "bad name.md", "Body");
        write(&dir, "pair.md", "---\nnot a pair\n---\nBody");
        write(&dir, "default.md", "Replace default");
        write(&dir, "big.md", &"x".repeat(17 * 1024));
        write(&dir, "notes.txt", "not a style");
        write(&dir, "good.md", "---\ndescription: fine\n---\nBody");

        let catalog = load_from(Some(&dir), None);

        assert_eq!(catalog.styles.len(), 4, "built-ins plus good.md");
        assert!(catalog.get("good").is_some());
        assert_eq!(style(&catalog, DEFAULT_STYLE).source, Source::BuiltIn);
        assert_eq!(catalog.notices.len(), 6, "{:?}", catalog.notices);
        assert!(
            catalog
                .notices
                .iter()
                .all(|notice| notice.starts_with("◆ Skipped style file"))
        );
    }

    #[test]
    fn only_name_and_description_are_read() {
        let parsed = parse_style(
            "stem",
            "---\nname: calm\ndescription: \"Calm tone\"\ntools:\n  - bash\npermissions: full-access\nmodel: big\n---\nBe calm.\n",
        )
        .expect("valid style");
        assert_eq!(parsed.name, "calm");
        assert_eq!(parsed.description.as_deref(), Some("Calm tone"));
        assert_eq!(parsed.body, "Be calm.");
        assert_eq!(parsed.ignored, ["`tools`", "`permissions`", "`model`"]);
        let plain = parse_style("plain", "\u{feff}Just text.").expect("no front matter");
        assert_eq!(plain.name, "plain");
        assert_eq!(plain.description, None);
    }

    #[test]
    fn ignored_keys_are_reported_but_the_style_loads() {
        let root = tempfile::tempdir().expect("temporary directory");
        let dir = root.path().join("styles");
        write(&dir, "calm.md", "---\ntools: bash\n---\nBe calm.");
        let catalog = load_from(Some(&dir), None);
        assert_eq!(style(&catalog, "calm").instructions, "Be calm.");
        assert!(catalog.notices[0].contains("ignored `tools`"));
    }

    #[test]
    fn selected_style_text_is_rendered_and_default_adds_nothing() {
        let catalog = load_from(None, None);
        let concise = instructions_for(&catalog, "Concise").expect("concise has text");
        assert!(concise.starts_with("### concise\n"));
        assert!(concise.contains("Keep replies short and direct."));
        assert_eq!(instructions_for(&catalog, DEFAULT_STYLE), None);
        assert_eq!(instructions_for(&catalog, "missing"), None);
    }

    #[test]
    fn listing_marks_the_current_style_and_missing_saved_style() {
        let catalog = load_from(None, None);
        let text = list_text(&catalog, "explanatory");
        assert!(text.contains("current: explanatory"));
        assert!(text.contains("● explanatory"));
        assert!(text.contains("○ concise"));
        assert!(!text.contains('⚠'));
        let missing = list_text(&catalog, "gone");
        assert!(missing.contains("saved style `gone` is not available"));
    }
}
