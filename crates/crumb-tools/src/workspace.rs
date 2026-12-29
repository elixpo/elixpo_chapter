use std::fs::{self, File, OpenOptions};
use std::io::{Cursor, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{Context, Result, bail};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use crumb_agent::{
    CancellationToken, RiskClass, ToolDescriptor, ToolHandler, ToolHost, ToolOutput, ToolTransport,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::notebook::{self, is_notebook};
use crate::{CheckpointStore, TurnCheckpoints, bounded_text, documents};

const READ_FILE: &str = "read_file";
const LIST_DIRECTORY: &str = "list_directory";
const WRITE_FILE: &str = "write_file";
const EDIT_FILE: &str = "edit_file";
const NOTEBOOK_EDIT: &str = "notebook_edit";
/// The largest notebook parsed for the cell view; larger ones read as text.
const MAX_NOTEBOOK_VIEW_SOURCE: u64 = 32 * 1024 * 1024;
static NEXT_WRITE: AtomicU64 = AtomicU64::new(0);

/// Runtime ceilings for workspace read tools.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WorkspaceToolLimits {
    pub max_output_bytes: usize,
    pub max_directory_entries: usize,
}

/// Runtime ceiling for a checkpointed workspace write.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WorkspaceWriteLimits {
    pub max_file_bytes: usize,
}

/// Registers bounded read-only tools rooted at one canonical workspace.
///
/// # Errors
///
/// Returns an error when the workspace is unavailable, either limit is zero,
/// or a tool name is already registered.
pub fn register_workspace_read_tools(
    host: &mut ToolHost,
    workspace: &Path,
    limits: WorkspaceToolLimits,
) -> Result<()> {
    register_workspace_read_tools_with_dirs(host, workspace, &[], limits)
}

/// Registers the read tools rooted at the workspace and at the directories
/// the user added with `/add-dir`. Relative paths resolve against the
/// workspace; a file in an added directory is named by its absolute path.
/// Symbolic links are resolved first, so a link that leads out of every
/// root is refused.
///
/// # Errors
///
/// Returns the same errors as [`register_workspace_read_tools`].
pub fn register_workspace_read_tools_with_dirs(
    host: &mut ToolHost,
    workspace: &Path,
    additional: &[PathBuf],
    limits: WorkspaceToolLimits,
) -> Result<()> {
    if limits.max_output_bytes == 0 {
        bail!("workspace tool output limit must be positive");
    }
    if limits.max_directory_entries == 0 {
        bail!("workspace directory entry limit must be positive");
    }
    let root = fs::canonicalize(workspace)
        .with_context(|| format!("failed to resolve workspace `{}`", workspace.display()))?;
    if !root.is_dir() {
        bail!("workspace root must be a directory");
    }
    let boundary = WorkspaceBoundary {
        root,
        additional: added_directories(additional),
        limits,
    };
    host.register(read_descriptor(), Arc::new(ReadFile(boundary.clone())))?;
    host.register(list_descriptor(), Arc::new(ListDirectory(boundary)))?;
    Ok(())
}

/// Registers permission-gated UTF-8 write and surgical edit tools with mandatory checkpoints.
///
/// # Errors
///
/// Returns an error when the workspace or limit is invalid, or the tool name
/// is already registered.
pub fn register_workspace_write_tool(
    host: &mut ToolHost,
    workspace: &Path,
    limits: WorkspaceWriteLimits,
) -> Result<()> {
    register_workspace_write_tool_with_rewind(host, workspace, limits, TurnCheckpoints::default())
}

/// Registers the write, edit and notebook edit tools, also saving each
/// file's previous content into `turns` while an agent turn is recording.
///
/// # Errors
///
/// Returns an error when the workspace or limit is invalid, or the tool name
/// is already registered.
pub fn register_workspace_write_tool_with_rewind(
    host: &mut ToolHost,
    workspace: &Path,
    limits: WorkspaceWriteLimits,
    turns: TurnCheckpoints,
) -> Result<()> {
    register_workspace_write_tool_with_dirs(host, workspace, &[], limits, turns)
}

/// Registers the write and edit tools limited to `scope`: after the usual
/// workspace path checks, a write to any other file is refused with a tool
/// error that names the allowed files. Research loops use this so a model
/// can change only the files its spec declares.
///
/// # Errors
///
/// Returns an error when the workspace or limit is invalid, or the tool name
/// is already registered.
pub fn register_workspace_write_tool_scoped(
    host: &mut ToolHost,
    workspace: &Path,
    limits: WorkspaceWriteLimits,
    turns: TurnCheckpoints,
    scope: EditableScope,
) -> Result<()> {
    register_write_tools(host, workspace, &[], limits, turns, Some(scope))
}

/// Workspace-relative glob patterns naming the only files a write may touch.
///
/// Patterns use `/` separators and are anchored at the workspace root:
/// `train.py` matches only the top-level file, `src/*.rs` the Rust files
/// directly in `src`, and `src/**/*.rs` those at any depth.
#[derive(Clone, Debug)]
pub struct EditableScope {
    globs: Vec<String>,
    patterns: Vec<regex::Regex>,
}

impl EditableScope {
    /// Builds a scope from glob patterns.
    ///
    /// # Errors
    ///
    /// Returns an error for an empty list, or a pattern that is absolute,
    /// climbs out with `..`, or names `.git` or `.crumb`.
    pub fn new(globs: &[String]) -> Result<Self> {
        if globs.is_empty() {
            bail!("the editable list cannot be empty");
        }
        let mut patterns = Vec::with_capacity(globs.len());
        for glob in globs {
            let glob = glob.trim();
            if glob.is_empty()
                || glob.starts_with('/')
                || glob.contains('\\')
                || glob
                    .split('/')
                    .any(|part| matches!(part, "" | "." | ".." | ".git" | ".crumb"))
            {
                bail!(
                    "editable pattern `{glob}` must be a workspace-relative path without `..`, `.git` or `.crumb`"
                );
            }
            patterns.push(crate::code_search::glob_to_regex(glob, false)?);
        }
        Ok(Self {
            globs: globs.iter().map(|glob| glob.trim().to_owned()).collect(),
            patterns,
        })
    }

    /// Whether the workspace-relative `path` matches one of the patterns.
    #[must_use]
    pub fn allows(&self, path: &Path) -> bool {
        let Some(text) = relative_slash_path(path) else {
            return false;
        };
        self.patterns.iter().any(|pattern| pattern.is_match(&text))
    }

    /// The patterns as written in the spec.
    #[must_use]
    pub fn globs(&self) -> &[String] {
        &self.globs
    }

    fn check(&self, relative: &Path) -> Result<()> {
        if self.allows(relative) {
            return Ok(());
        }
        bail!(
            "`{}` is outside the files this research loop may change ({}). Writes anywhere else are refused; change one of those files instead.",
            relative.display(),
            self.globs.join(", ")
        )
    }
}

/// `a/b/c` for a relative path made only of normal components.
fn relative_slash_path(path: &Path) -> Option<String> {
    let mut parts = Vec::new();
    for component in path.components() {
        let std::path::Component::Normal(part) = component else {
            return None;
        };
        parts.push(part.to_str()?);
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// Registers the write and edit tools for the workspace and for the
/// directories the user added with `/add-dir`. Workspace files are named by
/// relative paths as before; a file in an added directory is named by its
/// absolute path and checkpointed in that directory's own `.crumb` folder.
/// Rewind covers workspace files only.
///
/// # Errors
///
/// Returns the same errors as [`register_workspace_write_tool_with_rewind`].
pub fn register_workspace_write_tool_with_dirs(
    host: &mut ToolHost,
    workspace: &Path,
    additional: &[PathBuf],
    limits: WorkspaceWriteLimits,
    turns: TurnCheckpoints,
) -> Result<()> {
    register_write_tools(host, workspace, additional, limits, turns, None)
}

fn register_write_tools(
    host: &mut ToolHost,
    workspace: &Path,
    additional: &[PathBuf],
    limits: WorkspaceWriteLimits,
    turns: TurnCheckpoints,
    scope: Option<EditableScope>,
) -> Result<()> {
    if limits.max_file_bytes == 0 {
        bail!("workspace write limit must be positive");
    }
    let root = fs::canonicalize(workspace)
        .with_context(|| format!("failed to resolve workspace `{}`", workspace.display()))?;
    let checkpoints = CheckpointStore::new(&root, limits.max_file_bytes)?;
    if [WRITE_FILE, EDIT_FILE, NOTEBOOK_EDIT]
        .iter()
        .any(|name| host.descriptor(name).is_some())
    {
        bail!("workspace write tool is already registered");
    }
    let added = added_directories(additional)
        .into_iter()
        .map(|directory| {
            Ok(AddedRoot {
                checkpoints: CheckpointStore::new(&directory, limits.max_file_bytes)?,
                directory,
            })
        })
        .collect::<Result<Arc<[AddedRoot]>>>()?;
    host.register(
        write_descriptor(),
        Arc::new(WriteFile {
            root: root.clone(),
            added: Arc::clone(&added),
            limits,
            checkpoints: checkpoints.clone(),
            turns: turns.clone(),
            scope: scope.clone(),
        }),
    )?;
    host.register(
        edit_descriptor(),
        Arc::new(EditFile {
            root: root.clone(),
            added: Arc::clone(&added),
            limits,
            checkpoints: checkpoints.clone(),
            turns: turns.clone(),
            scope: scope.clone(),
        }),
    )?;
    host.register(
        notebook_edit_descriptor(),
        Arc::new(NotebookEditTool(EditFile {
            root,
            added,
            limits,
            checkpoints,
            turns,
            scope,
        })),
    )
}

/// The user's `/add-dir` directories that can be used: resolved, existing
/// directories outside `.git`, `.crumb` and `.ssh` folders. The CLI has
/// already refused unsafe ones; this only drops what changed since.
fn added_directories(additional: &[PathBuf]) -> Vec<PathBuf> {
    let mut directories = additional
        .iter()
        .filter_map(|directory| fs::canonicalize(directory).ok())
        .filter(|directory| directory.is_dir() && !in_protected_folder(directory))
        .collect::<Vec<_>>();
    directories.sort();
    directories.dedup();
    directories
}

/// Whether `path` lies in a folder the write tools never touch.
fn in_protected_folder(path: &Path) -> bool {
    path.components().any(|component| {
        matches!(
            component.as_os_str().to_str(),
            Some(".git" | ".crumb" | ".ssh")
        )
    })
}

/// An added directory and the checkpoint store for edits made in it.
struct AddedRoot {
    directory: PathBuf,
    checkpoints: CheckpointStore,
}

#[derive(Clone)]
struct WorkspaceBoundary {
    root: PathBuf,
    /// Canonical directories added with `/add-dir`.
    additional: Vec<PathBuf>,
    limits: WorkspaceToolLimits,
}

impl WorkspaceBoundary {
    fn resolve(&self, requested: &str) -> Result<PathBuf> {
        if requested.trim().is_empty() {
            bail!("path cannot be empty");
        }
        let requested_path = Path::new(requested);
        let candidate = if requested_path.is_absolute() {
            requested_path.to_path_buf()
        } else {
            self.root.join(requested_path)
        };
        let resolved = fs::canonicalize(&candidate)
            .with_context(|| format!("path `{requested}` does not exist"))?;
        if !resolved.starts_with(&self.root)
            && !self
                .additional
                .iter()
                .any(|directory| resolved.starts_with(directory))
        {
            bail!(
                "path escapes the workspace: only `{}` and added folders can be read here. Ask the user to open that folder or add it with /add-dir.",
                self.root.display()
            );
        }
        Ok(resolved)
    }
}

struct ReadFile(WorkspaceBoundary);

impl ToolHandler for ReadFile {
    fn call(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<ToolOutput> {
        Ok(match read_file(&self.0, arguments, cancellation) {
            Ok(output) => output,
            Err(error) => ToolOutput::error(error.to_string()),
        })
    }
}

fn read_file(
    boundary: &WorkspaceBoundary,
    arguments: &Value,
    cancellation: &CancellationToken,
) -> Result<ToolOutput> {
    ensure_active(cancellation)?;
    let path = string_argument(arguments, "path")?;
    let offset = optional_u64(arguments, "offset_bytes")?.unwrap_or(0);
    let requested_limit = optional_u64(arguments, "limit_bytes")?
        .map(usize::try_from)
        .transpose()
        .context("limit_bytes is too large")?
        .unwrap_or(boundary.limits.max_output_bytes);
    let limit = requested_limit.min(boundary.limits.max_output_bytes);
    if limit == 0 {
        bail!("limit_bytes must be positive");
    }
    let resolved = boundary.resolve(path)?;
    if !resolved.is_file() {
        bail!("path is not a regular file");
    }
    let raw = optional_bool(arguments, "raw")?.unwrap_or(false);
    let page = optional_u64(arguments, "page")?;
    if let Some(output) = picture_output(&resolved, path, page, cancellation)? {
        return Ok(output);
    }
    if offset == 0
        && !raw
        && is_notebook(path)
        && let Some(output) = notebook_output(&resolved, path, limit)
    {
        ensure_active(cancellation)?;
        return Ok(output);
    }
    let extracted = if !raw && documents::is_document(&resolved) {
        Some(documents::document_text(&resolved, cancellation)?)
    } else {
        utf16_text(&resolved)?
    };
    let mut file: Box<dyn ReadSeek> = match extracted {
        Some(text) => Box::new(Cursor::new(text.into_bytes())),
        None => {
            Box::new(File::open(&resolved).with_context(|| format!("failed to open `{path}`"))?)
        }
    };
    let (first_line, total_lines) = line_position(&mut file, offset, cancellation)
        .with_context(|| format!("failed to read `{path}`"))?;
    let (content, truncated) = read_range(file, offset, limit, path)?;
    ensure_active(cancellation)?;
    let suffix = if truncated {
        "\n[output truncated]"
    } else {
        ""
    };
    // Numbered lines and a stated count spare the model from counting by eye.
    let numbered = number_lines(&content, first_line);
    let range = if truncated || offset > 0 {
        " (this range only)"
    } else {
        ""
    };
    let body = format!("\n{numbered}{suffix}");
    let count = content.lines().count();
    let span = if range.is_empty() || count == 0 {
        String::new()
    } else {
        let room = boundary
            .limits
            .max_output_bytes
            .saturating_sub(path.len() + 100);
        range_line(&numbered, room, first_line, total_lines)
    };
    let head = format!("path: {path}\noffset_bytes: {offset}{span}\nlines: {count}{range}");
    // Models read a bare count as the file's length, so say there is more.
    let next = offset.saturating_add(u64::try_from(content.len()).unwrap_or(u64::MAX));
    let more = if !truncated {
        String::new()
    } else if head.len() + body.len() > boundary.limits.max_output_bytes {
        // The tail will be cut, so only a note in the header survives.
        "; the file continues, read a smaller range with limit_bytes".to_owned()
    } else {
        let room = boundary.limits.max_output_bytes - head.len() - body.len();
        [
            format!("; the file continues, read on with offset_bytes={next}"),
            "; the file continues".to_owned(),
        ]
        .into_iter()
        .find(|note| note.len() <= room)
        .unwrap_or_default()
    };
    Ok(ToolOutput::text(bounded_text(
        format!("{head}{more}{body}"),
        boundary.limits.max_output_bytes,
    )))
}

/// Up to `limit` bytes of text from `offset`, and whether more follows.
fn read_range(
    mut file: Box<dyn ReadSeek>,
    offset: u64,
    limit: usize,
    path: &str,
) -> Result<(String, bool)> {
    file.seek(SeekFrom::Start(offset))
        .with_context(|| format!("failed to seek `{path}`"))?;
    let read_limit = u64::try_from(limit)
        .context("file read limit is too large")?
        .saturating_add(1);
    let mut bytes = Vec::with_capacity(limit.saturating_add(1));
    file.take(read_limit)
        .read_to_end(&mut bytes)
        .with_context(|| format!("failed to read `{path}`"))?;
    let truncated = bytes.len() > limit;
    bytes.truncate(limit);
    let content = match String::from_utf8(bytes) {
        Ok(content) => content,
        Err(error) if error.utf8_error().error_len().is_none() => {
            let valid = error.utf8_error().valid_up_to();
            String::from_utf8(error.into_bytes()[..valid].to_vec())
                .context("valid UTF-8 prefix could not be decoded")?
        }
        Err(_) => bail!("file is not valid UTF-8"),
    };
    Ok((content, truncated))
}

/// A notebook shown cell by cell within `limit` bytes, or `None` to read it
/// as text: too large to parse, or not an nbformat 4 notebook.
fn notebook_output(resolved: &Path, path: &str, limit: usize) -> Option<ToolOutput> {
    const TRUNCATED: &str = "\n[output truncated: later cells are not shown; read the JSON \
                             with raw: true and offset_bytes]";
    if fs::metadata(resolved).ok()?.len() > MAX_NOTEBOOK_VIEW_SOURCE {
        return None;
    }
    let text = fs::read_to_string(resolved).ok()?;
    let view = notebook::notebook_view(&text)?;
    let output = format!(
        "path: {path}\nshown as cells; edit them with notebook_edit, or read the JSON with \
         raw: true\n{view}"
    );
    if output.len() <= limit {
        return Some(ToolOutput::text(output));
    }
    let mut shortened = bounded_text(output, limit.saturating_sub(TRUNCATED.len()));
    shortened.push_str(TRUNCATED);
    Some(ToolOutput::text(bounded_text(shortened, limit)))
}

trait ReadSeek: Read + Seek {}

impl<T: Read + Seek> ReadSeek for T {}

/// A picture, or PDF pages as pictures, for the model to look at.
fn picture_output(
    resolved: &Path,
    path: &str,
    page: Option<u64>,
    cancellation: &CancellationToken,
) -> Result<Option<ToolOutput>> {
    let mut head = Vec::new();
    File::open(resolved)
        .with_context(|| format!("failed to open `{path}`"))?
        .take(12)
        .read_to_end(&mut head)?;
    let is_pdf = head.starts_with(b"%PDF");
    let image = documents::image_media_type(&head);
    if image.is_none() && !is_pdf {
        return Ok(None);
    }
    if fs::metadata(resolved)?.len() > documents::MAX_SOURCE_BYTES {
        bail!(
            "pictures and documents can be at most {} bytes",
            documents::MAX_SOURCE_BYTES
        );
    }
    let (media_type, pictures, note) = if let Some(media_type) = image {
        (
            media_type,
            vec![fs::read(resolved)?],
            "the picture".to_owned(),
        )
    } else {
        // A scanned PDF has no text, so its pages are shown instead.
        let first = match page {
            Some(page) => page.max(1),
            None if documents::document_text(resolved, cancellation)?
                .trim()
                .is_empty() =>
            {
                1
            }
            None => return Ok(None),
        };
        let pages = documents::pdf_pages(resolved, first, cancellation)?;
        let note = format!(
            "{} page(s) from page {first}; read on with page={}",
            pages.len(),
            first + documents::PAGES_PER_READ
        );
        ("image/png", pages, note)
    };
    let images = pictures
        .iter()
        .map(|data| json!({"media_type": media_type, "data": BASE64.encode(data)}))
        .collect::<Vec<_>>();
    Ok(Some(ToolOutput {
        text: format!("path: {path}\nattached below: {note}"),
        structured: Some(json!({ "images": images })),
        is_error: false,
    }))
}

/// The text of a UTF-16 file that starts with a byte order mark.
fn utf16_text(resolved: &Path) -> Result<Option<String>> {
    let mut file = File::open(resolved)?;
    let mut mark = [0_u8; 2];
    if file.read_exact(&mut mark).is_err() || !matches!(mark, [0xff, 0xfe] | [0xfe, 0xff]) {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    file.take(documents::MAX_SOURCE_BYTES)
        .read_to_end(&mut bytes)?;
    let units = bytes.as_chunks::<2>().0.iter().map(|pair| {
        let pair = [pair[0], pair[1]];
        if mark == [0xff, 0xfe] {
            u16::from_le_bytes(pair)
        } else {
            u16::from_be_bytes(pair)
        }
    });
    Ok(Some(
        char::decode_utf16(units)
            .map(|unit| unit.unwrap_or(char::REPLACEMENT_CHARACTER))
            .collect(),
    ))
}

/// The `range:` header, counting only lines that fit in `room` bytes of output.
fn range_line(numbered: &str, room: usize, first_line: usize, total_lines: usize) -> String {
    let shown = numbered.as_bytes()[..numbered.len().min(room)]
        .split_inclusive(|&byte| byte == b'\n')
        .count()
        .max(1);
    let last_line = first_line + shown - 1;
    format!("\nrange: {first_line}-{last_line} of {total_lines}")
}

/// The 1-based line holding byte `offset`, and the file's line count.
fn line_position(
    file: &mut impl Read,
    offset: u64,
    cancellation: &CancellationToken,
) -> Result<(usize, usize)> {
    let mut chunk = vec![0_u8; 64 * 1024];
    let (mut position, mut first, mut newlines, mut last) = (0_u64, 1, 0, b'\n');
    loop {
        ensure_active(cancellation)?;
        let read = file.read(&mut chunk)?;
        if read == 0 {
            break;
        }
        for &byte in &chunk[..read] {
            if byte == b'\n' {
                newlines += 1;
                first += usize::from(position < offset);
            }
            position += 1;
        }
        last = chunk[read - 1];
    }
    Ok((first, newlines + usize::from(last != b'\n')))
}

/// Prefixes each line with its number and a tab, as `cat -n` does.
fn number_lines(content: &str, first_line: usize) -> String {
    let mut numbered = String::with_capacity(content.len() + content.len() / 8);
    for (index, line) in content.split_inclusive('\n').enumerate() {
        numbered.push_str(&(first_line + index).to_string());
        numbered.push('\t');
        numbered.push_str(line);
    }
    numbered
}

struct ListDirectory(WorkspaceBoundary);

impl ToolHandler for ListDirectory {
    fn call(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<ToolOutput> {
        Ok(match list_directory(&self.0, arguments, cancellation) {
            Ok(output) => output,
            Err(error) => ToolOutput::error(error.to_string()),
        })
    }
}

struct WriteFile {
    root: PathBuf,
    added: Arc<[AddedRoot]>,
    limits: WorkspaceWriteLimits,
    checkpoints: CheckpointStore,
    turns: TurnCheckpoints,
    scope: Option<EditableScope>,
}

struct EditFile {
    root: PathBuf,
    added: Arc<[AddedRoot]>,
    limits: WorkspaceWriteLimits,
    checkpoints: CheckpointStore,
    turns: TurnCheckpoints,
    scope: Option<EditableScope>,
}

impl ToolHandler for WriteFile {
    fn call(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<ToolOutput> {
        match write_file(self, arguments, cancellation) {
            Ok(output) => Ok(output),
            Err(error) if cancellation.is_cancelled() => Err(error),
            Err(error) => Ok(ToolOutput::error(error.to_string())),
        }
    }
}

/// `notebook_edit`: one cell replaced, inserted or deleted, with the same
/// workspace confinement and checkpoints as `edit_file`.
struct NotebookEditTool(EditFile);

impl ToolHandler for NotebookEditTool {
    fn call(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<ToolOutput> {
        match notebook_edit(&self.0, arguments, cancellation) {
            Ok(output) => Ok(output),
            Err(error) if cancellation.is_cancelled() => Err(error),
            Err(error) => Ok(ToolOutput::error(error.to_string())),
        }
    }
}

impl ToolHandler for EditFile {
    fn call(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<ToolOutput> {
        match edit_file(self, arguments, cancellation) {
            Ok(output) => Ok(output),
            Err(error) if cancellation.is_cancelled() => Err(error),
            Err(error) => Ok(ToolOutput::error(error.to_string())),
        }
    }
}

fn write_file(
    tool: &WriteFile,
    arguments: &Value,
    cancellation: &CancellationToken,
) -> Result<ToolOutput> {
    ensure_active(cancellation)?;
    let requested = string_argument(arguments, "path")?;
    let content = string_argument(arguments, "content")?;
    if content.len() > tool.limits.max_file_bytes {
        bail!("file content exceeds the configured write limit");
    }
    let destination = resolve_destination(&tool.root, &tool.checkpoints, &tool.added, requested)?;
    let (relative, target) = (&destination.relative, &destination.target);
    if let Some(scope) = &tool.scope {
        scope.check(relative)?;
    }
    let before = read_optional_bounded(target, tool.limits.max_file_bytes)?;
    destination
        .checkpoints
        .validate_edit(relative, before.as_deref(), content.as_bytes())?;
    ensure_active(cancellation)?;
    tool.turns
        .before_write(destination.root, relative, before.as_deref())?;
    let checkpoint = install_checkpointed_write(
        target,
        relative,
        before.as_deref(),
        content.as_bytes(),
        destination.checkpoints,
        cancellation,
    )?;
    tool.turns
        .after_write(destination.root, relative, content.as_bytes());
    let (additions, deletions) = line_change_counts(before.as_deref(), content.as_bytes());
    Ok(ToolOutput {
        text: format!(
            "wrote {} bytes to {} (+{additions} -{deletions})\ncheckpoint: {}",
            content.len(),
            destination.shown.display(),
            checkpoint.id
        ),
        structured: Some(json!({
            "path": destination.shown,
            "bytes": content.len(),
            "additions": additions,
            "deletions": deletions,
            "checkpoint": checkpoint.id
        })),
        is_error: false,
    })
}

fn edit_file(
    tool: &EditFile,
    arguments: &Value,
    cancellation: &CancellationToken,
) -> Result<ToolOutput> {
    ensure_active(cancellation)?;
    let requested = string_argument(arguments, "path")?;
    let old_text = string_argument(arguments, "old_text")?;
    let new_text = string_argument(arguments, "new_text")?;
    if old_text.is_empty() {
        bail!("old_text must not be empty");
    }
    if old_text.len() > tool.limits.max_file_bytes || new_text.len() > tool.limits.max_file_bytes {
        bail!("edit text exceeds the configured write limit");
    }
    let expected_sha256 = optional_string(arguments, "expected_sha256")?;
    if let Some(expected) = expected_sha256 {
        validate_sha256(expected)?;
    }

    let destination = resolve_destination(&tool.root, &tool.checkpoints, &tool.added, requested)?;
    let (relative, target) = (&destination.relative, &destination.target);
    if let Some(scope) = &tool.scope {
        scope.check(relative)?;
    }
    let before = read_optional_bounded(target, tool.limits.max_file_bytes)?
        .with_context(|| format!("edit target `{requested}` does not exist"))?;
    let before_text = std::str::from_utf8(&before)
        .with_context(|| format!("edit target `{requested}` is not valid UTF-8"))?;
    let before_sha256 = sha256(&before);
    if expected_sha256.is_some_and(|expected| !expected.eq_ignore_ascii_case(&before_sha256)) {
        bail!("edit conflict: expected_sha256 does not match the current file");
    }

    let mut matches = before_text.match_indices(old_text);
    let (start, _) = matches
        .next()
        .with_context(|| "edit conflict: old_text was not found in the current file")?;
    if matches.next().is_some() {
        bail!("edit conflict: old_text matches more than once; provide a larger unique block");
    }
    let end = start.saturating_add(old_text.len());
    let resulting_len = before
        .len()
        .saturating_sub(old_text.len())
        .saturating_add(new_text.len());
    if resulting_len > tool.limits.max_file_bytes {
        bail!("edited file exceeds the configured write limit");
    }
    let mut after = String::with_capacity(resulting_len);
    after.push_str(&before_text[..start]);
    after.push_str(new_text);
    after.push_str(&before_text[end..]);
    if after.as_bytes() == before {
        bail!("edit does not change the file");
    }

    destination
        .checkpoints
        .validate_edit(relative, Some(&before), after.as_bytes())?;
    ensure_active(cancellation)?;
    ensure_preimage_unchanged(target, &before)?;
    tool.turns
        .before_write(destination.root, relative, Some(&before))?;
    let checkpoint = install_checkpointed_write(
        target,
        relative,
        Some(&before),
        after.as_bytes(),
        destination.checkpoints,
        cancellation,
    )?;
    tool.turns
        .after_write(destination.root, relative, after.as_bytes());
    let (additions, deletions) = line_change_counts(Some(&before), after.as_bytes());
    let after_sha256 = sha256(after.as_bytes());
    Ok(ToolOutput {
        text: format!(
            "edited {} (+{additions} -{deletions})\ncheckpoint: {}",
            destination.shown.display(),
            checkpoint.id
        ),
        structured: Some(json!({
            "path": destination.shown,
            "bytes": after.len(),
            "additions": additions,
            "deletions": deletions,
            "replacements": 1,
            "before_sha256": before_sha256,
            "after_sha256": after_sha256,
            "checkpoint": checkpoint.id
        })),
        is_error: false,
    })
}

fn notebook_edit(
    tool: &EditFile,
    arguments: &Value,
    cancellation: &CancellationToken,
) -> Result<ToolOutput> {
    ensure_active(cancellation)?;
    let requested = string_argument(arguments, "path")?;
    if !is_notebook(requested) {
        bail!("notebook_edit only edits .ipynb files; use edit_file for other files");
    }
    let destination = resolve_destination(&tool.root, &tool.checkpoints, &tool.added, requested)?;
    let (relative, target) = (&destination.relative, &destination.target);
    if let Some(scope) = &tool.scope {
        scope.check(relative)?;
    }
    let before = read_optional_bounded(target, tool.limits.max_file_bytes)?
        .with_context(|| format!("notebook `{requested}` does not exist"))?;
    let before_text = std::str::from_utf8(&before)
        .with_context(|| format!("notebook `{requested}` is not valid UTF-8"))?;
    let edit = notebook::edit_notebook(before_text, arguments)?;
    if edit.text.len() > tool.limits.max_file_bytes {
        bail!("edited notebook exceeds the configured write limit");
    }
    if edit.text.as_bytes() == before {
        bail!("edit does not change the notebook");
    }

    destination
        .checkpoints
        .validate_edit(relative, Some(&before), edit.text.as_bytes())?;
    ensure_active(cancellation)?;
    ensure_preimage_unchanged(target, &before)?;
    tool.turns
        .before_write(destination.root, relative, Some(&before))?;
    let checkpoint = install_checkpointed_write(
        target,
        relative,
        Some(&before),
        edit.text.as_bytes(),
        destination.checkpoints,
        cancellation,
    )?;
    tool.turns
        .after_write(destination.root, relative, edit.text.as_bytes());
    let (additions, deletions) = line_change_counts(Some(&before), edit.text.as_bytes());
    Ok(ToolOutput {
        text: format!(
            "{} in {} (+{additions} -{deletions})\ncheckpoint: {}",
            edit.summary,
            destination.shown.display(),
            checkpoint.id
        ),
        structured: Some(json!({
            "path": destination.shown,
            "bytes": edit.text.len(),
            "additions": additions,
            "deletions": deletions,
            "cell_index": edit.cell_index,
            "checkpoint": checkpoint.id
        })),
        is_error: false,
    })
}

fn ensure_preimage_unchanged(path: &Path, expected: &[u8]) -> Result<()> {
    let current = fs::read(path).context("failed to verify edit preimage")?;
    if current != expected {
        bail!("edit conflict: file changed while the edit was being prepared");
    }
    Ok(())
}

fn sha256(content: &[u8]) -> String {
    format!("{:x}", Sha256::digest(content))
}

fn validate_sha256(digest: &str) -> Result<()> {
    if digest.len() != 64 || !digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        bail!("expected_sha256 must be a 64-character hexadecimal digest");
    }
    Ok(())
}

pub(crate) fn line_change_counts(before: Option<&[u8]>, after: &[u8]) -> (usize, usize) {
    const MAX_LCS_CELLS: usize = 4_000_000;
    let before = before
        .and_then(|content| std::str::from_utf8(content).ok())
        .unwrap_or_default()
        .lines()
        .collect::<Vec<_>>();
    let after = std::str::from_utf8(after)
        .unwrap_or_default()
        .lines()
        .collect::<Vec<_>>();
    let prefix = before
        .iter()
        .zip(&after)
        .take_while(|(left, right)| left == right)
        .count();
    let suffix = before[prefix..]
        .iter()
        .rev()
        .zip(after[prefix..].iter().rev())
        .take_while(|(left, right)| left == right)
        .count();
    let before = &before[prefix..before.len().saturating_sub(suffix)];
    let after = &after[prefix..after.len().saturating_sub(suffix)];
    let Some(cells) = before.len().checked_mul(after.len()) else {
        return (after.len(), before.len());
    };
    if cells > MAX_LCS_CELLS {
        return (after.len(), before.len());
    }
    let mut row = vec![0_usize; after.len().saturating_add(1)];
    for old_line in before {
        let mut diagonal = 0_usize;
        for (column, new_line) in after.iter().enumerate() {
            let above = row[column + 1];
            row[column + 1] = if old_line == new_line {
                diagonal.saturating_add(1)
            } else {
                row[column + 1].max(row[column])
            };
            diagonal = above;
        }
    }
    let unchanged = row[after.len()];
    (
        after.len().saturating_sub(unchanged),
        before.len().saturating_sub(unchanged),
    )
}

/// Where a write lands.
struct Destination<'a> {
    /// The workspace or the added directory holding the file.
    root: &'a Path,
    /// The checkpoint store of that root.
    checkpoints: &'a CheckpointStore,
    /// The file relative to `root`.
    relative: PathBuf,
    /// The file itself.
    target: PathBuf,
    /// How the file is named in output: relative in the workspace, absolute
    /// in an added directory.
    shown: PathBuf,
}

/// Resolves a write path: workspace-relative as always, or absolute inside
/// an added directory. An absolute path must resolve (its parent, after
/// symbolic links) into an added directory and outside the workspace; it
/// then passes the same checks as a workspace path, relative to that
/// directory.
fn resolve_destination<'a>(
    root: &'a Path,
    checkpoints: &'a CheckpointStore,
    added: &'a [AddedRoot],
    requested: &str,
) -> Result<Destination<'a>> {
    let path = Path::new(requested);
    if !path.is_absolute() || added.is_empty() {
        let (relative, target) = resolve_write_target(root, requested)?;
        return Ok(Destination {
            root,
            checkpoints,
            shown: relative.clone(),
            relative,
            target,
        });
    }
    if path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        bail!("write path must not contain `..`");
    }
    let filename = path.file_name().context("write path requires a filename")?;
    let parent = path.parent().context("write path requires a filename")?;
    let parent = fs::canonicalize(parent)
        .with_context(|| format!("parent directory for `{requested}` does not exist"))?;
    if parent.starts_with(root) {
        bail!("write path is inside the workspace; use a workspace-relative path");
    }
    let owner = added
        .iter()
        .filter(|added| parent.starts_with(&added.directory))
        .max_by_key(|added| added.directory.components().count())
        .context("write path is outside the workspace and the added directories")?;
    let relative = parent
        .strip_prefix(&owner.directory)
        .context("write path escapes its added directory")?
        .join(filename);
    let relative = relative
        .to_str()
        .context("write path must be valid UTF-8")?;
    let (relative, target) = resolve_write_target(&owner.directory, relative)?;
    Ok(Destination {
        root: &owner.directory,
        checkpoints: &owner.checkpoints,
        shown: target.clone(),
        relative,
        target,
    })
}

fn resolve_write_target(root: &Path, requested: &str) -> Result<(PathBuf, PathBuf)> {
    let relative = Path::new(requested);
    if relative.as_os_str().is_empty()
        || relative.is_absolute()
        || relative.components().any(|component| {
            !matches!(component, std::path::Component::Normal(_))
                || matches!(
                    component.as_os_str().to_str(),
                    Some(".git" | ".crumb" | ".ssh")
                )
        })
    {
        bail!("write path must be a safe workspace-relative file");
    }
    let parent = relative.parent().unwrap_or_else(|| Path::new(""));
    let resolved_parent = fs::canonicalize(root.join(parent))
        .with_context(|| format!("parent directory for `{requested}` does not exist"))?;
    if !resolved_parent.starts_with(root) || !resolved_parent.is_dir() {
        bail!("write path escapes the workspace");
    }
    let filename = relative
        .file_name()
        .context("write path requires a filename")?;
    let target = resolved_parent.join(filename);
    match fs::symlink_metadata(&target) {
        Ok(metadata) if metadata.file_type().is_symlink() => bail!("write target is a symlink"),
        Ok(metadata) if !metadata.is_file() => bail!("write target is not a regular file"),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error).context("failed to inspect write target"),
    }
    Ok((relative.to_path_buf(), target))
}

fn read_optional_bounded(path: &Path, limit: usize) -> Result<Option<Vec<u8>>> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).context("failed to read write preimage"),
    };
    let mut content = Vec::with_capacity(limit.min(64 * 1024));
    file.take(u64::try_from(limit).unwrap_or(u64::MAX).saturating_add(1))
        .read_to_end(&mut content)
        .context("failed to read write preimage")?;
    if content.len() > limit {
        bail!("existing file exceeds the configured write limit");
    }
    Ok(Some(content))
}

fn install_checkpointed_write(
    target: &Path,
    relative: &Path,
    before: Option<&[u8]>,
    after: &[u8],
    checkpoints: &CheckpointStore,
    cancellation: &CancellationToken,
) -> Result<crate::WorkspaceCheckpoint> {
    let parent = target.parent().context("write target has no parent")?;
    let sequence = NEXT_WRITE.fetch_add(1, Ordering::Relaxed);
    let temporary = parent.join(format!(
        ".crumb-write-{}-{sequence}.tmp",
        std::process::id()
    ));
    let backup = parent.join(format!(
        ".crumb-write-{}-{sequence}.bak",
        std::process::id()
    ));
    write_temporary(&temporary, after, target.exists().then_some(target))?;
    if cancellation.is_cancelled() {
        let _ = fs::remove_file(&temporary);
        bail!("tool call cancelled");
    }
    if let Some(before) = before {
        fs::rename(target, &backup).context("failed to stage write preimage")?;
        let preimage_matches = file_matches(&backup, before);
        match preimage_matches {
            Ok(true) => {}
            Ok(false) => {
                let _ = fs::remove_file(&temporary);
                fs::rename(&backup, target).context("failed to restore conflicting preimage")?;
                bail!("edit conflict: file changed while the edit was being installed");
            }
            Err(error) => {
                let _ = fs::remove_file(&temporary);
                let _ = fs::rename(&backup, target);
                return Err(error).context("failed to verify staged write preimage");
            }
        }
    }
    if let Err(error) = fs::rename(&temporary, target) {
        if before.is_some() {
            let _ = fs::rename(&backup, target);
        }
        return Err(error).context("failed to install workspace write");
    }
    match checkpoints.record_edit(relative, before, after) {
        Ok(checkpoint) => {
            if before.is_some() {
                fs::remove_file(&backup).context("failed to remove write backup")?;
            }
            Ok(checkpoint)
        }
        Err(error) => {
            let _ = fs::remove_file(target);
            if before.is_some() {
                let _ = fs::rename(&backup, target);
            }
            Err(error).context("workspace write was rolled back because checkpointing failed")
        }
    }
}

fn file_matches(path: &Path, expected: &[u8]) -> Result<bool> {
    let read_limit = u64::try_from(expected.len())
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    let mut actual = Vec::with_capacity(expected.len().min(64 * 1024));
    File::open(path)?
        .take(read_limit)
        .read_to_end(&mut actual)?;
    Ok(actual == expected)
}

fn write_temporary(path: &Path, content: &[u8], permissions_from: Option<&Path>) -> Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .context("failed to create temporary workspace write")?;
    if let Some(source) = permissions_from {
        fs::set_permissions(path, fs::metadata(source)?.permissions())
            .context("failed to preserve file permissions")?;
    }
    file.write_all(content)
        .context("failed to write temporary workspace file")?;
    file.flush()
        .context("failed to flush temporary workspace file")
}

fn list_directory(
    boundary: &WorkspaceBoundary,
    arguments: &Value,
    cancellation: &CancellationToken,
) -> Result<ToolOutput> {
    ensure_active(cancellation)?;
    let path = string_argument(arguments, "path")?;
    let max_entries = optional_u64(arguments, "max_entries")?
        .map(usize::try_from)
        .transpose()
        .context("max_entries is too large")?
        .unwrap_or(boundary.limits.max_directory_entries)
        .min(boundary.limits.max_directory_entries);
    if max_entries == 0 {
        bail!("max_entries must be positive");
    }
    let resolved = boundary.resolve(path)?;
    if !resolved.is_dir() {
        bail!("path is not a directory");
    }
    let mut entries = fs::read_dir(&resolved)
        .with_context(|| format!("failed to list `{path}`"))?
        .collect::<std::io::Result<Vec<_>>>()
        .with_context(|| format!("failed to read an entry in `{path}`"))?;
    entries.sort_by_key(std::fs::DirEntry::file_name);
    let truncated_entries = entries.len() > max_entries;
    let mut output = format!("path: {path}\n");
    for entry in entries.into_iter().take(max_entries) {
        ensure_active(cancellation)?;
        let file_type = entry
            .file_type()
            .with_context(|| format!("failed to inspect `{}`", entry.path().display()))?;
        let kind = if file_type.is_dir() {
            "directory"
        } else if file_type.is_file() {
            "file"
        } else if file_type.is_symlink() {
            "symlink"
        } else {
            "other"
        };
        let line = format!("{kind}\t{}\n", entry.file_name().to_string_lossy());
        if output.len().saturating_add(line.len()) > boundary.limits.max_output_bytes {
            output.push_str("[output truncated]\n");
            return Ok(ToolOutput::text(bounded_text(
                output,
                boundary.limits.max_output_bytes,
            )));
        }
        output.push_str(&line);
    }
    if truncated_entries {
        output.push_str("[entry limit reached]\n");
    }
    Ok(ToolOutput::text(bounded_text(
        output,
        boundary.limits.max_output_bytes,
    )))
}

fn ensure_active(cancellation: &CancellationToken) -> Result<()> {
    if cancellation.is_cancelled() {
        bail!("tool call cancelled");
    }
    Ok(())
}

fn string_argument<'a>(arguments: &'a Value, name: &str) -> Result<&'a str> {
    arguments
        .get(name)
        .and_then(Value::as_str)
        .with_context(|| format!("{name} must be a string"))
}

fn optional_u64(arguments: &Value, name: &str) -> Result<Option<u64>> {
    match arguments.get(name) {
        None => Ok(None),
        Some(value) => value
            .as_u64()
            .map(Some)
            .with_context(|| format!("{name} must be a non-negative integer")),
    }
}

fn optional_bool(arguments: &Value, name: &str) -> Result<Option<bool>> {
    match arguments.get(name) {
        None => Ok(None),
        Some(value) => value
            .as_bool()
            .map(Some)
            .with_context(|| format!("{name} must be a boolean")),
    }
}

fn optional_string<'a>(arguments: &'a Value, name: &str) -> Result<Option<&'a str>> {
    match arguments.get(name) {
        None => Ok(None),
        Some(value) => value
            .as_str()
            .map(Some)
            .with_context(|| format!("{name} must be a string")),
    }
}

fn read_descriptor() -> ToolDescriptor {
    ToolDescriptor {
        name: READ_FILE.to_owned(),
        description: "Read a bounded UTF-8 byte range from a file inside the workspace. Each line \
                      starts with its line number and a tab; that prefix is not part of the \
                      file, so leave it out of edits. A Jupyter notebook (.ipynb) is shown as \
                      numbered cells with shortened outputs unless raw is true or offset_bytes \
                      is set. Pictures (PNG, JPEG, GIF, WebP) are shown to you. PDF, DOC, XLS, PPT, DOCX, \
                      XLSX, PPTX, ODT, ODS, ODP, EPUB and RTF files are returned as text; for \
                      a PDF set page to see its pages as pictures, for layout or diagrams."
            .to_owned(),
        input_schema: json!({
            "type":"object",
            "properties":{
                "path":{"type":"string"},
                "offset_bytes":{"type":"integer","minimum":0},
                "limit_bytes":{"type":"integer","minimum":1},
                "page":{"type":"integer","minimum":1},
                "raw":{"type":"boolean"}
            },
            "required":["path"],
            "additionalProperties":false
        }),
        risk: RiskClass::ReadOnly,
        transport: ToolTransport::Native,
    }
}

fn list_descriptor() -> ToolDescriptor {
    ToolDescriptor {
        name: LIST_DIRECTORY.to_owned(),
        description: "List a bounded, sorted directory inside the workspace without following entry symlinks."
            .to_owned(),
        input_schema: json!({
            "type":"object",
            "properties":{
                "path":{"type":"string"},
                "max_entries":{"type":"integer","minimum":1}
            },
            "required":["path"],
            "additionalProperties":false
        }),
        risk: RiskClass::ReadOnly,
        transport: ToolTransport::Native,
    }
}

fn write_descriptor() -> ToolDescriptor {
    ToolDescriptor {
        name: WRITE_FILE.to_owned(),
        description:
            "Replace or create one UTF-8 workspace file with a mandatory review checkpoint."
                .to_owned(),
        input_schema: json!({
            "type":"object",
            "properties":{
                "path":{"type":"string","minLength":1},
                "content":{"type":"string"}
            },
            "required":["path","content"],
            "additionalProperties":false
        }),
        risk: RiskClass::WriteWorkspace,
        transport: ToolTransport::Native,
    }
}

fn edit_descriptor() -> ToolDescriptor {
    ToolDescriptor {
        name: EDIT_FILE.to_owned(),
        description: "Surgically replace one unique UTF-8 text block in an existing workspace file. The old text is an optimistic concurrency check; expected_sha256 can additionally pin the complete preimage. Creates a mandatory review checkpoint."
            .to_owned(),
        input_schema: json!({
            "type":"object",
            "properties":{
                "path":{"type":"string","minLength":1},
                "old_text":{"type":"string","minLength":1},
                "new_text":{"type":"string"},
                "expected_sha256":{
                    "type":"string",
                    "pattern":"^[A-Fa-f0-9]{64}$"
                }
            },
            "required":["path","old_text","new_text"],
            "additionalProperties":false
        }),
        risk: RiskClass::WriteWorkspace,
        transport: ToolTransport::Native,
    }
}

fn notebook_edit_descriptor() -> ToolDescriptor {
    ToolDescriptor {
        name: NOTEBOOK_EDIT.to_owned(),
        description: "Edit one cell of a Jupyter notebook (.ipynb) in the workspace. edit_mode \
                      replace (the default) sets a cell's source, and may change its cell_type; \
                      insert adds a cell at cell_index (0 to the cell count; the default \
                      appends) or after cell_id, and needs cell_type; delete removes a cell. \
                      Name the cell by cell_index (0-based, as read_file shows) or cell_id. \
                      Editing a code cell clears its outputs and execution count. The rest of \
                      the file is kept byte for byte. Creates a mandatory review checkpoint."
            .to_owned(),
        input_schema: json!({
            "type":"object",
            "properties":{
                "path":{"type":"string","minLength":1},
                "edit_mode":{"type":"string","enum":["replace","insert","delete"]},
                "cell_index":{"type":"integer","minimum":0},
                "cell_id":{"type":"string","minLength":1},
                "cell_type":{"type":"string","enum":["code","markdown","raw"]},
                "new_source":{"type":"string"}
            },
            "required":["path"],
            "additionalProperties":false
        }),
        risk: RiskClass::WriteWorkspace,
        transport: ToolTransport::Native,
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    use crumb_agent::{
        AgentMode, ApprovalBroker, ApprovalDecision, ApprovalRequest, CancellationToken,
        DenyAllApprovals, ToolCallErrorKind, ToolHost,
    };
    use serde_json::json;

    use crate::{CheckpointDecision, CheckpointStore};

    use super::{
        WorkspaceToolLimits, WorkspaceWriteLimits, register_workspace_read_tools,
        register_workspace_write_tool, sha256,
    };

    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);

    struct TempWorkspace(PathBuf);

    impl TempWorkspace {
        fn new() -> Self {
            let sequence = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
            let path =
                std::env::temp_dir().join(format!("crumb-tools-{}-{sequence}", std::process::id()));
            fs::create_dir(&path).expect("temporary workspace is created");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempWorkspace {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).expect("temporary workspace is removed");
        }
    }

    fn host(workspace: &Path, max_output_bytes: usize, max_directory_entries: usize) -> ToolHost {
        let mut host = ToolHost::default();
        register_workspace_read_tools(
            &mut host,
            workspace,
            WorkspaceToolLimits {
                max_output_bytes,
                max_directory_entries,
            },
        )
        .expect("workspace tools are registered");
        host
    }

    struct AllowOnce;

    impl ApprovalBroker for AllowOnce {
        fn decide(
            &self,
            _request: &ApprovalRequest,
            _arguments: &serde_json::Value,
            _cancellation: &CancellationToken,
        ) -> ApprovalDecision {
            ApprovalDecision::AllowOnce
        }
    }

    fn write_host(workspace: &Path) -> ToolHost {
        let mut host = ToolHost::default();
        register_workspace_write_tool(
            &mut host,
            workspace,
            WorkspaceWriteLimits {
                max_file_bytes: 128,
            },
        )
        .expect("write tool is registered");
        host
    }

    #[test]
    fn reads_a_bounded_file_range_without_approval() {
        let workspace = TempWorkspace::new();
        fs::write(workspace.path().join("notes.txt"), "alpha beta gamma")
            .expect("fixture is written");
        let output = host(workspace.path(), 128, 8)
            .call(
                "read_file",
                &json!({"path":"notes.txt", "offset_bytes":6, "limit_bytes":4}),
                AgentMode::Auto,
                &DenyAllApprovals,
                &CancellationToken::default(),
            )
            .expect("read-only call is authorized");
        assert!(!output.is_error);
        assert!(output.text.contains("beta"));
        assert!(output.text.contains("[output truncated]"));
        assert!(output.text.len() <= 128);
    }

    #[test]
    fn whole_file_reads_state_their_line_count() {
        let workspace = TempWorkspace::new();
        let lines = (0..25)
            .map(|index| format!("b{index}"))
            .collect::<Vec<_>>()
            .join(
                "
",
            )
            + "
";
        fs::write(workspace.path().join("b.txt"), lines).expect("fixture is written");
        let output = host(workspace.path(), 4096, 8)
            .call(
                "read_file",
                &json!({"path":"b.txt"}),
                AgentMode::Auto,
                &DenyAllApprovals,
                &CancellationToken::default(),
            )
            .expect("read-only call is authorized");
        assert!(
            output
                .text
                .starts_with("path: b.txt\noffset_bytes: 0\nlines: 25\n1\tb0\n2\tb1\n"),
            "{}",
            output.text
        );

        let partial = host(workspace.path(), 4096, 8)
            .call(
                "read_file",
                &json!({"path":"b.txt", "offset_bytes": 3}),
                AgentMode::Auto,
                &DenyAllApprovals,
                &CancellationToken::default(),
            )
            .expect("read-only call is authorized");
        assert!(
            partial.text.contains("(this range only)"),
            "{}",
            partial.text
        );
        assert!(
            partial.text.contains("\nrange: 2-25 of 25\n"),
            "{}",
            partial.text
        );
        // Byte 3 is the start of "b1", the second line.
        assert!(
            partial.text.contains("\n2\tb1\n3\tb2\n"),
            "{}",
            partial.text
        );
    }

    #[test]
    fn directory_entries_are_sorted_and_limited() {
        let workspace = TempWorkspace::new();
        fs::write(workspace.path().join("z.txt"), "z").expect("fixture is written");
        fs::write(workspace.path().join("a.txt"), "a").expect("fixture is written");
        let output = host(workspace.path(), 128, 1)
            .call(
                "list_directory",
                &json!({"path":"."}),
                AgentMode::Auto,
                &DenyAllApprovals,
                &CancellationToken::default(),
            )
            .expect("directory listing succeeds");
        assert!(output.text.contains("a.txt"));
        assert!(!output.text.contains("z.txt"));
        assert!(output.text.contains("[entry limit reached]"));
    }

    #[test]
    fn parent_traversal_cannot_escape_the_workspace() {
        let workspace = TempWorkspace::new();
        let outside_name = format!(
            "{}-outside.txt",
            workspace
                .path()
                .file_name()
                .expect("workspace has a name")
                .to_string_lossy()
        );
        let outside = workspace
            .path()
            .parent()
            .expect("workspace has a parent")
            .join(&outside_name);
        fs::write(&outside, "secret").expect("outside fixture is written");
        let output = host(workspace.path(), 128, 8)
            .call(
                "read_file",
                &json!({"path":format!("../{outside_name}")}),
                AgentMode::Auto,
                &DenyAllApprovals,
                &CancellationToken::default(),
            )
            .expect("expected path errors are tool output");
        fs::remove_file(outside).expect("outside fixture is removed");
        assert!(output.is_error);
        assert!(output.text.starts_with("path escapes the workspace"));
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_cannot_escape_the_workspace() {
        use std::os::unix::fs::symlink;

        let workspace = TempWorkspace::new();
        symlink("/etc/passwd", workspace.path().join("escape"))
            .expect("fixture symlink is created");
        let output = host(workspace.path(), 128, 8)
            .call(
                "read_file",
                &json!({"path":"escape"}),
                AgentMode::Auto,
                &DenyAllApprovals,
                &CancellationToken::default(),
            )
            .expect("expected path errors are tool output");
        assert!(output.is_error);
        assert!(output.text.starts_with("path escapes the workspace"));
    }

    #[test]
    fn cancellation_stops_before_file_access() {
        let workspace = TempWorkspace::new();
        let cancellation = CancellationToken::default();
        cancellation.cancel();
        let error = host(workspace.path(), 128, 8)
            .call(
                "read_file",
                &json!({"path":"missing"}),
                AgentMode::Auto,
                &DenyAllApprovals,
                &cancellation,
            )
            .expect_err("cancelled calls do not reach the handler");
        assert_eq!(error.kind, ToolCallErrorKind::Cancelled);
    }

    fn scoped_write_host(workspace: &Path, globs: &[&str]) -> ToolHost {
        let mut host = ToolHost::default();
        let globs = globs
            .iter()
            .map(|glob| (*glob).to_owned())
            .collect::<Vec<_>>();
        super::register_workspace_write_tool_scoped(
            &mut host,
            workspace,
            WorkspaceWriteLimits {
                max_file_bytes: 128,
            },
            crate::TurnCheckpoints::default(),
            super::EditableScope::new(&globs).expect("valid scope"),
        )
        .expect("scoped write tools are registered");
        host
    }

    #[test]
    fn scoped_writes_reach_only_the_editable_files() {
        let workspace = TempWorkspace::new();
        fs::create_dir(workspace.path().join("src")).expect("src");
        fs::write(workspace.path().join("train.py"), "lr = 1\n").expect("train");
        fs::write(workspace.path().join("prepare.py"), "data\n").expect("prepare");
        let host = scoped_write_host(workspace.path(), &["train.py", "src/**/*.rs"]);
        let call = |name: &str, arguments: serde_json::Value| {
            host.call(
                name,
                &arguments,
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("the tool runs")
        };

        let edited = call(
            "edit_file",
            json!({"path":"train.py","old_text":"lr = 1","new_text":"lr = 2"}),
        );
        assert!(!edited.is_error, "{}", edited.text);
        let nested = call("write_file", json!({"path":"src/lib.rs","content":"x"}));
        assert!(!nested.is_error, "{}", nested.text);

        let refused = call("write_file", json!({"path":"prepare.py","content":"evil"}));
        assert!(refused.is_error);
        assert!(
            refused
                .text
                .contains("outside the files this research loop may change")
        );
        assert!(refused.text.contains("train.py, src/**/*.rs"));
        let refused_edit = call(
            "edit_file",
            json!({"path":"prepare.py","old_text":"data","new_text":"evil"}),
        );
        assert!(refused_edit.is_error);
        let deeper = call("write_file", json!({"path":"src/train.py","content":"x"}));
        assert!(
            deeper.is_error,
            "a bare name matches only the top-level file"
        );
        assert_eq!(
            fs::read_to_string(workspace.path().join("prepare.py")).expect("prepare"),
            "data\n"
        );
    }

    #[test]
    fn editable_scopes_reject_escaping_patterns() {
        for bad in [
            "",
            "/etc/passwd",
            "../x",
            "a/../b",
            ".git/config",
            ".crumb/**",
        ] {
            assert!(
                super::EditableScope::new(&[bad.to_owned()]).is_err(),
                "{bad} is refused"
            );
        }
        assert!(super::EditableScope::new(&[]).is_err());
        let scope = super::EditableScope::new(&["*.py".to_owned()]).expect("scope");
        assert!(scope.allows(Path::new("train.py")));
        assert!(!scope.allows(Path::new("lib/train.py")));
        assert!(!scope.allows(Path::new("../train.py")));
    }

    #[test]
    fn approved_write_creates_a_rewindable_checkpoint() {
        let workspace = TempWorkspace::new();
        let output = write_host(workspace.path())
            .call(
                "write_file",
                &json!({"path":"notes.txt","content":"after"}),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("approved write succeeds");
        assert!(!output.is_error);
        assert_eq!(output.structured.as_ref().unwrap()["additions"], 1);
        assert_eq!(output.structured.as_ref().unwrap()["deletions"], 0);
        let checkpoint = output
            .structured
            .as_ref()
            .and_then(|value| value.get("checkpoint"))
            .and_then(serde_json::Value::as_str)
            .expect("checkpoint id is returned");
        let store = CheckpointStore::new(workspace.path(), 128).expect("store opens");
        store
            .decide(checkpoint, CheckpointDecision::Reject)
            .expect("checkpoint rewinds");
        assert!(!workspace.path().join("notes.txt").exists());
    }

    #[test]
    fn write_and_edit_tools_record_turn_checkpoints_that_restore() {
        let workspace = TempWorkspace::new();
        fs::write(workspace.path().join("notes.txt"), "original\n").expect("fixture is written");
        let session = workspace.path().join(".crumb/sessions/crumb/s1");
        fs::create_dir_all(&session).expect("session folder");
        let turns = crate::TurnCheckpoints::default();
        let mut tools = ToolHost::default();
        super::register_workspace_write_tool_with_rewind(
            &mut tools,
            workspace.path(),
            WorkspaceWriteLimits {
                max_file_bytes: 128,
            },
            turns.clone(),
        )
        .expect("write tools are registered");
        turns
            .begin(workspace.path(), &session)
            .expect("turn begins");
        for (name, arguments) in [
            (
                "edit_file",
                json!({"path":"notes.txt","old_text":"original","new_text":"edited"}),
            ),
            ("write_file", json!({"path":"new.txt","content":"created"})),
        ] {
            let output = tools
                .call(
                    name,
                    &arguments,
                    AgentMode::Auto,
                    &AllowOnce,
                    &CancellationToken::default(),
                )
                .expect("approved call succeeds");
            assert!(!output.is_error, "{}", output.text);
        }
        turns.finish(true, Vec::new()).expect("turn finishes");
        let report = crate::restore_code(workspace.path(), &session, 1).expect("restored");
        assert_eq!(report.restored.len(), 1);
        assert_eq!(report.moved_aside.len(), 1);
        assert_eq!(
            fs::read_to_string(workspace.path().join("notes.txt")).expect("readable"),
            "original\n"
        );
        assert!(!workspace.path().join("new.txt").exists());
    }

    #[test]
    fn approved_write_reports_changed_line_counts() {
        let workspace = TempWorkspace::new();
        fs::write(
            workspace.path().join("notes.txt"),
            "same\nold one\nunchanged middle\nold two\ntail\n",
        )
        .expect("fixture is written");
        let output = write_host(workspace.path())
            .call(
                "write_file",
                &json!({"path":"notes.txt","content":"same\nnew one\nunchanged middle\nnew two\ntail\n"}),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("approved write succeeds");
        let structured = output.structured.expect("edit metadata is returned");
        assert_eq!(structured["path"], "notes.txt");
        assert_eq!(structured["additions"], 2);
        assert_eq!(structured["deletions"], 2);
        assert!(output.text.contains("(+2 -2)"));
    }

    #[test]
    fn approved_edit_replaces_one_unique_block_and_is_rewindable() {
        let workspace = TempWorkspace::new();
        fs::write(
            workspace.path().join("notes.txt"),
            "alpha\nold value\nomega\n",
        )
        .expect("fixture is written");
        let output = write_host(workspace.path())
            .call(
                "edit_file",
                &json!({
                    "path":"notes.txt",
                    "old_text":"old value",
                    "new_text":"new value"
                }),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("approved edit succeeds");
        assert!(!output.is_error);
        assert_eq!(
            fs::read_to_string(workspace.path().join("notes.txt")).expect("edited file is read"),
            "alpha\nnew value\nomega\n"
        );
        let structured = output.structured.expect("edit metadata is returned");
        assert_eq!(structured["path"], "notes.txt");
        assert_eq!(structured["additions"], 1);
        assert_eq!(structured["deletions"], 1);
        assert_eq!(structured["replacements"], 1);
        assert_eq!(
            structured["before_sha256"],
            sha256(b"alpha\nold value\nomega\n")
        );
        assert_eq!(
            structured["after_sha256"],
            sha256(b"alpha\nnew value\nomega\n")
        );
        assert!(output.text.contains("edited notes.txt (+1 -1)"));

        let checkpoint = structured["checkpoint"]
            .as_str()
            .expect("checkpoint id is returned");
        CheckpointStore::new(workspace.path(), 128)
            .expect("store opens")
            .decide(checkpoint, CheckpointDecision::Reject)
            .expect("checkpoint rewinds");
        assert_eq!(
            fs::read_to_string(workspace.path().join("notes.txt")).expect("rewound file is read"),
            "alpha\nold value\nomega\n"
        );
    }

    #[test]
    fn edit_requires_workspace_write_approval() {
        let workspace = TempWorkspace::new();
        fs::write(workspace.path().join("notes.txt"), "before").expect("fixture is written");
        let error = write_host(workspace.path())
            .call(
                "edit_file",
                &json!({"path":"notes.txt","old_text":"before","new_text":"after"}),
                AgentMode::Auto,
                &DenyAllApprovals,
                &CancellationToken::default(),
            )
            .expect_err("unapproved edit is denied");
        assert_eq!(error.kind, ToolCallErrorKind::Denied);
        assert_eq!(
            fs::read_to_string(workspace.path().join("notes.txt")).expect("fixture is read"),
            "before"
        );
    }

    #[test]
    fn edit_rejects_ambiguous_or_stale_old_text_without_mutation() {
        let workspace = TempWorkspace::new();
        let path = workspace.path().join("notes.txt");
        fs::write(&path, "same\nmiddle\nsame\n").expect("fixture is written");
        let host = write_host(workspace.path());
        let ambiguous = host
            .call(
                "edit_file",
                &json!({"path":"notes.txt","old_text":"same","new_text":"changed"}),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("expected edit conflict is tool output");
        assert!(ambiguous.is_error);
        assert!(ambiguous.text.contains("matches more than once"));

        let stale = host
            .call(
                "edit_file",
                &json!({"path":"notes.txt","old_text":"missing","new_text":"changed"}),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("expected edit conflict is tool output");
        assert!(stale.is_error);
        assert!(stale.text.contains("old_text was not found"));
        assert_eq!(
            fs::read_to_string(path).expect("fixture is read"),
            "same\nmiddle\nsame\n"
        );
    }

    #[test]
    fn edit_honors_the_optional_full_file_digest() {
        let workspace = TempWorkspace::new();
        let path = workspace.path().join("notes.txt");
        fs::write(&path, "before").expect("fixture is written");
        let host = write_host(workspace.path());
        let mismatch = host
            .call(
                "edit_file",
                &json!({
                    "path":"notes.txt",
                    "old_text":"before",
                    "new_text":"after",
                    "expected_sha256":"0000000000000000000000000000000000000000000000000000000000000000"
                }),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("digest mismatch is tool output");
        assert!(mismatch.is_error);
        assert!(mismatch.text.contains("does not match"));
        assert_eq!(
            fs::read_to_string(&path).expect("fixture is read"),
            "before"
        );

        let output = host
            .call(
                "edit_file",
                &json!({
                    "path":"notes.txt",
                    "old_text":"before",
                    "new_text":"after",
                    "expected_sha256":sha256(b"before").to_ascii_uppercase()
                }),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("matching digest permits the edit");
        assert!(!output.is_error);
        assert_eq!(
            fs::read_to_string(path).expect("edited file is read"),
            "after"
        );
    }

    #[test]
    fn edit_rejects_binary_missing_oversized_and_escaping_targets() {
        let workspace = TempWorkspace::new();
        fs::write(workspace.path().join("binary.bin"), [0xff, 0x00])
            .expect("binary fixture is written");
        fs::write(workspace.path().join("large.txt"), "a".repeat(128))
            .expect("large fixture is written");
        let host = write_host(workspace.path());
        for (arguments, expected) in [
            (
                json!({"path":"binary.bin","old_text":"x","new_text":"y"}),
                "not valid UTF-8",
            ),
            (
                json!({"path":"missing.txt","old_text":"x","new_text":"y"}),
                "does not exist",
            ),
            (
                json!({"path":"large.txt","old_text":"a","new_text":"longer"}),
                "matches more than once",
            ),
            (
                json!({
                    "path":"large.txt",
                    "old_text":"a".repeat(128),
                    "new_text":"a".repeat(129)
                }),
                "edit text exceeds",
            ),
            (
                json!({"path":"../outside.txt","old_text":"x","new_text":"y"}),
                "safe workspace-relative",
            ),
        ] {
            let output = host
                .call(
                    "edit_file",
                    &arguments,
                    AgentMode::Auto,
                    &AllowOnce,
                    &CancellationToken::default(),
                )
                .expect("expected refusal is tool output");
            assert!(output.is_error);
            assert!(output.text.contains(expected), "{}", output.text);
        }
    }

    #[cfg(unix)]
    #[test]
    fn edit_preserves_existing_file_permissions_and_rejects_symlinks() {
        use std::os::unix::fs::{PermissionsExt, symlink};

        let workspace = TempWorkspace::new();
        let script = workspace.path().join("script.sh");
        fs::write(&script, "echo old\n").expect("fixture is written");
        fs::set_permissions(&script, fs::Permissions::from_mode(0o751))
            .expect("fixture permissions are set");
        symlink(&script, workspace.path().join("linked.sh")).expect("symlink is created");
        let host = write_host(workspace.path());
        let linked = host
            .call(
                "edit_file",
                &json!({"path":"linked.sh","old_text":"old","new_text":"new"}),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("expected symlink refusal is tool output");
        assert!(linked.is_error);
        assert!(linked.text.contains("symlink"));

        let output = host
            .call(
                "edit_file",
                &json!({"path":"script.sh","old_text":"old","new_text":"new"}),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("approved edit succeeds");
        assert!(!output.is_error);
        assert_eq!(
            fs::metadata(script)
                .expect("edited metadata is read")
                .permissions()
                .mode()
                & 0o777,
            0o751
        );
    }

    #[test]
    fn sensitive_write_is_rejected_before_mutation() {
        let workspace = TempWorkspace::new();
        let output = write_host(workspace.path())
            .call(
                "write_file",
                &json!({"path":".env.local","content":"TOKEN=secret"}),
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("expected write refusal is tool output");
        assert!(output.is_error);
        assert!(!workspace.path().join(".env.local").exists());
    }

    /// A workspace, one added directory beside it, and a sibling folder that
    /// was not added. Paths are canonical.
    fn added_layout() -> (TempWorkspace, PathBuf, PathBuf, PathBuf) {
        let base = TempWorkspace::new();
        let root = fs::canonicalize(base.path()).expect("canonical base");
        for folder in ["app", "library", "sibling"] {
            fs::create_dir(root.join(folder)).expect("folder is created");
        }
        fs::write(root.join("library/lib.rs"), "pub fn shared() {}\n").expect("library file");
        fs::write(root.join("sibling/secret.txt"), "not added").expect("sibling file");
        let (app, library, sibling) =
            (root.join("app"), root.join("library"), root.join("sibling"));
        (base, app, library, sibling)
    }

    fn call(host: &ToolHost, tool: &str, arguments: &serde_json::Value) -> crumb_agent::ToolOutput {
        host.call(
            tool,
            arguments,
            AgentMode::Auto,
            &AllowOnce,
            &CancellationToken::default(),
        )
        .expect("path errors are tool output")
    }

    #[test]
    fn read_tools_accept_added_directories_and_still_refuse_siblings() {
        let (_base, app, library, sibling) = added_layout();
        let mut host = ToolHost::default();
        super::register_workspace_read_tools_with_dirs(
            &mut host,
            &app,
            std::slice::from_ref(&library),
            WorkspaceToolLimits {
                max_output_bytes: 256,
                max_directory_entries: 8,
            },
        )
        .expect("read tools are registered");
        let path = library.join("lib.rs").display().to_string();
        let output = call(&host, "read_file", &json!({ "path": path }));
        assert!(!output.is_error, "{}", output.text);
        assert!(output.text.contains("pub fn shared()"));
        let listing = call(&host, "list_directory", &json!({ "path": library }));
        assert!(listing.text.contains("lib.rs"), "{}", listing.text);

        for escape in [
            sibling.join("secret.txt").display().to_string(),
            "../sibling/secret.txt".to_owned(),
            library.join("../sibling/secret.txt").display().to_string(),
        ] {
            let output = call(&host, "read_file", &json!({ "path": escape }));
            assert!(output.is_error, "{escape} must be refused");
            assert!(output.text.starts_with("path escapes the workspace"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_cannot_escape_an_added_directory() {
        use std::os::unix::fs::symlink;

        let (_base, app, library, sibling) = added_layout();
        symlink(sibling.join("secret.txt"), library.join("escape")).expect("file link");
        symlink(&sibling, library.join("outside")).expect("folder link");
        let mut host = ToolHost::default();
        super::register_workspace_read_tools_with_dirs(
            &mut host,
            &app,
            std::slice::from_ref(&library),
            WorkspaceToolLimits {
                max_output_bytes: 256,
                max_directory_entries: 8,
            },
        )
        .expect("read tools are registered");
        super::register_workspace_write_tool_with_dirs(
            &mut host,
            &app,
            std::slice::from_ref(&library),
            WorkspaceWriteLimits {
                max_file_bytes: 128,
            },
            crate::TurnCheckpoints::default(),
        )
        .expect("write tools are registered");
        let read = call(
            &host,
            "read_file",
            &json!({ "path": library.join("escape") }),
        );
        assert!(read.is_error);
        assert!(read.text.starts_with("path escapes the workspace"));
        let write = call(
            &host,
            "write_file",
            &json!({ "path": library.join("outside/new.txt"), "content": "x" }),
        );
        assert!(write.is_error, "{}", write.text);
        assert!(!sibling.join("new.txt").exists());
        let link = call(
            &host,
            "write_file",
            &json!({ "path": library.join("escape"), "content": "x" }),
        );
        assert!(link.is_error, "{}", link.text);
        assert_eq!(
            fs::read_to_string(sibling.join("secret.txt")).expect("sibling"),
            "not added"
        );
    }

    #[test]
    fn write_tools_edit_added_directories_with_their_own_checkpoints() {
        let (_base, app, library, sibling) = added_layout();
        let mut host = ToolHost::default();
        super::register_workspace_write_tool_with_dirs(
            &mut host,
            &app,
            std::slice::from_ref(&library),
            WorkspaceWriteLimits {
                max_file_bytes: 128,
            },
            crate::TurnCheckpoints::default(),
        )
        .expect("write tools are registered");

        let target = library.join("lib.rs");
        let output = call(
            &host,
            "edit_file",
            &json!({ "path": target, "old_text": "shared", "new_text": "common" }),
        );
        assert!(!output.is_error, "{}", output.text);
        assert!(
            output.text.contains(&target.display().to_string()),
            "added files are named by their full path: {}",
            output.text
        );
        assert_eq!(
            fs::read_to_string(&target).expect("edited"),
            "pub fn common() {}\n"
        );
        let checkpoints = CheckpointStore::new(&library, 128)
            .expect("store")
            .list()
            .expect("list");
        assert_eq!(checkpoints.len(), 1);
        assert_eq!(checkpoints[0].file.path, Path::new("lib.rs"));

        let refused = [
            json!({ "path": sibling.join("new.txt"), "content": "x" }),
            json!({ "path": app.join("inside.txt"), "content": "x" }),
            json!({ "path": library.join(".git/config"), "content": "x" }),
            json!({ "path": library.join("../sibling/new.txt"), "content": "x" }),
        ];
        for arguments in refused {
            let output = call(&host, "write_file", &arguments);
            assert!(output.is_error, "{arguments} must be refused");
        }
        assert!(!sibling.join("new.txt").exists());
        assert!(!app.join("inside.txt").exists());

        let relative = call(
            &host,
            "write_file",
            &json!({ "path": "inside.txt", "content": "x" }),
        );
        assert!(!relative.is_error, "{}", relative.text);
        assert!(app.join("inside.txt").exists());
    }

    const NOTEBOOK: &str = r#"{
 "cells": [
  {
   "cell_type": "code",
   "execution_count": 2,
   "metadata": {},
   "outputs": [
    {
     "name": "stdout",
     "output_type": "stream",
     "text": [
      "2\n"
     ]
    }
   ],
   "source": [
    "print(1 + 1)"
   ]
  }
 ],
 "metadata": {},
 "nbformat": 4,
 "nbformat_minor": 4
}
"#;

    fn notebook_host(workspace: &Path) -> ToolHost {
        let mut host = ToolHost::default();
        register_workspace_read_tools(
            &mut host,
            workspace,
            WorkspaceToolLimits {
                max_output_bytes: 64 * 1024,
                max_directory_entries: 8,
            },
        )
        .expect("read tools are registered");
        register_workspace_write_tool(
            &mut host,
            workspace,
            WorkspaceWriteLimits {
                max_file_bytes: 64 * 1024,
            },
        )
        .expect("write tools are registered");
        host
    }

    #[test]
    fn notebooks_read_as_cells_unless_raw_is_asked() {
        let workspace = TempWorkspace::new();
        fs::write(workspace.path().join("nb.ipynb"), NOTEBOOK).expect("fixture is written");
        let host = notebook_host(workspace.path());
        let read = |arguments: serde_json::Value| {
            host.call(
                "read_file",
                &arguments,
                AgentMode::Auto,
                &DenyAllApprovals,
                &CancellationToken::default(),
            )
            .expect("read-only call is authorized")
        };
        let cells = read(json!({"path":"nb.ipynb"}));
        assert!(!cells.is_error, "{}", cells.text);
        assert!(
            cells
                .text
                .contains("[cell 0] code · In [2]\nprint(1 + 1)\n[output: stdout]\n2\n"),
            "{}",
            cells.text
        );
        assert!(!cells.text.contains("\"cell_type\""));
        let raw = read(json!({"path":"nb.ipynb","raw":true}));
        assert!(
            raw.text.contains("1\t{\n2\t \"cells\": [\n"),
            "{}",
            raw.text
        );
        let short = read(json!({"path":"nb.ipynb","limit_bytes":120}));
        assert!(short.text.len() <= 120, "{}", short.text);
        assert!(short.text.starts_with("path: nb.ipynb\n"), "{}", short.text);
        assert!(short.text.ends_with("offset_bytes]"), "{}", short.text);
    }

    #[test]
    fn notebook_edits_are_approved_checkpointed_and_rewindable() {
        let workspace = TempWorkspace::new();
        let path = workspace.path().join("nb.ipynb");
        fs::write(&path, NOTEBOOK).expect("fixture is written");
        let host = notebook_host(workspace.path());
        let edit = json!({"path":"nb.ipynb","cell_index":0,"new_source":"print(3)"});
        let denied = host
            .call(
                "notebook_edit",
                &edit,
                AgentMode::Auto,
                &DenyAllApprovals,
                &CancellationToken::default(),
            )
            .expect_err("notebook edits need approval");
        assert_eq!(denied.kind, ToolCallErrorKind::Denied);
        assert_eq!(fs::read_to_string(&path).expect("readable"), NOTEBOOK);

        let output = host
            .call(
                "notebook_edit",
                &edit,
                AgentMode::Auto,
                &AllowOnce,
                &CancellationToken::default(),
            )
            .expect("approved edit succeeds");
        assert!(!output.is_error, "{}", output.text);
        assert!(
            output
                .text
                .starts_with("replaced cell 0 (code) in nb.ipynb")
        );
        let edited = fs::read_to_string(&path).expect("readable");
        assert!(edited.contains("\"execution_count\": null"), "{edited}");
        assert!(edited.contains("\"outputs\": [],"), "{edited}");
        assert!(edited.contains("\"print(3)\""), "{edited}");
        let structured = output.structured.expect("edit metadata is returned");
        assert_eq!(structured["cell_index"], 0);
        let checkpoint = structured["checkpoint"].as_str().expect("checkpoint id");
        CheckpointStore::new(workspace.path(), 64 * 1024)
            .expect("store opens")
            .decide(checkpoint, CheckpointDecision::Reject)
            .expect("checkpoint rewinds");
        assert_eq!(fs::read_to_string(&path).expect("readable"), NOTEBOOK);
    }

    #[test]
    fn notebook_edits_stay_in_the_workspace_and_on_notebooks() {
        let workspace = TempWorkspace::new();
        fs::write(workspace.path().join("notes.txt"), "text").expect("fixture is written");
        let host = notebook_host(workspace.path());
        for (path, message) in [
            ("../outside.ipynb", "safe workspace-relative"),
            (".git/nb.ipynb", "safe workspace-relative"),
            ("notes.txt", "only edits .ipynb"),
            ("missing.ipynb", "does not exist"),
        ] {
            let output = host
                .call(
                    "notebook_edit",
                    &json!({"path":path,"cell_index":0,"new_source":"x"}),
                    AgentMode::Auto,
                    &AllowOnce,
                    &CancellationToken::default(),
                )
                .expect("expected refusals are tool output");
            assert!(output.is_error, "{path}");
            assert!(output.text.contains(message), "{path}: {}", output.text);
        }
    }
}
