//! User-defined sub-agent types loaded from Markdown files.
//!
//! A definition is a Markdown file with a small frontmatter block:
//!
//! ```text
//! ---
//! name: reviewer
//! description: Reviews a diff for correctness bugs
//! tools: read_file, grep_files
//! model: openai-large
//! ---
//! You are a careful code reviewer. ...
//! ```
//!
//! The body becomes the helper's instructions. `tools` can only narrow the
//! tools a helper would otherwise get; it never adds one, and every action
//! still goes through the parent's approvals.

use std::collections::BTreeSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use anyhow::{Result, bail};
use crumb_agent::ToolHost;

/// Longest accepted definition file.
const MAX_FILE_BYTES: u64 = 64 * 1024;
/// Most definitions read from one folder.
const MAX_AGENTS_PER_DIR: usize = 64;
/// Longest agent type name. Leaves room for a `-N` suffix within the
/// 32-byte helper display name.
pub const MAX_CUSTOM_AGENT_NAME_BYTES: usize = 29;
/// Longest description shown to the model.
const MAX_DESCRIPTION_BYTES: usize = 300;
/// Longest model name.
const MAX_MODEL_BYTES: usize = 128;

/// One custom sub-agent type.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CustomAgent {
    pub name: String,
    pub description: String,
    /// Allowlist of tool names; `None` keeps every tool the helper would get.
    pub tools: Option<Vec<String>>,
    /// Model for this helper on the parent's provider; `None` inherits.
    pub model: Option<String>,
    /// The Markdown body: the helper's instructions.
    pub prompt: String,
    /// File the definition came from.
    pub source: PathBuf,
}

/// Definitions from every source, plus one-line warnings for skipped files.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct CustomAgentSet {
    pub agents: Vec<CustomAgent>,
    pub warnings: Vec<String>,
}

impl CustomAgentSet {
    /// Loads user definitions, then project definitions, which override user
    /// ones of the same name. Missing folders cost one failed `read_dir`.
    #[must_use]
    pub fn load(project_dir: &Path, user_dir: Option<&Path>) -> Self {
        let mut set = Self::default();
        for dir in user_dir.into_iter().chain(std::iter::once(project_dir)) {
            let (agents, warnings) = load_dir(dir);
            set.warnings.extend(warnings);
            for agent in agents {
                set.agents
                    .retain(|existing| !existing.name.eq_ignore_ascii_case(&agent.name));
                set.agents.push(agent);
            }
        }
        set.agents.sort_by(|left, right| left.name.cmp(&right.name));
        set
    }

    /// Finds an agent type by name, ignoring ASCII case.
    #[must_use]
    pub fn get(&self, name: &str) -> Option<&CustomAgent> {
        self.agents
            .iter()
            .find(|agent| agent.name.eq_ignore_ascii_case(name))
    }
}

/// Reads every `*.md` file in `dir`, in name order. Invalid files become a
/// warning instead of an error; an absent folder yields nothing.
#[must_use]
pub fn load_dir(dir: &Path) -> (Vec<CustomAgent>, Vec<String>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return (Vec::new(), Vec::new());
    };
    let mut paths = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "md") && path.is_file())
        .collect::<Vec<_>>();
    paths.sort();
    let mut agents: Vec<CustomAgent> = Vec::new();
    let mut warnings = Vec::new();
    for path in paths {
        if agents.len() == MAX_AGENTS_PER_DIR {
            warnings.push(format!(
                "{}: skipped, more than {MAX_AGENTS_PER_DIR} agent files",
                dir.display()
            ));
            break;
        }
        match read_definition(&path) {
            Ok(agent) => {
                if let Some(prev) = agents
                    .iter_mut()
                    .find(|existing| existing.name.eq_ignore_ascii_case(&agent.name))
                {
                    let replaced = std::mem::replace(prev, agent);
                    warnings.push(format!(
                        "{}: skipped, duplicate agent name `{}` (overridden by {})",
                        replaced.source.display(),
                        replaced.name,
                        path.display()
                    ));
                } else {
                    agents.push(agent);
                }
            }
            Err(error) => warnings.push(format!("{}: skipped, {error:#}", path.display())),
        }
    }
    (agents, warnings)
}

fn read_definition(path: &Path) -> Result<CustomAgent> {
    let file = fs::File::open(path)?;
    let mut text = String::new();
    file.take(MAX_FILE_BYTES + 1).read_to_string(&mut text)?;
    if text.len() as u64 > MAX_FILE_BYTES {
        bail!("file is larger than {} KiB", MAX_FILE_BYTES / 1024);
    }
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or_default();
    let mut agent = parse_definition(stem, &text)?;
    agent.source = path.to_path_buf();
    Ok(agent)
}

/// Parses one definition; `stem` is the default name.
///
/// # Errors
///
/// Returns an error when the frontmatter is missing or malformed, the
/// description is missing, a field is invalid, or the body is empty.
pub fn parse_definition(stem: &str, text: &str) -> Result<CustomAgent> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let (front, body) = split_frontmatter(text)?;
    let mut name = None;
    let mut description = None;
    let mut tools = None;
    let mut model = None;
    let mut lines = front.lines().peekable();
    while let Some(line) = lines.next() {
        let line = line.trim_end();
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once(':') else {
            bail!("frontmatter line `{}` is not `key: value`", line.trim());
        };
        let value = unquote(value.trim());
        match key.trim() {
            "name" => name = Some(value.to_owned()),
            "description" => description = Some(value.to_owned()),
            "model" => model = Some(value.to_owned()),
            "tools" => {
                let mut list = parse_inline_list(value);
                // A YAML block list: `tools:` followed by `- name` lines.
                while let Some(item) = lines.peek().and_then(|next| next.trim().strip_prefix("- "))
                {
                    list.push(unquote(item.trim()).to_owned());
                    lines.next();
                }
                tools = Some(list);
            }
            // Unknown keys are tolerated so files shared with other tools load.
            _ => {}
        }
    }
    let name = name
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| stem.to_owned());
    validate_name(&name)?;
    let description = description
        .filter(|description| !description.is_empty())
        .ok_or_else(|| anyhow::anyhow!("`description` is required"))?;
    if description.len() > MAX_DESCRIPTION_BYTES || description.chars().any(char::is_control) {
        bail!("`description` must be one line of at most {MAX_DESCRIPTION_BYTES} bytes");
    }
    let model = model.filter(|model| !model.is_empty());
    if let Some(model) = &model
        && (model.len() > MAX_MODEL_BYTES
            || model.chars().any(|c| c.is_whitespace() || c.is_control()))
    {
        bail!("`model` must be a single model name");
    }
    let prompt = body.trim().to_owned();
    if prompt.is_empty() {
        bail!("the body (the agent's instructions) is empty");
    }
    Ok(CustomAgent {
        name,
        description,
        tools,
        model,
        prompt,
        source: PathBuf::new(),
    })
}

fn split_frontmatter(text: &str) -> Result<(&str, &str)> {
    let mut lines = text.split_inclusive('\n');
    let first = lines.next().unwrap_or_default();
    if first.trim_end() != "---" {
        bail!("missing `---` frontmatter at the top");
    }
    let start = first.len();
    let mut offset = start;
    for line in lines {
        if line.trim_end() == "---" {
            return Ok((&text[start..offset], &text[offset + line.len()..]));
        }
        offset += line.len();
    }
    bail!("frontmatter is not closed with `---`")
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

/// Accepts `a, b`, `[a, b]`, or an empty value (a block list may follow).
fn parse_inline_list(value: &str) -> Vec<String> {
    let value = value
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
        .unwrap_or(value);
    value
        .split(',')
        .map(|item| unquote(item.trim()).to_owned())
        .filter(|item| !item.is_empty())
        .collect()
}

fn validate_name(name: &str) -> Result<()> {
    if name.is_empty()
        || name.len() > MAX_CUSTOM_AGENT_NAME_BYTES
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        bail!("name `{name}` must be 1-{MAX_CUSTOM_AGENT_NAME_BYTES} letters, digits, `-` or `_`");
    }
    Ok(())
}

/// Narrows `tools` to the names in `allowlist`.
///
/// The result never holds a tool `tools` did not already hold. Returns the
/// narrowed host and the allowlisted names that are not in `known`, so the
/// caller can warn about them.
#[must_use]
pub fn narrow_tools(
    tools: &ToolHost,
    allowlist: &[String],
    known: &BTreeSet<String>,
) -> (ToolHost, Vec<String>) {
    let unknown = allowlist
        .iter()
        .filter(|name| !known.contains(name.as_str()))
        .cloned()
        .collect::<Vec<_>>();
    let excluded = tools
        .tools()
        .map(|descriptor| descriptor.name.as_str())
        .filter(|name| !allowlist.iter().any(|allowed| allowed == name))
        .collect::<Vec<_>>();
    (tools.without(&excluded), unknown)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::sync::Arc;

    use crumb_agent::{
        CancellationToken, RiskClass, ToolDescriptor, ToolHandler, ToolHost, ToolOutput,
        ToolTransport,
    };
    use serde_json::{Value, json};

    use super::{CustomAgentSet, narrow_tools, parse_definition};

    #[test]
    fn parses_all_fields_and_list_forms() {
        let agent = parse_definition(
            "file",
            "---\nname: reviewer\ndescription: \"Reviews diffs\"\ntools: read_file, grep\nmodel: big-model\n---\nBe strict.\n",
        )
        .expect("valid");
        assert_eq!(agent.name, "reviewer");
        assert_eq!(agent.description, "Reviews diffs");
        assert_eq!(
            agent.tools,
            Some(vec!["read_file".to_owned(), "grep".to_owned()])
        );
        assert_eq!(agent.model.as_deref(), Some("big-model"));
        assert_eq!(agent.prompt, "Be strict.");

        let bracket =
            parse_definition("x", "---\ndescription: d\ntools: [a, 'b']\n---\nbody").expect("ok");
        assert_eq!(bracket.tools, Some(vec!["a".to_owned(), "b".to_owned()]));
        let block = parse_definition(
            "x",
            "---\ndescription: d\ntools:\n  - a\n  - b\nother: kept\n---\nbody",
        )
        .expect("ok");
        assert_eq!(block.tools, Some(vec!["a".to_owned(), "b".to_owned()]));
    }

    #[test]
    fn name_defaults_to_the_stem_and_optional_fields_stay_unset() {
        let agent = parse_definition("tester", "---\ndescription: d\n---\nbody").expect("ok");
        assert_eq!(agent.name, "tester");
        assert_eq!(agent.tools, None);
        assert_eq!(agent.model, None);
    }

    #[test]
    fn invalid_definitions_are_rejected() {
        for text in [
            "no frontmatter",
            "---\ndescription: d\nbody without close",
            "---\nname: x\n---\nmissing description",
            "---\ndescription: d\n---\n   ",
            "---\nname: bad name\ndescription: d\n---\nbody",
            "---\ndescription: d\nnot a pair\n---\nbody",
            "---\ndescription: d\nmodel: two words\n---\nbody",
        ] {
            assert!(parse_definition("ok", text).is_err(), "{text}");
        }
        assert!(parse_definition("has space", "---\ndescription: d\n---\nb").is_err());
    }

    #[test]
    fn project_definitions_override_user_ones_and_bad_files_warn() {
        let user = tempfile::TempDir::new().expect("user");
        let project = tempfile::TempDir::new().expect("project");
        std::fs::write(
            user.path().join("reviewer.md"),
            "---\ndescription: user\n---\nuser body",
        )
        .expect("write");
        std::fs::write(
            user.path().join("planner.md"),
            "---\ndescription: plans\n---\nplan",
        )
        .expect("write");
        std::fs::write(
            project.path().join("reviewer.md"),
            "---\ndescription: project\n---\nproject body",
        )
        .expect("write");
        std::fs::write(project.path().join("broken.md"), "no frontmatter").expect("write");
        std::fs::write(project.path().join("notes.txt"), "ignored").expect("write");

        let set = CustomAgentSet::load(project.path(), Some(user.path()));
        let names = set
            .agents
            .iter()
            .map(|agent| agent.name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(names, ["planner", "reviewer"]);
        assert_eq!(
            set.get("REVIEWER").map(|agent| agent.description.as_str()),
            Some("project")
        );
        assert_eq!(set.warnings.len(), 1);
        assert!(set.warnings[0].contains("broken.md: skipped"));
        assert!(!set.warnings[0].contains('\n'));
    }

    #[test]
    fn absent_folders_load_nothing() {
        let missing = std::path::Path::new("/definitely/not/here/agents");
        assert_eq!(
            CustomAgentSet::load(missing, Some(missing)),
            CustomAgentSet::default()
        );
    }

    #[test]
    fn duplicate_names_in_one_folder_warn_and_keep_later_definition() {
        let dir = tempfile::TempDir::new().expect("dir");
        std::fs::write(
            dir.path().join("a.md"),
            "---\nname: reviewer\ndescription: first\n---\nfirst body",
        )
        .expect("write");
        std::fs::write(
            dir.path().join("b.md"),
            "---\nname: REVIEWER\ndescription: second\n---\nsecond body",
        )
        .expect("write");

        let (agents, warnings) = super::load_dir(dir.path());
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0].name, "REVIEWER");
        assert_eq!(agents[0].description, "second");
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].contains("a.md: skipped, duplicate agent name `reviewer`"));
        assert!(warnings[0].contains("b.md"));
        assert!(!warnings[0].contains('\n'));
    }

    struct Noop;

    impl ToolHandler for Noop {
        fn call(
            &self,
            _arguments: &Value,
            _cancellation: &CancellationToken,
        ) -> anyhow::Result<ToolOutput> {
            Ok(ToolOutput::text("ok"))
        }
    }

    fn host(names: &[(&str, RiskClass)]) -> ToolHost {
        let mut host = ToolHost::default();
        for (name, risk) in names {
            host.register(
                ToolDescriptor {
                    name: (*name).to_owned(),
                    description: "t".to_owned(),
                    input_schema: json!({"type": "object"}),
                    risk: *risk,
                    transport: ToolTransport::Native,
                },
                Arc::new(Noop),
            )
            .expect("register");
        }
        host
    }

    #[test]
    fn allowlists_only_narrow_and_report_unknown_names() {
        let parent = host(&[
            ("read_file", RiskClass::ReadOnly),
            ("write_file", RiskClass::WriteWorkspace),
            ("grep", RiskClass::ReadOnly),
        ]);
        let known = parent
            .tools()
            .map(|tool| tool.name.clone())
            .collect::<BTreeSet<_>>();
        // A read-only helper never gains write_file, even when allowlisted.
        let read_only = parent.read_only();
        let allow = vec![
            "read_file".to_owned(),
            "write_file".to_owned(),
            "made_up".to_owned(),
        ];
        let (narrowed, unknown) = narrow_tools(&read_only, &allow, &known);
        let names = narrowed
            .tools()
            .map(|tool| tool.name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(names, ["read_file"]);
        assert_eq!(unknown, ["made_up"]);

        let (empty, _) = narrow_tools(&parent, &[], &known);
        assert_eq!(empty.tools().count(), 0);
    }
}
