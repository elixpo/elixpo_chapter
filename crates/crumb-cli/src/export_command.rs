//! `/export`: saves a session as Markdown that a person can read or share.
//!
//! The file is built only from data that is already redacted: the session's
//! journal export (model, mode, tools used) and the conversation saved for
//! resuming, whose messages pass through secret redaction before they are
//! written. Nothing else is read, so no secret that redaction removes can
//! appear in the export.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, anyhow};
use crumb_agent::{SessionEvent, SessionExport, SessionId, export_session};
use crumb_harness::ConversationSnapshot;

const USAGE: &str = "usage: /export [session-id] [path] [--force]";

/// The words after `/export`, before they are resolved against the
/// session store.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct ExportArgs {
    words: Vec<String>,
    force: bool,
}

/// What to export and where, once resolved.
#[derive(Clone, Debug, Eq, PartialEq)]
struct ExportPlan {
    /// `None` means the active session.
    session: Option<String>,
    path: Option<PathBuf>,
}

/// Parses `/export`. Returns `None` for other commands.
pub(crate) fn parse(command: &str) -> Option<Result<ExportArgs>> {
    let rest = command.strip_prefix("/export")?;
    if !(rest.is_empty() || rest.starts_with(' ')) {
        return None;
    }
    let mut args = ExportArgs::default();
    for word in rest.split_whitespace() {
        if word == "--force" {
            args.force = true;
        } else {
            args.words.push(word.to_owned());
        }
    }
    Some(if args.words.len() > 2 {
        Err(anyhow!(USAGE))
    } else {
        Ok(args)
    })
}

/// Decides whether the first word names a session or a path. A single word
/// is a session only when such a session exists.
fn resolve_plan(words: &[String], is_session: impl Fn(&str) -> bool) -> ExportPlan {
    match words {
        [] => ExportPlan {
            session: None,
            path: None,
        },
        [word] if is_session(word) => ExportPlan {
            session: Some(word.clone()),
            path: None,
        },
        [path] => ExportPlan {
            session: None,
            path: Some(PathBuf::from(path)),
        },
        [session, path, ..] => ExportPlan {
            session: Some(session.clone()),
            path: Some(PathBuf::from(path)),
        },
    }
}

/// Runs `/export` in the interactive shell.
pub(crate) fn run(command: &str, context: &mut crate::InputContext<'_>) -> Result<()> {
    let args = parse(command).context(USAGE)??;
    let root = context.cwd.join(".crumb").join("sessions").join("crumb");
    let plan = resolve_plan(&args.words, |word| {
        SessionId::new(word).is_ok() && root.join(word).is_dir()
    });
    let active = context
        .agent_runtime
        .as_ref()
        .and_then(crate::agent_runtime::AgentRuntime::active_session_id)
        .map(str::to_owned);
    let Some(id) = plan.session.or(active) else {
        writeln!(
            context.writer,
            "◇ No session to export yet; pass a session id (see /sessions)"
        )?;
        return Ok(());
    };
    let export = export_session(&root, &id)?;
    let conversation = crate::session_resume::load_conversation(&root.join(&id));
    let markdown = render(&export, conversation.as_ref());
    let path = context.cwd.join(
        plan.path
            .unwrap_or_else(|| PathBuf::from(format!("crumb-session-{id}.md"))),
    );
    match write_export(&path, &markdown, args.force) {
        Ok(()) => writeln!(
            context.writer,
            "◆ Exported session {id} to {} ({} turn{})",
            path.display(),
            export.summary.turns,
            if export.summary.turns == 1 { "" } else { "s" }
        )?,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => writeln!(
            context.writer,
            "◇ {} already exists; choose another path or add --force to replace it",
            path.display()
        )?,
        Err(error) => {
            return Err(error).with_context(|| format!("failed to write {}", path.display()));
        }
    }
    Ok(())
}

/// Writes the export, refusing to replace an existing file unless `force`.
/// The file is readable only by its owner, like the saved conversation.
fn write_export(path: &Path, markdown: &str, force: bool) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true);
    if force {
        options.create(true).truncate(true);
    } else {
        options.create_new(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        fs::create_dir_all(parent)?;
    }
    let mut file = options.open(path)?;
    file.write_all(markdown.as_bytes())?;
    file.flush()
}

/// Renders a session as Markdown from its redacted export and, when one was
/// saved, its redacted conversation.
pub(crate) fn render(
    export: &SessionExport,
    conversation: Option<&ConversationSnapshot>,
) -> String {
    let summary = &export.summary;
    let mut markdown = format!(
        "# Crumb session {}\n\n",
        summary.label.as_deref().unwrap_or(summary.id.as_str())
    );
    let _ = writeln!(markdown, "- Session: `{}`", summary.id.as_str());
    let _ = writeln!(markdown, "- Started: {}", timestamp(summary.started_at_ms));
    let workspace = summary.workspace.file_name().map_or_else(
        || summary.workspace.display().to_string(),
        |name| name.to_string_lossy().into_owned(),
    );
    let _ = writeln!(markdown, "- Workspace: {workspace}");
    if let Some(model) = last_model(&export.events) {
        let _ = writeln!(markdown, "- Model: {model}");
    }
    for line in export
        .models
        .iter()
        .flat_map(crumb_agent::session_models::SessionModels::role_lines)
    {
        let _ = writeln!(markdown, "- Role {line}");
    }
    let _ = writeln!(markdown, "- Mode: {}", mode_name(summary.mode));
    let _ = writeln!(markdown, "- Turns: {}", summary.turns);

    let tools = tools_per_turn(&export.events);
    let Some(conversation) = conversation else {
        markdown.push_str(
            "\nThe conversation text was not saved for this session, so only its activity is shown.\n",
        );
        push_tool_totals(&mut markdown, &tools);
        return markdown;
    };
    if let Some(earlier) = &conversation.summary {
        let _ = write!(
            markdown,
            "\n## Earlier turns, summarised\n\n{}\n",
            earlier.trim()
        );
    }
    // Tools line up with turns only when every journal turn is still in the
    // conversation; after compaction they are listed once at the end.
    let aligned = conversation.summary.is_none() && tools.len() == conversation.turns.len();
    markdown.push_str("\n## Conversation\n");
    for (index, turn) in conversation.turns.iter().enumerate() {
        let _ = write!(markdown, "\n### You\n\n{}\n", turn.user.trim());
        if aligned && !tools[index].is_empty() {
            let _ = write!(markdown, "\n_Tools: {}_\n", tool_counts(&tools[index]));
        }
        let _ = write!(markdown, "\n### Crumb\n\n{}\n", turn.assistant.trim());
    }
    if !aligned {
        push_tool_totals(&mut markdown, &tools);
    }
    if !conversation.action_facts.is_empty() {
        markdown.push_str("\n## Files changed\n\n");
        for fact in &conversation.action_facts {
            let _ = writeln!(markdown, "- {}", fact.trim_end_matches('.'));
        }
    }
    markdown
}

fn push_tool_totals(markdown: &mut String, tools: &[Vec<String>]) {
    let all = tools.iter().flatten().cloned().collect::<Vec<_>>();
    if !all.is_empty() {
        let _ = write!(markdown, "\n## Tools used\n\n{}\n", tool_counts(&all));
    }
}

/// The tools each journal turn requested, in turn order.
fn tools_per_turn(events: &[SessionEvent]) -> Vec<Vec<String>> {
    let mut turns: Vec<Vec<String>> = Vec::new();
    for event in events {
        match event {
            SessionEvent::TurnStarted { .. } => turns.push(Vec::new()),
            SessionEvent::ToolRequested { name, .. } => {
                if let Some(turn) = turns.last_mut() {
                    turn.push(name.clone());
                }
            }
            _ => {}
        }
    }
    turns
}

/// `read_file ×2, run_shell`, in first-use order.
fn tool_counts(names: &[String]) -> String {
    let mut order = Vec::new();
    let mut counts = BTreeMap::new();
    for name in names {
        let count = counts.entry(name.as_str()).or_insert(0_usize);
        if *count == 0 {
            order.push(name.as_str());
        }
        *count += 1;
    }
    order
        .into_iter()
        .map(|name| match counts[name] {
            1 => name.to_owned(),
            count => format!("{name} ×{count}"),
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn last_model(events: &[SessionEvent]) -> Option<String> {
    events.iter().rev().find_map(|event| match event {
        SessionEvent::ModelSelected {
            provider, model, ..
        } => Some(format!("{provider}/{model}")),
        _ => None,
    })
}

fn mode_name(mode: crumb_agent::AgentMode) -> String {
    serde_json::to_value(mode)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_else(|| format!("{mode:?}").to_lowercase())
}

fn timestamp(ms: u64) -> String {
    i64::try_from(ms)
        .ok()
        .and_then(chrono::DateTime::from_timestamp_millis)
        .map_or_else(
            || format!("{ms} ms"),
            |time| time.format("%Y-%m-%d %H:%M UTC").to_string(),
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crumb_agent::{AgentMode, SessionSummary, TurnStatus};
    use crumb_harness::SavedTurn;

    fn export(events: Vec<SessionEvent>, turns: u32) -> SessionExport {
        SessionExport {
            summary: SessionSummary {
                id: SessionId::new("s-42").unwrap(),
                label: Some("Fix the parser".to_owned()),
                archived: false,
                workspace: PathBuf::from("/home/me/projects/crumb"),
                mode: AgentMode::Auto,
                started_at_ms: 1_766_325_600_000,
                last_event_at_ms: 1_766_325_700_000,
                turns,
                last_status: Some(TurnStatus::Complete),
            },
            events,
            models: None,
        }
    }

    #[test]
    fn the_export_lists_each_role_model() {
        let mut export = export(vec![model()], 0);
        export.models = Some(crumb_agent::session_models::SessionModels {
            routes: [(
                crumb_agent::Modality::Text,
                vec![crumb_agent::ModelRoute {
                    provider: "pollinations".to_owned(),
                    model: "claude".to_owned(),
                    reasoning_effort: None,
                }],
            )]
            .into(),
            ..Default::default()
        });
        let markdown = render(&export, None);
        assert!(
            markdown.contains("- Role text: pollinations/claude\n"),
            "{markdown}"
        );
    }

    fn turn_started() -> SessionEvent {
        SessionEvent::TurnStarted {
            at_ms: 0,
            request_bytes: 0,
            request_digest: String::new(),
        }
    }

    fn tool(name: &str) -> SessionEvent {
        SessionEvent::ToolRequested {
            at_ms: 0,
            name: name.to_owned(),
            risk: crumb_agent::RiskClass::ReadOnly,
            arguments_digest: String::new(),
        }
    }

    fn model() -> SessionEvent {
        SessionEvent::ModelSelected {
            at_ms: 0,
            provider: "pollinations".to_owned(),
            model: "claude".to_owned(),
            reasoning_effort: None,
        }
    }

    fn saved(turns: &[(&str, &str)]) -> ConversationSnapshot {
        ConversationSnapshot {
            turns: turns
                .iter()
                .map(|(user, assistant)| SavedTurn {
                    user: (*user).to_owned(),
                    assistant: (*assistant).to_owned(),
                })
                .collect(),
            action_facts: vec!["Updated src/parser.rs.".to_owned()],
            artifact_references: Vec::new(),
            summary: None,
        }
    }

    #[test]
    fn renders_a_session_with_tools_per_turn() {
        let export = export(
            vec![
                model(),
                turn_started(),
                tool("read_file"),
                tool("read_file"),
                tool("edit_file"),
                turn_started(),
            ],
            2,
        );
        let conversation = saved(&[
            ("Fix the parser", "Fixed it.\n\n```rust\nfn parse() {}\n```"),
            ("Thanks", "You're welcome."),
        ]);
        assert_eq!(
            render(&export, Some(&conversation)),
            "# Crumb session Fix the parser\n\n\
             - Session: `s-42`\n\
             - Started: 2025-12-21 14:00 UTC\n\
             - Workspace: crumb\n\
             - Model: pollinations/claude\n\
             - Mode: auto\n\
             - Turns: 2\n\
             \n## Conversation\n\
             \n### You\n\nFix the parser\n\
             \n_Tools: read_file ×2, edit_file_\n\
             \n### Crumb\n\nFixed it.\n\n```rust\nfn parse() {}\n```\n\
             \n### You\n\nThanks\n\
             \n### Crumb\n\nYou're welcome.\n\
             \n## Files changed\n\n- Updated src/parser.rs\n"
        );
    }

    #[test]
    fn compacted_sessions_list_tools_once() {
        let export = export(vec![turn_started(), tool("run_shell"), turn_started()], 2);
        let mut conversation = saved(&[("Latest", "Done.")]);
        conversation.summary = Some("Set up the project.".to_owned());
        let markdown = render(&export, Some(&conversation));
        assert!(markdown.contains("\n## Earlier turns, summarised\n\nSet up the project.\n"));
        assert!(markdown.contains("\n## Tools used\n\nrun_shell\n"));
        assert!(!markdown.contains("_Tools:"));
    }

    #[test]
    fn sessions_without_saved_text_show_only_activity() {
        let export = export(vec![turn_started(), tool("web_search")], 1);
        let markdown = render(&export, None);
        assert!(markdown.contains("was not saved for this session"));
        assert!(markdown.contains("## Tools used\n\nweb_search\n"));
        assert!(!markdown.contains("## Conversation"));
    }

    #[test]
    fn parses_and_plans_arguments() {
        let args = parse("/export s-42 notes/out.md --force").unwrap().unwrap();
        assert!(args.force);
        assert_eq!(
            resolve_plan(&args.words, |_| true),
            ExportPlan {
                session: Some("s-42".to_owned()),
                path: Some(PathBuf::from("notes/out.md")),
            }
        );
        let single = parse("/export s-42").unwrap().unwrap();
        assert_eq!(
            resolve_plan(&single.words, |word| word == "s-42")
                .session
                .as_deref(),
            Some("s-42")
        );
        assert_eq!(
            resolve_plan(&single.words, |_| false).path,
            Some(PathBuf::from("s-42"))
        );
        assert_eq!(
            resolve_plan(&[], |_| true),
            ExportPlan {
                session: None,
                path: None,
            }
        );
        assert!(parse("/export a b c").unwrap().is_err());
        assert!(parse("/exported").is_none());
    }

    #[test]
    fn never_replaces_a_file_without_force() {
        let folder = std::env::temp_dir().join(format!("crumb-export-{}", std::process::id()));
        let path = folder.join("session.md");
        let _ = fs::remove_dir_all(&folder);
        write_export(&path, "first", false).unwrap();
        let error = write_export(&path, "second", false).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read_to_string(&path).unwrap(), "first");
        write_export(&path, "third", true).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "third");
        let _ = fs::remove_dir_all(&folder);
    }
}
