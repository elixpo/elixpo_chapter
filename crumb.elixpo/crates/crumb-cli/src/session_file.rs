//! `crumb session export|import`: move one agent session to another
//! machine as a single JSON file, for example from a chat.elixpo sandbox to
//! a terminal. The format is described in `docs/reference/session-file.md`.
//!
//! Export reads only what Crumb already keeps redacted (the journal, the
//! saved conversation and the task list), redacts the text again, and
//! replaces the workspace and home folders with `.` and `~`. Import treats
//! the file as untrusted data: it only writes a new session folder, and
//! never touches settings, permissions, hooks or tools.

use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow, bail};
use crumb_agent::{
    AgentMode, SessionEvent, SessionId, SessionJournal, Task, TaskBoard, TurnStatus,
    export_session, set_session_label,
};
use crumb_harness::{ConversationSnapshot, SavedTurn};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::session_resume::{MAX_SNAPSHOT_BYTES, redact};

pub(crate) const USAGE: &str = "usage: crumb session export <id> [-o <file>|-] [--force] | import <file> [--keep-id] | open --vscode <id>";

/// The `format` value every session file carries.
pub(crate) const FORMAT: &str = "crumb-session";
/// The only `version` this Crumb writes and reads.
pub(crate) const VERSION: u64 = 1;

pub(crate) const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_TURNS: usize = 2_000;
const MAX_TURN_TEXT_BYTES: usize = 1024 * 1024;
const MAX_RECORDS: usize = 256;
const MAX_RECORD_BYTES: usize = 16 * 1024;
const MAX_EVENTS: usize = 100_000;
const MAX_EVENT_BYTES: usize = 4 * 1024;
const MAX_TASKS: usize = 40;
const MAX_TASK_CHARS: usize = 300;
const MAX_NAME_BYTES: usize = 256;
const MAX_LABEL_CHARS: usize = 80;
/// The longest `session.workspace.git_remote` import keeps, in characters.
pub(crate) const MAX_GIT_REMOTE_CHARS: usize = 512;
/// The longest remote URL read from git before it is checked.
const MAX_GIT_OUTPUT_BYTES: usize = 4 * 1024;

/// Shown when import drops an unusable `git_remote`. The value itself is
/// untrusted, so it is not repeated.
pub(crate) const GIT_REMOTE_DROPPED: &str = "Left out session.workspace.git_remote: it must be an \
     https:// URL without a user name or password, at most 512 characters.";

#[derive(Debug, Eq, PartialEq)]
pub(crate) enum SessionCommand {
    /// `output` is `None` for the default file name and `-` for stdout.
    Export {
        id: String,
        output: Option<PathBuf>,
        force: bool,
    },
    Import {
        file: PathBuf,
        keep_id: bool,
    },
    /// Open the session in the VS Code extension.
    OpenVscode {
        id: String,
    },
}

/// A whole session file, version 1.
#[derive(Debug, Deserialize, Serialize)]
pub(crate) struct SessionFile {
    pub format: String,
    pub version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crumb_version: Option<String>,
    #[serde(default)]
    pub exported_at_ms: u64,
    pub session: SessionInfo,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation: Option<ConversationSnapshot>,
    #[serde(default)]
    pub journal: Vec<Value>,
    #[serde(default)]
    pub tasks: Vec<Task>,
    /// Fields import left out, as notices for the person. Never written.
    #[serde(skip)]
    pub notices: Vec<String>,
}

/// What the session is, without any machine-specific path.
#[derive(Debug, Deserialize, Serialize)]
pub(crate) struct SessionInfo {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default)]
    pub created_at_ms: u64,
    #[serde(default)]
    pub updated_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<ModelInfo>,
    /// Per-role selection. Informational: import does not apply it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<crumb_agent::session_models::SessionModels>,
    #[serde(default)]
    pub turns: u32,
    #[serde(default)]
    pub workspace: WorkspaceInfo,
}

#[derive(Debug, Deserialize, Serialize)]
pub(crate) struct ModelInfo {
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

/// The workspace by folder name and git position, never by absolute path.
#[derive(Debug, Default, Deserialize, Serialize)]
pub(crate) struct WorkspaceInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_commit: Option<String>,
    /// The HTTPS clone URL of the repository, without credentials.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_remote: Option<String>,
}

/// The result of an import.
#[derive(Debug)]
pub(crate) struct Imported {
    pub id: SessionId,
    pub skipped_events: usize,
}

/// Parses the words after `crumb session`; `None` when the command is
/// something else.
pub(crate) fn parse(arguments: &[std::ffi::OsString]) -> Result<Option<SessionCommand>> {
    let Some((group, rest)) = arguments.split_first() else {
        return Ok(None);
    };
    if group != "session" {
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
        ["export", id, options @ ..] => {
            let mut output = None;
            let mut force = false;
            let mut options = options.iter();
            while let Some(option) = options.next() {
                match (*option, output.is_none()) {
                    ("--force", _) if !force => force = true,
                    ("-o" | "--output", true) => {
                        output = Some(PathBuf::from(options.next().context(USAGE)?));
                    }
                    _ => bail!("{USAGE}"),
                }
            }
            SessionCommand::Export {
                id: (*id).to_owned(),
                output,
                force,
            }
        }
        ["import", file] => SessionCommand::Import {
            file: PathBuf::from(file),
            keep_id: false,
        },
        ["import", file, "--keep-id"] | ["import", "--keep-id", file] => SessionCommand::Import {
            file: PathBuf::from(file),
            keep_id: true,
        },
        ["open", "--vscode", id] => SessionCommand::OpenVscode {
            id: (*id).to_owned(),
        },
        _ => bail!("{USAGE}"),
    };
    Ok(Some(command))
}

pub(crate) fn run(command: SessionCommand, cwd: &Path, writer: &mut dyn Write) -> Result<()> {
    match command {
        SessionCommand::Export { id, output, force } => {
            let file = build_export(cwd, &id)?;
            if output.as_deref() == Some(Path::new("-")) {
                serde_json::to_writer_pretty(&mut *writer, &file)?;
                writeln!(writer)?;
                return Ok(());
            }
            let target = cwd
                .join(output.unwrap_or_else(|| PathBuf::from(format!("crumb-session-{id}.json"))));
            write_export(&file, &target, force)?;
            writeln!(writer, "◆ Exported session {id} to {}", target.display())?;
        }
        SessionCommand::Import { file, keep_id } => {
            let path = cwd.join(&file);
            let parsed = read_session_file(&path)?;
            let imported = import_session(cwd, &parsed, keep_id)?;
            if let Ok(workspace) = fs::canonicalize(cwd) {
                crate::sessions_view::record_workspace(&workspace);
            }
            let id = imported.id.as_str();
            // The file's own id is untrusted text, so it is not printed.
            writeln!(writer, "◆ Imported {} as session {id}", file.display())?;
            for notice in &parsed.notices {
                writeln!(writer, "  {notice}")?;
            }
            if imported.skipped_events > 0 {
                writeln!(
                    writer,
                    "  Left out {} journal events this Crumb does not use",
                    imported.skipped_events
                )?;
            }
            writeln!(
                writer,
                "  Continue with: crumb --resume {id}\n  Inside Crumb: /session resume {id}"
            )?;
        }
        SessionCommand::OpenVscode { id } => {
            crate::session_teleport::open_in_vscode(cwd, Some(&id), writer)?;
        }
    }
    Ok(())
}

/// Builds the export for session `id` of the workspace at `workspace`.
pub(crate) fn build_export(workspace: &Path, id: &str) -> Result<SessionFile> {
    let workspace = fs::canonicalize(workspace)
        .with_context(|| format!("failed to resolve workspace `{}`", workspace.display()))?;
    let root = crate::agent_runtime::session_root(&workspace);
    let export = export_session(&root, id)?;
    let folder = root.join(export.summary.id.as_str());
    let scrub = Scrubber::new(&workspace);
    let conversation = crate::session_resume::load_conversation(&folder);
    if conversation.is_none() && folder.join("conversation.json").exists() {
        bail!("the saved conversation of session {id} could not be read");
    }
    let model = export.events.iter().rev().find_map(|event| match event {
        SessionEvent::ModelSelected {
            provider,
            model,
            reasoning_effort,
            ..
        } => Some(ModelInfo {
            provider: provider.clone(),
            model: model.clone(),
            reasoning_effort: reasoning_effort.clone(),
        }),
        _ => None,
    });
    let journal = export
        .events
        .iter()
        .filter(|event| !matches!(event, SessionEvent::SessionStarted { .. }))
        .map(serde_json::to_value)
        .collect::<Result<Vec<_>, _>>()?;
    let tasks = TaskBoard::persisted(folder.join("tasks.json"))
        .tasks()
        .into_iter()
        .map(|task| scrub.task(&task))
        .collect();
    let (git_branch, git_commit) = git_head(&workspace);
    let summary = export.summary;
    Ok(SessionFile {
        format: FORMAT.to_owned(),
        version: VERSION,
        crumb_version: Some(env!("CARGO_PKG_VERSION").to_owned()),
        exported_at_ms: now_ms(),
        session: SessionInfo {
            id: summary.id.as_str().to_owned(),
            label: summary.label.as_deref().map(|label| scrub.text(label)),
            created_at_ms: summary.started_at_ms,
            updated_at_ms: summary.last_event_at_ms,
            mode: Some(mode_name(summary.mode).to_owned()),
            model,
            models: export.models,
            turns: summary.turns,
            workspace: WorkspaceInfo {
                name: workspace
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned()),
                git_branch,
                git_commit,
                git_remote: git_origin(&workspace)
                    .as_deref()
                    .and_then(exportable_git_remote),
            },
        },
        conversation: conversation.map(|saved| scrub.conversation(&saved)),
        journal,
        tasks,
        notices: Vec::new(),
    })
}

/// Writes `file` to `target`, readable only by the owner. An existing file
/// is replaced only with `force`.
fn write_export(file: &SessionFile, target: &Path, force: bool) -> Result<()> {
    let mut bytes = serde_json::to_vec_pretty(file)?;
    bytes.push(b'\n');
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
    let mut handle = options.open(target).map_err(|error| {
        if error.kind() == ErrorKind::AlreadyExists {
            anyhow!(
                "{} already exists; pass --force to replace it",
                target.display()
            )
        } else {
            anyhow::Error::new(error).context(format!("failed to create {}", target.display()))
        }
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        handle
            .set_permissions(fs::Permissions::from_mode(0o600))
            .context("failed to make the session file owner-only")?;
    }
    handle
        .write_all(&bytes)
        .with_context(|| format!("failed to write {}", target.display()))
}

/// Reads and checks a session file, refusing anything over 32 MiB.
pub(crate) fn read_session_file(path: &Path) -> Result<SessionFile> {
    let handle = File::open(path).with_context(|| format!("failed to open {}", path.display()))?;
    let mut bytes = Vec::new();
    handle
        .take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .with_context(|| format!("failed to read {}", path.display()))?;
    if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > MAX_FILE_BYTES {
        bail!(
            "{} is larger than 32 MiB; Crumb does not import it",
            path.display()
        );
    }
    parse_session_file(&bytes)
}

/// Checks the format, the version and every size limit.
pub(crate) fn parse_session_file(bytes: &[u8]) -> Result<SessionFile> {
    let value: Value = serde_json::from_slice(bytes).context("the session file is not JSON")?;
    if value.get("format").and_then(Value::as_str) != Some(FORMAT) {
        bail!("not a Crumb session file: \"format\" must be \"{FORMAT}\"");
    }
    match value.get("version").and_then(Value::as_u64) {
        Some(VERSION) => {}
        Some(version) => bail!(
            "session file version {version} is not supported; this Crumb reads version {VERSION}"
        ),
        None => bail!("the session file has no version"),
    }
    let mut file: SessionFile = serde_json::from_value(value)
        .context("the session file does not match version 1 of the format")?;
    validate(&file)?;
    let workspace = &mut file.session.workspace;
    if workspace
        .git_remote
        .as_deref()
        .is_some_and(|remote| !valid_git_remote(remote))
    {
        workspace.git_remote = None;
        file.notices.push(GIT_REMOTE_DROPPED.to_owned());
    }
    Ok(file)
}

fn validate(file: &SessionFile) -> Result<()> {
    let info = &file.session;
    check_text("session.id", &info.id, MAX_NAME_BYTES)?;
    for (field, value) in [
        ("session.label", info.label.as_deref()),
        ("session.mode", info.mode.as_deref()),
        ("session.workspace.name", info.workspace.name.as_deref()),
        (
            "session.workspace.git_branch",
            info.workspace.git_branch.as_deref(),
        ),
        (
            "session.workspace.git_commit",
            info.workspace.git_commit.as_deref(),
        ),
        (
            "session.model.provider",
            info.model.as_ref().map(|model| model.provider.as_str()),
        ),
        (
            "session.model.model",
            info.model.as_ref().map(|model| model.model.as_str()),
        ),
    ] {
        check_text(field, value.unwrap_or_default(), MAX_NAME_BYTES)?;
    }
    if let Some(conversation) = &file.conversation {
        if conversation.turns.len() > MAX_TURNS {
            bail!("the conversation has more than {MAX_TURNS} turns");
        }
        for turn in &conversation.turns {
            check_text("a conversation turn", &turn.user, MAX_TURN_TEXT_BYTES)?;
            check_text("a conversation turn", &turn.assistant, MAX_TURN_TEXT_BYTES)?;
        }
        check_records("conversation.action_facts", &conversation.action_facts)?;
        check_records(
            "conversation.artifact_references",
            &conversation.artifact_references,
        )?;
        if let Some(summary) = &conversation.summary {
            check_text("conversation.summary", summary, MAX_RECORD_BYTES)?;
        }
        let size = serde_json::to_vec(conversation)?.len();
        if u64::try_from(size).unwrap_or(u64::MAX) > MAX_SNAPSHOT_BYTES {
            bail!("the conversation is larger than Crumb can resume (4 MiB)");
        }
    }
    if file.journal.len() > MAX_EVENTS {
        bail!("the journal has more than {MAX_EVENTS} events");
    }
    for event in &file.journal {
        if serde_json::to_vec(event)?.len() > MAX_EVENT_BYTES {
            bail!("a journal event is larger than {MAX_EVENT_BYTES} bytes");
        }
    }
    if file.tasks.len() > MAX_TASKS {
        bail!("the task list has more than {MAX_TASKS} tasks");
    }
    for task in &file.tasks {
        let note = task.note.as_deref().unwrap_or_default();
        if task.content.chars().count() > MAX_TASK_CHARS || note.chars().count() > MAX_TASK_CHARS {
            bail!("a task is longer than {MAX_TASK_CHARS} characters");
        }
    }
    Ok(())
}

fn check_text(field: &str, text: &str, limit: usize) -> Result<()> {
    if text.len() > limit {
        bail!("{field} is longer than {limit} bytes");
    }
    Ok(())
}

fn check_records(field: &str, records: &[String]) -> Result<()> {
    if records.len() > MAX_RECORDS {
        bail!("{field} has more than {MAX_RECORDS} entries");
    }
    records
        .iter()
        .try_for_each(|record| check_text(field, record, MAX_RECORD_BYTES))
}

/// Restores `file` as a new session of `workspace`. The session folder is
/// created exclusively, so an existing session is never overwritten; with
/// `keep_id` the file's id is used if it is free.
pub(crate) fn import_session(
    workspace: &Path,
    file: &SessionFile,
    keep_id: bool,
) -> Result<Imported> {
    let workspace = fs::canonicalize(workspace)
        .with_context(|| format!("failed to resolve workspace `{}`", workspace.display()))?;
    let root = crate::agent_runtime::session_root(&workspace);
    fs::create_dir_all(&root).with_context(|| format!("failed to create {}", root.display()))?;
    let preferred = if keep_id {
        Some(
            SessionId::new(file.session.id.clone())
                .context("the file's session id cannot be kept")?,
        )
    } else {
        None
    };
    let (id, folder) = create_session_folder(&root, preferred)?;
    match fill_session(&workspace, &root, &folder, &id, file) {
        Ok(skipped_events) => Ok(Imported { id, skipped_events }),
        Err(error) => {
            let _ = fs::remove_dir_all(&folder);
            Err(error)
        }
    }
}

/// Creates an empty folder for a new session. `preferred` must be free;
/// otherwise a fresh id is chosen.
fn create_session_folder(
    root: &Path,
    preferred: Option<SessionId>,
) -> Result<(SessionId, PathBuf)> {
    if let Some(id) = preferred {
        let folder = root.join(id.as_str());
        return match fs::create_dir(&folder) {
            Ok(()) => Ok((id, folder)),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => bail!(
                "session {} already exists here; import without --keep-id to get a new id",
                id.as_str()
            ),
            Err(error) => {
                Err(error).with_context(|| format!("failed to create {}", folder.display()))
            }
        };
    }
    let base = crate::agent_runtime::new_session_id()?;
    for attempt in 0..100_u32 {
        let id = if attempt == 0 {
            base.clone()
        } else {
            SessionId::new(format!("{}-{attempt}", base.as_str()))?
        };
        let folder = root.join(id.as_str());
        match fs::create_dir(&folder) {
            Ok(()) => return Ok((id, folder)),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("failed to create {}", folder.display()));
            }
        }
    }
    bail!("could not find a free session id")
}

/// Writes the journal, label, conversation and tasks of an imported session.
/// Returns how many journal events were left out.
fn fill_session(
    workspace: &Path,
    root: &Path,
    folder: &Path,
    id: &SessionId,
    file: &SessionFile,
) -> Result<usize> {
    let (events, skipped) = journal_events(&file.journal);
    // The mode is this workspace's own setting, never the file's.
    let mode = crate::read_agent_config(workspace)
        .map(|config| config.mode)
        .unwrap_or_default();
    let started = match file.session.created_at_ms {
        0 => now_ms(),
        at_ms => at_ms,
    };
    let mut journal = SessionJournal::open(root, id)?;
    journal.append(&SessionEvent::SessionStarted {
        at_ms: started,
        session_id: id.clone(),
        workspace: workspace.to_path_buf(),
        mode,
    })?;
    let has_turns = events
        .iter()
        .any(|event| matches!(event, SessionEvent::TurnFinished { .. }));
    for event in &events {
        journal.append(event)?;
    }
    if !has_turns && let Some(conversation) = &file.conversation {
        let at_ms = file.session.updated_at_ms.max(started);
        for turn in &conversation.turns {
            for event in synthesized_turn(turn, at_ms) {
                journal.append(&event)?;
            }
        }
    }
    drop(journal);
    if let Some(label) = &file.session.label {
        let label = redact(label)
            .trim()
            .chars()
            .take(MAX_LABEL_CHARS)
            .collect::<String>();
        // A label that is not valid here is left out rather than failing.
        let _ = set_session_label(root, id.as_str(), &label);
    }
    if let Some(conversation) = &file.conversation {
        crate::session_resume::save_conversation(folder, conversation)?;
    }
    if !file.tasks.is_empty() {
        let tasks = file
            .tasks
            .iter()
            .map(|task| Task {
                content: redact(&task.content),
                status: task.status,
                note: task.note.as_deref().map(redact),
            })
            .collect();
        TaskBoard::persisted(folder.join("tasks.json")).replace(tasks)?;
    }
    Ok(skipped)
}

/// The journal events this Crumb understands. Start and mode events are left
/// out: the import writes its own start event, and the mode comes from the
/// importing workspace.
fn journal_events(values: &[Value]) -> (Vec<SessionEvent>, usize) {
    let mut events = Vec::new();
    let mut skipped = 0;
    for value in values {
        match serde_json::from_value::<SessionEvent>(value.clone()) {
            Ok(SessionEvent::SessionStarted { .. } | SessionEvent::ModeChanged { .. }) | Err(_) => {
                skipped += 1;
            }
            Ok(event) => events.push(event),
        }
    }
    (events, skipped)
}

/// Journal events for a turn known only from the conversation, so the
/// session lists with the right number of turns.
fn synthesized_turn(turn: &SavedTurn, at_ms: u64) -> [SessionEvent; 2] {
    let request = redact(&turn.user);
    [
        SessionEvent::TurnStarted {
            at_ms,
            request_bytes: request.len(),
            request_digest: format!("{:x}", Sha256::digest(request.as_bytes())),
        },
        SessionEvent::TurnFinished {
            at_ms,
            status: TurnStatus::Complete,
            steps: 1,
            tool_calls: 0,
        },
    ]
}

/// Redacts secrets and replaces the workspace and home folders with `.` and
/// `~` in exported text.
struct Scrubber {
    prefixes: Vec<(String, &'static str)>,
}

impl Scrubber {
    fn new(workspace: &Path) -> Self {
        let mut prefixes = vec![(workspace.to_string_lossy().into_owned(), ".")];
        if let Some(dirs) = directories::BaseDirs::new() {
            prefixes.push((dirs.home_dir().to_string_lossy().into_owned(), "~"));
        }
        prefixes.retain(|(prefix, _)| prefix.len() > 1);
        Self { prefixes }
    }

    /// Paths are replaced before redaction: a random-looking folder name
    /// (such as a macOS temporary folder) would otherwise make the redactor
    /// drop the whole line before the path could be shortened.
    fn text(&self, text: &str) -> String {
        let mut text = text.to_owned();
        for (prefix, replacement) in &self.prefixes {
            text = replace_path_prefix(&text, prefix, replacement);
        }
        redact(&text)
    }

    fn conversation(&self, saved: &ConversationSnapshot) -> ConversationSnapshot {
        ConversationSnapshot {
            turns: saved
                .turns
                .iter()
                .map(|turn| SavedTurn {
                    user: self.text(&turn.user),
                    assistant: self.text(&turn.assistant),
                })
                .collect(),
            action_facts: saved
                .action_facts
                .iter()
                .map(|fact| self.text(fact))
                .collect(),
            artifact_references: saved
                .artifact_references
                .iter()
                .map(|reference| self.text(reference))
                .collect(),
            summary: saved.summary.as_deref().map(|summary| self.text(summary)),
        }
    }

    fn task(&self, task: &Task) -> Task {
        Task {
            content: self.text(&task.content),
            status: task.status,
            note: task.note.as_deref().map(|note| self.text(note)),
        }
    }
}

/// Replaces `prefix` with `replacement` where it is a whole path prefix:
/// `/home/a/proj/src` becomes `./src`, but `/home/a/project` is kept.
fn replace_path_prefix(text: &str, prefix: &str, replacement: &str) -> String {
    let mut output = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(index) = rest.find(prefix) {
        let after = &rest[index + prefix.len()..];
        let whole = after
            .chars()
            .next()
            .is_none_or(|next| !(next.is_alphanumeric() || matches!(next, '-' | '_' | '.')));
        output.push_str(&rest[..index]);
        output.push_str(if whole { replacement } else { prefix });
        rest = after;
    }
    output.push_str(rest);
    output
}

/// One line of git output in `workspace`, when git succeeds and prints at
/// most `limit` bytes.
fn git_output(workspace: &Path, arguments: &[&str], limit: usize) -> Option<String> {
    Command::new("git")
        .arg("-C")
        .arg(workspace)
        .args(arguments)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|text| text.trim().to_owned())
        .filter(|text| !text.is_empty() && text.len() <= limit)
}

/// The current branch and commit, when the workspace is a git checkout.
pub(crate) fn git_head(workspace: &Path) -> (Option<String>, Option<String>) {
    let run = |arguments: &[&str]| git_output(workspace, arguments, MAX_NAME_BYTES);
    let branch = run(&["rev-parse", "--abbrev-ref", "HEAD"]).filter(|branch| branch != "HEAD");
    (branch, run(&["rev-parse", "HEAD"]))
}

/// The URL of the workspace's `origin` remote, as git reports it. It may
/// hold credentials, so it is only printed or exported after cleaning.
pub(crate) fn git_origin(workspace: &Path) -> Option<String> {
    git_output(
        workspace,
        &["remote", "get-url", "origin"],
        MAX_GIT_OUTPUT_BYTES,
    )
}

/// The form of a local `origin` URL that an export may carry: only an
/// `https://` URL, with any user name, password, query and fragment removed.
/// SSH and other remotes are never exported.
pub(crate) fn exportable_git_remote(origin: &str) -> Option<String> {
    let origin = origin.trim();
    let (scheme, _) = origin.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let mut url = url::Url::parse(origin).ok()?;
    url.set_username("").ok()?;
    url.set_password(None).ok()?;
    url.set_query(None);
    url.set_fragment(None);
    let url = String::from(url);
    valid_git_remote(&url).then_some(url)
}

/// Whether a `git_remote` from a session file may be kept: an `https://`
/// URL with a host, no user name or password, no whitespace or control
/// characters, and at most 512 characters.
pub(crate) fn valid_git_remote(remote: &str) -> bool {
    remote.chars().count() <= MAX_GIT_REMOTE_CHARS
        && !remote
            .chars()
            .any(|character| character.is_control() || character.is_whitespace())
        && remote
            .get(..8)
            .is_some_and(|scheme| scheme.eq_ignore_ascii_case("https://"))
        && url::Url::parse(remote).is_ok_and(|url| {
            url.scheme() == "https"
                && url.host_str().is_some_and(|host| !host.is_empty())
                && url.username().is_empty()
                && url.password().is_none()
        })
}

const fn mode_name(mode: AgentMode) -> &'static str {
    match mode {
        AgentMode::Auto => "auto",
        AgentMode::Negotiate => "negotiate",
        AgentMode::Plan => "plan",
    }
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
    use std::ffi::OsString;
    use std::fs::{self, File};
    use std::path::{Path, PathBuf};

    use crumb_agent::{
        AgentMode, AgentSession, SessionId, SessionJournal, TaskBoard, TurnStatus, list_sessions,
        session_summary, set_session_label,
    };
    use crumb_harness::{ConversationSnapshot, SavedTurn};
    use serde_json::json;

    use super::{
        FORMAT, GIT_REMOTE_DROPPED, MAX_FILE_BYTES, MAX_GIT_REMOTE_CHARS, MAX_NAME_BYTES,
        MAX_TASKS, SessionCommand, VERSION, build_export, exportable_git_remote, import_session,
        parse, parse_session_file, read_session_file,
    };

    const SECRET: &str = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

    fn root(workspace: &Path) -> PathBuf {
        crate::agent_runtime::session_root(&fs::canonicalize(workspace).expect("workspace"))
    }

    /// A session with one journaled turn, a saved conversation that still
    /// holds a secret and the workspace path, a task and a label.
    fn seed(workspace: &Path, id: &str) -> PathBuf {
        let canonical = fs::canonicalize(workspace).expect("workspace");
        let root = root(workspace);
        let session_id = SessionId::new(id).expect("id");
        let journal = SessionJournal::open(&root, &session_id).expect("journal");
        let mut session =
            AgentSession::start(session_id, AgentMode::Plan, canonical.clone(), journal)
                .expect("session starts");
        session
            .record_model_selection("pollinations".to_owned(), "openai".to_owned(), None)
            .expect("model");
        session
            .record_turn_start("fix the build")
            .expect("turn starts");
        session
            .record_turn_end(TurnStatus::Complete, 2, 1)
            .expect("turn ends");
        drop(session);
        let folder = root.join(id);
        // Written directly, as an older Crumb or a hand edit could leave it,
        // so only the export's own redaction keeps the secret out.
        let conversation = ConversationSnapshot {
            turns: vec![
                SavedTurn {
                    user: "fix the build".to_owned(),
                    assistant: format!("Edited {}/src/main.rs.", canonical.display()),
                },
                SavedTurn {
                    user: format!("push with {SECRET}"),
                    assistant: "Pushed.".to_owned(),
                },
            ],
            action_facts: vec!["edited src/main.rs".to_owned()],
            artifact_references: Vec::new(),
            summary: Some("Earlier: set up CI.".to_owned()),
        };
        fs::write(
            folder.join("conversation.json"),
            serde_json::to_vec(&conversation).expect("encode"),
        )
        .expect("conversation");
        fs::write(
            folder.join("tasks.json"),
            r#"[{"content":"Fix the import","status":"in_progress"}]"#,
        )
        .expect("tasks");
        set_session_label(&root, id, "build fix").expect("label");
        folder
    }

    #[test]
    fn export_then_import_restores_the_conversation_under_a_new_id() {
        let source = tempfile::tempdir().expect("source");
        seed(source.path(), "chat-session");
        let exported = build_export(source.path(), "chat-session").expect("export");
        let file =
            parse_session_file(&serde_json::to_vec(&exported).expect("encode")).expect("parses");
        assert_eq!(
            file.session
                .model
                .as_ref()
                .map(|model| model.model.as_str()),
            Some("openai")
        );
        assert_eq!(file.session.mode.as_deref(), Some("plan"));

        let target = tempfile::tempdir().expect("target");
        let imported = import_session(target.path(), &file, false).expect("import");
        assert_ne!(imported.id.as_str(), "chat-session");
        let root = root(target.path());
        let folder = root.join(imported.id.as_str());
        let restored = crate::session_resume::load_conversation(&folder).expect("conversation");
        assert_eq!(Some(restored), exported.conversation);
        let summary = session_summary(&root, imported.id.as_str()).expect("summary");
        assert_eq!(
            summary.workspace,
            fs::canonicalize(target.path()).expect("target")
        );
        assert_eq!(summary.turns, 1);
        assert_eq!(summary.label.as_deref(), Some("build fix"));
        assert_eq!(
            TaskBoard::persisted(folder.join("tasks.json")).tasks(),
            exported.tasks
        );
    }

    #[test]
    fn exports_carry_no_secret_and_no_workspace_path() {
        let workspace = tempfile::tempdir().expect("workspace");
        seed(workspace.path(), "chat-session");
        let text =
            serde_json::to_string(&build_export(workspace.path(), "chat-session").expect("export"))
                .expect("encode");
        assert!(!text.contains(SECRET));
        let canonical = fs::canonicalize(workspace.path()).expect("workspace");
        assert!(!text.contains(&canonical.display().to_string()));
        assert!(text.contains("Edited ./src/main.rs."));
        assert!(!text.contains("session_started"));
    }

    #[test]
    fn only_crumb_session_files_of_version_1_are_read() {
        let refusal = |json: &str| {
            parse_session_file(json.as_bytes())
                .expect_err("refused")
                .to_string()
        };
        assert!(
            refusal(r#"{"format":"other","version":1,"session":{"id":"a"}}"#)
                .contains("not a Crumb session file")
        );
        assert!(
            refusal(r#"{"format":"crumb-session","version":2,"session":{"id":"a"}}"#)
                .contains("version 2 is not supported")
        );
        assert!(
            refusal(r#"{"format":"crumb-session","session":{"id":"a"}}"#).contains("no version")
        );
        assert!(refusal("not json").contains("not JSON"));
        let minimal = parse_session_file(
            br#"{"format":"crumb-session","version":1,"session":{"id":"a"},"added_later":true}"#,
        )
        .expect("unknown fields are ignored");
        assert!(minimal.conversation.is_none());
    }

    #[test]
    fn oversized_files_and_fields_are_refused() {
        let folder = tempfile::tempdir().expect("folder");
        let path = folder.path().join("big.json");
        File::create(&path)
            .expect("file")
            .set_len(MAX_FILE_BYTES + 1)
            .expect("size");
        assert!(
            read_session_file(&path)
                .expect_err("refused")
                .to_string()
                .contains("larger than 32 MiB")
        );
        let long_id = json!({
            "format": FORMAT,
            "version": VERSION,
            "session": {"id": "x".repeat(MAX_NAME_BYTES + 1)},
        });
        assert!(parse_session_file(long_id.to_string().as_bytes()).is_err());
        let many_tasks = json!({
            "format": FORMAT,
            "version": VERSION,
            "session": {"id": "a"},
            "tasks": vec![json!({"content": "t", "status": "pending"}); MAX_TASKS + 1],
        });
        assert!(
            parse_session_file(many_tasks.to_string().as_bytes())
                .expect_err("refused")
                .to_string()
                .contains("more than 40 tasks")
        );
    }

    #[test]
    fn imports_never_overwrite_a_session() {
        let workspace = tempfile::tempdir().expect("workspace");
        let folder = seed(workspace.path(), "chat-session");
        let before = fs::read(folder.join("events.jsonl")).expect("journal");
        let file = build_export(workspace.path(), "chat-session").expect("export");

        let error = import_session(workspace.path(), &file, true).expect_err("id is taken");
        assert!(error.to_string().contains("already exists"));
        assert_eq!(
            fs::read(folder.join("events.jsonl")).expect("journal"),
            before
        );

        let first = import_session(workspace.path(), &file, false).expect("first import");
        let second = import_session(workspace.path(), &file, false).expect("second import");
        assert_ne!(first.id, second.id);
        assert_eq!(
            fs::read(folder.join("events.jsonl")).expect("journal"),
            before
        );
        assert_eq!(
            list_sessions(&root(workspace.path())).expect("list").len(),
            3
        );
    }

    #[test]
    fn keep_id_uses_the_file_id_only_while_it_is_free() {
        let source = tempfile::tempdir().expect("source");
        seed(source.path(), "chat-session");
        let file = build_export(source.path(), "chat-session").expect("export");
        let target = tempfile::tempdir().expect("target");
        let kept = import_session(target.path(), &file, true).expect("import");
        assert_eq!(kept.id.as_str(), "chat-session");
        assert!(import_session(target.path(), &file, true).is_err());
        assert_eq!(list_sessions(&root(target.path())).expect("list").len(), 1);
    }

    #[test]
    fn a_file_without_a_journal_still_lists_its_turns() {
        let file = parse_session_file(
            json!({
                "format": FORMAT,
                "version": VERSION,
                "session": {"id": "web-1", "label": "From the website"},
                "conversation": {"turns": [
                    {"user": "hi", "assistant": "Hello."},
                    {"user": "add a test", "assistant": "Added."},
                ]},
                "journal": [
                    {"type": "mode_changed", "at_ms": 5, "mode": "auto"},
                    {"type": "something_new", "at_ms": 6},
                ],
            })
            .to_string()
            .as_bytes(),
        )
        .expect("parses");
        let workspace = tempfile::tempdir().expect("workspace");
        let imported = import_session(workspace.path(), &file, false).expect("import");
        assert_eq!(imported.skipped_events, 2);
        let summary =
            session_summary(&root(workspace.path()), imported.id.as_str()).expect("summary");
        assert_eq!(summary.turns, 2);
        assert_eq!(summary.label.as_deref(), Some("From the website"));
    }

    fn with_git_remote(remote: &serde_json::Value) -> super::SessionFile {
        parse_session_file(
            json!({
                "format": FORMAT,
                "version": VERSION,
                "session": {"id": "a", "workspace": {"name": "demo", "git_remote": remote}},
            })
            .to_string()
            .as_bytes(),
        )
        .expect("a bad git_remote never refuses the file")
    }

    #[test]
    fn a_valid_git_remote_is_read_and_old_files_still_parse() {
        let file = with_git_remote(&json!("https://github.com/elixpo/crumb.elixpo.git"));
        assert_eq!(
            file.session.workspace.git_remote.as_deref(),
            Some("https://github.com/elixpo/crumb.elixpo.git")
        );
        assert_eq!(file.notices, Vec::<String>::new());
        let old = parse_session_file(
            br#"{"format":"crumb-session","version":1,"session":{"id":"a","workspace":{"name":"demo"}}}"#,
        )
        .expect("parses");
        assert_eq!(old.session.workspace.git_remote, None);
        assert_eq!(old.notices, Vec::<String>::new());
    }

    #[test]
    fn an_unusable_git_remote_is_dropped_with_a_notice() {
        let long = format!("https://example.com/{}", "a".repeat(MAX_GIT_REMOTE_CHARS));
        for remote in [
            "http://github.com/o/r.git",
            "git@github.com:o/r.git",
            "ssh://git@github.com/o/r.git",
            "file:///srv/repo.git",
            "https://user@github.com/o/r.git",
            "https://user:token@github.com/o/r.git",
            "https://github.com/o/r.git\nmore",
            "",
            long.as_str(),
        ] {
            let file = with_git_remote(&json!(remote));
            assert_eq!(file.session.workspace.git_remote, None, "{remote} was kept");
            assert_eq!(file.notices, [GIT_REMOTE_DROPPED], "{remote}");
        }
        let at_limit = format!(
            "https://example.com/{}",
            "a".repeat(MAX_GIT_REMOTE_CHARS - "https://example.com/".len())
        );
        assert_eq!(
            with_git_remote(&json!(at_limit))
                .session
                .workspace
                .git_remote,
            Some(at_limit)
        );
    }

    #[test]
    fn exports_keep_only_https_remotes_without_credentials() {
        assert_eq!(
            exportable_git_remote("https://user:ghp_token@github.com/o/r.git").as_deref(),
            Some("https://github.com/o/r.git")
        );
        assert_eq!(
            exportable_git_remote("https://x-access-token@github.com/o/r?token=1#x").as_deref(),
            Some("https://github.com/o/r")
        );
        for refused in [
            "git@github.com:o/r.git",
            "ssh://git@github.com/o/r.git",
            "http://github.com/o/r.git",
            "/srv/repo.git",
        ] {
            assert_eq!(exportable_git_remote(refused), None, "{refused}");
        }

        let workspace = tempfile::tempdir().expect("workspace");
        let git = |arguments: &[&str]| {
            std::process::Command::new("git")
                .arg("-C")
                .arg(workspace.path())
                .args(arguments)
                .output()
                .expect("git runs")
        };
        git(&["init", "-q"]);
        git(&[
            "remote",
            "add",
            "origin",
            "https://user:ghp_secret@github.com/o/r.git",
        ]);
        seed(workspace.path(), "chat-session");
        let exported = build_export(workspace.path(), "chat-session").expect("export");
        assert_eq!(
            exported.session.workspace.git_remote.as_deref(),
            Some("https://github.com/o/r.git")
        );
        assert!(
            !serde_json::to_string(&exported)
                .expect("encode")
                .contains("ghp_secret")
        );
        git(&["remote", "set-url", "origin", "git@github.com:o/r.git"]);
        let exported = build_export(workspace.path(), "chat-session").expect("export");
        assert_eq!(exported.session.workspace.git_remote, None);
    }

    #[test]
    fn command_line_words_parse() {
        let words = |line: &str| line.split(' ').map(OsString::from).collect::<Vec<_>>();
        assert_eq!(
            parse(&words("session export abc -o out.json --force")).expect("parses"),
            Some(SessionCommand::Export {
                id: "abc".to_owned(),
                output: Some(PathBuf::from("out.json")),
                force: true,
            })
        );
        assert_eq!(
            parse(&words("session import file.json --keep-id")).expect("parses"),
            Some(SessionCommand::Import {
                file: PathBuf::from("file.json"),
                keep_id: true,
            })
        );
        assert_eq!(
            parse(&words("session open --vscode abc")).expect("parses"),
            Some(SessionCommand::OpenVscode {
                id: "abc".to_owned()
            })
        );
        assert!(parse(&words("session open abc")).is_err());
        assert!(parse(&words("session export")).is_err());
        assert!(parse(&words("session export abc -o")).is_err());
        assert_eq!(parse(&words("jobs list")).expect("not ours"), None);
    }
}
