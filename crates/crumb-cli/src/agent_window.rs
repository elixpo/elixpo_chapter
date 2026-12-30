//! `/agents` in its own terminal window. The session writes what is running to
//! an owner-only file, and `crumb __watch-agents <file>` draws it live.

use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use crossterm::cursor::{Hide, Show};
use crossterm::event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use crossterm::terminal::{self, EnterAlternateScreen, LeaveAlternateScreen};
use serde::{Deserialize, Serialize};

use crate::running::RunningBoard;
use crate::{hosted, running_panel, table};

pub(crate) const WATCH_ARG: &str = "__watch-agents";
const REFRESH: Duration = Duration::from_millis(500);
const STALE_MS: u64 = 5_000;

#[derive(Debug, Deserialize, Serialize)]
struct Feed {
    updated_ms: u64,
    title: String,
    summary: String,
    rows: Vec<Vec<String>>,
}

struct Publisher {
    path: PathBuf,
    title: String,
    board: RunningBoard,
}

static PUBLISHER: Mutex<Option<Publisher>> = Mutex::new(None);

fn publisher() -> MutexGuard<'static, Option<Publisher>> {
    PUBLISHER.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Removes the feed when the session ends, which closes the windows.
pub(crate) struct FeedGuard;

impl Drop for FeedGuard {
    fn drop(&mut self) {
        if let Some(publisher) = publisher().take() {
            let _ = fs::remove_file(publisher.path);
        }
    }
}

/// Publishes `board` and opens a window on it. Returns the line to show.
pub(crate) fn open(board: RunningBoard, title: String) -> Result<String> {
    let path = publish(board, title)?;
    let executable = std::env::current_exe().context("Crumb's own path is unavailable")?;
    if spawn_window(&executable, &path) {
        Ok("  ◆ Agents opened in a new window · /running keeps the list here".to_owned())
    } else {
        Ok(format!(
            "  ◆ No terminal window could be opened · run this in another terminal:\n    \"{}\" {WATCH_ARG} \"{}\"",
            executable.display(),
            path.display()
        ))
    }
}

fn publish(board: RunningBoard, title: String) -> Result<PathBuf> {
    let directory = hosted::user_crumb_path("watch")?;
    fs::create_dir_all(&directory).context("the watch folder could not be created")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700))?;
    }
    let path = directory.join(format!("{}.json", std::process::id()));
    let next = Publisher {
        path: path.clone(),
        title,
        board,
    };
    let mut current = publisher();
    write_feed(&next)?;
    if current.replace(next).is_none() {
        thread::spawn(|| {
            loop {
                thread::sleep(REFRESH);
                let current = publisher();
                let Some(publisher) = current.as_ref() else {
                    break;
                };
                // A missed write only delays the window by one refresh.
                let _ = write_feed(publisher);
            }
        });
    }
    Ok(path)
}

fn write_feed(publisher: &Publisher) -> Result<()> {
    let snapshot = publisher.board.snapshot();
    let rows = snapshot
        .items
        .iter()
        .map(|item| {
            vec![
                item.name.clone(),
                item.kind.label().to_owned(),
                format!("{} {}", item.status.symbol(), item.status.label()),
                crate::elapsed_label(Duration::from_millis(item.elapsed_ms)),
                item.tokens
                    .map(crate::compact_token_count)
                    .unwrap_or_default(),
                item.approval.as_ref().map_or_else(
                    || item.activity.clone(),
                    |tool| format!("approve {tool} in the chat"),
                ),
            ]
        })
        .collect();
    let feed = Feed {
        updated_ms: now_ms(),
        title: publisher.title.clone(),
        summary: running_panel::summary_line(&snapshot),
        rows,
    };
    let temporary = publisher.path.with_extension("tmp");
    let _ = fs::remove_file(&temporary);
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(&temporary)?
        .write_all(&serde_json::to_vec(&feed)?)?;
    fs::rename(&temporary, &publisher.path)?;
    Ok(())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| {
            u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
        })
}

/// Gives the terminal back however the window ends.
struct Screen;

impl Screen {
    fn enter() -> Result<Self> {
        terminal::enable_raw_mode()?;
        let screen = Self;
        // No line wrap, so a narrow window never scrolls the frame.
        write!(std::io::stdout(), "\x1b]0;crumb agents\x07\x1b[?7l")?;
        crossterm::execute!(std::io::stdout(), EnterAlternateScreen, Hide)?;
        Ok(screen)
    }
}

impl Drop for Screen {
    fn drop(&mut self) {
        let _ = crossterm::execute!(std::io::stdout(), Show, LeaveAlternateScreen);
        let _ = write!(std::io::stdout(), "\x1b[?7h");
        let _ = terminal::disable_raw_mode();
    }
}

/// The window's side: redraws until closed or the session stops writing.
pub(crate) fn watch(path: &Path) -> Result<()> {
    let screen = Screen::enter()?;
    let mut stdout = std::io::stdout();
    let color = std::env::var_os("NO_COLOR").is_none();
    loop {
        let feed = fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Feed>(&bytes).ok())
            .filter(|feed| now_ms().saturating_sub(feed.updated_ms) < STALE_MS);
        let Some(feed) = feed else {
            break;
        };
        let (width, height) = terminal::size().unwrap_or((100, 30));
        let mut frame = draw(&feed, usize::from(width), usize::from(height));
        if color {
            frame = paint(&frame);
        }
        write!(stdout, "\x1b[H{}\x1b[J", frame.replace('\n', "\x1b[K\r\n"))?;
        stdout.flush()?;
        // A resize also ends the wait, so the table refits at once.
        if event::poll(REFRESH)?
            && let Event::Key(key) = event::read()?
            && closes(key)
        {
            return Ok(());
        }
    }
    drop(screen);
    writeln!(stdout, "\n  The Crumb session ended.")?;
    Ok(())
}

fn closes(key: KeyEvent) -> bool {
    key.kind == KeyEventKind::Press
        && match key.code {
            KeyCode::Char('c' | 'd') => key.modifiers.contains(KeyModifiers::CONTROL),
            KeyCode::Char('q') | KeyCode::Esc => true,
            _ => false,
        }
}

fn draw(feed: &Feed, width: usize, height: usize) -> String {
    let title = feed.title.replace(char::is_control, " ");
    let summary = feed.summary.replace(char::is_control, " ");
    // Header, table frame and footer take the other lines.
    let room = height.saturating_sub(11).max(1);
    let body = if feed.rows.is_empty() {
        "  Nothing is running yet.\n  Helpers appear here as they start.".to_owned()
    } else {
        let shown = &feed.rows[..feed.rows.len().min(room)];
        let mut body = table::render(
            &["Agent", "Kind", "Status", "Time", "Tokens", "Activity"],
            shown,
            width.saturating_sub(2),
        );
        if shown.len() < feed.rows.len() {
            let _ = write!(body, "\n  + {} more", feed.rows.len() - shown.len());
        }
        body
    };
    let rule = "─".repeat(width.saturating_sub(4).min(96));
    format!(
        "\n  ◆ CRUMB AGENTS · {title}\n  {rule}\n  {summary}\n\n{body}\n\n  {rule}\n  Live · q, Esc or Ctrl+C closes · approve and stop from the chat\n"
    )
}

/// Colours the finished frame; cell text has no escapes by now.
fn paint(frame: &str) -> String {
    let mut painted = frame.replacen("◆ CRUMB AGENTS", "\x1b[1;36m◆ CRUMB AGENTS\x1b[0m", 1);
    for (status, code) in [
        ("● running", "36"),
        ("? needs approval", "1;33"),
        ("✓ done", "32"),
        ("✗ failed", "31"),
        ("■ cancelled", "2"),
    ] {
        painted = painted.replace(status, &format!("\x1b[{code}m{status}\x1b[0m"));
    }
    painted
}

/// The terminal programs to try, in order.
fn window_commands(executable: &str, file: &str) -> Vec<(&'static str, Vec<String>)> {
    let run = |prefix: &[&str]| {
        prefix
            .iter()
            .copied()
            .chain([executable, WATCH_ARG, file])
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    if cfg!(windows) {
        return vec![("wt", run(&["-w", "new"]))];
    }
    if cfg!(target_os = "macos") {
        let quote = |text: &str| format!("'{}'", text.replace('\'', r"'\''"));
        let shell = format!("{} {WATCH_ARG} {}; exit", quote(executable), quote(file));
        let script = shell.replace('\\', "\\\\").replace('"', "\\\"");
        return vec![(
            "osascript",
            vec![
                "-e".to_owned(),
                format!("tell application \"Terminal\" to do script \"{script}\""),
            ],
        )];
    }
    let mut commands = Vec::new();
    if std::env::var_os("DISPLAY").is_some() || std::env::var_os("WAYLAND_DISPLAY").is_some() {
        commands.extend([
            ("gnome-terminal", run(&["--"])),
            ("konsole", run(&["-e"])),
            ("kitty", run(&[])),
            ("wezterm", run(&["start", "--"])),
            ("alacritty", run(&["-e"])),
            ("xfce4-terminal", run(&["-x"])),
            ("x-terminal-emulator", run(&["-e"])),
            ("xterm", run(&["-e"])),
        ]);
    }
    if std::env::var_os("TMUX").is_some() {
        commands.push(("tmux", run(&["new-window"])));
    }
    commands
}

fn spawn_window(executable: &Path, file: &Path) -> bool {
    let (Some(executable), Some(file)) = (executable.to_str(), file.to_str()) else {
        return false;
    };
    window_commands(executable, file)
        .into_iter()
        .any(|(program, arguments)| {
            Command::new(program)
                .args(arguments)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map(|mut child| {
                    thread::spawn(move || child.wait());
                })
                .is_ok()
        })
}

#[cfg(test)]
mod tests {
    use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

    use super::{Feed, closes, draw};

    #[test]
    fn ctrl_c_q_and_escape_close_the_window() {
        let key = |code, modifiers| closes(KeyEvent::new(code, modifiers));

        assert!(key(KeyCode::Char('c'), KeyModifiers::CONTROL));
        assert!(key(KeyCode::Char('q'), KeyModifiers::NONE));
        assert!(key(KeyCode::Esc, KeyModifiers::NONE));
        assert!(!key(KeyCode::Char('c'), KeyModifiers::NONE));
    }

    #[test]
    fn the_window_draws_a_table_without_escapes() {
        let feed = Feed {
            updated_ms: 0,
            title: "project".to_owned(),
            summary: "1 running".to_owned(),
            rows: vec![vec![
                "helper".to_owned(),
                "agent".to_owned(),
                "running".to_owned(),
                "2s".to_owned(),
                "1k".to_owned(),
                "reading \x1b[2J".to_owned(),
            ]],
        };
        let screen = draw(&feed, 100, 30);

        assert!(screen.contains("│ helper"));
        assert!(!screen.contains('\x1b'));
    }
}
