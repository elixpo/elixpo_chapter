//! Custom sub-agent definitions: `.crumb/agents/*.md` in the workspace and
//! `~/.crumb/agents/*.md` for the user. Project files override user files
//! with the same name. Parsing and tool narrowing live in `crumb-harness`.

use std::fmt::Write as _;
use std::path::{Path, PathBuf};

use crumb_harness::CustomAgentSet;
use directories::BaseDirs;

/// `~/.crumb/agents`, next to Crumb's other per-user folders.
fn user_dir() -> Option<PathBuf> {
    BaseDirs::new().map(|dirs| dirs.home_dir().join(".crumb").join("agents"))
}

pub(crate) fn project_dir(workspace: &Path) -> PathBuf {
    workspace.join(".crumb").join("agents")
}

/// Loads the definitions that apply to `workspace`. Costs two failed
/// directory reads when neither folder exists. When the project folder
/// changed during an agent turn and the user has not applied the change,
/// the definitions from before that turn are used instead.
pub(crate) fn load(workspace: &Path) -> CustomAgentSet {
    crate::config_guard::trusted_agents(workspace).unwrap_or_else(|| load_from_disk(workspace))
}

/// Reads the definitions from disk, without the turn guard.
pub(crate) fn load_from_disk(workspace: &Path) -> CustomAgentSet {
    CustomAgentSet::load(&project_dir(workspace), user_dir().as_deref())
}

/// Only the user's own definitions, for a project folder whose earlier
/// content is unknown.
pub(crate) fn user_only() -> CustomAgentSet {
    user_dir().map_or_else(CustomAgentSet::default, |dir| {
        CustomAgentSet::load(&dir, None)
    })
}

/// The `/agents defined` listing: one line per agent type, then one line per
/// skipped file.
pub(crate) fn list_text(workspace: &Path) -> String {
    render_list(&load(workspace), workspace)
}

fn render_list(set: &CustomAgentSet, workspace: &Path) -> String {
    let mut text = String::new();
    if set.agents.is_empty() {
        let _ = write!(
            text,
            "◆ No custom agents defined. Add Markdown files to {} or ~/.crumb/agents.",
            project_dir(workspace).display()
        );
    } else {
        let _ = write!(text, "◆ Custom agents ({})", set.agents.len());
        for agent in &set.agents {
            let _ = write!(text, "\n  {} · {}", agent.name, agent.description);
            let mut extras = Vec::new();
            if let Some(tools) = &agent.tools {
                extras.push(format!("tools: {}", tools.join(", ")));
            }
            if let Some(model) = &agent.model {
                extras.push(format!("model: {model}"));
            }
            if !extras.is_empty() {
                let _ = write!(text, " ({})", extras.join("; "));
            }
        }
    }
    for warning in &set.warnings {
        let _ = write!(text, "\n⚠ {warning}");
    }
    text
}

/// A one-line pointer to `/agents defined`, when any agents or warnings exist.
pub(crate) fn hint(workspace: &Path) -> Option<String> {
    let set = load(workspace);
    match (set.agents.len(), set.warnings.len()) {
        (0, 0) => None,
        (0, warnings) => Some(format!(
            "⚠ {warnings} custom agent file(s) skipped · /agents defined for details"
        )),
        (count, _) => Some(format!(
            "◆ {count} custom agent type(s) defined · /agents defined to list them"
        )),
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use crumb_harness::{CustomAgentSet, parse_definition};

    use super::render_list;

    #[test]
    fn listing_shows_agents_fields_and_warnings() {
        let agent = parse_definition(
            "reviewer",
            "---\ndescription: Reviews diffs\ntools: read_file\nmodel: m\n---\nBe strict.",
        )
        .expect("valid");
        let set = CustomAgentSet {
            agents: vec![agent],
            warnings: vec!["bad.md: skipped, `description` is required".to_owned()],
        };
        let text = render_list(&set, Path::new("/w"));
        assert!(text.contains("reviewer · Reviews diffs (tools: read_file; model: m)"));
        assert!(text.contains("⚠ bad.md: skipped"));
        let empty = render_list(&CustomAgentSet::default(), Path::new("/w"));
        assert!(empty.contains("No custom agents defined"));
    }
}
