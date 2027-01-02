//! `/fork` and the ACP `_crumb/conversation/fork` method: copy a session's
//! conversation into a new session and continue there, leaving the source
//! session as it was.
//!
//! A fork keeps the conversation up to and including the reply to the chosen
//! message: the caller names how many of the newest messages to leave out
//! (none forks the whole conversation). The new session gets the source's
//! journal up to that point, its saved conversation and step log cut the way
//! `/rewind` cuts them, its model selection and a "(fork)" title. Background
//! jobs, locks, usage records, the task list and file checkpoints stay with
//! the source: they belong to work that ran there.

use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use crumb_agent::{SessionEvent, SessionId, SessionJournal};
use crumb_harness::ConversationSnapshot;

use crate::InputContext;
use crate::agent_runtime::session_root;

/// Longest base title before " (fork)" is added; labels allow 80 characters.
const TITLE_CHARS: usize = 70;

/// Forks session `source` of `workspace`, leaving out the newest `back`
/// messages, and returns the new session's id. The source is only read.
///
/// # Errors
///
/// Returns an error when the source has no saved conversation, when `back`
/// would leave nothing, or when the new session cannot be written.
pub(crate) fn fork_session(workspace: &Path, source: &str, back: usize) -> Result<String> {
    let workspace = std::fs::canonicalize(workspace)
        .with_context(|| format!("failed to resolve workspace `{}`", workspace.display()))?;
    let root = session_root(&workspace);
    let source = SessionId::new(source)?;
    let folder = root.join(source.as_str());
    let mut snapshot = crate::session_resume::load_conversation(&folder)
        .context("this session has no saved conversation to fork yet")?;
    if back >= snapshot.turns.len() && back > 0 {
        bail!(
            "the conversation has {} message(s); a fork must keep at least one",
            snapshot.turns.len()
        );
    }
    let steps = crate::session_steps::kept_steps(
        &folder,
        &snapshot,
        snapshot.turns.len().saturating_sub(back),
    );
    if back > 0 {
        let facts = facts_after(&folder, back);
        crate::rewind::truncate_snapshot(&mut snapshot, back, &facts);
    }
    let export = crumb_agent::export_session(&root, source.as_str())?;
    let id = fresh_id(&root)?;
    let mut journal = SessionJournal::open(&root, &id)?;
    for event in forked_events(export.events, &id, back, export.summary.mode) {
        journal.append(&event)?;
    }
    let target = root.join(id.as_str());
    crate::session_resume::save_conversation(&target, &snapshot)?;
    crate::session_steps::save(&target, &steps)?;
    if let Some(models) = export.models {
        crumb_agent::session::set_session_models(&root, id.as_str(), &models)?;
    }
    if let Some(title) = fork_title(export.summary.label.as_deref(), &snapshot) {
        crumb_agent::set_session_label(&root, id.as_str(), &title)?;
    }
    // Tests fork in temporary folders that the user's index must not list.
    if !cfg!(test) {
        crate::sessions_view::record_workspace(&workspace);
    }
    Ok(id.as_str().to_owned())
}

/// How many newest messages to leave out so none of `after` (the user
/// messages after the chosen one, oldest first) remains: zero when empty.
///
/// # Errors
///
/// Returns an error when the oldest of them is not in the saved conversation.
pub(crate) fn messages_back(workspace: &Path, source: &str, after: &[String]) -> Result<usize> {
    if after.is_empty() {
        return Ok(0);
    }
    let workspace = std::fs::canonicalize(workspace)
        .with_context(|| format!("failed to resolve workspace `{}`", workspace.display()))?;
    let source = SessionId::new(source)?;
    let saved =
        crate::session_resume::load_conversation(&session_root(&workspace).join(source.as_str()))
            .map(|snapshot| {
                snapshot
                    .turns
                    .into_iter()
                    .map(|turn| turn.user)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
    crate::rewind::turns_since(&saved, after)
        .context("Crumb no longer holds that message, so it cannot be forked")
}

/// Runs `/fork [N]`: forks the active session (leaving out the newest `N`
/// messages) and resumes the fork.
pub(crate) fn handle_fork_command(command: &str, context: &mut InputContext<'_>) -> Result<()> {
    let argument = command.strip_prefix("/fork").unwrap_or_default().trim();
    let back = if argument.is_empty() {
        0
    } else if let Ok(back) = argument.parse::<usize>() {
        back
    } else {
        writeln!(
            context.writer,
            "usage: /fork [N]  (N = how many of the newest messages to leave out)"
        )?;
        return Ok(());
    };
    let Some(source) = context
        .agent_runtime
        .as_ref()
        .and_then(|runtime| runtime.active_session_id().map(str::to_owned))
    else {
        writeln!(
            context.writer,
            "Nothing to fork yet: no agent session is active."
        )?;
        return Ok(());
    };
    let id = match fork_session(context.cwd, &source, back) {
        Ok(id) => id,
        Err(error) => {
            writeln!(context.writer, "◇ {error:#}")?;
            return Ok(());
        }
    };
    writeln!(
        context.writer,
        "◆ Forked session {source} into {id}; the original is unchanged."
    )?;
    crate::session_list::resume_command(&format!("/resume {id}"), context)
}

/// The action facts the newest `back` messages added, read without marking
/// the source's checkpoints.
fn facts_after(folder: &Path, back: usize) -> Vec<String> {
    let turns = crumb_tools::list_turns(folder).unwrap_or_default();
    turns[crumb_tools::first_affected_turn(&turns, back)..]
        .iter()
        .filter(|turn| turn.in_conversation)
        .flat_map(|turn| turn.added_facts.iter().cloned())
        .collect()
}

/// A session id not yet used under `root`.
fn fresh_id(root: &Path) -> Result<SessionId> {
    for _ in 0..50 {
        let id = crate::agent_runtime::new_session_id()?;
        if !root.join(id.as_str()).exists() {
            return Ok(id);
        }
        std::thread::sleep(Duration::from_millis(2));
    }
    bail!("could not pick a new session id")
}

/// The source journal for the fork: its start event renamed to `id`, cut
/// after the turn that ends the kept conversation, then a mode event so the
/// fork lists as just used.
fn forked_events(
    events: Vec<SessionEvent>,
    id: &SessionId,
    back: usize,
    mode: crumb_agent::AgentMode,
) -> Vec<SessionEvent> {
    let finished = events
        .iter()
        .filter(|event| matches!(event, SessionEvent::TurnFinished { .. }))
        .count();
    let turns_kept = finished.saturating_sub(back);
    let mut forked = Vec::new();
    let mut seen = 0;
    for event in events {
        if back > 0 && seen >= turns_kept && !matches!(event, SessionEvent::SessionStarted { .. }) {
            break;
        }
        match event {
            SessionEvent::SessionStarted {
                at_ms,
                workspace,
                mode,
                ..
            } => forked.push(SessionEvent::SessionStarted {
                at_ms,
                session_id: id.clone(),
                workspace,
                mode,
            }),
            other => {
                if matches!(other, SessionEvent::TurnFinished { .. }) {
                    seen += 1;
                }
                forked.push(other);
            }
        }
    }
    let at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| {
            u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
        });
    forked.push(SessionEvent::ModeChanged { at_ms, mode });
    forked
}

/// "<source title> (fork)", from the source's label or its first message.
fn fork_title(label: Option<&str>, snapshot: &ConversationSnapshot) -> Option<String> {
    let base = label.map(str::to_owned).or_else(|| {
        snapshot
            .turns
            .first()?
            .user
            .lines()
            .find(|line| !line.trim().is_empty())
            .map(str::to_owned)
    })?;
    let base = base
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .collect::<String>();
    let base = base.trim();
    if base.is_empty() {
        return None;
    }
    let clipped = if base.chars().count() > TITLE_CHARS {
        format!(
            "{}…",
            base.chars().take(TITLE_CHARS - 1).collect::<String>()
        )
    } else {
        base.to_owned()
    };
    Some(format!("{clipped} (fork)"))
}

#[cfg(test)]
pub(crate) mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};

    use crumb_agent::{AgentMode, SessionEvent, SessionId, SessionJournal, TurnStatus};
    use crumb_harness::{ConversationSnapshot, SavedTurn};

    use super::{fork_session, messages_back};
    use crate::agent_runtime::session_root;

    /// A workspace whose session `src` has three finished turns, a lock, a
    /// job, usage and a checkpoint folder.
    pub(crate) fn source() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().expect("temp dir");
        let workspace = fs::canonicalize(dir.path()).expect("canonical");
        let root = session_root(&workspace);
        let id = SessionId::new("src").expect("id");
        let mut journal = SessionJournal::open(&root, &id).expect("journal");
        journal
            .append(&SessionEvent::SessionStarted {
                at_ms: 1,
                session_id: id.clone(),
                workspace: workspace.clone(),
                mode: AgentMode::default(),
            })
            .expect("start");
        for at_ms in 2..5 {
            journal
                .append(&SessionEvent::TurnFinished {
                    at_ms,
                    status: TurnStatus::Complete,
                    steps: 1,
                    tool_calls: 0,
                })
                .expect("turn");
        }
        let folder = root.join("src");
        let snapshot = ConversationSnapshot {
            turns: ["one", "two", "three"]
                .into_iter()
                .map(|user| SavedTurn {
                    user: user.to_owned(),
                    assistant: format!("re: {user}"),
                })
                .collect(),
            action_facts: Vec::new(),
            artifact_references: Vec::new(),
            summary: None,
        };
        crate::session_resume::save_conversation(&folder, &snapshot).expect("saved");
        fs::write(folder.join("acp.lock"), "1").expect("lock");
        fs::write(folder.join("usage.jsonl"), "{}\n").expect("usage");
        fs::create_dir_all(folder.join("jobs")).expect("jobs");
        fs::create_dir_all(folder.join("rewind")).expect("rewind");
        (dir, workspace)
    }

    pub(crate) fn users(folder: &Path) -> Vec<String> {
        crate::session_resume::load_conversation(folder)
            .expect("conversation")
            .turns
            .into_iter()
            .map(|turn| turn.user)
            .collect()
    }

    #[test]
    fn a_fork_keeps_the_chosen_turn_and_leaves_the_source_alone() {
        let (_dir, workspace) = source();
        let root = session_root(&workspace);
        let back = messages_back(&workspace, "src", &["three".to_owned()]).expect("found");
        assert_eq!(back, 1);
        let id = fork_session(&workspace, "src", back).expect("forked");
        assert_ne!(id, "src");
        let fork = root.join(&id);
        assert_eq!(users(&fork), ["one", "two"]);
        assert_eq!(users(&root.join("src")), ["one", "two", "three"]);
        for left in ["acp.lock", "usage.jsonl", "jobs", "rewind"] {
            assert!(!fork.join(left).exists(), "{left} was copied");
            assert!(root.join("src").join(left).exists(), "{left} was moved");
        }
        let summary = crumb_agent::session_summary(&root, &id).expect("summary");
        assert_eq!(summary.id.as_str(), id);
        assert_eq!(summary.turns, 2);
        assert_eq!(summary.label.as_deref(), Some("one (fork)"));
        assert_eq!(
            crumb_agent::session_summary(&root, "src")
                .expect("source")
                .turns,
            3
        );
    }

    #[test]
    fn a_fork_copies_the_steps_of_the_turns_it_keeps() {
        use crate::session_steps::{Step, load, save, turn_key};
        let (_dir, workspace) = source();
        let root = session_root(&workspace);
        let steps = ["one", "two", "three"]
            .into_iter()
            .enumerate()
            .map(|(turn, user)| Step {
                turn,
                key: turn_key(user),
                tool: format!("tool_{user}"),
                detail: None,
                description: None,
                kind: "other".to_owned(),
                success: true,
                started_ms: 0,
                ended_ms: 0,
                files: Vec::new(),
                output: None,
                outcome: None,
            })
            .collect::<Vec<_>>();
        save(&root.join("src"), &steps).expect("steps");
        let id = fork_session(&workspace, "src", 1).expect("forked");
        let tools = |folder: &Path| {
            load(folder)
                .into_iter()
                .map(|step| step.tool)
                .collect::<Vec<_>>()
        };
        assert_eq!(tools(&root.join(&id)), ["tool_one", "tool_two"]);
        assert_eq!(
            tools(&root.join("src")),
            ["tool_one", "tool_two", "tool_three"]
        );
    }

    #[test]
    fn an_empty_list_forks_the_whole_conversation_and_nothing_left_is_refused() {
        let (_dir, workspace) = source();
        assert_eq!(messages_back(&workspace, "src", &[]).expect("zero"), 0);
        let id = fork_session(&workspace, "src", 0).expect("forked");
        assert_eq!(
            users(&session_root(&workspace).join(id)),
            ["one", "two", "three"]
        );
        assert!(fork_session(&workspace, "src", 3).is_err());
        assert!(messages_back(&workspace, "src", &["gone".to_owned()]).is_err());
        assert!(fork_session(&workspace, "../src", 0).is_err());
    }
}
