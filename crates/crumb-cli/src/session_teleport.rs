//! Moving a session between Crumb's surfaces.
//!
//! `crumb --teleport <source>` imports a session file (or, given a
//! chat.elixpo session id, fetches one with the chat.elixpo sign-in) through
//! [`session_file::import_session`], so the session gets a new id and the
//! file's mode is never used, and the caller then continues it like
//! `crumb --resume <id>`. `crumb session open --vscode <id>` and
//! `/session vscode [id]` hand a session to the VS Code extension through a
//! `vscode://` link.
//!
//! Everything in a session file is untrusted. It cannot change permissions,
//! and a git branch it names is only fetched and checked out after the
//! person agrees.

use std::ffi::OsString;
use std::fs;
use std::io::{self, BufRead, IsTerminal, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use crumb_agent::SessionId;
use crumb_auth::SecretString;

use crate::chat_elixpo;
use crate::session_file::{self, MAX_FILE_BYTES, SessionFile, WorkspaceInfo};

pub(crate) const TELEPORT_USAGE: &str =
    "usage: crumb --teleport <chat session id | file | - | https://…>";

/// The VS Code extension's `publisher.name` from `editors/vscode/package.json`.
/// VS Code hands `vscode://<publisher>.<name>/…` links to that extension.
pub(crate) const VSCODE_EXTENSION_ID: &str = "elixpo.crumb-agent";

const MAX_REDIRECTS: usize = 5;
const MAX_BRANCH_BYTES: usize = 200;

/// Where `crumb --teleport` reads a session file from.
#[derive(Debug, Eq, PartialEq)]
pub(crate) enum TeleportSource {
    File(PathBuf),
    Stdin,
    /// An `https://` URL, checked when parsed.
    Url(String),
}

impl TeleportSource {
    /// How the source is named in messages. A URL loses its query, which
    /// could hold a signed token.
    fn describe(&self) -> String {
        match self {
            Self::File(path) => path.display().to_string(),
            Self::Stdin => "standard input".to_owned(),
            Self::Url(url) => url::Url::parse(url).map_or_else(
                |_| "the URL".to_owned(),
                |url| {
                    format!(
                        "https://{}{}",
                        url.host_str().unwrap_or_default(),
                        url.path()
                    )
                },
            ),
        }
    }
}

/// `crumb --teleport <source>` or `crumb --teleport=<source>`; `None` for
/// any other command line.
pub(crate) fn parse_teleport_argument(arguments: &[OsString]) -> Result<Option<TeleportSource>> {
    let text = match arguments {
        [flag, source] if flag == "--teleport" => source
            .to_str()
            .context("the teleport source must be valid UTF-8")?,
        [flag] if flag == "--teleport" => bail!("{TELEPORT_USAGE}"),
        [flag] => match flag
            .to_str()
            .and_then(|flag| flag.strip_prefix("--teleport="))
        {
            Some(source) => source,
            None => return Ok(None),
        },
        _ => return Ok(None),
    };
    parse_source(text).map(Some)
}

/// A file path, `-` for standard input, or an `https://` URL. Any other
/// scheme is refused, as is a URL that carries a user name or password.
pub(crate) fn parse_source(text: &str) -> Result<TeleportSource> {
    let text = text.trim();
    if text.is_empty() {
        bail!("{TELEPORT_USAGE}");
    }
    if text == "-" {
        return Ok(TeleportSource::Stdin);
    }
    let Some((scheme, _)) = text.split_once("://") else {
        return Ok(TeleportSource::File(PathBuf::from(text)));
    };
    if !scheme.eq_ignore_ascii_case("https") {
        bail!("crumb --teleport only downloads https:// links; refused {scheme}://");
    }
    let url = url::Url::parse(text).context("the teleport link is not a valid URL")?;
    if url.host_str().is_none_or(str::is_empty) {
        bail!("the teleport link has no host");
    }
    if !url.username().is_empty() || url.password().is_some() {
        bail!("the teleport link must not contain a user name or password");
    }
    Ok(TeleportSource::Url(url.into()))
}

/// The credentials teleport sends when it downloads `url`: the chat.elixpo
/// token, and only when `url` is on the chat.elixpo origin (see
/// `docs/development/teleport-contract.md`). Every other host gets no
/// credentials. The download sends it as `Authorization: Bearer <token>`; it
/// is never printed or saved.
pub(crate) fn teleport_auth(url: &url::Url) -> Option<SecretString> {
    let origin = chat_elixpo::ChatOrigin::production();
    let store = chat_elixpo::TokenStore::default_store().ok()?;
    chat_elixpo::token_for_url(&origin, &store, url)
}

/// Reads at most `cap` bytes, refusing anything longer.
pub(crate) fn read_capped(reader: impl Read, cap: u64) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .take(cap.saturating_add(1))
        .read_to_end(&mut bytes)
        .context("failed to read the session file")?;
    if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > cap {
        bail!("{}", too_large(cap));
    }
    Ok(bytes)
}

fn too_large(cap: u64) -> String {
    const MIB: u64 = 1024 * 1024;
    if cap >= MIB && cap.is_multiple_of(MIB) {
        format!(
            "the session file is larger than {} MiB; Crumb does not import it",
            cap / MIB
        )
    } else {
        format!("the session file is larger than {cap} bytes; Crumb does not import it")
    }
}

/// Downloads a session file over HTTPS. Redirects are followed only to
/// other `https://` links, at most five times. A download that carries the
/// chat.elixpo token follows redirects only within the chat.elixpo origin.
fn download(url: &str) -> Result<Vec<u8>> {
    let parsed = url::Url::parse(url).context("the teleport link is not a valid URL")?;
    let token = teleport_auth(&parsed);
    let guard = token.is_some().then(chat_elixpo::ChatOrigin::production);
    let client = reqwest::blocking::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= MAX_REDIRECTS {
                attempt.error("too many redirects")
            } else if attempt.url().scheme() != "https" {
                attempt.error("redirect away from https")
            } else if guard
                .as_ref()
                .is_some_and(|origin| !origin.allows(attempt.url()))
            {
                attempt.error("redirect away from chat.elixpo")
            } else {
                attempt.follow()
            }
        }))
        .build()
        .context("failed to prepare the download")?;
    let mut request = client
        .get(parsed)
        .header(reqwest::header::ACCEPT, "application/json");
    if let Some(token) = &token {
        request = request.bearer_auth(token.expose());
    }
    // Errors drop the URL, whose query could hold a signed token.
    let response = request
        .send()
        .map_err(|error| anyhow!("could not download the session: {}", error.without_url()))?
        .error_for_status()
        .map_err(|error| anyhow!("the server refused the download: {}", error.without_url()))?;
    if response
        .content_length()
        .is_some_and(|length| length > MAX_FILE_BYTES)
    {
        bail!("{}", too_large(MAX_FILE_BYTES));
    }
    read_capped(response, MAX_FILE_BYTES)
}

/// Reads and checks the session file a source names.
fn load(source: &TeleportSource, cwd: &Path, stdin: &mut dyn BufRead) -> Result<SessionFile> {
    match source {
        TeleportSource::File(path) => match chat_elixpo::chat_session_id(source, cwd) {
            Some(id) => session_file::parse_session_file(&chat_elixpo::fetch_export_by_id(&id)?),
            None => session_file::read_session_file(&cwd.join(path)),
        },
        TeleportSource::Stdin => {
            session_file::parse_session_file(&read_capped(stdin, MAX_FILE_BYTES)?)
        }
        TeleportSource::Url(url) => session_file::parse_session_file(&download(url)?),
    }
}

/// `crumb --teleport`: when the command line asks for it, imports the
/// session and returns its new id for the interactive terminal to resume.
pub(crate) fn from_command_line() -> Result<Option<String>> {
    let arguments = std::env::args_os().skip(1).collect::<Vec<_>>();
    let Some(source) = parse_teleport_argument(&arguments)? else {
        return Ok(None);
    };
    // Standard input that held the file cannot also answer a question.
    let interactive = source != TeleportSource::Stdin && io::stdin().is_terminal();
    let cwd = std::env::current_dir().context("failed to read the current folder")?;
    let id = teleport(
        &source,
        &cwd,
        &mut io::stdin().lock(),
        interactive,
        &mut io::stdout().lock(),
    )?;
    if let Ok(workspace) = fs::canonicalize(&cwd) {
        crate::sessions_view::record_workspace(&workspace);
    }
    Ok(Some(id.as_str().to_owned()))
}

/// Imports a session from `source` into `cwd` and reports it. With
/// `interactive`, offers to fetch and switch to the session's git branch.
pub(crate) fn teleport(
    source: &TeleportSource,
    cwd: &Path,
    input: &mut dyn BufRead,
    interactive: bool,
    writer: &mut dyn Write,
) -> Result<SessionId> {
    let file = load(source, cwd, input)?;
    let imported = session_file::import_session(cwd, &file, false)?;
    let workspace =
        fs::canonicalize(cwd).with_context(|| format!("failed to resolve `{}`", cwd.display()))?;
    let id = imported.id;
    let folder = crate::agent_runtime::session_root(&workspace).join(id.as_str());
    let described = chat_elixpo::chat_session_id(source, cwd).map_or_else(
        || source.describe(),
        |id| format!("chat.elixpo session {id}"),
    );
    writeln!(
        writer,
        "◆ Teleported {described} into session {}",
        id.as_str()
    )?;
    writeln!(writer, "  Saved in {}", folder.display())?;
    let turns = file
        .conversation
        .as_ref()
        .map_or(0, |saved| saved.turns.len());
    writeln!(
        writer,
        "  {turns} conversation turns, {} tasks",
        file.tasks.len()
    )?;
    if let Some(summary) = file
        .conversation
        .as_ref()
        .and_then(|saved| saved.summary.as_deref())
        .map(summary_lines)
        .filter(|lines| !lines.is_empty())
    {
        // The summary says what the file leaves out, such as changes that
        // exist only on the website, so it is always shown.
        writeln!(writer, "  Summary from the session:")?;
        for line in summary {
            writeln!(writer, "    {line}")?;
        }
    }
    if imported.skipped_events > 0 {
        writeln!(
            writer,
            "  Left out {} journal events this Crumb does not use",
            imported.skipped_events
        )?;
    }
    for notice in &file.notices {
        writeln!(writer, "  {notice}")?;
    }
    if let Some(mode) = file
        .session
        .mode
        .as_deref()
        .filter(|mode| matches!(*mode, "auto" | "negotiate" | "plan"))
    {
        writeln!(
            writer,
            "  The session was in {mode} mode there; this folder's own mode applies here."
        )?;
    }
    let (local_branch, local_commit) = session_file::git_head(&workspace);
    let local_origin = session_file::git_origin(&workspace);
    if let Some(warning) = remote_mismatch(&file.session.workspace, local_origin.as_deref()) {
        writeln!(writer, "  {warning}")?;
    }
    let check = branch_check(
        &file.session.workspace,
        local_branch.as_deref(),
        local_commit.as_deref(),
    );
    report_branch(check, &workspace, input, interactive, writer)?;
    writeln!(writer, "  Later: crumb --resume {}", id.as_str())?;
    Ok(id)
}

/// The session summary as lines safe to print: no control or
/// direction-changing characters, at most 20 lines of 300 characters.
fn summary_lines(summary: &str) -> Vec<String> {
    const MAX_LINES: usize = 20;
    let mut lines = summary
        .lines()
        .map(chat_elixpo::clean)
        .map(|line| line.trim().to_owned())
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>();
    if lines.len() > MAX_LINES {
        lines.truncate(MAX_LINES);
        lines.push("…".to_owned());
    }
    lines
}

/// How the folder's git position compares with the session file's.
#[derive(Debug, Eq, PartialEq)]
pub(crate) enum BranchCheck {
    /// The file names no branch Crumb will use, or the folder matches it.
    Nothing,
    /// The file names a branch, but the folder is not a git checkout.
    NotARepository { branch: String },
    /// The folder is on the file's branch, at another commit.
    OtherCommit { branch: String, commit: String },
    /// The folder is on another branch, or none.
    OtherBranch {
        branch: String,
        commit: Option<String>,
    },
}

/// Compares the file's branch and commit with the folder's. A branch or
/// commit that is not plainly safe to pass to git is ignored.
pub(crate) fn branch_check(
    file: &WorkspaceInfo,
    local_branch: Option<&str>,
    local_commit: Option<&str>,
) -> BranchCheck {
    let Some(branch) = file.git_branch.as_deref().filter(|name| safe_branch(name)) else {
        return BranchCheck::Nothing;
    };
    let commit = file
        .git_commit
        .as_deref()
        .filter(|commit| safe_commit(commit))
        .map(str::to_ascii_lowercase);
    let branch = branch.to_owned();
    let Some(local_commit) = local_commit else {
        return BranchCheck::NotARepository { branch };
    };
    if local_branch != Some(branch.as_str()) {
        return BranchCheck::OtherBranch { branch, commit };
    }
    match commit {
        Some(commit) if !local_commit.to_ascii_lowercase().starts_with(&commit) => {
            BranchCheck::OtherCommit { branch, commit }
        }
        _ => BranchCheck::Nothing,
    }
}

/// A warning when the session's `git_remote` names another repository than
/// this folder's `origin`. Nothing is changed either way. No warning when
/// either side is missing or cannot be read.
pub(crate) fn remote_mismatch(file: &WorkspaceInfo, local_origin: Option<&str>) -> Option<String> {
    let remote = file.git_remote.as_deref()?;
    let origin = local_origin?;
    let expected = normalize_remote_url(remote)?;
    if normalize_remote_url(origin)? == expected {
        return None;
    }
    Some(format!(
        "This session came from {remote}, but this folder's origin is {}.",
        printable_remote(origin)
    ))
}

/// Normalises a git remote URL so that https, ssh and scp-style spellings of
/// one repository compare equal: `host/owner/repo`, lowercased, without
/// scheme, credentials, port, trailing slash or `.git` suffix.
///
/// The same rules as `normalize_remote_url` in the memory store (#667);
/// use that one once it is merged.
pub(crate) fn normalize_remote_url(url: &str) -> Option<String> {
    let url = url.trim();
    if url.is_empty() {
        return None;
    }
    let (host, path) = if let Some((_, rest)) = url.split_once("://") {
        let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
        let host = authority
            .rsplit_once('@')
            .map_or(authority, |(_, host)| host);
        let host = host.split_once(':').map_or(host, |(host, _)| host);
        (host, path)
    } else if let Some((authority, path)) = url.split_once(':')
        && !authority.contains('/')
        && authority.len() > 1
    {
        let host = authority
            .rsplit_once('@')
            .map_or(authority, |(_, host)| host);
        (host, path)
    } else {
        ("local", url)
    };
    let path = path.trim_matches('/');
    let path = path
        .strip_suffix(".git")
        .unwrap_or(path)
        .trim_end_matches('/');
    if host.is_empty() || path.is_empty() {
        return None;
    }
    Some(format!("{host}/{path}").to_lowercase())
}

/// The local origin as it may be printed: a URL loses its user name,
/// password, query and fragment, which could hold a token.
fn printable_remote(origin: &str) -> String {
    let origin = origin.trim();
    if !origin.contains("://") {
        return origin.to_owned();
    }
    match url::Url::parse(origin) {
        Ok(mut url) => {
            let _ = url.set_username("");
            let _ = url.set_password(None);
            url.set_query(None);
            url.set_fragment(None);
            url.into()
        }
        Err(_) => normalize_remote_url(origin).unwrap_or_else(|| "an unreadable URL".to_owned()),
    }
}

/// Whether `name` ends in `.lock`, in any letter case, which git reserves.
fn ends_with_lock(name: &str) -> bool {
    const SUFFIX: &[u8] = b".lock";
    let bytes = name.as_bytes();
    bytes.len() >= SUFFIX.len() && bytes[bytes.len() - SUFFIX.len()..].eq_ignore_ascii_case(SUFFIX)
}

/// A branch name made only of characters that need no quoting and that git
/// cannot read as an option or a revision expression.
fn safe_branch(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_BRANCH_BYTES
        && !name.starts_with(['-', '/', '.'])
        && !name.ends_with(['/', '.'])
        && !ends_with_lock(name)
        && !name.contains("..")
        && !name.contains("//")
        && name.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.' | '/')
        })
}

fn safe_commit(commit: &str) -> bool {
    (7..=64).contains(&commit.len())
        && commit
            .chars()
            .all(|character| character.is_ascii_hexdigit())
}

fn short(commit: &str) -> &str {
    commit.get(..12).unwrap_or(commit)
}

/// Tells the person how the folder differs from the session's git position,
/// and only when they agree, fetches and switches to the session's branch.
fn report_branch(
    check: BranchCheck,
    workspace: &Path,
    input: &mut dyn BufRead,
    interactive: bool,
    writer: &mut dyn Write,
) -> Result<()> {
    match check {
        BranchCheck::Nothing => {}
        BranchCheck::NotARepository { branch } => writeln!(
            writer,
            "  The session was on git branch {branch}; this folder is not a git checkout."
        )?,
        BranchCheck::OtherCommit { branch, commit } => writeln!(
            writer,
            "  The session was at commit {} of {branch}; this folder is at another commit. \
             `git pull` may bring it up to date.",
            short(&commit)
        )?,
        BranchCheck::OtherBranch { branch, commit } => {
            let at = commit.map(|commit| format!(" at commit {}", short(&commit)));
            writeln!(
                writer,
                "  The session was on git branch {branch}{}; this folder is on another branch.",
                at.unwrap_or_default()
            )?;
            let question = format!("Fetch origin and switch to {branch}? [y/N] ");
            if interactive && confirm(input, writer, &question)? {
                switch_branch(workspace, &branch, writer)?;
            } else {
                writeln!(
                    writer,
                    "  To switch yourself: git fetch origin {branch} && git switch {branch}"
                )?;
            }
        }
    }
    Ok(())
}

/// Asks a yes-or-no question; only `y` or `yes` is yes.
pub(crate) fn confirm(
    input: &mut dyn BufRead,
    writer: &mut dyn Write,
    question: &str,
) -> Result<bool> {
    write!(writer, "  {question}")?;
    writer.flush()?;
    let mut answer = String::new();
    input.read_line(&mut answer)?;
    Ok(matches!(
        answer.trim().to_ascii_lowercase().as_str(),
        "y" | "yes"
    ))
}

/// Runs `git fetch origin <branch>` and `git switch <branch>`. A failure is
/// reported, not returned: the session is already imported.
fn switch_branch(workspace: &Path, branch: &str, writer: &mut dyn Write) -> Result<()> {
    for arguments in [&["fetch", "origin", branch][..], &["switch", branch][..]] {
        let status = Command::new("git")
            .arg("-C")
            .arg(workspace)
            .args(arguments)
            .stdin(Stdio::null())
            .status();
        if !status.is_ok_and(|status| status.success()) {
            writeln!(
                writer,
                "  git could not switch to {branch}; the session is imported, so switch by hand \
                 and resume it."
            )?;
            return Ok(());
        }
    }
    writeln!(writer, "  Switched to {branch}")?;
    Ok(())
}

/// The link that opens a session in the VS Code extension. Both values are
/// percent-encoded; `cwd` goes last so the extension can read it whole.
pub(crate) fn vscode_link(id: &SessionId, workspace: &Path) -> String {
    format!(
        "vscode://{VSCODE_EXTENSION_ID}/session?id={}&cwd={}",
        percent_encode(id.as_str()),
        percent_encode(&workspace.to_string_lossy())
    )
}

fn percent_encode(text: &str) -> String {
    let mut encoded = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(char::from(byte));
        } else {
            const HEX: &[u8; 16] = b"0123456789ABCDEF";
            encoded.push('%');
            encoded.push(char::from(HEX[usize::from(byte >> 4)]));
            encoded.push(char::from(HEX[usize::from(byte & 0x0F)]));
        }
    }
    encoded
}

/// `crumb session open --vscode <id>` and `/session vscode [id]`: opens the
/// session in VS Code and prints the link either way. `id` is `None` when
/// no session was named and none is active.
pub(crate) fn open_in_vscode(cwd: &Path, id: Option<&str>, writer: &mut dyn Write) -> Result<()> {
    let id = id.context("no session is active; name one: /session vscode <id>")?;
    let id = SessionId::new(id)?;
    let workspace =
        fs::canonicalize(cwd).with_context(|| format!("failed to resolve `{}`", cwd.display()))?;
    if !crate::agent_runtime::session_root(&workspace)
        .join(id.as_str())
        .is_dir()
    {
        bail!("session {} does not exist in this folder", id.as_str());
    }
    let link = vscode_link(&id, &workspace);
    if launch_vscode(&link) || crate::device_auth::open_browser(&link) {
        writeln!(writer, "◆ Opening session {} in VS Code", id.as_str())?;
    } else {
        writeln!(
            writer,
            "◇ Could not start VS Code; open this link with the Crumb extension installed:"
        )?;
    }
    writeln!(writer, "  {link}")?;
    Ok(())
}

/// `code --open-url <link>`, when the `code` command exists.
fn launch_vscode(link: &str) -> bool {
    match Command::new("code")
        .args(["--open-url", link])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(mut child) => {
            thread::spawn(move || {
                let _ = child.wait();
            });
            true
        }
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;
    use std::fs;
    use std::io::Cursor;
    use std::path::{Path, PathBuf};

    use crumb_agent::{SessionId, session_summary};
    use serde_json::json;

    use super::{
        BranchCheck, TeleportSource, branch_check, confirm, parse_source, parse_teleport_argument,
        read_capped, remote_mismatch, report_branch, teleport, vscode_link,
    };
    use crate::session_file::{MAX_FILE_BYTES, WorkspaceInfo};

    fn fixture() -> String {
        json!({
            "format": "crumb-session",
            "version": 1,
            "session": {
                "id": "web-42",
                "label": "From the website",
                "mode": "auto",
                "workspace": {"name": "demo", "git_branch": "fix/build", "git_commit": "c34f28b9d1e0"},
            },
            "conversation": {"turns": [
                {"user": "fix the build", "assistant": "Fixed."},
                {"user": "add a test", "assistant": "Added."},
            ]},
            "tasks": [{"content": "Run the tests", "status": "pending"}],
        })
        .to_string()
    }

    fn workspace_info(branch: Option<&str>, commit: Option<&str>) -> WorkspaceInfo {
        WorkspaceInfo {
            name: None,
            git_branch: branch.map(str::to_owned),
            git_commit: commit.map(str::to_owned),
            git_remote: None,
        }
    }

    fn with_remote(remote: &str) -> WorkspaceInfo {
        WorkspaceInfo {
            git_remote: Some(remote.to_owned()),
            ..workspace_info(None, None)
        }
    }

    #[test]
    fn a_different_origin_is_warned_about() {
        let file = with_remote("https://github.com/elixpo/crumb.elixpo.git");
        for same in [
            "https://github.com/elixpo/crumb.elixpo",
            "git@github.com:elixpo/crumb.elixpo.git",
            "ssh://git@github.com:22/Elixpo/Crumb.Elixpo.git/",
            "https://user:token@github.com/elixpo/crumb.elixpo.git",
        ] {
            assert_eq!(remote_mismatch(&file, Some(same)), None, "{same}");
        }
        let warning = remote_mismatch(
            &file,
            Some("https://me:ghp_secret@github.com/someone/fork.git?x=1"),
        )
        .expect("warns");
        assert_eq!(
            warning,
            "This session came from https://github.com/elixpo/crumb.elixpo.git, but this \
             folder's origin is https://github.com/someone/fork.git."
        );
        assert!(!warning.contains("ghp_secret"));
        assert!(remote_mismatch(&file, Some("git@gitlab.com:elixpo/crumb.elixpo.git")).is_some());
        assert_eq!(remote_mismatch(&file, None), None);
        assert_eq!(
            remote_mismatch(&workspace_info(None, None), Some("git@x.com:a/b.git")),
            None
        );
    }

    #[test]
    fn teleport_reports_a_dropped_git_remote() {
        let workspace = tempfile::tempdir().expect("workspace");
        let file = json!({
            "format": "crumb-session",
            "version": 1,
            "session": {"id": "web-43", "workspace": {"git_remote": "git@github.com:o/r.git"}},
        })
        .to_string();
        let mut output = Vec::new();
        teleport(
            &TeleportSource::Stdin,
            workspace.path(),
            &mut Cursor::new(file.into_bytes()),
            false,
            &mut output,
        )
        .expect("teleports");
        let output = String::from_utf8(output).expect("utf-8");
        assert!(output.contains("Left out session.workspace.git_remote"));
        assert!(!output.contains("git@github.com"));
    }

    #[test]
    fn teleport_from_a_file_restores_the_conversation_under_a_new_id() {
        let workspace = tempfile::tempdir().expect("workspace");
        fs::write(workspace.path().join("session.json"), fixture()).expect("fixture");
        let mut output = Vec::new();
        let id = teleport(
            &TeleportSource::File(PathBuf::from("session.json")),
            workspace.path(),
            &mut Cursor::new(Vec::new()),
            false,
            &mut output,
        )
        .expect("teleports");
        assert_ne!(id.as_str(), "web-42");
        let root = crate::agent_runtime::session_root(
            &fs::canonicalize(workspace.path()).expect("workspace"),
        );
        let folder = root.join(id.as_str());
        let restored = crate::session_resume::load_conversation(&folder).expect("conversation");
        assert_eq!(restored.turns.len(), 2);
        assert_eq!(restored.turns[0].user, "fix the build");
        assert_eq!(
            session_summary(&root, id.as_str()).expect("summary").turns,
            2
        );
        let output = String::from_utf8(output).expect("utf-8");
        assert!(output.contains(&format!("into session {}", id.as_str())));
        assert!(output.contains(&folder.display().to_string()));
        assert!(output.contains("this folder's own mode applies"));
        // The file's mode is reported, never applied.
        assert!(!workspace.path().join(".crumb").join("agent.json").exists());
    }

    #[test]
    fn the_session_summary_is_shown_cleaned() {
        let workspace = tempfile::tempdir().expect("workspace");
        let mut file: serde_json::Value = serde_json::from_str(&fixture()).expect("fixture");
        file["conversation"]["summary"] = serde_json::Value::from(
            "Changes to a.js were not pushed; they exist only on the website.\n\u{1b}[31mred\u{202e}txt",
        );
        let mut output = Vec::new();
        teleport(
            &TeleportSource::Stdin,
            workspace.path(),
            &mut Cursor::new(file.to_string().into_bytes()),
            false,
            &mut output,
        )
        .expect("teleports");
        let output = String::from_utf8(output).expect("utf-8");
        assert!(output.contains("Summary from the session:"));
        assert!(output.contains("    Changes to a.js were not pushed"));
        assert!(output.contains("    [31mredtxt"), "{output}");
        assert!(!output.contains('\u{1b}') && !output.contains('\u{202e}'));
    }

    #[test]
    fn a_chat_session_id_is_told_apart_from_a_file() {
        use crate::chat_elixpo::chat_session_id;

        let workspace = tempfile::tempdir().expect("workspace");
        fs::write(workspace.path().join("notes"), "{}").expect("file");
        let id = |text: &str| {
            chat_session_id(&TeleportSource::File(PathBuf::from(text)), workspace.path())
        };
        assert_eq!(id("web-42_x").as_deref(), Some("web-42_x"));
        assert_eq!(
            id(&"a".repeat(64)).as_deref(),
            Some("a".repeat(64).as_str())
        );
        // A file of that name wins, and anything an id cannot be is a path.
        for path in ["notes", "s.json", "./web-42", "dir/web-42", "web 42", ""] {
            assert_eq!(id(path), None, "{path} was read as an id");
        }
        assert_eq!(id(&"a".repeat(65)), None);
        assert_eq!(
            chat_session_id(&TeleportSource::Stdin, workspace.path()),
            None
        );
        assert_eq!(
            chat_session_id(
                &TeleportSource::Url("https://chat.elixpo.com/s/1".to_owned()),
                workspace.path()
            ),
            None
        );
    }

    #[test]
    fn a_missing_file_that_looks_like_a_chat_id_explains_sign_in() {
        let workspace = tempfile::tempdir().expect("workspace");
        let error = teleport(
            &TeleportSource::File(PathBuf::from("chat-7f3a")),
            workspace.path(),
            &mut Cursor::new(Vec::new()),
            false,
            &mut Vec::new(),
        )
        .expect_err("no such file");
        assert!(error.to_string().contains("sign-in to chat.elixpo"));
    }

    #[test]
    fn teleport_reads_standard_input() {
        let workspace = tempfile::tempdir().expect("workspace");
        let id = teleport(
            &TeleportSource::Stdin,
            workspace.path(),
            &mut Cursor::new(fixture().into_bytes()),
            false,
            &mut Vec::new(),
        )
        .expect("teleports");
        assert!(SessionId::new(id.as_str()).is_ok());
    }

    #[test]
    fn only_https_links_are_downloaded() {
        assert_eq!(
            parse_source("https://chat.elixpo.com/s/1.json").expect("https"),
            TeleportSource::Url("https://chat.elixpo.com/s/1.json".to_owned())
        );
        for refused in [
            "http://chat.elixpo.com/s/1.json",
            "file:///etc/passwd",
            "ftp://example.com/s.json",
            "HTTP://example.com/s.json",
            "https://user:pass@example.com/s.json",
        ] {
            assert!(parse_source(refused).is_err(), "{refused} was accepted");
        }
        assert_eq!(parse_source("-").expect("stdin"), TeleportSource::Stdin);
        assert_eq!(
            parse_source("./s.json").expect("file"),
            TeleportSource::File(PathBuf::from("./s.json"))
        );
        let words = |line: &str| line.split(' ').map(OsString::from).collect::<Vec<_>>();
        assert_eq!(
            parse_teleport_argument(&words("--teleport=-")).expect("parses"),
            Some(TeleportSource::Stdin)
        );
        assert!(parse_teleport_argument(&words("--teleport")).is_err());
        assert_eq!(
            parse_teleport_argument(&words("--resume a")).expect("not ours"),
            None
        );
    }

    #[test]
    fn the_size_cap_applies_to_every_source() {
        assert_eq!(read_capped(&b"12345678"[..], 8).expect("fits"), b"12345678");
        assert!(
            read_capped(&b"123456789"[..], 8)
                .expect_err("too big")
                .to_string()
                .contains("larger than 8 bytes")
        );
        assert!(
            read_capped(std::io::repeat(b' '), MAX_FILE_BYTES)
                .expect_err("too big")
                .to_string()
                .contains("larger than 32 MiB")
        );
    }

    #[test]
    fn branch_checks_compare_branch_and_commit() {
        let commit = "c34f28b9d1e0a7b6f5c4d3e2f1a0b9c8d7e6f5a4";
        let file = workspace_info(Some("fix/build"), Some("C34F28B9D1E0"));
        assert_eq!(
            branch_check(&file, Some("fix/build"), Some(commit)),
            BranchCheck::Nothing
        );
        assert_eq!(
            branch_check(&file, Some("fix/build"), Some("0000000000")),
            BranchCheck::OtherCommit {
                branch: "fix/build".to_owned(),
                commit: "c34f28b9d1e0".to_owned()
            }
        );
        assert_eq!(
            branch_check(&file, Some("main"), Some(commit)),
            BranchCheck::OtherBranch {
                branch: "fix/build".to_owned(),
                commit: Some("c34f28b9d1e0".to_owned())
            }
        );
        assert_eq!(
            branch_check(&file, None, None),
            BranchCheck::NotARepository {
                branch: "fix/build".to_owned()
            }
        );
        assert_eq!(
            branch_check(
                &workspace_info(None, Some(commit)),
                Some("main"),
                Some(commit)
            ),
            BranchCheck::Nothing
        );
        for unsafe_branch in [
            "--upload-pack=x",
            "a..b",
            "a b",
            "a;rm",
            "/abs",
            "x.lock",
            "a@{1}",
        ] {
            assert_eq!(
                branch_check(
                    &workspace_info(Some(unsafe_branch), None),
                    Some("main"),
                    Some(commit)
                ),
                BranchCheck::Nothing,
                "{unsafe_branch} was used"
            );
        }
        assert_eq!(
            branch_check(
                &workspace_info(Some("dev"), Some("not-hex")),
                Some("main"),
                Some(commit)
            ),
            BranchCheck::OtherBranch {
                branch: "dev".to_owned(),
                commit: None
            }
        );
    }

    #[test]
    fn switching_branch_needs_a_yes() {
        let mut output = Vec::new();
        assert!(
            confirm(&mut Cursor::new(b"yes\n".to_vec()), &mut output, "Switch? ").expect("asks")
        );
        assert!(!confirm(&mut Cursor::new(b"\n".to_vec()), &mut output, "Switch? ").expect("asks"));
        assert!(
            !confirm(
                &mut Cursor::new(b"sure\n".to_vec()),
                &mut output,
                "Switch? "
            )
            .expect("asks")
        );

        // Not interactive, or a "no": the commands are printed and git never runs.
        let check = || BranchCheck::OtherBranch {
            branch: "fix/build".to_owned(),
            commit: None,
        };
        let missing = Path::new("/nonexistent-crumb-teleport");
        for (interactive, answer) in [(false, "y\n"), (true, "n\n")] {
            let mut output = Vec::new();
            report_branch(
                check(),
                missing,
                &mut Cursor::new(answer.as_bytes().to_vec()),
                interactive,
                &mut output,
            )
            .expect("reports");
            let output = String::from_utf8(output).expect("utf-8");
            assert!(output.contains("git fetch origin fix/build && git switch fix/build"));
            assert!(!output.contains("Switched"));
        }
    }

    #[test]
    fn vscode_links_encode_the_folder() {
        let id = SessionId::new("crumb-41-1766400000000").expect("id");
        assert_eq!(
            vscode_link(&id, Path::new("/home/me/my project&co/100%")),
            "vscode://elixpo.crumb-agent/session?id=crumb-41-1766400000000\
             &cwd=%2Fhome%2Fme%2Fmy%20project%26co%2F100%25"
        );
        assert_eq!(
            vscode_link(&id, Path::new("/tmp/é")),
            "vscode://elixpo.crumb-agent/session?id=crumb-41-1766400000000&cwd=%2Ftmp%2F%C3%A9"
        );
    }

    #[test]
    fn opening_in_vscode_needs_an_existing_session() {
        let workspace = tempfile::tempdir().expect("workspace");
        let error = |id: Option<&str>| {
            super::open_in_vscode(workspace.path(), id, &mut Vec::new())
                .expect_err("refused")
                .to_string()
        };
        assert!(error(None).contains("no session is active"));
        assert!(error(Some("../escape")).contains("session id must contain"));
        assert!(error(Some("crumb-1")).contains("does not exist"));
    }
}
