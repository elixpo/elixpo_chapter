//! A session's step log, `steps.jsonl` in its folder: one line for each tool
//! call of a saved turn, so a resumed session shows its steps again in the
//! editor (`session/load`) and in the terminal.
//!
//! The log is for display only and is never sent to the model. It keeps the
//! single-line detail the live view showed, the model's description, the
//! outcome, timing, changed files with their line counts and a short preview
//! of the output. Detail, description and output pass through the same
//! secret redaction as `conversation.json`, and the file is owner-only.
//!
//! A step names its turn by the turn's index when it ran and by a fingerprint
//! of the turn's saved user message, so steps still find their turn after
//! compaction drops earlier turns from the conversation.

use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Result;
use crumb_harness::ConversationSnapshot;
use crumb_harness_dsh::HarnessActivity;
use serde::{Deserialize, Serialize};

use crate::session_resume::redact;

const STEPS: &str = "steps.jsonl";
/// Most steps kept; older ones are dropped first.
pub(crate) const MAX_STEPS: usize = 2_000;
/// A larger log is not read.
const MAX_LOG_BYTES: u64 = 16 * 1024 * 1024;
/// Lines kept from each end of a step's output.
const PREVIEW_LINES: usize = 6;
/// Largest output preview.
const PREVIEW_BYTES: usize = 4 * 1024;
/// Tools whose output may carry a peer's message or a private file.
const PRIVATE_OUTPUT_TOOLS: [&str; 2] = ["send_peer_message", "share_peer_file"];

/// One finished tool call of a saved turn.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct Step {
    /// The turn's index in `conversation.json` when the step ran.
    pub turn: usize,
    /// Fingerprint of the turn's saved user message, see [`turn_key`].
    pub key: String,
    pub tool: String,
    /// The single-line detail the live view showed, such as a command.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// What the call was for, in the model's words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// The ACP tool kind, such as `read` or `execute`.
    pub kind: String,
    pub success: bool,
    pub started_ms: u64,
    pub ended_ms: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<FileChange>,
    /// The first and last lines of the output, redacted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    /// How the call ended in a few words, such as `exit 1`. Never output.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
}

/// A file a step changed, with its added and removed line counts.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct FileChange {
    pub path: String,
    pub additions: u64,
    pub deletions: u64,
}

/// Collects a turn's steps as its activity arrives; [`Self::finish`] saves
/// them once the turn is in the saved conversation.
#[derive(Debug, Default)]
pub(crate) struct StepRecorder {
    enabled: bool,
    save_output: bool,
    steps: Vec<Step>,
    ids: HashMap<String, usize>,
    /// The step that reported output last: a file change follows it.
    last_output: Option<usize>,
}

impl StepRecorder {
    /// A recorder that keeps nothing unless `save_steps` is on, and no output
    /// unless `save_output` is on too.
    pub(crate) fn new(save_steps: bool, save_output: bool) -> Self {
        Self {
            enabled: save_steps,
            save_output,
            ..Self::default()
        }
    }

    /// Notes one activity of the running turn.
    pub(crate) fn observe(&mut self, activity: &HarnessActivity) {
        if !self.enabled {
            return;
        }
        match activity {
            HarnessActivity::ToolStarted {
                name,
                detail,
                id,
                description,
            } => self.start(
                name,
                detail.as_deref(),
                id.as_deref(),
                description.as_deref(),
            ),
            HarnessActivity::ToolFinished {
                name,
                success,
                id,
                detail,
                ..
            } => {
                if let Some(index) = self.find(id.as_deref(), name) {
                    let step = &mut self.steps[index];
                    step.success = *success;
                    step.ended_ms = now_ms();
                    step.outcome = detail
                        .as_deref()
                        .map(crate::step_view::outcome)
                        .filter(|outcome| !outcome.is_empty());
                }
            }
            HarnessActivity::ToolOutput {
                name, content, id, ..
            } => {
                let Some(index) = self.find(id.as_deref(), name) else {
                    return;
                };
                self.last_output = Some(index);
                if self.save_output && !PRIVATE_OUTPUT_TOOLS.contains(&name.as_str()) {
                    self.steps[index].output = content.as_deref().and_then(preview);
                }
            }
            HarnessActivity::FileChanged {
                path,
                additions,
                deletions,
            } => {
                if let Some(index) = self.last_output {
                    self.steps[index].files.push(FileChange {
                        path: path.clone(),
                        additions: *additions,
                        deletions: *deletions,
                    });
                }
            }
            _ => {}
        }
    }

    fn start(
        &mut self,
        name: &str,
        detail: Option<&str>,
        id: Option<&str>,
        description: Option<&str>,
    ) {
        if id.is_some_and(|id| self.ids.contains_key(id)) {
            return;
        }
        let now = now_ms();
        self.steps.push(Step {
            turn: 0,
            key: String::new(),
            tool: name.to_owned(),
            detail: detail.map(redact).filter(|detail| !detail.is_empty()),
            description: description
                .map(redact)
                .filter(|description| !description.is_empty()),
            kind: crate::acp::tool_kind(name).to_owned(),
            success: false,
            started_ms: now,
            ended_ms: now,
            files: Vec::new(),
            output: None,
            outcome: None,
        });
        if let Some(id) = id {
            self.ids.insert(id.to_owned(), self.steps.len() - 1);
        }
    }

    /// The step of call `id`, or else the newest step of tool `name`.
    fn find(&self, id: Option<&str>, name: &str) -> Option<usize> {
        match id {
            Some(id) => self.ids.get(id).copied(),
            None => self.steps.iter().rposition(|step| step.tool == name),
        }
    }

    /// Adds the collected steps to the log of the session in `folder`, as
    /// steps of the newest turn of `conversation` (the conversation as it
    /// is saved after the turn). Nothing is written when there is no step.
    ///
    /// # Errors
    ///
    /// Returns an error when the log cannot be written.
    pub(crate) fn finish(self, folder: &Path, conversation: &ConversationSnapshot) -> Result<()> {
        let Some(turn) = conversation.turns.len().checked_sub(1) else {
            return Ok(());
        };
        if self.steps.is_empty() {
            return Ok(());
        }
        let key = turn_key(&redact(&conversation.turns[turn].user));
        let mut steps = load(folder);
        steps.extend(self.steps.into_iter().map(|mut step| {
            step.turn = turn;
            step.key.clone_from(&key);
            step
        }));
        save(folder, &steps)
    }
}

/// The fingerprint of a turn's user message as `conversation.json` saves it
/// (redacted): a 64-bit hash in hex. It only tells turns apart.
pub(crate) fn turn_key(saved_user: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in saved_user.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// The step log of the session in `folder`, oldest first; empty when there
/// is none or it cannot be read. Unreadable lines are skipped.
pub(crate) fn load(folder: &Path) -> Vec<Step> {
    let path = folder.join(STEPS);
    let Ok(metadata) = fs::metadata(&path) else {
        return Vec::new();
    };
    if metadata.len() > MAX_LOG_BYTES {
        return Vec::new();
    }
    let Ok(text) = fs::read_to_string(path) else {
        return Vec::new();
    };
    text.lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}

/// Writes `steps` as the log of the session in `folder`, keeping the newest
/// [`MAX_STEPS`]. No steps removes the log.
///
/// # Errors
///
/// Returns an error when the log cannot be written or removed.
pub(crate) fn save(folder: &Path, steps: &[Step]) -> Result<()> {
    let path = folder.join(STEPS);
    if steps.is_empty() {
        return match fs::remove_file(path) {
            Err(error) if error.kind() != ErrorKind::NotFound => Err(error.into()),
            _ => Ok(()),
        };
    }
    let skip = steps.len().saturating_sub(MAX_STEPS);
    let mut text = String::new();
    for step in &steps[skip..] {
        text.push_str(&serde_json::to_string(step)?);
        text.push('\n');
    }
    crate::session_resume::write_private(&path, text.as_bytes())
}

/// Each turn's steps, in the order of `conversation.turns`. Steps of turns
/// the conversation no longer holds are left out.
pub(crate) fn steps_by_turn(
    steps: Vec<Step>,
    conversation: &ConversationSnapshot,
) -> Vec<Vec<Step>> {
    let mut by_turn = vec![Vec::new(); conversation.turns.len()];
    let turns = align(&steps, conversation);
    for (step, turn) in steps.into_iter().zip(turns) {
        if let Some(turn) = turn {
            by_turn[turn].push(step);
        }
    }
    by_turn
}

/// The steps of the session in `folder` that belong before turn `keep` of
/// `conversation` (the conversation before it is cut to `keep` turns).
/// Steps of turns compacted away earlier stay.
pub(crate) fn kept_steps(
    folder: &Path,
    conversation: &ConversationSnapshot,
    keep: usize,
) -> Vec<Step> {
    let mut steps = load(folder);
    let turns = align(&steps, conversation);
    // Turns line up oldest first, so everything from the first removed
    // turn's step on belongs to removed turns.
    let cut = turns
        .iter()
        .position(|turn| turn.is_some_and(|turn| turn >= keep))
        .unwrap_or(steps.len());
    steps.truncate(cut);
    steps
}

/// Cuts the step log of the session in `folder` the way `/rewind` cuts its
/// conversation to the first `keep` turns. `conversation` is the saved
/// conversation before the cut.
///
/// # Errors
///
/// Returns an error when the log cannot be written.
pub(crate) fn keep_turns(
    folder: &Path,
    conversation: &ConversationSnapshot,
    keep: usize,
) -> Result<()> {
    if !folder.join(STEPS).exists() {
        return Ok(());
    }
    save(folder, &kept_steps(folder, conversation, keep))
}

/// The conversation turn of each step, matched by fingerprint from the
/// newest step and turn back, so each run of steps of one turn takes the
/// newest matching turn not taken by a later run.
fn align(steps: &[Step], conversation: &ConversationSnapshot) -> Vec<Option<usize>> {
    let keys = conversation
        .turns
        .iter()
        .map(|turn| turn_key(&turn.user))
        .collect::<Vec<_>>();
    let mut turns = vec![None; steps.len()];
    let mut free = keys.len();
    let mut end = steps.len();
    while end > 0 {
        let last = &steps[end - 1];
        let mut start = end - 1;
        while start > 0 && steps[start - 1].turn == last.turn && steps[start - 1].key == last.key {
            start -= 1;
        }
        if let Some(turn) = keys[..free].iter().rposition(|key| *key == last.key) {
            turns[start..end].fill(Some(turn));
            free = turn;
        }
        end = start;
    }
    turns
}

/// The first and last lines of `content` after redaction, at most
/// [`PREVIEW_BYTES`]; `None` when there is nothing to show.
fn preview(content: &str) -> Option<String> {
    // Redact the whole output first: a key block spans several lines.
    let redacted = redact(content);
    let lines = redacted.lines().collect::<Vec<_>>();
    if lines.iter().all(|line| line.trim().is_empty()) {
        return None;
    }
    let mut text = if lines.len() > PREVIEW_LINES * 2 {
        let hidden = lines.len() - PREVIEW_LINES * 2;
        format!(
            "{}\n… {hidden} more lines …\n{}",
            lines[..PREVIEW_LINES].join("\n"),
            lines[lines.len() - PREVIEW_LINES..].join("\n")
        )
    } else {
        lines.join("\n")
    };
    if text.len() > PREVIEW_BYTES {
        let mut end = PREVIEW_BYTES - '…'.len_utf8();
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
        text.push('…');
    }
    Some(text)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| {
            u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
        })
}

#[cfg(test)]
mod tests {
    use crumb_harness::{ConversationSnapshot, SavedTurn};
    use crumb_harness_dsh::HarnessActivity;

    use super::{
        MAX_STEPS, PREVIEW_BYTES, Step, StepRecorder, keep_turns, kept_steps, load, save,
        steps_by_turn, turn_key,
    };

    const TOKEN: &str = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

    fn conversation(users: &[&str]) -> ConversationSnapshot {
        ConversationSnapshot {
            turns: users
                .iter()
                .map(|user| SavedTurn {
                    user: (*user).to_owned(),
                    assistant: format!("answer to {user}"),
                })
                .collect(),
            ..ConversationSnapshot::default()
        }
    }

    fn started(id: &str, name: &str, detail: &str) -> HarnessActivity {
        HarnessActivity::ToolStarted {
            name: name.to_owned(),
            detail: Some(detail.to_owned()),
            id: Some(id.to_owned()),
            description: Some("Run the tests".to_owned()),
        }
    }

    fn finished(id: &str, name: &str, success: bool) -> HarnessActivity {
        HarnessActivity::ToolFinished {
            name: name.to_owned(),
            success,
            id: Some(id.to_owned()),
            detail: None,
            sources: Vec::new(),
        }
    }

    fn output(id: &str, name: &str, content: &str) -> HarnessActivity {
        HarnessActivity::ToolOutput {
            name: name.to_owned(),
            bytes: None,
            content: Some(content.to_owned()),
            id: Some(id.to_owned()),
        }
    }

    /// Records one turn with one step of `tool` and saves it.
    fn record_turn(folder: &std::path::Path, saved: &ConversationSnapshot, tool: &str) {
        let mut recorder = StepRecorder::new(true, true);
        recorder.observe(&started("call_1", tool, "detail"));
        recorder.observe(&finished("call_1", tool, true));
        recorder.finish(folder, saved).expect("saved steps");
    }

    #[test]
    fn steps_round_trip_with_outcome_files_and_output() {
        let folder = tempfile::tempdir().expect("folder");
        let saved = conversation(&["fix the build"]);
        let mut recorder = StepRecorder::new(true, true);
        recorder.observe(&started("call_1", "run_shell", "cargo test"));
        recorder.observe(&finished("call_1", "run_shell", false));
        recorder.observe(&output("call_1", "run_shell", "error: failed\nexit 1"));
        recorder.observe(&started("call_2", "edit_file", "src/main.rs"));
        recorder.observe(&finished("call_2", "edit_file", true));
        recorder.observe(&output("call_2", "edit_file", "edited"));
        recorder.observe(&HarnessActivity::FileChanged {
            path: "src/main.rs".to_owned(),
            additions: 3,
            deletions: 1,
        });
        recorder.finish(folder.path(), &saved).expect("saved");

        let steps = load(folder.path());
        assert_eq!(steps.len(), 2);
        assert_eq!(steps[0].tool, "run_shell");
        assert_eq!(steps[0].kind, "execute");
        assert_eq!(steps[0].detail.as_deref(), Some("cargo test"));
        assert_eq!(steps[0].description.as_deref(), Some("Run the tests"));
        assert!(!steps[0].success);
        assert_eq!(steps[0].output.as_deref(), Some("error: failed\nexit 1"));
        assert!(steps[1].success);
        assert_eq!(steps[1].files.len(), 1);
        assert_eq!(steps[1].files[0].path, "src/main.rs");
        assert_eq!(
            (steps[1].files[0].additions, steps[1].files[0].deletions),
            (3, 1)
        );
        assert_eq!(steps[0].turn, 0);
        assert_eq!(steps[0].key, turn_key("fix the build"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(folder.path().join("steps.jsonl"))
                .expect("file")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn secrets_in_detail_and_output_are_redacted_and_output_is_folded() {
        let folder = tempfile::tempdir().expect("folder");
        let saved = conversation(&["deploy"]);
        let mut recorder = StepRecorder::new(true, true);
        let command = format!("gh auth login --with-token {TOKEN}");
        recorder.observe(&started("call_1", "run_shell", &command));
        let long = (1..=40)
            .map(|line| {
                if line == 3 {
                    format!("token {TOKEN}")
                } else {
                    format!("line {line}")
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
        recorder.observe(&output("call_1", "run_shell", &long));
        recorder.observe(&finished("call_1", "run_shell", true));
        recorder.finish(folder.path(), &saved).expect("saved");

        let text = std::fs::read_to_string(folder.path().join("steps.jsonl")).expect("log");
        assert!(!text.contains(TOKEN));
        let step = &load(folder.path())[0];
        let preview = step.output.as_deref().expect("preview");
        assert!(preview.starts_with("line 1\nline 2\n"));
        assert!(preview.contains("more lines"));
        assert!(preview.ends_with("line 40"));
        assert!(!preview.contains("line 20"));

        let mut recorder = StepRecorder::new(true, true);
        recorder.observe(&started("call_2", "read_file", "big.txt"));
        recorder.observe(&output("call_2", "read_file", &"x".repeat(20_000)));
        recorder.finish(folder.path(), &saved).expect("saved");
        let big = load(folder.path())[1].output.clone().expect("preview");
        assert!(big.len() <= PREVIEW_BYTES);
    }

    #[test]
    fn switches_off_keep_nothing_or_no_output_and_peer_output_is_never_kept() {
        let folder = tempfile::tempdir().expect("folder");
        let saved = conversation(&["hello"]);
        let mut off = StepRecorder::new(false, true);
        off.observe(&started("call_1", "run_shell", "ls"));
        off.observe(&output("call_1", "run_shell", "a\nb"));
        off.finish(folder.path(), &saved).expect("nothing to save");
        assert!(!folder.path().join("steps.jsonl").exists());

        let mut quiet = StepRecorder::new(true, false);
        quiet.observe(&started("call_1", "run_shell", "ls"));
        quiet.observe(&output("call_1", "run_shell", "a\nb"));
        quiet.observe(&started("call_2", "send_peer_message", "peer-a"));
        quiet.finish(folder.path(), &saved).expect("saved");
        let steps = load(folder.path());
        assert_eq!(steps.len(), 2);
        assert_eq!(steps[0].output, None);

        let mut peer = StepRecorder::new(true, true);
        peer.observe(&started("call_3", "send_peer_message", "peer-a"));
        peer.observe(&output("call_3", "send_peer_message", "the private body"));
        peer.finish(folder.path(), &saved).expect("saved");
        assert_eq!(load(folder.path())[2].output, None);
    }

    #[test]
    fn the_log_keeps_only_the_newest_steps() {
        let folder = tempfile::tempdir().expect("folder");
        let step = |index: usize| Step {
            turn: 0,
            key: turn_key("a"),
            tool: format!("tool_{index}"),
            detail: None,
            description: None,
            kind: "other".to_owned(),
            success: true,
            started_ms: 0,
            ended_ms: 0,
            files: Vec::new(),
            output: None,
            outcome: None,
        };
        let steps = (0..MAX_STEPS + 5).map(step).collect::<Vec<_>>();
        save(folder.path(), &steps).expect("saved");
        let kept = load(folder.path());
        assert_eq!(kept.len(), MAX_STEPS);
        assert_eq!(kept[0].tool, "tool_5");
    }

    #[test]
    fn steps_find_their_turns_after_compaction_and_rewind_drops_later_turns() {
        let folder = tempfile::tempdir().expect("folder");
        record_turn(folder.path(), &conversation(&["one"]), "read_file");
        record_turn(folder.path(), &conversation(&["one", "two"]), "run_shell");
        // Turn three used no tool.
        record_turn(
            folder.path(),
            &conversation(&["one", "two", "three", "four"]),
            "edit_file",
        );

        // Compaction dropped turn one.
        let compacted = conversation(&["two", "three", "four"]);
        let by_turn = steps_by_turn(load(folder.path()), &compacted);
        assert_eq!(by_turn.len(), 3);
        assert_eq!(by_turn[0][0].tool, "run_shell");
        assert_eq!(by_turn[1], Vec::<Step>::new());
        assert_eq!(by_turn[2][0].tool, "edit_file");

        // Rewind to before turn "three": turn "four"'s steps go.
        keep_turns(folder.path(), &compacted, 1).expect("cut");
        let tools = load(folder.path())
            .into_iter()
            .map(|step| step.tool)
            .collect::<Vec<_>>();
        assert_eq!(tools, ["read_file", "run_shell"]);

        // A fork that keeps no turn copies only steps of compacted turns.
        let kept = kept_steps(folder.path(), &conversation(&["two"]), 0);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].tool, "read_file");
    }
}
