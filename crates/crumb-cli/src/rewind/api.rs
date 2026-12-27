//! Checkpoints and rewind outside the terminal: the API behind the ACP
//! `_crumb/checkpoints`, `_crumb/rewind/preview` and `_crumb/rewind`
//! methods, the `checkpoint` event of `crumb exec --stream-json`, and
//! `crumb session checkpoints|rewind`.
//!
//! The logic is `crumb_tools`' per-turn checkpoints, the same ones `/rewind`
//! uses. A checkpoint is one agent turn that changed files with Crumb's own
//! write tools; its id is the turn's folder name, `t-<seq>`. Rewinding to a
//! checkpoint puts those files back as they were before that turn, undoing
//! it and every later turn. Only files Crumb's write tools changed are
//! touched, and a file changed since then (by the user or anything else)
//! makes the whole rewind refuse unless the caller forces it after showing
//! the preview; a forced rewind first copies that file into the session
//! folder. Rewind is a user action: no agent tool calls it, and a session
//! whose turn is still running cannot be rewound.
//!
//! The conversation is not changed; only code is rewound.

use std::ffi::OsString;
use std::fmt;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use crumb_agent::SessionId;
use crumb_tools::{BeforeState, FilePreview, PreviewAction, RestoreReport, TurnManifest};
use crumb_ui::DiffRow;
use serde_json::{Value, json};

pub(crate) const USAGE: &str = "usage: crumb session checkpoints <session-id> \
                                | rewind <session-id> <checkpoint-id> [--force] [--dry-run]";

/// A rewind refused because files changed after Crumb edited them.
#[derive(Debug)]
pub(crate) struct Conflict {
    pub paths: Vec<String>,
}

impl fmt::Display for Conflict {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "rewind refused: {} changed since Crumb edited it; review the preview and force the rewind to replace it",
            self.paths.join(", ")
        )
    }
}

impl std::error::Error for Conflict {}

/// A session's folder, after checking the id and that the session exists.
fn session_folder(workspace: &Path, session: &str) -> Result<(PathBuf, PathBuf)> {
    let id = SessionId::new(session)?;
    let workspace = std::fs::canonicalize(workspace)
        .with_context(|| format!("workspace `{}` is not available", workspace.display()))?;
    let folder = crate::agent_runtime::session_root(&workspace).join(id.as_str());
    if !folder.is_dir() {
        bail!("unknown session `{session}`");
    }
    Ok((workspace, folder))
}

fn checkpoint_seq(checkpoint: &str) -> Result<u64> {
    crumb_tools::parse_checkpoint_id(checkpoint)
        .with_context(|| format!("`{checkpoint}` is not a checkpoint id such as t-00000003"))
}

/// Refuses while a turn of the session is still recording, so a running
/// turn cannot rewind its own session.
fn ensure_idle(turns: &[TurnManifest]) -> Result<()> {
    if turns.last().is_some_and(|turn| !turn.finished) {
        bail!("a turn is running in this session; rewind after it finishes");
    }
    Ok(())
}

/// The session's checkpoints, oldest first: the turns that changed files.
pub(crate) fn list(workspace: &Path, session: &str) -> Result<Value> {
    let (_, folder) = session_folder(workspace, session)?;
    let turns = crumb_tools::list_turns(&folder)?;
    let checkpoints = turns
        .iter()
        .filter(|turn| turn.finished && !turn.files.is_empty())
        .map(checkpoint_json)
        .collect::<Vec<_>>();
    Ok(json!({"sessionId": session, "checkpoints": checkpoints}))
}

fn checkpoint_json(turn: &TurnManifest) -> Value {
    let files = turn
        .files
        .iter()
        .map(|file| {
            json!({
                "path": file.path.display().to_string(),
                "additions": file.additions,
                "deletions": file.deletions,
                "restorable": !matches!(file.before, BeforeState::NotRestorable { .. }),
                "restored": file.restored,
            })
        })
        .collect::<Vec<_>>();
    let total = |count: fn(&crumb_tools::FileCheckpoint) -> Option<usize>| {
        turn.files.iter().filter_map(count).sum::<usize>()
    };
    json!({
        "id": crumb_tools::checkpoint_id(turn.seq),
        "turn": turn.seq,
        "startedAtMs": turn.started_ms,
        "files": files,
        "additions": total(|file| file.additions),
        "deletions": total(|file| file.deletions),
        "rewound": turn.files.iter().all(|file| file.restored || file.after_digest.is_none()),
    })
}

/// What rewinding to `checkpoint` would do, with a diff per file.
pub(crate) fn preview(workspace: &Path, session: &str, checkpoint: &str) -> Result<Value> {
    let seq = checkpoint_seq(checkpoint)?;
    let (workspace, folder) = session_folder(workspace, session)?;
    ensure_idle(&crumb_tools::list_turns(&folder)?)?;
    let preview = crumb_tools::preview_rewind(&workspace, &folder, seq)?;
    Ok(json!({
        "sessionId": session,
        "checkpointId": crumb_tools::checkpoint_id(seq),
        "conflicts": preview.has_conflicts(),
        "files": preview.files.iter().map(file_preview_json).collect::<Vec<_>>(),
    }))
}

fn file_preview_json(file: &FilePreview) -> Value {
    let path = file.path.display().to_string();
    let diff = (!file.hidden).then(|| {
        unified_text(
            &path,
            file.current.as_deref(),
            file.restored.as_deref().unwrap_or_default(),
        )
    });
    json!({
        "path": path,
        "action": match file.action {
            PreviewAction::Restore => "restore",
            PreviewAction::Remove => "remove",
            PreviewAction::Conflict => "conflict",
            PreviewAction::Skip => "skip",
        },
        "reason": file.reason,
        "existsNow": file.exists_now,
        "existsAfter": file.exists_after,
        "hidden": file.hidden,
        "current": file.current,
        "restored": file.restored,
        "diff": diff,
    })
}

/// A unified diff from the file now to the file after the rewind.
fn unified_text(path: &str, current: Option<&str>, restored: &str) -> String {
    let mut text = format!("--- a/{path}\n+++ b/{path}\n");
    for row in crumb_ui::unified_diff(current, restored) {
        let (prefix, line) = match &row {
            DiffRow::Hunk(line) => ("", line),
            DiffRow::Context(line) => (" ", line),
            DiffRow::Added(line) => ("+", line),
            DiffRow::Removed(line) => ("-", line),
        };
        text.push_str(prefix);
        text.push_str(line);
        text.push('\n');
    }
    text
}

/// Rewinds to `checkpoint`. Refused with [`Conflict`] when a file changed
/// since Crumb edited it, unless `force` is set.
pub(crate) fn rewind(
    workspace: &Path,
    session: &str,
    checkpoint: &str,
    force: bool,
) -> Result<Value> {
    let seq = checkpoint_seq(checkpoint)?;
    let (workspace, folder) = session_folder(workspace, session)?;
    ensure_idle(&crumb_tools::list_turns(&folder)?)?;
    let preview = crumb_tools::preview_rewind(&workspace, &folder, seq)?;
    if !force && preview.has_conflicts() {
        let paths = preview
            .conflicts()
            .iter()
            .map(|path| path.display().to_string())
            .collect();
        return Err(Conflict { paths }.into());
    }
    let report = crumb_tools::rewind_to(&workspace, &folder, seq, force)?;
    Ok(report_json(session, seq, &report))
}

/// Undoes the newest rewind; files changed since then are left alone.
pub(crate) fn redo(workspace: &Path, session: &str) -> Result<Value> {
    let (workspace, folder) = session_folder(workspace, session)?;
    ensure_idle(&crumb_tools::list_turns(&folder)?)?;
    let report = crumb_tools::redo_rewind(&workspace, &folder)?;
    let mut result = report_json(session, 0, &report);
    if let Some(object) = result.as_object_mut() {
        object.remove("checkpointId");
    }
    Ok(result)
}

fn report_json(session: &str, seq: u64, report: &RestoreReport) -> Value {
    json!({
        "sessionId": session,
        "checkpointId": crumb_tools::checkpoint_id(seq),
        "restored": sorted_paths(&report.restored),
        "removed": sorted_paths(&report.moved_aside),
        "overwritten": sorted_paths(&report.overwritten),
        "skipped": report.skipped.iter().map(|(path, reason)| json!({
            "path": path.display().to_string(),
            "reason": reason,
        })).collect::<Vec<_>>(),
    })
}

fn sorted_paths(paths: &[PathBuf]) -> Vec<String> {
    let mut paths = paths
        .iter()
        .map(|path| path.display().to_string())
        .collect::<Vec<_>>();
    paths.sort();
    paths.dedup();
    paths
}

/// The newest turn number a session has recorded, 0 when none.
pub(crate) fn latest_turn(workspace: &Path, session: Option<&str>) -> u64 {
    session
        .and_then(|session| session_folder(workspace, session).ok())
        .and_then(|(_, folder)| crumb_tools::list_turns(&folder).ok())
        .and_then(|turns| turns.last().map(|turn| turn.seq))
        .unwrap_or(0)
}

/// The `--stream-json` `checkpoint` event for a turn newer than `after`
/// that changed files, if the session recorded one.
pub(crate) fn checkpoint_event(workspace: &Path, session: &str, after: u64) -> Option<Value> {
    let (_, folder) = session_folder(workspace, session).ok()?;
    let turns = crumb_tools::list_turns(&folder).ok()?;
    let turn = turns.last().filter(|turn| turn.seq > after)?;
    if turn.files.is_empty() {
        return None;
    }
    Some(json!({
        "type": "checkpoint",
        "id": crumb_tools::checkpoint_id(turn.seq),
        "turn": turn.seq,
        "files": turn.files.iter().map(|file| file.path.display().to_string()).collect::<Vec<_>>(),
    }))
}

/// `crumb session checkpoints|rewind`.
#[derive(Debug, Eq, PartialEq)]
pub(crate) enum SessionRewindCommand {
    Checkpoints {
        session: String,
    },
    Rewind {
        session: String,
        checkpoint: String,
        force: bool,
        dry_run: bool,
    },
}

/// Parses `crumb session checkpoints|rewind`; `None` for any other command,
/// including other `crumb session` actions.
pub(crate) fn parse(arguments: &[OsString]) -> Result<Option<SessionRewindCommand>> {
    let Some((group, rest)) = arguments.split_first() else {
        return Ok(None);
    };
    if group != "session"
        || !rest
            .first()
            .is_some_and(|action| action == "checkpoints" || action == "rewind")
    {
        return Ok(None);
    }
    let words = rest
        .iter()
        .map(|word| {
            word.to_str()
                .context("session arguments must be valid UTF-8")
        })
        .collect::<Result<Vec<_>>>()?;
    let command = match words.as_slice() {
        ["checkpoints", session] => SessionRewindCommand::Checkpoints {
            session: (*session).to_owned(),
        },
        ["rewind", session, checkpoint, options @ ..] => {
            let mut force = false;
            let mut dry_run = false;
            for option in options {
                match *option {
                    "--force" if !force => force = true,
                    "--dry-run" if !dry_run => dry_run = true,
                    _ => bail!("{USAGE}"),
                }
            }
            SessionRewindCommand::Rewind {
                session: (*session).to_owned(),
                checkpoint: (*checkpoint).to_owned(),
                force,
                dry_run,
            }
        }
        _ => bail!("{USAGE}"),
    };
    Ok(Some(command))
}

/// Runs the command, writing one JSON object. `--dry-run` writes the
/// preview and changes nothing.
pub(crate) fn run(
    command: &SessionRewindCommand,
    cwd: &Path,
    writer: &mut dyn Write,
) -> Result<()> {
    let output = match command {
        SessionRewindCommand::Checkpoints { session } => list(cwd, session)?,
        SessionRewindCommand::Rewind {
            session,
            checkpoint,
            dry_run: true,
            ..
        } => preview(cwd, session, checkpoint)?,
        SessionRewindCommand::Rewind {
            session,
            checkpoint,
            force,
            dry_run: false,
        } => rewind(cwd, session, checkpoint, *force)?,
    };
    serde_json::to_writer(&mut *writer, &output)?;
    writeln!(writer)?;
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};

    use crumb_tools::{BeforeState, FileCheckpoint, TurnCheckpoints, TurnManifest};

    use super::{SessionRewindCommand, checkpoint_event, latest_turn, list, parse, preview, run};

    /// A workspace with session `s1` whose two turns edited `a.txt`, the
    /// second also creating `new.txt`.
    pub(crate) struct Fixture {
        _dir: tempfile::TempDir,
        pub workspace: PathBuf,
    }

    /// Records one finished turn's writes on disk the way Crumb's write
    /// tools do: the previous content in a blob, the new content's digest.
    /// Each write is `(path, content, additions, deletions)`.
    pub(crate) fn record_turn(
        workspace: &Path,
        session: &str,
        writes: &[(&str, &str, usize, usize)],
    ) {
        use sha2::{Digest, Sha256};
        let rewind = crate::agent_runtime::session_root(workspace)
            .join(session)
            .join("rewind");
        fs::create_dir_all(&rewind).expect("rewind folder");
        let count = fs::read_dir(&rewind).expect("listed").count();
        let seq = u64::try_from(count).expect("count") + 1;
        let directory = rewind.join(crumb_tools::checkpoint_id(seq));
        fs::create_dir(&directory).expect("turn folder");
        let mut files = Vec::new();
        for (index, (path, content, additions, deletions)) in writes.iter().enumerate() {
            let target = workspace.join(path);
            let before = match fs::read(&target) {
                Ok(previous) => {
                    let blob = format!("f{index:05}.bin");
                    fs::write(directory.join(&blob), previous).expect("blob");
                    BeforeState::Existed { blob }
                }
                Err(_) => BeforeState::Absent,
            };
            fs::write(&target, content).expect("written");
            files.push(FileCheckpoint {
                path: PathBuf::from(path),
                before,
                after_digest: Some(format!("{:x}", Sha256::digest(content.as_bytes()))),
                restored: false,
                additions: Some(*additions),
                deletions: Some(*deletions),
            });
        }
        let manifest = TurnManifest {
            seq,
            started_ms: 1_000 * seq,
            finished: true,
            in_conversation: true,
            added_facts: Vec::new(),
            files,
        };
        fs::write(
            directory.join("manifest.json"),
            serde_json::to_vec(&manifest).expect("encoded"),
        )
        .expect("manifest");
    }

    pub(crate) fn fixture() -> Fixture {
        let dir = tempfile::tempdir().expect("temp dir");
        let workspace = fs::canonicalize(dir.path()).expect("canonical");
        fs::write(workspace.join("a.txt"), "original\n").expect("fixture");
        record_turn(&workspace, "s1", &[("a.txt", "one\n", 1, 1)]);
        record_turn(
            &workspace,
            "s1",
            &[("a.txt", "two\n", 1, 1), ("new.txt", "created\n", 1, 0)],
        );
        Fixture {
            _dir: dir,
            workspace,
        }
    }

    #[test]
    fn checkpoints_are_listed_with_files_and_counts() {
        let fixture = fixture();
        let listed = list(&fixture.workspace, "s1").expect("listed");
        let checkpoints = listed["checkpoints"].as_array().expect("array");
        assert_eq!(checkpoints.len(), 2);
        assert_eq!(checkpoints[0]["id"], "t-00000001");
        assert_eq!(checkpoints[0]["turn"], 1);
        assert_eq!(checkpoints[1]["files"][0]["path"], "a.txt");
        assert_eq!(checkpoints[1]["files"][1]["path"], "new.txt");
        assert_eq!(checkpoints[1]["additions"], 2);
        assert_eq!(checkpoints[1]["deletions"], 1);
        assert_eq!(checkpoints[1]["rewound"], false);
        assert!(list(&fixture.workspace, "missing").is_err());
        assert!(list(&fixture.workspace, "../s1").is_err());
    }

    #[test]
    fn preview_has_a_diff_and_changes_nothing() {
        let fixture = fixture();
        let shown = preview(&fixture.workspace, "s1", "t-00000001").expect("preview");
        assert_eq!(shown["conflicts"], false);
        assert_eq!(shown["files"][0]["action"], "restore");
        let diff = shown["files"][0]["diff"].as_str().expect("diff");
        assert!(
            diff.contains("-two") && diff.contains("+original"),
            "{diff}"
        );
        assert_eq!(shown["files"][1]["action"], "remove");
        assert_eq!(
            fs::read_to_string(fixture.workspace.join("a.txt")).expect("a"),
            "two\n"
        );
        assert!(preview(&fixture.workspace, "s1", "t-../x").is_err());
    }

    #[test]
    fn a_user_edit_is_refused_without_force() {
        let fixture = fixture();
        fs::write(fixture.workspace.join("a.txt"), "mine\n").expect("user edit");
        let shown = preview(&fixture.workspace, "s1", "1").expect("preview");
        assert_eq!(shown["conflicts"], true);
        assert_eq!(shown["files"][0]["action"], "conflict");
        let error = super::rewind(&fixture.workspace, "s1", "1", false).expect_err("refused");
        assert!(
            error.downcast_ref::<super::Conflict>().is_some(),
            "{error:#}"
        );
        assert_eq!(
            fs::read_to_string(fixture.workspace.join("a.txt")).expect("a"),
            "mine\n"
        );
        let done = super::rewind(&fixture.workspace, "s1", "1", true).expect("forced");
        assert_eq!(done["overwritten"][0], "a.txt");
        assert_eq!(done["removed"][0], "new.txt");
        assert_eq!(
            fs::read_to_string(fixture.workspace.join("a.txt")).expect("a"),
            "original\n"
        );
    }

    #[test]
    fn a_running_turn_cannot_be_rewound() {
        let fixture = fixture();
        let folder = crate::agent_runtime::session_root(&fixture.workspace).join("s1");
        let running = TurnCheckpoints::default();
        running.begin(&fixture.workspace, &folder).expect("begin");
        let error = super::rewind(&fixture.workspace, "s1", "1", true).expect_err("busy");
        assert!(format!("{error:#}").contains("running"), "{error:#}");
    }

    #[test]
    fn the_stream_event_names_the_new_checkpoint() {
        let fixture = fixture();
        assert_eq!(latest_turn(&fixture.workspace, Some("s1")), 2);
        assert_eq!(latest_turn(&fixture.workspace, None), 0);
        let event = checkpoint_event(&fixture.workspace, "s1", 1).expect("event");
        assert_eq!(
            event,
            serde_json::json!({
                "type": "checkpoint",
                "id": "t-00000002",
                "turn": 2,
                "files": ["a.txt", "new.txt"],
            })
        );
        assert_eq!(checkpoint_event(&fixture.workspace, "s1", 2), None);
        record_turn(&fixture.workspace, "s1", &[]);
        assert_eq!(checkpoint_event(&fixture.workspace, "s1", 2), None);
    }

    fn arguments(words: &[&str]) -> Vec<std::ffi::OsString> {
        words.iter().map(Into::into).collect()
    }

    #[test]
    fn the_session_command_parses_and_leaves_other_actions_alone() {
        assert_eq!(
            parse(&arguments(&[
                "session",
                "rewind",
                "s1",
                "t-1",
                "--dry-run",
                "--force"
            ]))
            .expect("parsed"),
            Some(SessionRewindCommand::Rewind {
                session: "s1".to_owned(),
                checkpoint: "t-1".to_owned(),
                force: true,
                dry_run: true,
            })
        );
        assert_eq!(
            parse(&arguments(&["session", "checkpoints", "s1"])).expect("parsed"),
            Some(SessionRewindCommand::Checkpoints {
                session: "s1".to_owned()
            })
        );
        // `crumb session export|import` belong to another command.
        assert_eq!(
            parse(&arguments(&["session", "export", "s1"])).expect("not ours"),
            None
        );
        assert_eq!(
            parse(&arguments(&["jobs", "list"])).expect("not ours"),
            None
        );
        assert!(parse(&arguments(&["session", "rewind", "s1"])).is_err());
        assert!(parse(&arguments(&["session", "rewind", "s1", "1", "--yes"])).is_err());
    }

    #[test]
    fn the_cli_dry_run_prints_the_preview_and_changes_nothing() {
        let fixture = fixture();
        let mut output = Vec::new();
        run(
            &SessionRewindCommand::Rewind {
                session: "s1".to_owned(),
                checkpoint: "t-00000001".to_owned(),
                force: false,
                dry_run: true,
            },
            &fixture.workspace,
            &mut output,
        )
        .expect("dry run");
        let printed: serde_json::Value = serde_json::from_slice(&output).expect("json");
        assert_eq!(printed["checkpointId"], "t-00000001");
        assert_eq!(printed["files"][0]["path"], "a.txt");
        assert_eq!(
            fs::read_to_string(fixture.workspace.join("a.txt")).expect("a"),
            "two\n"
        );
        assert!(fixture.workspace.join("new.txt").exists());

        let mut output = Vec::new();
        run(
            &SessionRewindCommand::Rewind {
                session: "s1".to_owned(),
                checkpoint: "t-00000002".to_owned(),
                force: false,
                dry_run: false,
            },
            &fixture.workspace,
            &mut output,
        )
        .expect("rewound");
        assert_eq!(
            fs::read_to_string(fixture.workspace.join("a.txt")).expect("a"),
            "one\n"
        );
    }
}
