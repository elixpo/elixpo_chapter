//! Lightweight terminal presentation for crumb.

use std::collections::VecDeque;
use std::env;
use std::fmt::Write as _;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crumb_platform::Platform;

mod streaming;

pub use streaming::{LiveUpdate, StreamingResponse};

mod diff;
mod highlight;
mod theme;

pub use diff::{DiffRow, change_counts, unified_diff};
pub use theme::{BARE_RESET, RESET, Role, Theme, active_theme, set_active_theme};

const PANDA_AWAKE: &str = include_str!("../assets/panda-awake.txt");
const PANDA_COOL: &str = include_str!("../assets/panda-cool.txt");
const PANDA_CLOSING: &str = include_str!("../assets/panda-closing.txt");
const COOKIE_SPINNER: [&str; 4] = ["(.:)", "(:.)", "(o.)", "(.o)"];
const TRANSCRIPT_INPUT_MAX_ROWS: usize = 8;
const CONTEXT_METER_WIDTH: usize = 12;
const PARALLEL_TOOL: &str = "spawn_agents";
const PEER_INSPECTION_MAX_BYTES: usize = 8 * 1024;
const PEER_INSPECTION_MAX_LINES: usize = 80;

const PUNCHLINES: &[&str] = &[
    "Broken biscuit. Working terminal.",
    "Crumbs included. Cleanup optional.",
    "Breaking biscuits, not workflows.",
    "Small crumb. Big terminal energy.",
    "Bash first. Snack later.",
    "Shell yeah. Crumb happens.",
    "Fresh from the command-line bakery.",
    "One shell. Several questionable snacks.",
    "Bite-sized commands. Full-stack appetite.",
    "Crunching tasks, not your patience.",
    "Natural language in. Terminal magic out.",
    "The shell is real. The jokes are optional-ish.",
    "Your command broke. The biscuit came that way.",
    "Less yak shaving. More biscuit breaking.",
    "Works offline. The jokes do too.",
    "AI optional. Personality unavoidable.",
    "No prompt prefix. No crumbs under the rug.",
    "Built with Rust. Seasoned with crumbs.",
    "404: boring terminal not found.",
    "Your shell called. It wants an agent.",
    "Command line, now with conversational crunch.",
    "The panda has entered the shell.",
    "Lumi approved this terminal. Probably.",
    "Lumi is debugging. Please hold the bamboo.",
    "Lumi says this probably needs a test.",
    "Lumi watches the permissions. Closely.",
    "Panda-powered. Developer-controlled.",
    "No cookies were accepted. One was broken.",
    "A little crumb goes a long way.",
    "Type boldly. Ctrl+C responsibly.",
];

/// One is shown under the intro at startup.
const STARTUP_TIPS: &[&str] = &[
    "@ adds a file to your message · / lists commands",
    "Shift+Tab changes what Crumb may do without asking",
    "Ctrl+O expands the latest tool output",
    "PgUp and PgDn scroll the transcript · F9 selects text",
    "type a shell command to run it, or ask in plain words",
    "? shows every key · /help lists every command",
];

/// Startup branding density.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BrandingMode {
    Full,
    Compact,
    Disabled,
}

/// Output density and assistive-technology behavior.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OutputMode {
    Rich,
    Plain,
    ScreenReader,
}

/// Whether transient UI may animate.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MotionMode {
    Full,
    Reduced,
}

/// Public lifecycle state for one agent-to-agent exchange.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PeerActivityState {
    Connecting,
    Exchanging,
    Waiting,
    Completed,
    Failed,
}

/// Semantic presentation for short terminal status messages.
///
/// Keeping meaning separate from ANSI colors lets future themes remap these
/// tones without changing command or runtime code.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StatusTone {
    Info,
    Action,
    Waiting,
    Success,
    Warning,
}

impl PeerActivityState {
    const fn label(self) -> &'static str {
        match self {
            Self::Connecting => "connecting",
            Self::Exchanging => "sharing context",
            Self::Waiting => "waiting",
            Self::Completed => "completed",
            Self::Failed => "failed",
        }
    }
}

/// Bounded, non-secret summary shown while two Crumb instances communicate.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PeerActivity<'a> {
    pub local_name: &'a str,
    pub remote_name: &'a str,
    pub state: PeerActivityState,
    pub elapsed: Duration,
    pub artifact_count: usize,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PandaMood {
    Awake,
    Cool,
}

/// Presentation settings resolved once during startup.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct UiSettings {
    pub color: bool,
    pub output: OutputMode,
    pub motion: MotionMode,
    pub branding: BrandingMode,
}

impl UiSettings {
    /// Resolves UI settings from terminal capability and environment flags.
    #[must_use]
    pub fn from_environment(is_terminal: bool) -> Self {
        Self::resolve(is_terminal, &|name| env::var(name).ok())
    }

    fn resolve(is_terminal: bool, var: &dyn Fn(&str) -> Option<String>) -> Self {
        let flag = |name: &str| env_flag_enabled(var(name).as_deref(), false);
        let screen_reader = flag("CRUMB_SCREEN_READER");
        let plain = !is_terminal || screen_reader || flag("CRUMB_PLAIN");
        let color = is_terminal && !plain && env::var_os("NO_COLOR").is_none();
        let branding = match (
            is_terminal && !screen_reader,
            env::var("CRUMB_BRANDING").as_deref(),
        ) {
            (false, _) | (_, Ok("off" | "none" | "disabled")) => BrandingMode::Disabled,
            (_, Ok("compact")) => BrandingMode::Compact,
            _ => BrandingMode::Full,
        };
        Self {
            color,
            output: if screen_reader {
                OutputMode::ScreenReader
            } else if plain {
                OutputMode::Plain
            } else {
                OutputMode::Rich
            },
            motion: if screen_reader || flag("CRUMB_REDUCED_MOTION") {
                MotionMode::Reduced
            } else {
                MotionMode::Full
            },
            branding,
        }
    }
}

/// Git information shown in the prompt.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GitSegment {
    pub branch: String,
    pub dirty: bool,
}

impl GitSegment {
    /// Reads local Git state without invoking a shell or accessing the network.
    #[must_use]
    pub fn discover(cwd: &Path) -> Option<Self> {
        let branch = git_output(cwd, &["symbolic-ref", "--quiet", "--short", "HEAD"])
            .or_else(|| git_output(cwd, &["rev-parse", "--short", "HEAD"]))?;
        let dirty = git_output(cwd, &["status", "--porcelain", "--untracked-files=no"])
            .is_some_and(|output| !output.is_empty());
        Some(Self { branch, dirty })
    }
}

/// State required to render one prompt.
#[derive(Clone, Debug)]
pub struct PromptContext<'a> {
    pub cwd: &'a Path,
    pub platform: Platform,
    pub git: Option<&'a GitSegment>,
    pub last_exit_code: Option<i32>,
    pub terminal_width: u16,
    /// Show the folder and git branch above the composer. Fullscreen keeps
    /// them in the composer placeholder and the footer instead.
    pub show_location: bool,
}

/// Non-secret state rendered once when the standalone terminal starts.
#[derive(Clone, Debug)]
pub struct StartupContext<'a> {
    pub version: &'a str,
    pub platform: Platform,
    pub instance_name: Option<&'a str>,
    pub model: Option<&'a str>,
    pub mode: &'a str,
    pub effort: Option<&'a str>,
    pub session_budget_tokens: u64,
    pub context_tokens: u64,
    pub auto_compaction: bool,
    pub agent_configured: bool,
    /// Share of the session's prompt tokens the provider served from cache.
    pub cached_percent: Option<u8>,
}

/// Stateless terminal renderer.
#[derive(Clone, Copy, Debug)]
pub struct Renderer {
    settings: UiSettings,
}

impl Renderer {
    #[must_use]
    pub const fn new(settings: UiSettings) -> Self {
        Self { settings }
    }

    /// Whether this renderer emits colour.
    #[must_use]
    pub const fn has_color(&self) -> bool {
        self.settings.color
    }

    #[must_use]
    pub fn branding(&self) -> String {
        self.branding_for_width(120)
    }

    /// Renders the startup brand: the panda beside the name, a punchline,
    /// the folder and one tip.
    #[must_use]
    pub fn branding_for_width(&self, terminal_width: u16) -> String {
        let punchline = startup_punchline();
        match self.settings.branding {
            BrandingMode::Full => self.intro(panda_art(panda_mood(None)), None, terminal_width),
            BrandingMode::Compact => {
                format!(
                    "{}  {}",
                    self.paint("crumb", Role::Prompt),
                    self.paint(punchline, Role::Muted)
                )
            }
            BrandingMode::Disabled => String::new(),
        }
    }

    /// Renders the compact ready screen used in full-screen mode: the panda
    /// beside the name and version, a punchline, the folder and one tip.
    /// Live state (model, mode, context) is in the footer.
    #[must_use]
    pub fn welcome(&self, context: &StartupContext<'_>, terminal_width: u16) -> String {
        let panda = panda_art(panda_mood(Some(context.agent_configured)));
        self.intro(panda, Some(context.version), terminal_width)
    }

    /// The panda with the intro copy beside it, or the copy alone where the
    /// terminal is too narrow for both. Every row fits `terminal_width`.
    fn intro(self, panda: &str, version: Option<&str>, terminal_width: u16) -> String {
        let panda = trim_art(panda);
        let panda_width = panda
            .lines()
            .map(|line| line.chars().count())
            .max()
            .unwrap_or(0);
        // Gutter, panda and the gap before the copy.
        let beside = 2 + panda_width + 4;
        let width = usize::from(terminal_width);
        if width < beside + 24 {
            return self
                .intro_copy(version, width.saturating_sub(2))
                .into_iter()
                .map(|line| format!("  {line}"))
                .collect::<Vec<_>>()
                .join("\n");
        }
        let copy = self.intro_copy(version, width - beside);
        let rows = panda.lines().collect::<Vec<_>>();
        // The copy sits in the middle of the panda's rows.
        let offset = rows.len().saturating_sub(copy.len()) / 2;
        rows.iter()
            .enumerate()
            .map(|(row, line)| {
                let text = row
                    .checked_sub(offset)
                    .and_then(|index| copy.get(index))
                    .map_or("", String::as_str);
                format!(
                    "  {}    {text}",
                    paint_panda_line(self, &format!("{line:<panda_width$}"))
                )
                .trim_end()
                .to_owned()
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// The intro's lines, each cut to `width` before it is coloured.
    fn intro_copy(self, version: Option<&str>, width: usize) -> Vec<String> {
        let title =
            version.map_or_else(|| "Crumb".to_owned(), |version| format!("Crumb v{version}"));
        let title = fit_terminal_text(&title, width);
        let (name, rest) = title.split_at(title.find(' ').unwrap_or(title.len()));
        let folder = env::current_dir()
            .map(|cwd| display_path(&cwd))
            .unwrap_or_default();
        let mut lines = vec![
            format!(
                "{}{}",
                self.paint(name, Role::AccentStrong),
                self.paint(rest, Role::Muted)
            ),
            self.paint(&fit_terminal_text(startup_punchline(), width), Role::Muted),
        ];
        if !folder.is_empty() {
            lines.push(self.paint(&fit_terminal_text(&folder, width), Role::Path));
        }
        lines.push(self.paint(
            &fit_terminal_text(&format!("Tip: {}", startup_tip()), width),
            Role::Muted,
        ));
        lines
    }

    /// Renders the interactive workspace trust boundary.
    #[must_use]
    pub fn folder_trust_card(&self, workspace: &Path, width: u16) -> String {
        let question = "Trust this folder for this session?";
        if self.settings.output == OutputMode::ScreenReader {
            return format!("{}\n{question} [y/N] ", workspace.display());
        }
        let width = usize::from(width.clamp(24, 100));
        let inner = width.saturating_sub(4);
        let row = |text: &str| format!("│ {:<inner$} │", fit_terminal_text(text, inner));
        [
            self.paint(&format!("╭{}╮", "─".repeat(width - 2)), Role::Muted),
            self.paint(&row("Confirm folder trust"), Role::Strong),
            self.paint(&row(&workspace.display().to_string()), Role::Muted),
            self.paint(
                &row("Crumb may read, edit, and run commands here with your permission."),
                Role::Muted,
            ),
            self.paint(&format!("╰{}╯", "─".repeat(width - 2)), Role::Muted),
            format!(
                "{} {} {} ",
                self.paint("❯", Role::Prompt),
                self.paint(question, Role::Strong),
                self.paint("[y/N]", Role::Muted)
            ),
        ]
        .join("\n")
    }

    #[must_use]
    pub fn folder_trust(
        &self,
        workspace: &Path,
        allow_selected: bool,
        terminal_width: u16,
    ) -> String {
        let yes = if allow_selected { "›" } else { " " };
        let no = if allow_selected { " " } else { "›" };
        let yes_line = format!("{yes} 1. Yes, trust this folder for this session");
        let no_line = format!("{no} 2. No (Esc)");
        let width = usize::from(terminal_width.clamp(56, 100));
        let inner = width.saturating_sub(4);
        let row = |text: &str| format!("│ {:<inner$} │", fit_terminal_text(text, inner));
        let yes_line = if allow_selected {
            self.paint(&row(&yes_line), Role::Selection)
        } else {
            row(&yes_line)
        };
        let no_line = if allow_selected {
            row(&no_line)
        } else {
            self.paint(&row(&no_line), Role::Selection)
        };
        [
            self.paint(&format!("╭{}╮", "─".repeat(width - 2)), Role::Muted),
            self.paint(&row("Confirm folder trust"), Role::Strong),
            self.paint(&row(""), Role::Muted),
            self.paint(&row(&workspace.display().to_string()), Role::Muted),
            self.paint(
                &row("Crumb may read, edit, and run commands here with your permission."),
                Role::Muted,
            ),
            self.paint(&row(""), Role::Muted),
            yes_line,
            no_line,
            self.paint(&row(""), Role::Muted),
            self.paint(
                &row("↑/↓ navigate · Enter select · Esc cancel"),
                Role::Muted,
            ),
            self.paint(&format!("╰{}╯", "─".repeat(width - 2)), Role::Muted),
        ]
        .join("\n")
    }

    /// Renders the agent map: the main agent, its helpers with time and
    /// tokens, and the session's background jobs.
    #[must_use]
    pub fn agent_map(&self, view: &AgentMapView, terminal_width: u16) -> String {
        let width = usize::from(terminal_width.saturating_sub(4)).max(20);
        let working = view
            .helpers
            .iter()
            .filter(|helper| helper.state == AgentMapState::Working)
            .count();
        let mut lines = vec![self.paint(
            &fit_terminal_text(
                &format!(
                    "◆ Agent map · {} helper{} ({working} working) · {} background job{}",
                    view.helpers.len(),
                    if view.helpers.len() == 1 { "" } else { "s" },
                    view.jobs.len(),
                    if view.jobs.len() == 1 { "" } else { "s" },
                ),
                width,
            ),
            Role::Strong,
        )];
        lines.push(format!(
            "  {} {}",
            self.paint("●", Role::Prompt),
            fit_terminal_text(&view.main, width.saturating_sub(4))
        ));
        for (index, helper) in view.helpers.iter().enumerate() {
            let branch = if index + 1 == view.helpers.len() {
                "└─"
            } else {
                "├─"
            };
            let (marker, color) = match helper.state {
                AgentMapState::Working => ("●", Role::AccentStrong),
                AgentMapState::Done => ("✓", Role::Success),
                AgentMapState::Failed => ("✗", Role::Error),
            };
            let access = if helper.write { " · edits" } else { "" };
            let head = format!(
                "{} {} {}{access} · {} · {} tokens",
                index + 1,
                helper.name,
                helper.task,
                duration_text(helper.elapsed),
                compact_tokens(helper.tokens)
            );
            lines.push(format!(
                "  {branch} {} {}",
                self.paint(marker, color),
                fit_terminal_text(&head, width.saturating_sub(8))
            ));
            let rail = if index + 1 == view.helpers.len() {
                " "
            } else {
                "│"
            };
            lines.push(self.paint(
                &format!(
                    "  {rail}     {}",
                    fit_terminal_text(&helper.activity, width.saturating_sub(10))
                ),
                Role::Muted,
            ));
        }
        if !view.jobs.is_empty() {
            lines.push(self.paint("  Background jobs", Role::Strong));
            for job in &view.jobs {
                let (marker, color) = if job.running {
                    ("●", Role::SuccessStrong)
                } else if job.failed {
                    ("✗", Role::Error)
                } else {
                    ("✓", Role::Success)
                };
                let text = format!(
                    "job {} · {} · {} · {}",
                    job.id,
                    job.label,
                    job.status,
                    duration_text(job.elapsed)
                );
                lines.push(format!(
                    "  {} {}",
                    self.paint(marker, color),
                    fit_terminal_text(&text, width.saturating_sub(4))
                ));
            }
        }
        lines.push(self.paint(
            "  /agents N for a helper's details · /agents job N for a job's output",
            Role::Muted,
        ));
        lines.join("\n")
    }

    /// Renders a boxed list the user moves through with the arrow keys.
    ///
    /// Rows are windowed around `selected` when there are more than
    /// `visible_rows`. A row with `checked: Some(_)` shows a checkbox.
    #[must_use]
    pub fn choice_dialog(&self, dialog: &ChoiceDialogView<'_>, terminal_width: u16) -> String {
        let width = usize::from(terminal_width.clamp(56, 100));
        let inner = width.saturating_sub(4);
        let row = |text: &str| format!("│ {:<inner$} │", fit_terminal_text(text, inner));
        let mut lines = vec![
            self.paint(&format!("╭{}╮", "─".repeat(width - 2)), Role::Muted),
            self.paint(&row(dialog.title), Role::Strong),
        ];
        for note in dialog.notes {
            lines.push(self.paint(&row(note), Role::Muted));
        }
        lines.push(self.paint(&row(""), Role::Muted));
        let visible = dialog.visible_rows.max(1);
        let selected = dialog.selected.min(dialog.rows.len().saturating_sub(1));
        let first = selected
            .saturating_add(1)
            .saturating_sub(visible)
            .min(dialog.rows.len().saturating_sub(visible));
        if first > 0 {
            lines.push(self.paint(&row(&format!("  ↑ {first} more")), Role::Muted));
        }
        for (index, choice) in dialog.rows.iter().enumerate().skip(first).take(visible) {
            let cursor = if index == selected { "›" } else { " " };
            let checkbox = match choice.checked {
                Some(true) => "[x] ",
                Some(false) => "[ ] ",
                None => "",
            };
            let text = if choice.detail.is_empty() {
                format!("{cursor} {checkbox}{}", choice.label)
            } else {
                format!("{cursor} {checkbox}{} · {}", choice.label, choice.detail)
            };
            lines.push(if index == selected {
                self.paint(&row(&text), Role::Selection)
            } else {
                row(&text)
            });
        }
        let below = dialog.rows.len().saturating_sub(first + visible);
        if below > 0 {
            lines.push(self.paint(&row(&format!("  ↓ {below} more")), Role::Muted));
        }
        lines.push(self.paint(&row(""), Role::Muted));
        lines.push(self.paint(&row(dialog.hint), Role::Muted));
        lines.push(self.paint(&format!("╰{}╯", "─".repeat(width - 2)), Role::Muted));
        lines.join("\n")
    }

    /// Renders a boxed single-line text field.
    #[must_use]
    pub fn text_prompt_dialog(
        &self,
        title: &str,
        value: &str,
        placeholder: &str,
        hint: &str,
        terminal_width: u16,
    ) -> String {
        let width = usize::from(terminal_width.clamp(56, 100));
        let inner = width.saturating_sub(4);
        let row = |text: &str| format!("│ {:<inner$} │", fit_terminal_text(text, inner));
        [
            self.paint(&format!("╭{}╮", "─".repeat(width - 2)), Role::Muted),
            self.paint(&row(title), Role::Strong),
            self.paint(&row(""), Role::Muted),
            if value.is_empty() && !placeholder.is_empty() {
                self.paint(&row(&format!("› ▏{placeholder}")), Role::Muted)
            } else {
                self.paint(&row(&format!("› {value}▏")), Role::Strong)
            },
            self.paint(&row(""), Role::Muted),
            self.paint(&row(hint), Role::Muted),
            self.paint(&format!("╰{}╯", "─".repeat(width - 2)), Role::Muted),
        ]
        .join("\n")
    }

    /// Renders the persistent keyboard guide below the full-screen composer.
    #[must_use]
    pub fn composer_hotkeys(&self, terminal_width: u16) -> String {
        let guide = if terminal_width < 52 {
            "↵ send · Tab complete · / commands"
        } else if terminal_width < 80 {
            "Enter send · Tab complete · PgUp/PgDn · / commands"
        } else {
            "Enter send · Shift+Enter newline · Ctrl+Enter queue · PgUp/PgDn · F9 select · / · ?"
        };
        let guide = fit_terminal_text(guide, usize::from(terminal_width.saturating_sub(2)));
        self.paint(&format!("  {guide}"), Role::Muted)
    }

    /// Keys that work below the inline composer, where the terminal owns
    /// scrolling and selection.
    #[must_use]
    pub fn composer_inline_hotkeys(&self, terminal_width: u16) -> String {
        let guide = if terminal_width < 52 {
            "↵ send · / commands · ? help"
        } else if terminal_width < 80 {
            "Enter send · Shift+Tab permissions · / commands · ? help"
        } else {
            "Enter send · Shift+Enter newline · Shift+Tab permissions · Ctrl+R history · / · ?"
        };
        let guide = fit_terminal_text(guide, usize::from(terminal_width.saturating_sub(2)));
        self.paint(&format!("  {guide}"), Role::Muted)
    }

    /// Replaces the keyboard guide while the terminal, not Crumb, owns the
    /// mouse so text can be selected and copied.
    #[must_use]
    pub fn selection_mode_hint(&self, terminal_width: u16) -> String {
        let guide = if terminal_width < 52 {
            "Selecting text · F9 back"
        } else {
            "Selecting text · drag to select, copy with your terminal · F9 back to scrolling"
        };
        let guide = fit_terminal_text(guide, usize::from(terminal_width.saturating_sub(2)));
        format!("  {}", self.paint(&guide, Role::Warning))
    }

    /// Renders the persistent keyboard guide when the composer owns artifacts.
    #[must_use]
    pub fn composer_artifact_hotkeys(&self, terminal_width: u16) -> String {
        let guide = if terminal_width < 52 {
            "^V attach · Alt+X remove · Enter send"
        } else {
            "Ctrl+V attach · Alt+P preview · Alt+X remove · Enter send"
        };
        let guide = fit_terminal_text(guide, usize::from(terminal_width.saturating_sub(2)));
        self.paint(&format!("  {guide}"), Role::Muted)
    }

    /// Renders the fixed keyboard guide while an agent turn is active.
    #[must_use]
    pub fn composer_active_hotkeys(&self, terminal_width: u16) -> String {
        self.composer_active_hotkeys_with_agents(terminal_width, 0)
    }

    /// Active-turn guide, led by how many agents are working when any are.
    #[must_use]
    pub fn composer_active_hotkeys_with_agents(
        &self,
        terminal_width: u16,
        agents: usize,
    ) -> String {
        let guide = if terminal_width < 52 {
            "↵ steer · ^B bg · Esc stop"
        } else if terminal_width < 80 {
            "Enter steer · Ctrl+B bg · PgUp/PgDn scroll · Esc stop"
        } else {
            "Type a follow-up · Enter steer · Ctrl+Enter queue · Ctrl+B background · PgUp/PgDn scroll · /pause · Esc stop"
        };
        let available = usize::from(terminal_width.saturating_sub(2));
        if agents == 0 {
            return self.paint(
                &format!("  {}", fit_terminal_text(guide, available)),
                Role::Muted,
            );
        }
        let count = format!(
            "◆ {agents} agent{} working · /agents",
            if agents == 1 { "" } else { "s" }
        );
        let guide = fit_terminal_text(guide, available.saturating_sub(count.chars().count() + 3));
        format!(
            "  {} {}",
            self.paint(&count, Role::AccentStrong),
            self.paint(&format!("· {guide}"), Role::Muted)
        )
    }

    /// Whether output is for a screen reader, which gets plain lists
    /// instead of drawn panels.
    #[must_use]
    pub fn is_screen_reader(&self) -> bool {
        self.settings.output == OutputMode::ScreenReader
    }

    /// Whether output is plain text or screen-reader mode (no drawn panels).
    #[must_use]
    pub fn is_plain_or_screen_reader(&self) -> bool {
        self.settings.output != OutputMode::Rich
    }

    /// Renders the persistent state row immediately below the composer.
    #[must_use]
    pub fn composer_idle_status(&self) -> String {
        format!(
            "  {} {}",
            self.paint("●", Role::Info),
            self.paint("Ready", Role::Muted)
        )
    }

    /// Renders compact, non-secret model and context state for the fixed footer.
    #[must_use]
    pub fn context_footer(&self, context: &StartupContext<'_>, terminal_width: u16) -> String {
        self.render_footer_items(&footer_items(context, None, terminal_width), terminal_width)
    }

    /// Renders footer items produced by [`footer_items`].
    #[must_use]
    pub fn render_footer_items(
        &self,
        items: &[(FooterItem, String)],
        terminal_width: u16,
    ) -> String {
        let text = items
            .iter()
            .map(|(item, text)| match item {
                // The user's own colours show undimmed; the rest stays dim.
                FooterItem::StatusLine if self.settings.color => {
                    format!("{RESET}{text}{}", active_theme().resume(Role::Muted))
                }
                FooterItem::StatusLine => strip_sgr(text),
                FooterItem::Mode if self.settings.color => format!(
                    "{}{}",
                    active_theme().paint(text, permission_role(text)),
                    active_theme().resume(Role::Muted)
                ),
                _ => text.clone(),
            })
            .collect::<Vec<_>>()
            .join(FOOTER_SEPARATOR);
        let text = fit_styled_text(&text, usize::from(terminal_width.saturating_sub(2)));
        self.paint(&format!("  {text}"), Role::Muted)
    }

    /// Renders the tip shown when a footer item is clicked: what it is and
    /// how to change it.
    #[must_use]
    pub fn footer_tip(&self, item: FooterItem, value: &str, terminal_width: u16) -> String {
        let (title, body) = item.help();
        let value = strip_sgr(value);
        let value = value
            .strip_prefix(title)
            .or_else(|| value.strip_prefix("mode "))
            .map_or(value.as_str(), str::trim_start);
        let width = usize::from(terminal_width.saturating_sub(4).clamp(24, 76));
        let inner = width.saturating_sub(4);
        let row = |text: &str| format!("│ {:<inner$} │", fit_terminal_text(text, inner));
        let mut lines = vec![
            self.paint(&format!("╭{}╮", "─".repeat(width - 2)), Role::Accent),
            self.paint(&row(&format!("{title} · {value}")), Role::Strong),
        ];
        let mut pending = body.to_owned();
        while !pending.is_empty() {
            let (line, remainder) = split_terminal_words(&pending, inner);
            lines.push(row(&line));
            pending = remainder;
        }
        lines.push(self.paint(&row("Press any key to close"), Role::Muted));
        lines.push(self.paint(&format!("╰{}╯", "─".repeat(width - 2)), Role::Accent));
        lines
            .into_iter()
            .map(|line| format!("  {line}"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// Renders the bottom edge of the full-width composer.
    #[must_use]
    pub fn composer_bottom_border(&self, terminal_width: u16) -> String {
        let inner = usize::from(terminal_width.saturating_sub(6));
        self.paint(&format!("  ╰{}╯", "─".repeat(inner)), Role::Muted)
    }

    /// Renders the fixed divider between startup context and the transcript.
    #[must_use]
    pub fn transcript_divider(&self, available_width: u16) -> String {
        self.paint(&"─".repeat(usize::from(available_width)), Role::Muted)
    }

    /// Renders one vertical composer edge.
    #[must_use]
    pub fn composer_side_border(&self) -> String {
        self.paint("│", Role::Muted)
    }

    /// Renders the inactive prompt hint while a submitted turn is running.
    /// The folder and `❯` keep their idle colours; only the hint is dim.
    #[must_use]
    pub fn composer_placeholder(&self, folder: &str, available_width: u16) -> String {
        let width = usize::from(available_width);
        let prompt = fit_terminal_text(&format!("{folder} ❯"), width);
        let hint = fit_terminal_text(
            " Ask Crumb anything or type a command · @ context · / commands · Tab complete",
            width.saturating_sub(prompt.chars().count()),
        );
        format!(
            "{}{}",
            self.composer_prompt_mark(&prompt),
            self.paint(&hint, Role::Placeholder)
        )
    }

    /// The idle composer's rows, redrawn under the activity line during an
    /// inline turn. `cursor` counts characters into `input`.
    #[must_use]
    pub fn running_composer(
        &self,
        folder: &str,
        input: &str,
        cursor: usize,
        placeholder: &str,
        meter: Option<&str>,
        columns: u16,
    ) -> Vec<String> {
        let columns = usize::from(columns);
        let empty = input.is_empty();
        let text = if empty { placeholder } else { input };
        let style = |part: &str| {
            if empty && self.settings.color && !part.is_empty() {
                format!("\x1b[1m{}", self.paint(part, Role::ComposerHint))
            } else {
                part.to_owned()
            }
        };
        let before = text.chars().take(cursor).collect::<String>();
        let under = text.chars().nth(cursor).unwrap_or(' ');
        let after = text.chars().skip(cursor + 1).collect::<String>();
        let folder = if folder.is_empty() {
            String::new()
        } else {
            format!("{} ", self.composer_prompt_mark(folder))
        };
        let guide = fit_terminal_text(
            "Enter send · Ctrl+Enter queue · Ctrl+B background · Esc stop",
            columns.saturating_sub(4),
        );
        let border = format!("╭{}╮", "─".repeat(columns.saturating_sub(6)));
        let mut lines = vec![
            format!("  {}", self.paint(&border, Role::Muted)),
            format!(
                "  {} {folder}{}\x1b[7m{under}\x1b[27m{}",
                self.paint("│", Role::Muted),
                style(&before),
                style(&after)
            ),
        ];
        lines.extend(meter.map(str::to_owned));
        lines.push(format!("  {}", self.paint(&guide, Role::Muted)));
        lines
    }

    /// The composer's prompt, `~/project ❯`: the folder in its own colour
    /// and the mark in the accent.
    #[must_use]
    pub fn composer_prompt_mark(&self, prompt: &str) -> String {
        match prompt.rsplit_once(' ') {
            Some((folder, mark)) => format!(
                "{} {}",
                self.paint(folder, Role::ComposerFolder),
                self.paint(mark, Role::AccentStrong)
            ),
            None => self.paint(prompt, Role::AccentStrong),
        }
    }

    /// Renders bounded follow-up text inside the active composer.
    #[must_use]
    pub fn composer_follow_up(&self, input: &str, available_width: u16) -> String {
        let input = fit_terminal_text(input, usize::from(available_width));
        self.paint(&input, Role::Strong)
    }

    /// Renders right-aligned, non-secret composer status.
    #[must_use]
    pub fn composer_status(&self, status: &str) -> String {
        self.paint(status, Role::Accent)
    }

    /// Renders a submitted line as part of the scrolling transcript.
    #[must_use]
    pub fn transcript_input(&self, username: &str, input: &str) -> String {
        self.transcript_input_at(username, input, None, 0)
    }

    /// Renders a submitted line with an optional right-aligned local timestamp.
    ///
    /// The message sits after an accent `❯`, with continuation rows under
    /// its text and the time dimmed at the right edge. Long messages stop
    /// after `TRANSCRIPT_INPUT_MAX_ROWS` rows with a count of the rest.
    #[must_use]
    pub fn transcript_input_at(
        &self,
        _username: &str,
        input: &str,
        timestamp: Option<&str>,
        terminal_width: u16,
    ) -> String {
        if self.settings.output == OutputMode::ScreenReader {
            return format!("User: {input}");
        }
        // Two columns of gutter, the marker and a space.
        let text_width = usize::from(terminal_width.saturating_sub(6));
        let timestamp = timestamp.unwrap_or_default();
        let mut rows = Vec::new();
        let mut pending = input.lines().map(str::to_owned).collect::<VecDeque<_>>();
        if pending.is_empty() {
            pending.push_back(String::new());
        }
        while rows.len() < TRANSCRIPT_INPUT_MAX_ROWS
            && let Some(line) = pending.pop_front()
        {
            let reserved = if rows.is_empty() && !timestamp.is_empty() {
                timestamp.chars().count() + 2
            } else {
                0
            };
            let (line, remainder) = split_terminal_line(&line, text_width.saturating_sub(reserved));
            if let Some(remainder) = remainder {
                pending.push_front(remainder);
            }
            rows.push(line);
        }
        let mut block = String::from("\n");
        for (index, row) in rows.iter().enumerate() {
            if index == 0 {
                let _ = write!(
                    block,
                    "  {} {}",
                    self.paint("❯", Role::AccentStrong),
                    self.user_message_row(row)
                );
                if !timestamp.is_empty() && text_width > 0 {
                    let padding = text_width
                        .saturating_sub(row.chars().count())
                        .saturating_sub(timestamp.chars().count())
                        .max(1);
                    let _ = write!(
                        block,
                        "{}{}",
                        " ".repeat(padding),
                        self.paint(timestamp, Role::Muted)
                    );
                }
            } else {
                let _ = write!(block, "\n    {}", self.user_message_row(row));
            }
        }
        if !pending.is_empty() {
            let more = pending.len();
            let noun = if more == 1 { "line" } else { "lines" };
            let _ = write!(
                block,
                "\n    {}",
                self.paint(&format!("… {more} more {noun}"), Role::Muted)
            );
        }
        block
    }

    /// One row of a submitted message: `@file` mentions and attachment
    /// chips such as `[TXT1 2.1 KB]` stand out from the text.
    fn user_message_row(self, row: &str) -> String {
        let mut styled = String::new();
        let mut text = String::new();
        let mut rest = row;
        while !rest.is_empty() {
            let chip_end = if rest.starts_with("[TXT") || rest.starts_with("[IMG") {
                rest.find(']')
            } else {
                None
            };
            let (piece, role) = if let Some(end) = chip_end {
                (&rest[..=end], Role::ComposerChip)
            } else {
                let word_end = rest.find(' ').map_or(rest.len(), |space| space + 1);
                let word = &rest[..word_end];
                if word.trim_end().len() > 1 && word.starts_with('@') {
                    (word, Role::Path)
                } else {
                    text.push_str(word);
                    rest = &rest[word_end..];
                    continue;
                }
            };
            if !text.is_empty() {
                styled.push_str(&self.paint(&std::mem::take(&mut text), Role::InputCard));
            }
            styled.push_str(&self.paint(piece, role));
            rest = &rest[piece.len()..];
        }
        if !text.is_empty() {
            styled.push_str(&self.paint(&text, Role::InputCard));
        }
        styled
    }

    /// Starts raw native output with a shell-specific transcript branch.
    #[must_use]
    pub fn native_output_prefix(&self) -> String {
        if self.settings.output == OutputMode::ScreenReader {
            return "Shell output: ".to_owned();
        }
        format!("  {} ", self.paint("╰─", Role::Muted))
    }

    /// Renders a compact, non-blocking startup readiness summary.
    #[must_use]
    pub fn startup_status(&self, context: &StartupContext<'_>) -> String {
        let pack = context.model.unwrap_or("not configured");
        let instance = context.instance_name.unwrap_or("unnamed");
        let state = if context.agent_configured {
            "agent ready"
        } else {
            "native shell ready · AI disconnected · run /auth login to connect"
        };
        if self.settings.output == OutputMode::ScreenReader {
            return format!(
                "crumb {} on {}\n{state}; instance {instance}; pack {pack}; mode {}",
                context.version, context.platform, context.mode
            );
        }
        format!(
            "{}  {}\n{}  {}",
            self.paint(" SESSION ", Role::SessionBadge),
            self.paint(
                &format!("crumb {} · {}", context.version, context.platform),
                Role::Muted
            ),
            self.paint(
                if context.agent_configured {
                    "●"
                } else {
                    "○"
                },
                Role::Prompt
            ),
            self.paint(
                &format!(
                    "{state} · instance {instance} · pack {pack} · {}",
                    context.mode
                ),
                Role::Muted
            )
        )
    }

    /// Renders the stable context shown before a Harness turn begins.
    #[must_use]
    pub fn agent_header(
        &self,
        model: &str,
        effort: Option<&str>,
        mode: &str,
        skill: Option<&str>,
    ) -> String {
        self.agent_header_for_width(model, effort, mode, skill, u16::MAX)
    }

    /// Renders Harness context without crossing the terminal UI margins:
    /// one dim line under the user's message, aligned with its text.
    #[must_use]
    pub fn agent_header_for_width(
        &self,
        model: &str,
        effort: Option<&str>,
        mode: &str,
        skill: Option<&str>,
        terminal_width: u16,
    ) -> String {
        let mut details = vec![format!("pack {model}"), format!("mode {mode}")];
        if let Some(effort) = effort {
            details.push(format!("effort {effort}"));
        }
        if let Some(skill) = skill {
            details.push(format!("skill {skill}"));
        }
        if self.settings.output == OutputMode::ScreenReader {
            return format!("Crumb agent\n{}", details.join(", "));
        }
        let content_width = usize::from(terminal_width.saturating_sub(6)).max(1);
        wrap_terminal_line(&details.join(FOOTER_SEPARATOR), content_width)
            .into_iter()
            .map(|line| format!("    {}", self.paint(&line, Role::Muted)))
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// Renders one committed Harness response without protocol metadata.
    #[must_use]
    pub fn agent_response(&self, response: &str) -> String {
        self.agent_response_for_width(response, u16::MAX)
    }

    /// Renders one committed Harness response inside the terminal UI margins.
    #[must_use]
    pub fn agent_response_for_width(&self, response: &str, terminal_width: u16) -> String {
        let response = visible_agent_text(response);
        let response =
            render_terminal_markdown(*self, &response, answer_content_width(terminal_width));
        if self.settings.output == OutputMode::ScreenReader {
            return response;
        }
        let mut lines = response.lines();
        let Some(first) = lines.next() else {
            return format!("\n  {}", self.answer_marker());
        };
        let mut body = format!("\n  {} {first}", self.answer_marker());
        for line in lines {
            body.push('\n');
            body.push_str(ANSWER_INDENT);
            body.push_str(line);
        }
        body
    }

    /// The accent mark that starts an answer; the lines after it are
    /// indented by [`ANSWER_INDENT`].
    pub(crate) fn answer_marker(self) -> String {
        self.paint("◆", Role::AccentStrong)
    }

    /// Colors a line that reports an error.
    #[must_use]
    pub fn error_text(&self, line: &str) -> String {
        self.paint(line, Role::Error)
    }

    /// A hint about a failed command, aligned with its output.
    #[must_use]
    pub fn help_line(&self, message: &str) -> String {
        if self.settings.output == OutputMode::ScreenReader {
            return format!("Help: {message}");
        }
        format!(
            "       {} {message}",
            self.paint("help", Role::AccentStrong)
        )
    }

    /// The failed exit code and the keys that answer it.
    #[must_use]
    pub fn recovery_prompt(&self, exit_code: i32) -> String {
        if self.settings.output == OutputMode::ScreenReader {
            return format!(
                "Command exited {exit_code}. Press A to ask AI, Enter to continue, Control C to cancel."
            );
        }
        let key = |label| self.paint(label, Role::AccentStrong);
        format!(
            "  {} {}   {} Ask AI   {} Continue   {} Cancel",
            self.paint("╰─", Role::Muted),
            self.paint(&format!("✗ exit {exit_code}"), Role::ErrorStrong),
            key("[A]"),
            key("[Enter]"),
            key("[^C]"),
        )
    }

    /// Renders a recoverable command failure without ending the terminal session.
    #[must_use]
    pub fn command_error(&self, message: &str) -> String {
        self.command_error_for_width(message, u16::MAX)
    }

    /// Renders a recoverable command failure inside the terminal UI margins.
    #[must_use]
    pub fn command_error_for_width(&self, message: &str, terminal_width: u16) -> String {
        if self.settings.output == OutputMode::ScreenReader {
            return format!("Crumb command failed: {message}");
        }
        let mut output = format!(
            "  {} {}",
            self.paint("✗", Role::ErrorStrong),
            self.paint("Command failed", Role::Strong)
        );
        let content_width = usize::from(terminal_width.saturating_sub(8)).max(1);
        for (index, line) in wrap_terminal_line(message, content_width)
            .into_iter()
            .enumerate()
        {
            let lead = if index == 0 { "╰" } else { " " };
            let _ = write!(output, "\n    {} {line}", self.paint(lead, Role::Muted));
        }
        output
    }

    /// Renders a compact semantic status line using the active UI settings.
    #[must_use]
    pub fn status_line(&self, tone: StatusTone, message: &str) -> String {
        if self.settings.output == OutputMode::ScreenReader {
            let label = match tone {
                StatusTone::Info => "Info",
                StatusTone::Action => "Action",
                StatusTone::Waiting => "Waiting",
                StatusTone::Success => "Success",
                StatusTone::Warning => "Warning",
            };
            return format!("{label}: {message}");
        }
        let (marker, marker_style, message_style) = match tone {
            StatusTone::Info => ("◆", Role::Prompt, Role::Plain),
            StatusTone::Action => ("›", Role::AccentStrong, Role::Info),
            StatusTone::Waiting => ("◌", Role::WarningStrong, Role::Muted),
            StatusTone::Success => ("●", Role::SuccessStrong, Role::Success),
            StatusTone::Warning => ("!", Role::WarningStrong, Role::Warning),
        };
        format!(
            "  {} {}",
            self.paint(marker, marker_style),
            self.paint(message, message_style)
        )
    }

    /// Renders the persistent handoff shown after leaving the alternate screen.
    #[must_use]
    pub fn session_handoff(
        self,
        elapsed: Duration,
        session_id: Option<&str>,
        session_tokens: u64,
    ) -> String {
        let runtime = format!("Runtime  {:.1}s", elapsed.as_secs_f32());
        let session = session_id.map_or_else(
            || "Session  no agent session".to_owned(),
            |id| format!("Session  {id} · ~{} tokens", compact_tokens(session_tokens)),
        );
        let resume = session_id.map_or_else(
            || "Resume   start crumb to begin a session".to_owned(),
            |id| format!("Resume   crumb --resume={id}"),
        );
        if self.settings.output == OutputMode::ScreenReader {
            return format!("{runtime}\n{session}\n{resume}");
        }
        let details = [runtime, session, resume];
        let art = trim_art(PANDA_CLOSING);
        let art_lines = art.lines().collect::<Vec<_>>();
        let detail_start = art_lines.len().saturating_sub(details.len()) / 2;
        let art_width = art
            .lines()
            .map(|line| line.chars().count())
            .max()
            .unwrap_or_default();
        art_lines
            .into_iter()
            .enumerate()
            .map(|(index, line)| {
                let detail = index
                    .checked_sub(detail_start)
                    .and_then(|detail_index| details.get(detail_index))
                    .map_or("", String::as_str);
                format!(
                    "  {}   {}",
                    self.paint(&format!("{line:<art_width$}"), Role::ArtGray),
                    self.paint(detail, Role::Muted)
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// Renders a Harness failure without conflating it with native shell output.
    #[must_use]
    pub fn agent_error(&self, message: &str, cancelled: bool) -> String {
        self.agent_error_for_width(message, cancelled, u16::MAX)
    }

    /// Renders a Harness failure inside the terminal UI margins.
    #[must_use]
    pub fn agent_error_for_width(
        &self,
        message: &str,
        cancelled: bool,
        terminal_width: u16,
    ) -> String {
        let (marker, title) = if cancelled {
            ("■", "Agent cancelled")
        } else {
            ("✗", "Agent unavailable")
        };
        if self.settings.output == OutputMode::ScreenReader {
            return format!("{title}: {message}");
        }
        let mut output = format!(
            "  {} {}",
            self.paint(
                marker,
                if cancelled {
                    Role::WarningStrong
                } else {
                    Role::ErrorStrong
                }
            ),
            self.paint(title, Role::Strong)
        );
        let content_width = usize::from(terminal_width.saturating_sub(8)).max(1);
        for (index, line) in wrap_terminal_line(message, content_width)
            .into_iter()
            .enumerate()
        {
            let lead = if index == 0 { "╰" } else { " " };
            let _ = write!(
                output,
                "\n    {} {}",
                self.paint(lead, Role::Muted),
                self.paint(&line, Role::Muted)
            );
        }
        output
    }

    /// Renders one Harness step: a dim `●` and the label, whose first part
    /// (`Ran command`) reads normally and whose details are dim.
    #[must_use]
    pub fn agent_activity(&self, label: &str) -> String {
        if self.settings.output == OutputMode::ScreenReader {
            return format!("Activity: {label}");
        }
        self.step_line("●", Role::Muted, label)
    }

    /// Renders a finished tool. Only the marker carries the outcome: a
    /// green `●` for success and a red `✗` for failure, so it still reads
    /// without colour.
    #[must_use]
    pub fn agent_tool_finished(&self, label: &str, success: bool) -> String {
        if self.settings.output == OutputMode::ScreenReader {
            return if success {
                format!("Activity: {label}")
            } else {
                format!("Failed: {label}")
            };
        }
        if success {
            self.step_line("●", Role::SuccessStrong, label)
        } else {
            self.step_line("✗", Role::ErrorStrong, label)
        }
    }

    /// `  ● Title · details`: the marker in `marker_role`, the title up to
    /// the first separator in normal text, the rest dim.
    fn step_line(self, marker: &str, marker_role: Role, label: &str) -> String {
        let (title, details) = label
            .split_once(FOOTER_SEPARATOR)
            .map_or((label, None), |(title, details)| (title, Some(details)));
        let details = details.map_or_else(String::new, |details| {
            self.paint(&format!("{FOOTER_SEPARATOR}{details}"), Role::Muted)
        });
        format!("  {} {title}{details}", self.paint(marker, marker_role))
    }

    /// Styles the plain-text output of a slash command for the transcript.
    /// A `◆ Title · details` header gets a cyan marker and a bold title,
    /// `◇` notices match the turn notices, and the indented body moves under
    /// the title with dim keys, coloured `●`/`○` markers and highlighted
    /// `code`. Lines that already carry their own styling are left alone.
    #[must_use]
    pub fn command_output(&self, output: &str) -> String {
        if self.settings.output == OutputMode::ScreenReader {
            return output.to_owned();
        }
        output
            .split('\n')
            .map(|line| self.command_output_line(line))
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn command_output_line(self, line: &str) -> String {
        if line.trim().is_empty() || line.contains('\x1b') {
            return line.to_owned();
        }
        if let Some(header) = line.strip_prefix("◆ ") {
            let (title, details) = header
                .split_once(FOOTER_SEPARATOR)
                .map_or((header, None), |(title, details)| (title, Some(details)));
            let details = details.map_or_else(String::new, |details| {
                self.paint(&format!("{FOOTER_SEPARATOR}{details}"), Role::Muted)
            });
            return format!(
                "  {} {}{details}",
                self.paint("◆", Role::Prompt),
                self.paint(title, Role::Strong)
            );
        }
        if let Some(notice) = line.strip_prefix("◇ ") {
            return format!(
                "  {} {}",
                self.paint("◇", Role::Prompt),
                self.paint(notice, Role::Notice)
            );
        }
        // The body sits under the title; a bare message keeps the gutter.
        line.strip_prefix("  ").map_or_else(
            || format!("  {}", self.inline_code(line)),
            |body| format!("    {}", self.command_body(body)),
        )
    }

    fn command_body(self, body: &str) -> String {
        for (marker, style) in [("● ", Role::SuccessStrong), ("○ ", Role::Muted)] {
            if let Some(rest) = body.strip_prefix(marker) {
                return format!(
                    "{} {}",
                    self.paint(marker.trim_end(), style),
                    self.inline_code(rest)
                );
            }
        }
        // `key      value` rows: the key and its padding are dimmed.
        if let Some(split) = body.find("  ")
            && (1..=24).contains(&split)
            && !body[..split].contains(FOOTER_SEPARATOR)
        {
            let value_start = body[split..]
                .find(|character: char| character != ' ')
                .map_or(body.len(), |offset| split + offset);
            return format!(
                "{}{}",
                self.paint(&body[..value_start], Role::Muted),
                self.inline_code(&body[value_start..])
            );
        }
        self.inline_code(body)
    }

    /// Highlights text between backticks and drops the backticks. Text with
    /// an unmatched backtick is returned as it is.
    fn inline_code(self, text: &str) -> String {
        if !text.matches('`').count().is_multiple_of(2) {
            return text.to_owned();
        }
        text.split('`')
            .enumerate()
            .map(|(index, part)| {
                if index % 2 == 1 {
                    self.paint(part, Role::Code)
                } else {
                    part.to_owned()
                }
            })
            .collect()
    }

    /// One row of the queued follow-ups shown just above the composer,
    /// cut to the terminal width.
    #[must_use]
    pub fn queued_follow_up_row(&self, text: &str, terminal_width: u16) -> String {
        let text = fit_terminal_text(text, usize::from(terminal_width.saturating_sub(5)));
        if self.settings.output == OutputMode::ScreenReader {
            return format!("Queued: {text}");
        }
        format!(
            "  {} {}",
            self.paint("◇", Role::Info),
            self.paint(&text, Role::Muted)
        )
    }

    /// One compact line for a message typed while a turn runs, among the
    /// turn's steps: `↳ queued · fix the test`. `state` says where it went
    /// (added to the current work, queued, running now); the message is
    /// cut to one row of the terminal width.
    #[must_use]
    pub fn steering_message(&self, state: &str, message: &str, terminal_width: u16) -> String {
        let message = message.split_whitespace().collect::<Vec<_>>().join(" ");
        if self.settings.output == OutputMode::ScreenReader {
            return format!("Follow-up {state}: {message}");
        }
        // The gutter, arrow and separators take 7 columns, plus a margin.
        let room = usize::from(terminal_width)
            .saturating_sub(9)
            .saturating_sub(state.chars().count())
            .max(8);
        format!(
            "  {} {} {}",
            self.paint("↳", Role::Accent),
            self.paint(&format!("{state} ·"), Role::Muted),
            self.paint(&fit_terminal_text(&message, room), Role::Plain)
        )
    }

    /// Renders a turn notice, such as a queued follow-up or a pause, among
    /// the turn's steps.
    #[must_use]
    pub fn agent_notice(&self, message: &str) -> String {
        if self.settings.output == OutputMode::ScreenReader {
            return format!("Notice: {message}");
        }
        format!(
            "  {} {}",
            self.paint("◇", Role::Accent),
            self.paint(message, Role::Notice)
        )
    }

    /// A notice of several lines: the first as [`Self::agent_notice`], the
    /// rest indented under it on the same rail.
    #[must_use]
    pub fn agent_notice_block(&self, message: &str) -> String {
        let mut lines = message.lines();
        let mut block = self.agent_notice(lines.next().unwrap_or_default());
        for line in lines {
            block.push('\n');
            if self.settings.output == OutputMode::ScreenReader {
                block.push_str(line.trim_start());
            } else {
                block.push_str("    ");
                block.push_str(&self.paint(line.trim_start(), Role::Muted));
            }
        }
        block
    }

    /// Renders one edited-file activity with semantic diff colors.
    #[must_use]
    pub fn agent_file_change(&self, path: &str, additions: u64, deletions: u64) -> String {
        self.agent_change_activity(&format!("Edited · {path}"), additions, deletions)
    }

    /// Renders the final per-turn edit summary with green additions and red deletions.
    #[must_use]
    pub fn agent_change_summary(&self, edits: &[(&str, u64, u64)]) -> String {
        let additions = edits.iter().map(|(_, additions, _)| additions).sum::<u64>();
        let deletions = edits.iter().map(|(_, _, deletions)| deletions).sum::<u64>();
        let noun = if edits.len() == 1 { "file" } else { "files" };
        let mut output = self.agent_change_activity(
            &format!("Changes · {} {noun}", edits.len()),
            additions,
            deletions,
        );
        for (path, added, deleted) in edits {
            let _ = write!(
                output,
                "\n    {}  {} {}",
                self.paint(path, Role::Secondary),
                self.paint(&format!("+{added}"), Role::DiffAdd),
                self.paint(&format!("-{deleted}"), Role::DiffRemove)
            );
        }
        output
    }

    fn agent_change_activity(self, label: &str, additions: u64, deletions: u64) -> String {
        let counts = format!("+{additions} -{deletions}");
        if self.settings.output == OutputMode::ScreenReader {
            return format!("Activity: {label} · {counts}");
        }
        format!(
            "  {} {label} {} {} {}",
            self.paint("●", Role::SuccessStrong),
            self.paint("·", Role::Muted),
            self.paint(&format!("+{additions}"), Role::DiffAdd),
            self.paint(&format!("-{deletions}"), Role::DiffRemove)
        )
    }

    /// Renders one subdued, always-visible summary for an inter-agent exchange.
    ///
    /// Message bodies, tool output, and file paths are intentionally excluded;
    /// a later transcript control can expose approved details independently.
    #[must_use]
    pub fn peer_activity(&self, activity: &PeerActivity<'_>) -> String {
        let seconds = activity.elapsed.as_secs_f32();
        let artifacts = match activity.artifact_count {
            0 => String::new(),
            1 => " · 1 artifact".to_owned(),
            count => format!(" · {count} artifacts"),
        };
        let label = format!(
            "{} ↔ {} · {} · {seconds:.1}s{artifacts}",
            activity.local_name,
            activity.remote_name,
            activity.state.label(),
        );
        if self.settings.output == OutputMode::ScreenReader {
            format!("Agent exchange: {label}")
        } else {
            format!(
                "  {} {}",
                self.paint("⇄", Role::Accent),
                self.paint(&label, Role::Secondary)
            )
        }
    }

    /// Renders explicitly inspected peer content as bounded plain text.
    ///
    /// Peer input is never interpreted as terminal Markdown. ANSI sequences,
    /// terminal controls, and bidirectional text controls are removed before
    /// subdued rendering, and both source and rendered line counts are capped.
    #[must_use]
    pub fn peer_untrusted_text_for_width(&self, content: &str, terminal_width: u16) -> String {
        let content = sanitize_peer_text(content);
        let content_width = usize::from(terminal_width.saturating_sub(10)).max(1);
        let lines = content
            .lines()
            .flat_map(|line| wrap_terminal_line(line, content_width))
            .take(PEER_INSPECTION_MAX_LINES)
            .collect::<Vec<_>>();
        if self.settings.output == OutputMode::ScreenReader {
            return format!("Peer delivery details:\n{}", lines.join("\n"));
        }
        let mut output = format!(
            "    {} {}",
            self.paint("╰", Role::Muted),
            self.paint("peer delivery details", Role::Secondary)
        );
        for line in lines {
            let _ = write!(output, "\n      {}", self.paint(&line, Role::Secondary));
        }
        output
    }

    /// Text the model wrote before its final answer, in grey.
    #[must_use]
    pub fn agent_interim_for_width(&self, response: &str, terminal_width: u16) -> String {
        strip_sgr(&self.agent_response_for_width(response, terminal_width))
            .split('\n')
            .map(|line| self.paint(line, Role::Muted))
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// The last `rows` grey lines of a streaming answer; empty where lines
    /// cannot be redrawn.
    #[must_use]
    pub fn agent_live_preview(&self, response: &str, width: u16, rows: u16) -> Vec<String> {
        if self.settings.output != OutputMode::Rich || visible_agent_text(response).is_empty() {
            return Vec::new();
        }
        let rendered = self.agent_interim_for_width(response, width);
        let lines = rendered.split('\n').collect::<Vec<_>>();
        lines[lines.len().saturating_sub(usize::from(rows))..]
            .iter()
            .map(|line| (*line).to_owned())
            .collect()
    }

    /// Renders bounded tool output as a distinct transcript block.
    #[must_use]
    pub fn agent_tool_output_for_width(&self, content: &str, terminal_width: u16) -> String {
        let content = content.trim_end();
        if self.settings.output == OutputMode::ScreenReader {
            return format!("Tool output:\n{content}");
        }
        let content_width = usize::from(terminal_width.saturating_sub(8)).max(1);
        let mut output = format!(
            "    {} {}",
            self.paint("╰", Role::Muted),
            self.paint("output", Role::Secondary)
        );
        for source_line in content.lines() {
            for line in wrap_terminal_line(&expand_tabs(source_line), content_width) {
                let _ = write!(output, "\n      {}", self.paint(&line, Role::Muted));
            }
        }
        output
    }

    /// Renders the clickable summary row for captured tool output:
    /// `╰ 5 lines · 33 B · ctrl+o to expand`.
    #[must_use]
    pub fn agent_tool_output_toggle(&self, expanded: bool, lines: usize, bytes: usize) -> String {
        let noun = if lines == 1 { "line" } else { "lines" };
        let action = if expanded { "collapse" } else { "expand" };
        let label = format!("{lines} {noun} · {bytes} B · ctrl+o to {action}");
        if self.settings.output == OutputMode::ScreenReader {
            return format!("Tool output: {label}");
        }
        format!(
            "    {} {}",
            self.paint("╰", Role::Muted),
            self.paint(&label, Role::Secondary)
        )
    }

    /// Renders only the body of an expanded tool-output block.
    #[must_use]
    pub fn agent_tool_output_body_for_width(
        &self,
        content: &str,
        terminal_width: u16,
    ) -> Vec<String> {
        let content_width = usize::from(terminal_width.saturating_sub(8)).max(1);
        content
            .trim_end()
            .lines()
            .flat_map(|source_line| wrap_terminal_line(&expand_tabs(source_line), content_width))
            .map(|line| {
                if self.settings.output == OutputMode::ScreenReader {
                    line
                } else {
                    format!("      {}", self.paint(&line, Role::Muted))
                }
            })
            .collect()
    }

    /// Renders a durable tool outcome in the scrolling transcript.
    #[must_use]
    pub fn agent_tool_result(&self, name: &str, success: bool) -> String {
        let state = if success { "completed" } else { "failed" };
        let (title, detail) = if name == PARALLEL_TOOL {
            (
                if success {
                    "Agent team reported"
                } else {
                    "Agent team failed"
                },
                "parallel findings returned to the parent Harness",
            )
        } else {
            (
                if success {
                    "Tool completed"
                } else {
                    "Tool failed"
                },
                name,
            )
        };
        if self.settings.output == OutputMode::ScreenReader {
            return if name == PARALLEL_TOOL {
                format!("Parallel agent team {state}")
            } else {
                format!("Tool {name} {state}")
            };
        }
        let label = format!("{title}{FOOTER_SEPARATOR}{detail}");
        if success {
            self.step_line("●", Role::SuccessStrong, &label)
        } else {
            self.step_line("✗", Role::ErrorStrong, &label)
        }
    }

    /// Renders an approval request without implying that the model can grant it.
    #[must_use]
    pub fn agent_approval_required(&self, name: &str) -> String {
        if self.settings.output == OutputMode::ScreenReader {
            return format!("Approval required for tool {name}");
        }
        let detail = if name == PARALLEL_TOOL {
            "Koi · Nyx · Rune · Echo · user permission required".to_owned()
        } else {
            format!("{name} · user permission required")
        };
        format!(
            "  {} {}\n    {} {detail}",
            self.paint("?", Role::WarningStrong),
            self.paint(
                if name == PARALLEL_TOOL {
                    "Allow a parallel agent team?"
                } else {
                    "Approval required"
                },
                Role::Strong,
            ),
            self.paint("╰", Role::Muted)
        )
    }

    /// Renders a trusted allow-once decision with an optional bounded summary.
    #[must_use]
    pub fn agent_approval_prompt(
        &self,
        name: &str,
        risk: &str,
        digest: &str,
        detail: Option<&str>,
    ) -> String {
        self.agent_approval_prompt_with_preview(name, risk, digest, detail, None)
    }

    /// An approval prompt with a preview, such as a file edit's diff from
    /// [`Renderer::diff_block`], between the action and the keys.
    #[must_use]
    pub fn agent_approval_prompt_with_preview(
        &self,
        name: &str,
        risk: &str,
        digest: &str,
        detail: Option<&str>,
        preview: Option<&str>,
    ) -> String {
        let short_digest = digest.get(..12).unwrap_or(digest);
        if self.settings.output == OutputMode::ScreenReader {
            let mut prompt = format!(
                "Approval required for {name}, risk {risk}, request {short_digest}. Enter or y allows once; n or escape denies. Saved for this project: a always allows this tool; s switches to Auto; f to Unrestricted."
            );
            if let Some(detail) = detail {
                let _ = write!(prompt, " Requested action: {detail}.");
            }
            if let Some(preview) = preview {
                let _ = write!(prompt, " Changes:\n{preview}");
            }
            return prompt;
        }
        let mut prompt = self.approval_header("Allow", name, &format!("{risk} · {short_digest}"));
        if let Some(detail) = detail {
            prompt.push_str(&self.approval_detail(detail));
        }
        if let Some(preview) = preview {
            let _ = write!(prompt, "\n{preview}");
        }
        prompt.push_str(&self.approval_keys(APPROVAL_KEYS_SAVING));
        prompt
    }

    /// The first row of an approval prompt: the question, the tool and what
    /// identifies the request, on a yellow rail that sets it apart from the
    /// turn's activity.
    fn approval_header(self, question: &str, name: &str, meta: &str) -> String {
        format!(
            "  {}  {} {} {}",
            self.paint("│", Role::Warning),
            self.paint("?", Role::WarningStrong),
            self.paint(&format!("{question} {name}"), Role::Strong),
            self.paint(&format!("· {meta}"), Role::Muted)
        )
    }

    fn approval_detail(self, detail: &str) -> String {
        format!(
            "\n  {}    {}",
            self.paint("│", Role::Warning),
            self.paint(detail, Role::Prompt)
        )
    }

    fn approval_keys(self, keys: &str) -> String {
        format!(
            "\n  {}    {}",
            self.paint("│", Role::Warning),
            self.paint(keys, Role::Muted)
        )
    }

    /// The fixed bottom row while an approval waits: every choice and its
    /// key, cut down to fit `terminal_width`. `saving` offers the choices
    /// that are saved for the project.
    #[must_use]
    pub fn approval_choice_bar(&self, terminal_width: u16, saving: bool) -> String {
        let tiers: &[&[(&str, &str)]] = if saving {
            &[
                &[
                    ("Enter/y", "once"),
                    ("a", "always this tool"),
                    ("s", "if risky"),
                    ("f", "unrestricted"),
                    ("n/Esc", "deny"),
                    ("PgUp/PgDn", "scroll"),
                ],
                &[
                    ("y", "once"),
                    ("a", "always"),
                    ("s", "risky"),
                    ("f", "unrestricted"),
                    ("n", "deny"),
                ],
                &[("y", "once"), ("n", "deny"), ("a/s/f", "save")],
            ]
        } else {
            &[
                &[
                    ("Enter/y", "allow once"),
                    ("n/Esc", "deny"),
                    ("PgUp/PgDn", "scroll"),
                ],
                &[("y", "allow"), ("n", "deny")],
            ]
        };
        let available = usize::from(terminal_width.saturating_sub(2));
        let Some(tier) = tiers
            .iter()
            .find(|tier| approval_choices_text(tier).chars().count() <= available)
        else {
            let last = tiers.last().copied().unwrap_or_default();
            let text = fit_terminal_text(&approval_choices_text(last), available);
            return format!("  {}", self.paint(&text, Role::Warning));
        };
        let separator = self.paint(FOOTER_SEPARATOR, Role::Muted);
        let choices = tier
            .iter()
            .map(|(key, label)| {
                format!(
                    "{} {}",
                    self.paint(key, Role::WarningStrong),
                    self.paint(label, Role::Muted)
                )
            })
            .collect::<Vec<_>>()
            .join(&separator);
        format!("  {choices}")
    }

    /// Renders a one-shot approval for an action other people will see. The
    /// preview (what will be posted, and where) is shown in full, and no
    /// persistent tool or permission-mode elevation is offered.
    #[must_use]
    pub fn outward_approval_prompt(&self, name: &str, digest: &str, preview: &str) -> String {
        let short_digest = digest.get(..12).unwrap_or(digest);
        if self.settings.output == OutputMode::ScreenReader {
            return format!(
                "Approval required for {name}, which posts publicly as you, request {short_digest}. {preview}. Enter or y allows this once; n or escape denies."
            );
        }
        let mut prompt = self.approval_header(
            "Post as you ·",
            name,
            &format!("always asks · {short_digest}"),
        );
        for line in preview.lines() {
            prompt.push_str(&self.approval_detail(line));
        }
        prompt.push_str(&self.approval_keys(APPROVAL_KEYS_ONCE));
        prompt
    }

    /// Renders a one-shot peer-exchange approval without offering persistent
    /// tool or permission-mode elevation.
    #[must_use]
    pub fn peer_approval_prompt(&self, name: &str, digest: &str, peer: Option<&str>) -> String {
        let short_digest = digest.get(..12).unwrap_or(digest);
        if self.settings.output == OutputMode::ScreenReader {
            let mut prompt = format!(
                "Peer communication approval required for {name}, request {short_digest}. Enter or y allows this exchange once; n or escape denies."
            );
            if let Some(peer) = peer {
                let _ = write!(prompt, " Selected peer: {peer}.");
            }
            return prompt;
        }
        let mut prompt = self.approval_header(
            "Allow",
            name,
            &format!("peer communication · {short_digest}"),
        );
        if let Some(peer) = peer {
            prompt.push_str(&self.approval_detail(&format!("peer {peer}")));
        }
        prompt.push_str(&self.approval_keys(APPROVAL_KEYS_ONCE));
        prompt
    }

    /// Starts a single-line terminal activity animation.
    #[must_use]
    pub fn activity(&self, label: &str) -> ActivityIndicator {
        self.activity_since(label, Instant::now())
    }

    /// [`Self::activity`] with a timer that started earlier.
    #[must_use]
    pub fn activity_since(&self, label: &str, since: Instant) -> ActivityIndicator {
        ActivityIndicator::start(
            label,
            self.settings.output == OutputMode::Rich && self.settings.motion == MotionMode::Full,
            self.settings.color,
            None,
            since,
        )
    }

    /// Starts an activity animation pinned to a zero-based terminal row.
    #[must_use]
    pub fn activity_at(&self, label: &str, row: u16) -> ActivityIndicator {
        ActivityIndicator::start(
            label,
            self.settings.output == OutputMode::Rich && self.settings.motion == MotionMode::Full,
            self.settings.color,
            Some(row),
            Instant::now(),
        )
    }

    #[must_use]
    pub fn prompt(&self, context: &PromptContext<'_>) -> String {
        let cwd = display_path(context.cwd);
        if self.settings.output != OutputMode::Rich {
            let mut segments = vec![format!("crumb {cwd}"), context.platform.to_string()];
            append_optional_segments(&mut segments, context);
            return format!("{}\n> ", segments.join(" | "));
        }

        let mut context_line = if context.show_location {
            self.paint(&format!("  {cwd}"), Role::Path)
        } else {
            String::from("  ")
        };
        if context.show_location
            && let Some(git) = context.git
        {
            let dirty = if git.dirty { " *" } else { "" };
            context_line
                .push_str(&self.paint(&format!("  git:{}{dirty}", git.branch), Role::Muted));
        }
        if let Some(exit_code) = context.last_exit_code
            && exit_code != 0
        {
            context_line.push_str(&self.paint(&format!("  exit:{exit_code}"), Role::Error));
        }
        let rule_width = usize::from(context.terminal_width.saturating_sub(6));
        format!(
            "{context_line}\n  {}\n  {} ",
            self.paint(&format!("╭{}╮", "─".repeat(rule_width)), Role::Muted),
            self.paint("│", Role::Muted)
        )
    }

    fn paint(self, text: &str, role: Role) -> String {
        if self.settings.color {
            active_theme().paint(text, role)
        } else {
            text.to_owned()
        }
    }
}

fn panda_mood(agent_configured: Option<bool>) -> PandaMood {
    match env::var("CRUMB_MOOD").as_deref() {
        Ok("awake") => PandaMood::Awake,
        Ok("cool") => PandaMood::Cool,
        _ if agent_configured == Some(true) => PandaMood::Cool,
        _ => PandaMood::Awake,
    }
}

const fn panda_art(mood: PandaMood) -> &'static str {
    match mood {
        PandaMood::Awake => PANDA_AWAKE,
        PandaMood::Cool => PANDA_COOL,
    }
}

fn paint_panda_line(renderer: Renderer, line: &str) -> String {
    let mut painted = String::new();
    for character in line.chars() {
        let color = match character {
            '╭' | '╮' | '╯' | '╰' | '─' | '│' => Role::ArtOutline,
            '█' | '═' => Role::ArtBody,
            '▛' | '▀' | '▜' => Role::ArtLight,
            '▌' | '▐' => Role::ArtMid,
            '▙' | '▄' | '▟' => Role::ArtShadow,
            '●' => Role::ArtEye,
            '░' => Role::ArtBlushLight,
            '▒' => Role::ArtBlush,
            '▓' => Role::ArtBlushDeep,
            '▆' | '▃' | '▂' => Role::ArtPink,
            _ => {
                painted.push(character);
                continue;
            }
        };
        painted.push_str(&renderer.paint(&character.to_string(), color));
    }
    painted
}

fn trim_art(art: &str) -> &str {
    art.trim()
}

/// What the agent map shows; built by the CLI from live session state.
#[derive(Clone, Debug, Default)]
pub struct AgentMapView {
    /// The main agent: folder, model pack, and context use.
    pub main: String,
    pub helpers: Vec<AgentMapHelper>,
    pub jobs: Vec<AgentMapJob>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AgentMapState {
    Working,
    Done,
    Failed,
}

#[derive(Clone, Debug)]
pub struct AgentMapHelper {
    pub name: String,
    pub task: String,
    pub write: bool,
    pub state: AgentMapState,
    pub elapsed: Duration,
    pub tokens: u64,
    pub activity: String,
}

#[derive(Clone, Debug)]
pub struct AgentMapJob {
    pub id: u32,
    pub label: String,
    pub status: String,
    pub running: bool,
    pub failed: bool,
    pub elapsed: Duration,
}

/// `41s`, `3m 50s`, `1h 02m`.
fn duration_text(duration: Duration) -> String {
    let seconds = duration.as_secs();
    match seconds {
        0..=59 => format!("{seconds}s"),
        60..=3_599 => format!("{}m {:02}s", seconds / 60, seconds % 60),
        _ => format!("{}h {:02}m", seconds / 3_600, seconds % 3_600 / 60),
    }
}

fn compact_tokens(tokens: u64) -> String {
    if tokens >= 1_000_000 {
        format!("{}.{}m", tokens / 1_000_000, tokens % 1_000_000 / 100_000)
    } else if tokens >= 1_000 {
        format!("{}.{}k", tokens / 1_000, tokens % 1_000 / 100)
    } else {
        tokens.to_string()
    }
}

const FOOTER_SEPARATOR: &str = " · ";

/// The indent of an answer's lines after the first, under its marker.
const ANSWER_INDENT: &str = "    ";

/// Columns an answer's text may use: the width less the gutter, the marker
/// and a right margin.
fn answer_content_width(terminal_width: u16) -> usize {
    usize::from(terminal_width.saturating_sub(6)).max(1)
}

/// The keys an approval prompt lists when its answer can be saved.
const APPROVAL_KEYS_SAVING: &str =
    "Enter/y once · a always this tool · s if risky · f unrestricted · n/Esc deny";

/// The keys a one-shot approval prompt lists.
const APPROVAL_KEYS_ONCE: &str = "Enter/y once · n/Esc deny";

/// Approval choices as plain text, used to measure a choice-bar tier.
fn approval_choices_text(choices: &[(&str, &str)]) -> String {
    choices
        .iter()
        .map(|(key, label)| format!("{key} {label}"))
        .collect::<Vec<_>>()
        .join(FOOTER_SEPARATOR)
}

/// The footer colour for a permission label: the more it allows, the louder.
fn permission_role(label: &str) -> Role {
    if label.contains("unrestricted") {
        Role::ErrorStrong
    } else if label.contains("accept edits") {
        Role::Warning
    } else if label.contains("plan mode") {
        Role::Info
    } else if label.contains("ask first") {
        Role::Success
    } else {
        Role::Accent
    }
}

/// A clickable item in the fullscreen footer.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FooterItem {
    Context,
    Git,
    Pack,
    Mode,
    Effort,
    /// Output of the user's `status_line.command`, shown in place of the
    /// context meter.
    StatusLine,
}

impl FooterItem {
    /// The item's name and a short explanation of how to change it.
    #[must_use]
    pub const fn help(self) -> (&'static str, &'static str) {
        match self {
            Self::Context => (
                "Model context",
                "How much of the model's context window this conversation uses; the cached share was served from the provider's prompt cache and costs less, and \"cache 4m\" is how long that cache stays warm for a cheap follow-up (see /cache). Older tool output is shortened automatically as it fills.",
            ),
            Self::Git => (
                "Git branch",
                "The branch of this folder's repository; * means uncommitted changes. Switch with git switch <branch>.",
            ),
            Self::Pack => (
                "Model pack",
                "The models Crumb uses for chat, images, and code. Change it with /pack use quick, balanced, or deep.",
            ),
            Self::Mode => (
                "Agent mode",
                "What Crumb may do without asking. Change it with /permissions or Shift+Tab; change how the agent works with /mode use <mode>.",
            ),
            Self::Effort => (
                "Reasoning effort",
                "How hard the model thinks before answering. Change it with /effort use light, medium, high, extra high, or default.",
            ),
            Self::StatusLine => (
                "Status line",
                "The first line printed by your status_line.command in .crumb/agent.json. It replaces the context meter; remove the setting to bring the meter back.",
            ),
        }
    }
}

/// The footer's items, left to right, sized for the terminal width.
#[must_use]
pub fn footer_items(
    context: &StartupContext<'_>,
    git: Option<&GitSegment>,
    terminal_width: u16,
) -> Vec<(FooterItem, String)> {
    let effort = context.effort.unwrap_or("default").to_owned();
    let mode = format!("mode {}", context.mode);
    if terminal_width < 60 {
        return vec![
            (
                FooterItem::Context,
                format!(
                    "{}/{}",
                    compact_tokens(context.context_tokens),
                    compact_tokens(context.session_budget_tokens)
                ),
            ),
            (FooterItem::Mode, mode),
            (FooterItem::Effort, effort),
        ];
    }
    let mut meter = context_meter(context);
    if let Some(percent) = context.cached_percent {
        let _ = write!(meter, " · {percent}% cached");
    }
    let mut items = vec![(FooterItem::Context, meter)];
    if let Some(git) = git {
        let dirty = if git.dirty { " *" } else { "" };
        items.push((FooterItem::Git, format!("git:{}{dirty}", git.branch)));
    }
    items.push((
        FooterItem::Pack,
        context.model.unwrap_or("native").to_owned(),
    ));
    items.push((FooterItem::Mode, mode));
    items.push((FooterItem::Effort, effort));
    items
}

/// The footer item under a zero-based terminal `column`, with its text.
#[must_use]
pub fn footer_item_at(items: &[(FooterItem, String)], column: u16) -> Option<(FooterItem, &str)> {
    let column = usize::from(column);
    // The rendered footer starts with a two-column gutter.
    let mut start = 2;
    for (item, text) in items {
        let end = start + visible_width(text);
        if (start..end).contains(&column) {
            return Some((*item, text.as_str()));
        }
        start = end + FOOTER_SEPARATOR.chars().count();
    }
    None
}

/// Shows a sanitised status line in place of the context meter, or leaves
/// the default footer untouched when there is none.
pub fn apply_status_line(items: &mut [(FooterItem, String)], status: Option<&str>) {
    let Some(status) = status.filter(|status| !strip_sgr(status).trim().is_empty()) else {
        return;
    };
    if let Some(slot) = items
        .iter_mut()
        .find(|(item, _)| *item == FooterItem::Context)
    {
        *slot = (FooterItem::StatusLine, status.to_owned());
    }
}

/// One piece of terminal text: a visible character or a colour (SGR) code.
enum StyledPiece {
    Char(char),
    Sgr(String),
}

/// Splits `text` into visible characters and SGR colour codes, dropping every
/// other escape sequence, control character, and bidirectional override.
fn styled_pieces(text: &str) -> Vec<StyledPiece> {
    let mut pieces = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(character) = chars.next() {
        match character {
            '\u{1b}' => match chars.next() {
                Some('[') => {
                    let mut params = String::new();
                    let mut last = None;
                    for next in chars.by_ref() {
                        if ('@'..='~').contains(&next) {
                            last = Some(next);
                            break;
                        }
                        params.push(next);
                    }
                    let colour = last == Some('m')
                        && params
                            .chars()
                            .all(|c| c.is_ascii_digit() || matches!(c, ';' | ':'));
                    if colour {
                        pieces.push(StyledPiece::Sgr(format!("\x1b[{params}m")));
                    }
                }
                Some(']' | 'P' | 'X' | '^' | '_') => skip_escape_string(&mut chars),
                _ => {}
            },
            '\u{90}' | '\u{98}' | '\u{9d}'..='\u{9f}' => skip_escape_string(&mut chars),
            '\u{9b}' => {
                for next in chars.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
            '\t' => pieces.push(StyledPiece::Char(' ')),
            _ if is_peer_control(character) || is_bidi_control(character) => {}
            _ => pieces.push(StyledPiece::Char(character)),
        }
    }
    pieces
}

/// Skips an OSC, DCS, or similar string up to its BEL or ST terminator.
fn skip_escape_string(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) {
    while let Some(next) = chars.next() {
        match next {
            '\u{7}' | '\u{9c}' => return,
            '\u{1b}' if chars.peek() == Some(&'\\') => {
                chars.next();
                return;
            }
            _ => {}
        }
    }
}

/// Makes a status-line command's output safe for the footer: the first line
/// only, colour (SGR) codes kept, every other control or escape sequence
/// removed, and at most `width` visible characters. Returns `None` when
/// nothing visible is left.
#[must_use]
pub fn sanitize_status_line(output: &str, width: usize) -> Option<String> {
    let line = output.lines().next().unwrap_or_default();
    let mut pieces = styled_pieces(line);
    while let Some(index) = pieces
        .iter()
        .rposition(|piece| matches!(piece, StyledPiece::Char(_)))
        && matches!(pieces[index], StyledPiece::Char(character) if character.is_whitespace())
    {
        pieces.remove(index);
    }
    let visible = pieces
        .iter()
        .any(|piece| matches!(piece, StyledPiece::Char(c) if !c.is_whitespace()));
    visible.then(|| render_pieces(&pieces, width))
}

fn render_pieces(pieces: &[StyledPiece], width: usize) -> String {
    let visible = pieces
        .iter()
        .filter(|piece| matches!(piece, StyledPiece::Char(_)))
        .count();
    let keep = if visible > width {
        width.saturating_sub(1)
    } else {
        visible
    };
    let mut text = String::new();
    let mut shown = 0;
    let mut styled = false;
    for piece in pieces {
        match piece {
            StyledPiece::Sgr(code) => {
                styled = true;
                text.push_str(code);
            }
            StyledPiece::Char(_) if shown >= keep => {}
            StyledPiece::Char(character) => {
                shown += 1;
                text.push(*character);
            }
        }
    }
    if visible > width && width > 0 {
        text.push('…');
    }
    if styled {
        text.push_str(RESET);
    }
    text
}

/// Truncates text that may hold SGR colour codes to `width` visible
/// characters, keeping the codes and ending with a reset when there are any.
fn fit_styled_text(text: &str, width: usize) -> String {
    if !text.contains('\u{1b}') {
        return fit_terminal_text(text, width);
    }
    render_pieces(&styled_pieces(text), width)
}

/// Removes SGR colour codes (and any other escape sequence) from `text`.
#[must_use]
pub fn strip_sgr(text: &str) -> String {
    styled_pieces(text)
        .into_iter()
        .filter_map(|piece| match piece {
            StyledPiece::Char(character) => Some(character),
            StyledPiece::Sgr(_) => None,
        })
        .collect()
}

fn visible_width(text: &str) -> usize {
    if text.contains('\u{1b}') {
        strip_sgr(text).chars().count()
    } else {
        text.chars().count()
    }
}

/// Wraps one line of styled terminal text to `width` columns. Colour codes
/// carry over to the continuation rows (each row ends with a reset), so a
/// wrapped command keeps its colour; other escape sequences are dropped from
/// wrapped lines. A line that already fits is returned unchanged.
#[must_use]
pub fn wrap_styled_line(text: &str, width: usize) -> Vec<String> {
    if width == 0 || visible_width(text) <= width {
        return vec![text.to_owned()];
    }
    let mut rows = Vec::new();
    let mut row = String::new();
    let mut row_width = 0;
    let mut active: Vec<String> = Vec::new();
    for piece in styled_pieces(text) {
        match piece {
            StyledPiece::Sgr(code) => {
                if code == RESET || code == BARE_RESET {
                    active.clear();
                } else {
                    active.push(code.clone());
                }
                row.push_str(&code);
            }
            StyledPiece::Char(character) => {
                if row_width == width {
                    if !active.is_empty() {
                        row.push_str(RESET);
                    }
                    rows.push(std::mem::replace(&mut row, active.concat()));
                    row_width = 0;
                }
                row.push(character);
                row_width += 1;
            }
        }
    }
    rows.push(row);
    rows
}

/// Splits `text` at the last space that keeps the first part within `width`.
fn split_terminal_words(text: &str, width: usize) -> (String, String) {
    if text.chars().count() <= width {
        return (text.to_owned(), String::new());
    }
    let head = text.chars().take(width + 1).collect::<String>();
    let cut = head.rfind(' ').filter(|&cut| cut > 0).unwrap_or_else(|| {
        head.char_indices()
            .nth(width)
            .map_or(head.len(), |(index, _)| index)
    });
    (
        text[..cut].trim_end().to_owned(),
        text[cut..].trim_start().to_owned(),
    )
}

fn context_meter(context: &StartupContext<'_>) -> String {
    let budget = context.session_budget_tokens.max(1);
    let used = context.context_tokens.min(budget);
    let filled = usize::try_from(
        used.saturating_mul(CONTEXT_METER_WIDTH as u64)
            .div_ceil(budget),
    )
    .unwrap_or(CONTEXT_METER_WIDTH)
    .min(CONTEXT_METER_WIDTH);
    let meter = format!(
        "{}{}",
        "━".repeat(filled),
        "─".repeat(CONTEXT_METER_WIDTH.saturating_sub(filled))
    );
    let percent = used.saturating_mul(100) / budget;
    format!(
        "Model context [{meter}] {percent:>3}% · {} / {}",
        compact_tokens(used),
        compact_tokens(context.session_budget_tokens)
    )
}

fn fit_terminal_text(text: &str, width: usize) -> String {
    let mut fitted = text.chars().take(width).collect::<String>();
    if text.chars().count() > width && width > 1 {
        fitted.pop();
        fitted.push('…');
    }
    fitted
}

fn split_terminal_line(text: &str, width: usize) -> (String, Option<String>) {
    if width == 0 || text.chars().count() <= width {
        return (text.to_owned(), None);
    }
    let prefix = text.chars().take(width).collect::<String>();
    let split = prefix
        .char_indices()
        .filter(|(_, character)| character.is_whitespace())
        .map(|(index, _)| index)
        .next_back()
        .filter(|index| *index > 0)
        .unwrap_or(prefix.len());
    let head = prefix[..split].trim_end().to_owned();
    let remainder = text[split..].trim_start().to_owned();
    (head, Some(remainder))
}

fn startup_punchline() -> &'static str {
    PUNCHLINES[startup_index(PUNCHLINES.len())]
}

fn startup_tip() -> &'static str {
    STARTUP_TIPS[startup_index(STARTUP_TIPS.len())]
}

/// A different index below `len` for each start.
fn startup_index(len: usize) -> usize {
    let elapsed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO);
    let process = u128::from(std::process::id());
    let width = u128::try_from(len.max(1)).unwrap_or(1);
    usize::try_from((elapsed.as_nanos() ^ process) % width).unwrap_or(0)
}

/// Serializes whole terminal frames across threads.
///
/// The activity animation runs on its own thread and, like the transcript
/// painter, saves and restores the cursor. Terminals keep a single saved
/// position, so frames written concurrently would restore each other's
/// cursor. Every frame writer holds this lock while it writes and flushes.
static TERMINAL_OUTPUT: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Holds the terminal frame lock; see [`TERMINAL_OUTPUT`].
pub fn lock_terminal_output() -> std::sync::MutexGuard<'static, ()> {
    TERMINAL_OUTPUT
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// One selectable row in a [`Renderer::choice_dialog`].
pub struct ChoiceRow<'a> {
    pub label: &'a str,
    pub detail: &'a str,
    /// `Some` renders a checkbox for multi-select lists.
    pub checked: Option<bool>,
}

/// Everything a [`Renderer::choice_dialog`] draws.
pub struct ChoiceDialogView<'a> {
    pub title: &'a str,
    pub notes: &'a [String],
    pub rows: &'a [ChoiceRow<'a>],
    pub selected: usize,
    pub visible_rows: usize,
    pub hint: &'a str,
}

/// A best-effort activity line that always clears itself before final output.
pub struct ActivityIndicator {
    running: Arc<AtomicBool>,
    /// Dropping the sender wakes the animation immediately instead of
    /// waiting out its frame delay.
    stop_signal: Option<std::sync::mpsc::Sender<()>>,
    thread: Option<JoinHandle<()>>,
    started: Instant,
    label: String,
    visible: bool,
    color: bool,
    row: Option<u16>,
}

impl ActivityIndicator {
    fn start(label: &str, animated: bool, color: bool, row: Option<u16>, since: Instant) -> Self {
        let running = Arc::new(AtomicBool::new(animated));
        let (stop_signal, stopped) = std::sync::mpsc::channel();
        let thread = animated.then(|| {
            let running = Arc::clone(&running);
            let label = label.to_owned();
            thread::spawn(move || animate_activity(&label, color, &running, &stopped, row, since))
        });
        Self {
            running,
            stop_signal: Some(stop_signal),
            thread,
            started: since,
            label: label.to_owned(),
            visible: animated,
            color,
            row,
        }
    }

    /// Returns the stable activity label so a fullscreen caller can relocate
    /// the animation after repainting a scrollable viewport.
    #[must_use]
    pub fn label(&self) -> &str {
        &self.label
    }

    /// Returns how long the current activity phase has been running.
    #[must_use]
    pub fn elapsed(&self) -> Duration {
        self.started.elapsed()
    }

    /// Returns the pinned terminal row used by a fullscreen activity.
    ///
    /// Replacements reuse this row so moving the input cursor into the
    /// composer cannot make an in-flight status jump to the footer.
    #[must_use]
    pub const fn row(&self) -> Option<u16> {
        self.row
    }

    /// Stops and clears the activity line before another message is rendered.
    pub fn finish(mut self) {
        self.stop();
    }

    /// Stops the animation and leaves one compact completion crumb.
    pub fn complete(mut self) {
        self.stop();
        if self.visible && self.row.is_none() {
            let elapsed = self.started.elapsed().as_secs_f32();
            let summary = if self.color {
                active_theme().paint(&format!(". Worked for {elapsed:.1}s"), Role::Spinner)
            } else {
                format!(". Worked for {elapsed:.1}s")
            };
            let _ = writeln!(io::stderr(), "{summary}");
            let _ = io::stderr().flush();
        }
    }

    fn stop(&mut self) {
        self.running.store(false, Ordering::Release);
        self.stop_signal.take();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
            clear_activity_line(self.row);
        }
    }
}

impl Drop for ActivityIndicator {
    fn drop(&mut self) {
        self.stop();
    }
}

fn animate_activity(
    label: &str,
    color: bool,
    running: &AtomicBool,
    stopped: &std::sync::mpsc::Receiver<()>,
    row: Option<u16>,
    started: Instant,
) {
    let mut frame = 0_usize;
    while running.load(Ordering::Acquire) {
        let cookie = COOKIE_SPINNER[frame];
        let meta = format!("({} · esc to stop)", activity_elapsed(started.elapsed()));
        let line = if color {
            let theme = active_theme();
            format!(
                "{} {} {}",
                theme.paint(cookie, Role::AccentStrong),
                theme.paint(label, Role::Strong),
                theme.paint(&meta, Role::Spinner)
            )
        } else {
            format!("{cookie} {label} {meta}")
        };
        write_activity_line(&line, row);
        frame = (frame + 1) % COOKIE_SPINNER.len();
        if stopped.recv_timeout(Duration::from_millis(140))
            != Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        {
            break;
        }
    }
}

/// `4.2s` for the first minute, then `1m 05s`.
fn activity_elapsed(elapsed: Duration) -> String {
    if elapsed.as_secs() < 60 {
        format!("{:.1}s", elapsed.as_secs_f32())
    } else {
        duration_text(elapsed)
    }
}

/// Draws the live activity line in place. Autowrap is off while drawing, so
/// a label wider than the terminal (a long shell command) is clipped at the
/// edge instead of wrapping, which would leave a stale copy on every tick.
fn write_activity_line(line: &str, row: Option<u16>) {
    let rendered = activity_line_frame(line, row);
    let _frame = lock_terminal_output();
    let mut terminal = io::stderr();
    let _ = terminal.write_all(rendered.as_bytes());
    let _ = terminal.flush();
}

fn activity_line_frame(line: &str, row: Option<u16>) -> String {
    const NO_WRAP: &str = "\x1b[?7l";
    const WRAP: &str = "\x1b[?7h";
    if let Some(row) = row {
        format!(
            "\x1b7\x1b[{};1H\x1b[2K{NO_WRAP}  {line}{WRAP}\x1b8",
            row.saturating_add(1)
        )
    } else {
        format!("\r\x1b[2K{NO_WRAP}  {line}{WRAP}")
    }
}

fn clear_activity_line(row: Option<u16>) {
    write_activity_line("", row);
}

/// Removes provider reasoning wrappers from text intended for the terminal.
#[must_use]
pub fn visible_agent_text(response: &str) -> String {
    let mut visible = response.to_owned();
    for (opening, closing) in [
        ("<thinking>", "</thinking>"),
        ("<think>", "</think>"),
        ("<TASK>", "</TASK>"),
        ("<task>", "</task>"),
    ] {
        while let Some(start) = visible.find(opening) {
            let tail = &visible[start + opening.len()..];
            let end = tail.find(closing).map_or(visible.len(), |offset| {
                start + opening.len() + offset + closing.len()
            });
            visible.replace_range(start..end, "");
        }
    }
    let visible = visible.trim();
    let body = visible
        .strip_prefix("<response>")
        .and_then(|body| body.strip_suffix("</response>"))
        .map_or(visible, str::trim);
    tidy_agent_lines(body)
}

/// Drops a hidden instruction some hosted models echo, and runs of blank lines.
fn tidy_agent_lines(body: &str) -> String {
    let mut kept: Vec<&str> = Vec::new();
    let mut fenced = false;
    for line in body.split('\n') {
        if !fenced && line.starts_with("You do not identify as ") {
            continue;
        }
        fenced ^= line.trim_start().starts_with("```");
        let blank = line.trim().is_empty();
        if blank && !fenced && kept.last().is_none_or(|last| last.trim().is_empty()) {
            continue;
        }
        kept.push(line);
    }
    kept.join("\n")
}

/// Replaces tabs with four spaces. Line wrapping counts columns, and a tab
/// would otherwise count as one column while the terminal draws up to eight.
fn expand_tabs(line: &str) -> std::borrow::Cow<'_, str> {
    if line.contains('\t') {
        std::borrow::Cow::Owned(line.replace('\t', "    "))
    } else {
        std::borrow::Cow::Borrowed(line)
    }
}

fn render_terminal_markdown(ui: Renderer, markdown: &str, content_width: usize) -> String {
    let mut output_lines = Vec::new();
    let mut state = MarkdownState::default();
    for line in markdown.lines() {
        state.push_line(ui, line, content_width, &mut output_lines);
    }
    state.finish(ui, content_width, &mut output_lines);
    output_lines.join("\n")
}

/// What one markdown source line's rendering depends on from the lines
/// before it: whether a code fence is open, and a mermaid diagram's source
/// so far. Every other construct renders from its own line.
#[derive(Clone, Debug, Default)]
struct MarkdownState {
    fence: Option<String>,
    mermaid_source: Vec<String>,
    highlighter: highlight::Highlighter,
}

impl MarkdownState {
    fn push_line(
        &mut self,
        ui: Renderer,
        line: &str,
        content_width: usize,
        output_lines: &mut Vec<String>,
    ) {
        let trimmed = line.trim_start();
        if let Some(info) = trimmed.strip_prefix("```") {
            if let Some(language) = self.fence.take() {
                if language.eq_ignore_ascii_case("mermaid") {
                    render_mermaid_block(ui, &self.mermaid_source, content_width, output_lines);
                    self.mermaid_source.clear();
                } else {
                    output_lines.push(ui.paint(CODE_BOTTOM, Role::Muted));
                }
            } else {
                let language = info.trim();
                if !language.eq_ignore_ascii_case("mermaid") {
                    let label = if language.is_empty() {
                        "code"
                    } else {
                        language
                    };
                    output_lines.push(format!(
                        "{} {}",
                        ui.paint(CODE_TOP, Role::Muted),
                        ui.paint(label, Role::Secondary)
                    ));
                }
                self.highlighter = highlight::Highlighter::new(language);
                self.fence = Some(language.to_owned());
            }
            return;
        }

        if self
            .fence
            .as_deref()
            .is_some_and(|language| language.eq_ignore_ascii_case("mermaid"))
        {
            self.mermaid_source.push(line.to_owned());
            return;
        }

        if self.fence.is_some() {
            for chunk in wrap_terminal_line(line, content_width.saturating_sub(2).max(1)) {
                // Colour only adds SGR codes, so widths stay as wrapped.
                let chunk = if ui.settings.color {
                    self.highlighter.chunk(&chunk)
                } else {
                    chunk
                };
                output_lines.push(format!("{} {chunk}", ui.paint("│", Role::Muted)));
            }
            self.highlighter.end_line();
            return;
        }

        for line in wrap_markdown_source_line(line, content_width) {
            output_lines.push(render_markdown_line(ui, &line));
        }
    }

    /// Closes a fence the text left open.
    fn finish(self, ui: Renderer, content_width: usize, output_lines: &mut Vec<String>) {
        if let Some(language) = self.fence {
            if language.eq_ignore_ascii_case("mermaid") {
                render_mermaid_block(ui, &self.mermaid_source, content_width, output_lines);
            } else {
                output_lines.push(ui.paint(CODE_BOTTOM, Role::Muted));
            }
        }
    }
}

/// The quiet frame around a code block: a rounded corner with the
/// language, a left rule, and a closing corner.
const CODE_TOP: &str = "╭─";
const CODE_BOTTOM: &str = "╰─";

fn render_mermaid_block(
    ui: Renderer,
    source: &[String],
    content_width: usize,
    output: &mut Vec<String>,
) {
    output.push(format!(
        "{} {}",
        ui.paint(CODE_TOP, Role::Muted),
        ui.paint("mermaid diagram · preview", Role::Secondary)
    ));
    if let Some(preview) = mermaid_terminal_preview(source) {
        for line in preview {
            for chunk in wrap_terminal_line(&line, content_width.saturating_sub(2).max(1)) {
                output.push(format!("{} {chunk}", ui.paint("│", Role::Muted)));
            }
        }
    } else {
        output.push(format!(
            "{} {}",
            ui.paint("│", Role::Muted),
            ui.paint("Preview unavailable for this Mermaid syntax", Role::Muted)
        ));
    }
    output.push(format!(
        "{} {}",
        ui.paint("├─", Role::Muted),
        ui.paint("source", Role::Secondary)
    ));
    for line in source {
        for chunk in wrap_terminal_line(line, content_width.saturating_sub(2).max(1)) {
            output.push(format!("{} {chunk}", ui.paint("│", Role::Muted)));
        }
    }
    output.push(ui.paint(CODE_BOTTOM, Role::Muted));
}

fn mermaid_terminal_preview(source: &[String]) -> Option<Vec<String>> {
    let diagram = source
        .iter()
        .map(|line| line.trim())
        .find(|line| !line.is_empty() && !line.starts_with("%%"))?;
    let sequence = diagram.eq_ignore_ascii_case("sequenceDiagram");
    let flow = diagram
        .split_whitespace()
        .next()
        .is_some_and(|word| matches!(word.to_ascii_lowercase().as_str(), "graph" | "flowchart"));
    if !sequence && !flow {
        return None;
    }

    let mut preview = Vec::new();
    for line in source.iter().map(|line| line.trim()).filter(|line| {
        !line.is_empty()
            && !line.starts_with("%%")
            && !line.eq_ignore_ascii_case("sequenceDiagram")
            && !line.starts_with("graph ")
            && !line.starts_with("flowchart ")
    }) {
        let Some((left, arrow, right)) = split_mermaid_edge(line) else {
            continue;
        };
        let (right, message) = if sequence {
            right
                .split_once(':')
                .map_or((right, ""), |(node, message)| (node, message.trim()))
        } else {
            (right, "")
        };
        let left = mermaid_node_label(left);
        let right = mermaid_node_label(right);
        if left.is_empty() || right.is_empty() {
            continue;
        }
        let connector = match arrow {
            "==>" => "══▶",
            "-.->" => "┄─▶",
            "---" => "───",
            _ => "──▶",
        };
        if message.is_empty() {
            preview.push(format!("〔{left}〕 {connector} 〔{right}〕"));
        } else {
            preview.push(format!("〔{left}〕 ── {message} ──▶ 〔{right}〕"));
        }
    }
    (!preview.is_empty()).then_some(preview)
}

fn split_mermaid_edge(line: &str) -> Option<(&str, &str, &str)> {
    ["-.->", "-->>", "->>", "-->", "==>", "---"]
        .into_iter()
        .find_map(|arrow| {
            line.split_once(arrow)
                .map(|(left, right)| (left.trim(), arrow, right.trim()))
        })
}

fn mermaid_node_label(node: &str) -> String {
    let node = node.trim();
    let node = if node.starts_with('|') {
        node.get(1..)
            .and_then(|tail| tail.split_once('|').map(|(_, node)| node))
            .unwrap_or(node)
    } else {
        node
    };
    for (opening, closing) in [('[', ']'), ('(', ')'), ('{', '}')] {
        if let Some(start) = node.find(opening)
            && let Some(end) = node[start + 1..].find(closing)
        {
            return node[start + 1..start + 1 + end]
                .trim_matches(['"', '\''])
                .to_owned();
        }
    }
    node.split_whitespace()
        .next()
        .unwrap_or_default()
        .trim_end_matches(';')
        .to_owned()
}

fn wrap_markdown_source_line(line: &str, width: usize) -> Vec<String> {
    let trimmed = line.trim_start();
    let indent = &line[..line.len() - trimmed.len()];
    let indent_width = indent.chars().count();
    let available = width.saturating_sub(indent_width).max(1);

    for marker in ["- ", "* ", "+ ", "> "] {
        if let Some(body) = trimmed.strip_prefix(marker) {
            let chunks = wrap_terminal_line(body, available.saturating_sub(2).max(1));
            return chunks
                .into_iter()
                .enumerate()
                .map(|(index, chunk)| {
                    let continuation = if index == 0 || marker == "> " {
                        marker
                    } else {
                        "  "
                    };
                    format!("{indent}{continuation}{chunk}")
                })
                .collect();
        }
    }

    if let Some((level, heading)) = markdown_heading(trimmed) {
        let chunks = wrap_terminal_line(heading, available);
        return chunks
            .into_iter()
            .enumerate()
            .map(|(index, chunk)| {
                if index == 0 {
                    format!("{indent}{} {chunk}", "#".repeat(level))
                } else {
                    format!("{indent}{chunk}")
                }
            })
            .collect();
    }

    wrap_terminal_line(trimmed, available)
        .into_iter()
        .map(|chunk| format!("{indent}{chunk}"))
        .collect()
}

fn wrap_terminal_line(line: &str, width: usize) -> Vec<String> {
    if line.is_empty() {
        return vec![String::new()];
    }
    let mut wrapped = Vec::new();
    let mut pending = line.to_owned();
    loop {
        let (head, remainder) = split_terminal_line(&pending, width);
        wrapped.push(head);
        let Some(remainder) = remainder else {
            break;
        };
        pending = remainder;
    }
    wrapped
}

#[derive(Clone, Copy)]
enum PeerEscapeState {
    Text,
    Escape,
    Csi,
    String { escaped: bool },
}

fn sanitize_peer_text(input: &str) -> String {
    let mut output = String::with_capacity(input.len().min(PEER_INSPECTION_MAX_BYTES));
    let mut state = PeerEscapeState::Text;
    let mut lines = 1_usize;
    for character in input.chars() {
        state = match state {
            PeerEscapeState::Text if character == '\u{1b}' => PeerEscapeState::Escape,
            PeerEscapeState::Text if character == '\u{9b}' => PeerEscapeState::Csi,
            PeerEscapeState::Text
                if matches!(character, '\u{90}' | '\u{98}' | '\u{9d}'..='\u{9f}') =>
            {
                PeerEscapeState::String { escaped: false }
            }
            PeerEscapeState::Text => {
                if character == '\n' {
                    if lines >= PEER_INSPECTION_MAX_LINES {
                        break;
                    }
                    if output.len() + 1 > PEER_INSPECTION_MAX_BYTES {
                        break;
                    }
                    output.push('\n');
                    lines += 1;
                } else if character == '\t' {
                    if output.len() + 1 > PEER_INSPECTION_MAX_BYTES {
                        break;
                    }
                    output.push(' ');
                } else if !is_peer_control(character) && !is_bidi_control(character) {
                    if output.len() + character.len_utf8() > PEER_INSPECTION_MAX_BYTES {
                        break;
                    }
                    output.push(character);
                }
                PeerEscapeState::Text
            }
            PeerEscapeState::Escape => match character {
                '[' => PeerEscapeState::Csi,
                ']' | 'P' | 'X' | '^' | '_' => PeerEscapeState::String { escaped: false },
                _ => PeerEscapeState::Text,
            },
            PeerEscapeState::Csi => {
                if ('@'..='~').contains(&character) {
                    PeerEscapeState::Text
                } else {
                    PeerEscapeState::Csi
                }
            }
            PeerEscapeState::String { escaped: false } if character == '\u{7}' => {
                PeerEscapeState::Text
            }
            PeerEscapeState::String { .. } if character == '\u{9c}' => PeerEscapeState::Text,
            PeerEscapeState::String { escaped: false } if character == '\u{1b}' => {
                PeerEscapeState::String { escaped: true }
            }
            PeerEscapeState::String { escaped: true } if character == '\\' => PeerEscapeState::Text,
            PeerEscapeState::String { .. } => PeerEscapeState::String { escaped: false },
        };
    }
    output.trim_end().to_owned()
}

fn is_peer_control(character: char) -> bool {
    matches!(character as u32, 0x00..=0x1f | 0x7f..=0x9f)
}

fn is_bidi_control(character: char) -> bool {
    matches!(
        character,
        '\u{061c}'
            | '\u{200e}'
            | '\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}'
    )
}

fn render_markdown_line(renderer: Renderer, line: &str) -> String {
    let trimmed = line.trim_start();
    let indent = &line[..line.len() - trimmed.len()];

    if let Some((level, heading)) = markdown_heading(trimmed) {
        // Top headings take the accent; the rest are bold.
        let color = if level <= 2 {
            Role::AccentStrong
        } else {
            Role::Strong
        };
        return format!("{indent}{}", renderer.paint(heading, color));
    }
    if let Some(quote) = trimmed.strip_prefix("> ") {
        return format!(
            "{indent}{} {}",
            renderer.paint("│", Role::Muted),
            render_inline_markdown(renderer, quote)
        );
    }
    if let Some(item) = trimmed
        .strip_prefix("- ")
        .or_else(|| trimmed.strip_prefix("* "))
        .or_else(|| trimmed.strip_prefix("+ "))
    {
        return format!(
            "{indent}{} {}",
            renderer.paint("•", Role::Accent),
            render_inline_markdown(renderer, item)
        );
    }
    if matches!(trimmed, "---" | "***" | "___") {
        return format!(
            "{indent}{}",
            renderer.paint("────────────────", Role::Muted)
        );
    }
    format!("{indent}{}", render_inline_markdown(renderer, trimmed))
}

fn markdown_heading(line: &str) -> Option<(usize, &str)> {
    let hashes = line.bytes().take_while(|byte| *byte == b'#').count();
    if !(1..=6).contains(&hashes) {
        return None;
    }
    line.get(hashes..)?
        .strip_prefix(' ')
        .map(|text| (hashes, text))
}

fn render_inline_markdown(renderer: Renderer, text: &str) -> String {
    let mut output = String::new();
    let mut rest = text;
    while !rest.is_empty() {
        if let Some(code) = rest.strip_prefix('`')
            && let Some(end) = code.find('`')
        {
            output.push_str(&renderer.paint(&code[..end], Role::Code));
            rest = &code[end + 1..];
            continue;
        }
        if let Some(bold) = rest.strip_prefix("**")
            && let Some(end) = bold.find("**")
        {
            output.push_str(&renderer.paint(&bold[..end], Role::Strong));
            rest = &bold[end + 2..];
            continue;
        }
        if let Some(label) = rest.strip_prefix('[')
            && let Some(label_end) = label.find("](")
            && let Some(url_end) = label[label_end + 2..].find(')')
        {
            let url_start = label_end + 2;
            let url_end = url_start + url_end;
            output.push_str(&renderer.paint(&label[..label_end], Role::Link));
            output.push_str(" (");
            output.push_str(&label[url_start..url_end]);
            output.push(')');
            rest = &label[url_end + 1..];
            continue;
        }

        let next = rest
            .char_indices()
            .find_map(|(index, character)| matches!(character, '`' | '*' | '[').then_some(index))
            .filter(|index| *index > 0)
            .unwrap_or(rest.len());
        if next == 0 {
            let character = rest.chars().next().expect("non-empty markdown text");
            output.push(character);
            rest = &rest[character.len_utf8()..];
        } else {
            output.push_str(&rest[..next]);
            rest = &rest[next..];
        }
    }
    output
}

fn append_optional_segments(segments: &mut Vec<String>, context: &PromptContext<'_>) {
    if let Some(git) = context.git {
        let dirty = if git.dirty { " *" } else { "" };
        segments.push(format!("git:{}{dirty}", git.branch));
    }
    if let Some(exit_code) = context.last_exit_code
        && exit_code != 0
    {
        segments.push(format!("exit:{exit_code}"));
    }
}

/// `path` with the home directory shortened to `~`.
#[must_use]
pub fn display_path(path: &Path) -> String {
    let home = env::var_os(home_variable());
    if let Some(home) = home.map(PathBuf::from)
        && let Ok(relative) = path.strip_prefix(&home)
    {
        return if relative.as_os_str().is_empty() {
            "~".to_owned()
        } else {
            format!("~/{}", relative.display())
        };
    }
    path.display().to_string()
}

fn home_variable() -> &'static str {
    if cfg!(windows) { "USERPROFILE" } else { "HOME" }
}

/// Parses an on/off `CRUMB_*` environment variable value, falling back to
/// `default` when unset or blank.
///
/// `"0"`, `"off"`, `"false"`, and `"no"` (case-insensitive, surrounding
/// whitespace ignored) return `false`; any other non-empty value returns `true`.
#[must_use]
pub fn env_flag_enabled(value: Option<&str>, default: bool) -> bool {
    let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return default;
    };
    !(value.eq_ignore_ascii_case("0")
        || value.eq_ignore_ascii_case("off")
        || value.eq_ignore_ascii_case("false")
        || value.eq_ignore_ascii_case("no"))
}

fn git_output(cwd: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::time::Duration;

    use crumb_platform::Platform;

    use super::{
        BrandingMode, COOKIE_SPINNER, FooterItem, GitSegment, MotionMode, OutputMode, PUNCHLINES,
        PeerActivity, PeerActivityState, PromptContext, Renderer, StartupContext, StatusTone,
        UiSettings, apply_status_line, footer_item_at, footer_items, render_terminal_markdown,
        sanitize_status_line, strip_sgr,
    };

    #[test]
    fn off_values_leave_screen_reader_and_plain_modes_off() {
        for (name, value) in [("CRUMB_SCREEN_READER", "off"), ("CRUMB_PLAIN", "OFF")] {
            let settings =
                UiSettings::resolve(true, &|wanted| (wanted == name).then(|| value.to_owned()));
            assert_eq!(settings.output, OutputMode::Rich, "{name}={value}");
        }
    }

    #[test]
    fn every_crumb_variable_read_by_the_code_is_documented() {
        fn scan(dir: &Path, names: &mut Vec<String>) {
            for entry in std::fs::read_dir(dir).expect("source folder is readable") {
                let path = entry.expect("source entry is readable").path();
                if path.is_dir() {
                    scan(&path, names);
                } else if path.extension().is_some_and(|extension| extension == "rs") {
                    let source = std::fs::read_to_string(&path).expect("source is UTF-8");
                    for marker in ["var(", "var_os(", "env(", "flag(", ": &str ="] {
                        for tail in source.split(marker).skip(1) {
                            let Some(tail) = tail.trim_start().strip_prefix("\"CRUMB_") else {
                                continue;
                            };
                            if let Some((name, _)) = tail.split_once('"') {
                                names.push(format!("CRUMB_{name}"));
                            }
                        }
                    }
                }
            }
        }

        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let docs = std::fs::read_to_string(root.join("docs/reference/environment.md"))
            .expect("environment reference is readable");
        let mut names = Vec::new();
        for entry in std::fs::read_dir(root.join("crates")).expect("crates folder is readable") {
            let source = entry.expect("crate entry is readable").path().join("src");
            if source.is_dir() {
                scan(&source, &mut names);
            }
        }
        assert!(
            names.iter().any(|name| name == "CRUMB_PLAIN"),
            "scan found nothing"
        );
        names.retain(|name| !name.contains("TEST") && !docs.contains(&format!("`{name}`")));
        names.sort();
        names.dedup();
        assert!(names.is_empty(), "not in environment.md: {names:?}");
    }

    fn markdown_renderer(color: bool, output: OutputMode) -> Renderer {
        Renderer::new(UiSettings {
            color,
            output,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        })
    }

    const HIGHLIGHT_SAMPLE: &str = "Run this:\n```rust\nfn main() {\n    let greeting = \"hello, world\"; // a fairly long comment that has to wrap\n}\n```\nDone.";

    #[test]
    fn code_blocks_are_highlighted_only_with_colour() {
        let coloured = render_terminal_markdown(
            markdown_renderer(true, OutputMode::Rich),
            HIGHLIGHT_SAMPLE,
            40,
        );
        assert!(coloured.contains("\x1b[35mfn\x1b[0m"));
        assert!(coloured.contains("\x1b[35mlet\x1b[0m"));
        for output in [
            OutputMode::Plain,
            OutputMode::ScreenReader,
            OutputMode::Rich,
        ] {
            let plain =
                render_terminal_markdown(markdown_renderer(false, output), HIGHLIGHT_SAMPLE, 40);
            assert!(!plain.contains('\x1b'), "{output:?}");
        }
    }

    #[test]
    fn highlighting_keeps_widths_and_wrapping() {
        let coloured = render_terminal_markdown(
            markdown_renderer(true, OutputMode::Rich),
            HIGHLIGHT_SAMPLE,
            40,
        );
        let plain = render_terminal_markdown(
            markdown_renderer(false, OutputMode::Rich),
            HIGHLIGHT_SAMPLE,
            40,
        );
        // `strip_sgr` also drops control characters such as newlines, so
        // compare row by row.
        let coloured_rows = coloured.lines().map(strip_sgr).collect::<Vec<_>>();
        let plain_rows = plain.lines().collect::<Vec<_>>();
        assert_eq!(coloured_rows, plain_rows);
    }

    #[test]
    fn a_half_received_code_block_highlights() {
        let partial = render_terminal_markdown(
            markdown_renderer(true, OutputMode::Rich),
            "```python\ndef f():\n    return \"unfinished",
            40,
        );
        assert!(partial.contains("\x1b[35mdef\x1b[0m"));
        assert!(partial.contains("\x1b[32munfinished\x1b[0m"));
    }

    #[test]
    fn plain_prompt_is_deterministic() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        let git = GitSegment {
            branch: "main".to_owned(),
            dirty: true,
        };

        let prompt = renderer.prompt(&PromptContext {
            cwd: Path::new("/workspace/crumb"),
            platform: Platform::Linux,
            git: Some(&git),
            last_exit_code: Some(2),
            terminal_width: 80,
            show_location: true,
        });

        assert_eq!(
            prompt,
            "crumb /workspace/crumb | linux | git:main * | exit:2\n> "
        );
    }

    #[test]
    fn rich_prompt_uses_two_lines_without_color_when_disabled() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Rich,
            motion: MotionMode::Full,
            branding: BrandingMode::Compact,
        });

        let prompt = renderer.prompt(&PromptContext {
            cwd: Path::new("/workspace"),
            platform: Platform::MacOs,
            git: None,
            last_exit_code: Some(0),
            terminal_width: 80,
            show_location: true,
        });

        assert!(prompt.starts_with("  /workspace\n  ╭"));
        assert!(prompt.ends_with("\n  │ "));
        assert!(!prompt.contains("exit:"));
        let top_border = prompt.lines().nth(1).expect("composer top border");
        let bottom_border = renderer.composer_bottom_border(80);
        assert_eq!(top_border.chars().count(), 78);
        assert_eq!(bottom_border.chars().count(), 78);
        assert!(top_border.ends_with('╮'));
        assert!(bottom_border.ends_with('╯'));
    }

    #[test]
    fn a_busy_composer_keeps_the_folder_colour_and_dims_only_the_hint() {
        let renderer = markdown_renderer(true, OutputMode::Rich);
        let busy = renderer.composer_placeholder("~/crumb", 100);
        let folder = super::active_theme().paint("~/crumb", super::Role::ComposerFolder);
        assert!(busy.starts_with(&folder), "{busy:?}");
        assert!(busy.contains("\x1b[2;1m Ask Crumb anything"), "{busy:?}");
        assert!(!busy.contains("\x1b[2;1m~/crumb"), "{busy:?}");
        let plain = markdown_renderer(false, OutputMode::Rich).composer_placeholder("~/crumb", 30);
        assert!(plain.starts_with("~/crumb ❯ Ask"));
        assert!(plain.chars().count() <= 30);
    }

    #[test]
    fn a_user_message_is_a_marked_block_with_dim_time_and_chips() {
        let plain = markdown_renderer(false, OutputMode::Rich);
        let block =
            plain.transcript_input_at("me", "fix @src/main.rs\nand the tests", Some("21:22"), 40);
        let rows = block.lines().collect::<Vec<_>>();
        assert_eq!(rows[0], "");
        assert!(rows[1].starts_with("  ❯ fix @src/main.rs"));
        assert!(rows[1].ends_with("21:22"));
        assert_eq!(rows[2], "    and the tests");
        assert!(rows.iter().all(|row| row.chars().count() <= 40));

        let long = plain.transcript_input("me", &"line\n".repeat(12));
        assert!(long.ends_with("    … 4 more lines"), "{long}");

        let coloured = markdown_renderer(true, OutputMode::Rich).transcript_input_at(
            "me",
            "see @notes.md [TXT1 2 KB]",
            None,
            80,
        );
        assert!(coloured.contains("\x1b[34;1m@notes.md"), "{coloured:?}");
        assert!(coloured.contains("[TXT1 2 KB]\x1b[0m"), "{coloured:?}");
    }

    #[test]
    fn full_branding_contains_the_product_name_shape() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Rich,
            motion: MotionMode::Full,
            branding: BrandingMode::Full,
        });

        let branding = renderer.branding_for_width(120);
        let narrow = renderer.branding_for_width(60);
        let wide = renderer.branding_for_width(180);

        assert!(branding.contains("Crumb"));
        assert!(branding.contains("Tip: "));
        assert!(
            PUNCHLINES
                .iter()
                .any(|punchline| branding.contains(punchline))
        );
        assert!(narrow.contains("╭▄█▄╮"));
        assert!(wide.contains("╭▄█▄╮"));
        // The intro is as tall as the panda: no banner above or below it.
        assert_eq!(wide.lines().count(), 7);
    }

    #[test]
    fn agent_output_keeps_response_and_metadata_distinct() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });

        assert_eq!(
            renderer.agent_header("Balanced Crumb", Some("high"), "auto", None),
            "    pack Balanced Crumb · mode auto · effort high"
        );
        assert_eq!(renderer.agent_response("done\n"), "\n  ◆ done");
        assert_eq!(
            renderer.agent_response("one\ntwo"),
            "\n  ◆ one\n    two",
            "later lines sit under the text, not the marker"
        );
        assert_eq!(
            renderer.command_error("connector unavailable"),
            "  ✗ Command failed\n    ╰ connector unavailable"
        );
        assert_eq!(
            renderer.transcript_input("elixpo", "fix this"),
            "\n  ❯ fix this"
        );
        assert_eq!(renderer.native_output_prefix(), "  ╰─ ");
        let handoff =
            renderer.session_handoff(Duration::from_secs(10), Some("crumb-session-1"), 1_200);
        assert!(handoff.contains("Runtime  10.0s"));
        assert!(handoff.contains("╭───╮   ╭───╮"));
        assert!(handoff.contains("Session  crumb-session-1 · ~1.2k tokens"));
        assert!(handoff.contains("Resume   crumb --resume=crumb-session-1"));
        let lines = handoff.lines().collect::<Vec<_>>();
        assert!(lines[0].starts_with("  ╭───╮"));
        let detail_column = |line: &str, detail: &str| {
            line.split_once(detail)
                .expect("handoff detail")
                .0
                .chars()
                .count()
        };
        let runtime_column = detail_column(lines[2], "Runtime");
        assert_eq!(detail_column(lines[3], "Session"), runtime_column);
        assert_eq!(detail_column(lines[4], "Resume"), runtime_column);
        assert!(runtime_column <= 20);
    }

    #[test]
    fn semantic_status_lines_are_theme_ready_and_accessible() {
        let plain = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        assert_eq!(
            plain.status_line(StatusTone::Success, "Account connected"),
            "  ● Account connected"
        );
        assert_eq!(
            plain.status_line(StatusTone::Warning, "Login required"),
            "  ! Login required"
        );

        let screen_reader = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::ScreenReader,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        assert_eq!(
            screen_reader.status_line(StatusTone::Action, "Open the account page"),
            "Action: Open the account page"
        );
    }

    #[test]
    fn agent_output_renders_terminal_markdown_and_mermaid_preview() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        let response = "# Result\n**Ready** after `cargo test`.\n- checks passed\n```rust\nfn main() {}\n```\n```mermaid\ngraph TD\n  A --> B\n```";
        let output = renderer.agent_response(response);

        assert!(output.contains("◆ Result"));
        assert!(output.contains("Ready after cargo test."));
        assert!(output.contains("• checks passed"));
        assert!(output.contains("╭─ rust"));
        assert!(output.contains("╰─"));
        assert!(output.contains("│ fn main() {}"));
        assert!(output.contains("╭─ mermaid diagram · preview"));
        assert!(output.contains("│ 〔A〕 ──▶ 〔B〕"));
        assert!(output.contains("├─ source"));
        assert!(output.contains("│ graph TD"));
        assert!(!output.contains("```"));
    }

    #[test]
    fn mermaid_sequence_diagram_gets_a_terminal_preview_and_keeps_source() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        let response = "```mermaid\nsequenceDiagram\n  User->>Crumb: Run tests\n  Crumb-->>User: 618 passed\n```";

        let output = renderer.agent_response(response);

        assert!(output.contains("〔User〕 ── Run tests ──▶ 〔Crumb〕"));
        assert!(output.contains("〔Crumb〕 ── 618 passed ──▶ 〔User〕"));
        assert!(output.contains("│ sequenceDiagram"));
    }

    #[test]
    fn agent_output_wraps_inside_terminal_ui_margins() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        let response = "A deliberately long response line that must remain inside the UI margins.\n- A similarly long list item that also wraps cleanly.\n```text\nlong code output that must remain bounded too\n```";
        let output = renderer.agent_response_for_width(response, 44);

        assert!(output.lines().all(|line| line.chars().count() <= 42));
        assert_eq!(output.matches("• ").count(), 1);
        assert!(output.matches("│ ").count() >= 2);
    }

    #[test]
    fn a_user_message_has_an_accent_marker_and_bold_text_without_a_fill() {
        let renderer = Renderer::new(UiSettings {
            color: true,
            output: OutputMode::Rich,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });

        let card = renderer.transcript_input_at("you", "pwd", None, 80);
        assert!(card.contains("\x1b[35;1m❯\x1b[0m"), "{card:?}");
        assert!(card.contains("\x1b[1mpwd\x1b[0m"), "{card:?}");
        assert!(!card.contains("48;"), "no background fill: {card:?}");
    }

    #[test]
    fn transcript_card_wraps_long_submissions_inside_its_width() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });

        let card = renderer.transcript_input_at(
            "you",
            "Use parallel agents to inspect authentication flow and reconcile findings clearly",
            Some("21:34"),
            44,
        );

        assert!(!card.contains('…'));
        // Where the lines break depends on the gutter and the time column;
        // every word is kept, and no line runs past the width.
        for word in ["authentication", "reconcile", "findings", "clearly"] {
            assert!(card.contains(word), "{word}: {card}");
        }
        assert!(
            card.lines().all(|line| line.chars().count() <= 42),
            "{card}"
        );
    }

    #[test]
    fn closing_avatar_uses_one_muted_grey_color() {
        let renderer = Renderer::new(UiSettings {
            color: true,
            output: OutputMode::Rich,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });

        let handoff = renderer.session_handoff(Duration::from_secs(1), None, 0);
        assert!(handoff.contains("╭───╮   ╭───╮"));
        assert!(handoff.contains("\x1b[38;2;128;128;128m"));
    }

    #[test]
    fn turn_notices_and_failed_tools_share_the_step_gutter() {
        let plain = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        let activity = plain.agent_activity("Ran command");
        assert_eq!(activity, "  ● Ran command");

        assert_eq!(
            plain.agent_notice("Follow-up queued"),
            "  ◇ Follow-up queued"
        );
        assert_eq!(plain.agent_tool_finished("Ran command", true), activity);
        assert_eq!(
            plain.agent_tool_finished("Command failed", false),
            "  ✗ Command failed"
        );

        let colored = Renderer::new(UiSettings {
            color: true,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        assert!(
            colored
                .agent_tool_finished("Command failed", false)
                .contains("\x1b[31;1m✗")
        );

        let reader = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::ScreenReader,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        assert_eq!(reader.agent_notice("Turn paused"), "Notice: Turn paused");
        assert_eq!(
            reader.agent_tool_finished("Edit failed", false),
            "Failed: Edit failed"
        );
    }

    #[test]
    fn approval_choice_bar_fits_the_terminal() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });

        assert_eq!(
            renderer.approval_choice_bar(140, true),
            "  Enter/y once · a always this tool · s if risky · f unrestricted · n/Esc deny · PgUp/PgDn scroll"
        );
        assert_eq!(
            renderer.approval_choice_bar(80, true),
            "  y once · a always · s risky · f unrestricted · n deny"
        );
        assert_eq!(
            renderer.approval_choice_bar(40, true),
            "  y once · n deny · a/s/f save"
        );
        assert_eq!(
            renderer.approval_choice_bar(80, false),
            "  Enter/y allow once · n/Esc deny · PgUp/PgDn scroll"
        );
        for width in [12, 20, 30, 50, 70, 100] {
            for saving in [true, false] {
                let bar = renderer.approval_choice_bar(width, saving);
                assert!(bar.chars().count() <= usize::from(width), "{width}: {bar}");
            }
        }
    }

    #[test]
    fn command_output_is_styled_by_shape() {
        let plain = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        let output = "◆ Model packs · 2 configured\n  ● Balanced (balanced) · fast\n  ○ Deep (deep)\n  level      full access\n  Switch with `/pack use <id>`\n◇ Nothing changed\n";

        assert_eq!(
            plain.command_output(output),
            "  ◆ Model packs · 2 configured\n    ● Balanced (balanced) · fast\n    ○ Deep (deep)\n    level      full access\n    Switch with /pack use <id>\n  ◇ Nothing changed\n"
        );

        let colored = Renderer::new(UiSettings {
            color: true,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        let styled = colored.command_output(output);
        assert!(styled.contains("\x1b[35;1m◆\x1b[0m \x1b[1mModel packs\x1b[0m"));
        assert!(styled.contains("\x1b[32;1m●\x1b[0m"));
        assert!(styled.contains("\x1b[2mlevel      \x1b[0mfull access"));
        assert!(styled.contains("\x1b[36m/pack use <id>\x1b[0m"));
        // Already styled lines and unmatched backticks are left as they are.
        let raw = "\x1b[31mboom\x1b[0m\n  it`s fine";
        assert_eq!(
            colored.command_output(raw),
            "\x1b[31mboom\x1b[0m\n    it`s fine"
        );

        let reader = Renderer::new(UiSettings {
            color: true,
            output: OutputMode::ScreenReader,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        assert_eq!(reader.command_output(output), output);
    }

    #[test]
    fn a_notice_block_keeps_every_line_on_the_rail() {
        let plain = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        assert_eq!(
            plain.agent_notice_block("Background turn finished\n  done"),
            format!(
                "{}\n    done",
                plain.agent_notice("Background turn finished")
            )
        );
    }

    #[test]
    fn steering_messages_are_one_compact_line() {
        let plain = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        assert_eq!(
            plain.steering_message("queued", "fix\nthe   test", 80),
            "  ↳ queued · fix the test"
        );
        let narrow = plain.steering_message("queued", &"x".repeat(100), 30);
        assert!(narrow.chars().count() <= 30, "{narrow}");
        assert!(narrow.ends_with('…'));
        let reader = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::ScreenReader,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        assert_eq!(
            reader.steering_message("queued", "fix the test", 80),
            "Follow-up queued: fix the test"
        );
    }

    #[test]
    fn queued_follow_up_rows_fit_the_terminal() {
        let plain = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        assert_eq!(
            plain.queued_follow_up_row("1 ▸ run the tests", 80),
            "  ◇ 1 ▸ run the tests"
        );
        let narrow = plain.queued_follow_up_row(&"x".repeat(100), 30);
        assert_eq!(narrow.chars().count(), 29);
        assert!(narrow.ends_with('…'));

        let reader = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::ScreenReader,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        assert_eq!(
            reader.queued_follow_up_row("1 ▸ run the tests", 80),
            "Queued: 1 ▸ run the tests"
        );
    }

    #[test]
    fn active_footer_keeps_steering_controls_visible() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });

        let wide = renderer.composer_active_hotkeys(120);
        assert!(wide.contains("Enter steer"));
        assert!(wide.contains("Ctrl+Enter queue"));
        assert!(wide.contains("Ctrl+B background"));
        assert!(wide.contains("PgUp/PgDn scroll"));
        assert!(wide.contains("/pause"));
        assert!(wide.contains("Esc stop"));
        let narrow = renderer.composer_active_hotkeys(60);
        assert!(narrow.contains("Enter steer"));
        assert!(narrow.contains("Ctrl+B bg"));
        assert!(narrow.contains("Esc stop"));

        let team = renderer.composer_active_hotkeys_with_agents(120, 4);
        assert!(team.contains("◆ 4 agents working"));
        assert!(team.contains("Enter steer"));
        assert!(
            renderer
                .composer_active_hotkeys_with_agents(120, 1)
                .contains("◆ 1 agent working")
        );
        assert!(team.chars().count() <= 120);
    }

    #[test]
    fn context_footer_keeps_live_usage_and_compact_model_identity() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        let footer = renderer.context_footer(
            &StartupContext {
                version: "0.1.0",
                platform: Platform::Linux,
                instance_name: Some("Oreo"),
                model: Some("Quick Crumb"),
                mode: "auto",
                effort: Some("high"),
                session_budget_tokens: 64_000,
                context_tokens: 12_800,
                auto_compaction: true,
                agent_configured: true,
                cached_percent: None,
            },
            100,
        );

        assert!(footer.contains("Model context"));
        assert!(footer.contains("12.8k / 64.0k"));
        assert!(footer.contains("· high"));
        // The folder now shows in the composer, so the footer drops it.
        assert!(!footer.contains("Oreo"));
        assert!(footer.contains("Quick Crumb"));
        assert!(footer.contains("auto"));
        assert!(footer.chars().count() <= 100);
    }

    #[test]
    fn context_footer_always_labels_default_effort() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        let footer = renderer.context_footer(
            &StartupContext {
                version: "0.1.0",
                platform: Platform::Linux,
                instance_name: None,
                model: Some("Quick Crumb"),
                mode: "auto",
                effort: None,
                session_budget_tokens: 64_000,
                context_tokens: 0,
                auto_compaction: false,
                agent_configured: true,
                cached_percent: None,
            },
            100,
        );

        assert!(footer.ends_with("Quick Crumb · mode auto · default"));
        assert!(!footer.contains("effort"));
        let narrow = renderer.context_footer(
            &StartupContext {
                version: "0.1.0",
                platform: Platform::Linux,
                instance_name: None,
                model: Some("Quick Crumb"),
                mode: "auto",
                effort: Some("extra high"),
                session_budget_tokens: 64_000,
                context_tokens: 0,
                auto_compaction: false,
                agent_configured: true,
                cached_percent: None,
            },
            38,
        );
        assert!(narrow.contains("extra high"));
    }

    #[test]
    fn agent_map_shows_the_main_agent_helpers_and_jobs() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Rich,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        let view = super::AgentMapView {
            main: "crumb.elipxo · Balanced Crumb · 18.6k context".to_owned(),
            helpers: vec![
                super::AgentMapHelper {
                    name: "Koi".to_owned(),
                    task: "Review PRs 530-534".to_owned(),
                    write: false,
                    state: super::AgentMapState::Working,
                    elapsed: Duration::from_secs(230),
                    tokens: 83_200,
                    activity: "Searching · search_code".to_owned(),
                },
                super::AgentMapHelper {
                    name: "Nyx".to_owned(),
                    task: "Fix the parser".to_owned(),
                    write: true,
                    state: super::AgentMapState::Done,
                    elapsed: Duration::from_secs(41),
                    tokens: 12_000,
                    activity: "Reported findings".to_owned(),
                },
            ],
            jobs: vec![super::AgentMapJob {
                id: 1,
                label: "Merge remaining PRs".to_owned(),
                status: "running".to_owned(),
                running: true,
                failed: false,
                elapsed: Duration::from_secs(749),
            }],
        };
        let map = renderer.agent_map(&view, 120);
        assert!(
            map.starts_with("◆ Agent map · 2 helpers (1 working) · 1 background job"),
            "{map}"
        );
        assert!(map.contains("● crumb.elipxo · Balanced Crumb · 18.6k context"));
        assert!(
            map.contains("├─ ● 1 Koi Review PRs 530-534 · 3m 50s · 83.2k tokens"),
            "{map}"
        );
        assert!(map.contains("│     Searching · search_code"));
        assert!(
            map.contains("└─ ✓ 2 Nyx Fix the parser · edits · 41s · 12.0k tokens"),
            "{map}"
        );
        assert!(map.contains("● job 1 · Merge remaining PRs · running · 12m 29s"));
        assert!(map.lines().all(|line| line.chars().count() <= 120));
    }

    #[test]
    fn footer_shows_the_cached_share_when_known() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Rich,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        let mut context = StartupContext {
            version: "1.1.0",
            platform: Platform::Linux,
            instance_name: None,
            model: Some("Balanced Crumb"),
            mode: "auto",
            effort: None,
            session_budget_tokens: 256_000,
            context_tokens: 18_600,
            auto_compaction: true,
            agent_configured: true,
            cached_percent: Some(87),
        };
        let footer = renderer.context_footer(&context, 120);
        assert!(
            footer.contains("18.6k / 256.0k · 87% cached · Balanced Crumb"),
            "{footer}"
        );
        context.cached_percent = None;
        assert!(!renderer.context_footer(&context, 120).contains("cached"));
    }

    #[test]
    fn status_line_output_keeps_colour_and_drops_other_controls() {
        let raw = "\x1b[32mmain\x1b[0m \x1b]0;title\x07ok\x1b[2J\u{202e}\r\tdone\nsecond line";
        let clean = sanitize_status_line(raw, 80).expect("visible text");
        assert_eq!(clean, "\x1b[32mmain\x1b[0m ok done\x1b[0m");
        assert_eq!(strip_sgr(&clean), "main ok done");

        let long = sanitize_status_line("\x1b[1mabcdefghij", 5).expect("visible text");
        assert_eq!(long, "\x1b[1mabcd…\x1b[0m");
        assert_eq!(
            sanitize_status_line("plain text that is long", 10).as_deref(),
            Some("plain tex…")
        );

        assert_eq!(sanitize_status_line("", 80), None);
        assert_eq!(sanitize_status_line("\x1b[31m  \x1b[0m\nhidden", 80), None);
        assert_eq!(sanitize_status_line("\x07\x1b[H", 80), None);
    }

    #[test]
    fn status_line_replaces_the_context_meter() {
        let context = StartupContext {
            version: "0.1.0",
            platform: Platform::Linux,
            instance_name: None,
            model: Some("Balanced Crumb"),
            mode: "auto",
            effort: None,
            session_budget_tokens: 64_000,
            context_tokens: 0,
            auto_compaction: false,
            agent_configured: true,
            cached_percent: None,
        };
        let mut items = footer_items(&context, None, 120);
        apply_status_line(&mut items, None);
        assert_eq!(items[0].0, FooterItem::Context);
        apply_status_line(&mut items, Some("\x1b[32mon main\x1b[0m"));
        assert_eq!(items[0].0, FooterItem::StatusLine);

        let settings = |color| UiSettings {
            color,
            output: OutputMode::Rich,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        };
        let plain = Renderer::new(settings(false)).render_footer_items(&items, 120);
        assert_eq!(plain, "  on main · Balanced Crumb · mode auto · default");
        let coloured = Renderer::new(settings(true)).render_footer_items(&items, 120);
        assert!(coloured.contains("\x1b[32mon main"), "{coloured:?}");
        assert_eq!(strip_sgr(&coloured), plain);
        let narrow = Renderer::new(settings(true)).render_footer_items(&items, 14);
        assert_eq!(strip_sgr(&narrow), "  on main · B…");

        assert_eq!(
            footer_item_at(&items, 13).map(|(item, _)| item),
            Some(FooterItem::Pack)
        );
        let tip =
            Renderer::new(settings(false)).footer_tip(FooterItem::StatusLine, &items[0].1, 80);
        assert!(tip.contains("Status line · on main"), "{tip}");
    }

    #[test]
    fn footer_clicks_find_the_item_and_explain_it() {
        let context = StartupContext {
            version: "0.1.0",
            platform: Platform::Linux,
            instance_name: None,
            model: Some("Balanced Crumb"),
            mode: "auto",
            effort: None,
            session_budget_tokens: 64_000,
            context_tokens: 0,
            auto_compaction: false,
            agent_configured: true,
            cached_percent: None,
        };
        let git = GitSegment {
            branch: "main".to_owned(),
            dirty: true,
        };
        let items = footer_items(&context, Some(&git), 120);
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Rich,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        let footer = renderer.render_footer_items(&items, 120);
        let column = |needle: &str| {
            let byte = footer.find(needle).expect("item is shown");
            u16::try_from(footer[..byte].chars().count()).expect("fits")
        };

        assert_eq!(
            footer_item_at(&items, column("git:main *")),
            Some((FooterItem::Git, "git:main *"))
        );
        assert_eq!(
            footer_item_at(&items, column("Balanced")).map(|(item, _)| item),
            Some(FooterItem::Pack)
        );
        assert_eq!(
            footer_item_at(&items, column("default")).map(|(item, _)| item),
            Some(FooterItem::Effort)
        );
        assert_eq!(footer_item_at(&items, 0), None);

        let tip = renderer.footer_tip(FooterItem::Effort, "default", 60);
        assert!(tip.contains("Reasoning effort · default"));
        assert!(tip.contains("/effort use"));
        assert!(tip.lines().all(|line| line.chars().count() <= 60));
        let context_tip = renderer.footer_tip(FooterItem::Context, "Model context [──] 0%", 80);
        assert!(context_tip.contains("Model context · [──] 0%"));
    }

    #[test]
    fn agent_events_distinguish_tool_results_and_user_owned_approval() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Rich,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });

        assert_eq!(
            renderer.agent_tool_result("web_fetch", true),
            "  ● Tool completed · web_fetch"
        );
        assert_eq!(
            renderer.agent_tool_result("write_file", false),
            "  ✗ Tool failed · write_file"
        );
        assert_eq!(
            renderer.agent_tool_output_for_width("folder-a\nfolder-b", 80),
            "    ╰ output\n      folder-a\n      folder-b"
        );
        assert_eq!(
            renderer.agent_tool_output_for_width("directory\tsrc", 80),
            "    ╰ output\n      directory    src",
            "tabs become spaces so wrapping counts them correctly"
        );
        assert_eq!(
            renderer.agent_tool_output_body_for_width("file\tCargo.toml", 80),
            ["      file    Cargo.toml"]
        );
        assert_eq!(
            renderer.agent_tool_output_toggle(false, 2, 17),
            "    ╰ 2 lines · 17 B · ctrl+o to expand"
        );
        assert_eq!(
            renderer.agent_tool_output_toggle(true, 2, 17),
            "    ╰ 2 lines · 17 B · ctrl+o to collapse"
        );
        assert_eq!(
            renderer.agent_approval_required("write_file"),
            "  ? Approval required\n    ╰ write_file · user permission required"
        );
        assert_eq!(
            renderer.agent_approval_prompt(
                "write_file",
                "workspace write",
                "0123456789abcdef",
                None
            ),
            "  │  ? Allow write_file · workspace write · 0123456789ab\n  │    Enter/y once · a always this tool · s if risky · f unrestricted · n/Esc deny"
        );
        assert_eq!(
            renderer.agent_approval_prompt(
                "run_shell",
                "process execution",
                "0123456789abcdef",
                Some("$ cargo test --workspace")
            ),
            "  │  ? Allow run_shell · process execution · 0123456789ab\n  │    $ cargo test --workspace\n  │    Enter/y once · a always this tool · s if risky · f unrestricted · n/Esc deny"
        );
        assert_eq!(
            renderer.agent_tool_result("spawn_agents", true),
            "  ● Agent team reported · parallel findings returned to the parent Harness"
        );
        assert_eq!(
            renderer.agent_approval_required("spawn_agents"),
            "  ? Allow a parallel agent team?\n    ╰ Koi · Nyx · Rune · Echo · user permission required"
        );
        assert_eq!(
            renderer.peer_approval_prompt("send_peer_message", "0123456789abcdef", Some("Miso")),
            "  │  ? Allow send_peer_message · peer communication · 0123456789ab\n  │    peer Miso\n  │    Enter/y once · n/Esc deny"
        );
        assert_eq!(
            renderer.outward_approval_prompt(
                "github_write",
                "0123456789abcdef",
                "GitHub comment as you\nrepo   o/r\nbody:\n  │ Thanks"
            ),
            "  │  ? Post as you · github_write · always asks · 0123456789ab\n  │    GitHub comment as you\n  │    repo   o/r\n  │    body:\n  │      │ Thanks\n  │    Enter/y once · n/Esc deny"
        );
    }

    #[test]
    fn step_outcome_is_on_the_marker_and_details_are_dim() {
        let renderer = Renderer::new(UiSettings {
            color: true,
            output: OutputMode::Rich,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });

        let searching = renderer.agent_activity("Searching web · weather Kolkata tomorrow");
        let completed = renderer.agent_tool_result("web_search", true);

        assert!(searching.starts_with("  \x1b[2m●\x1b[0m Searching web\x1b[2m · weather"));
        assert!(completed.starts_with("  \x1b[32;1m●\x1b[0m Tool completed\x1b[2m · web_search"));
        let failed = renderer.agent_tool_finished("Ran command · $ false · exit 1", false);
        assert!(failed.starts_with("  \x1b[31;1m✗\x1b[0m Ran command\x1b[2m · $ false"));
    }

    #[test]
    fn file_change_counts_use_semantic_diff_colors() {
        let renderer = Renderer::new(UiSettings {
            color: true,
            output: OutputMode::Rich,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });

        let activity = renderer.agent_file_change("src/main.rs", 7, 2);
        assert!(activity.contains("\x1b[32m+7\x1b[0m"));
        assert!(activity.contains("\x1b[31m-2\x1b[0m"));

        let summary = renderer.agent_change_summary(&[("src/main.rs", 7, 2)]);
        assert!(summary.contains("\x1b[32m+7\x1b[0m"));
        assert!(summary.contains("\x1b[31m-2\x1b[0m"));
    }

    #[test]
    fn peer_activity_is_subdued_and_excludes_internal_content() {
        let renderer = Renderer::new(UiSettings {
            color: true,
            output: OutputMode::Rich,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        let output = renderer.peer_activity(&PeerActivity {
            local_name: "Oreo",
            remote_name: "Miso",
            state: PeerActivityState::Exchanging,
            elapsed: Duration::from_millis(1_250),
            artifact_count: 2,
        });

        assert!(output.contains("Oreo ↔ Miso"));
        assert!(output.contains("sharing context · 1.2s · 2 artifacts"));
        assert!(output.contains("\x1b[38;5;245m"));
        assert!(!output.contains("message"));
        assert!(!output.contains("tool output"));
    }

    #[test]
    fn peer_inspection_is_plain_bounded_and_strips_terminal_controls() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        let hostile = format!(
            "**not markdown**\n\x1b[31mred\x1b[0m\n\u{9d}hidden\u{9c}shown\nleft\u{202e}right\n{}",
            "x".repeat(10_000)
        );
        let output = renderer.peer_untrusted_text_for_width(&hostile, 80);

        assert!(output.contains("**not markdown**"));
        assert!(output.contains("red"));
        assert!(output.contains("shown"));
        assert!(!output.contains("hidden"));
        assert!(output.contains("leftright"));
        assert!(!output.contains('\x1b'));
        assert!(!output.contains('\u{202e}'));
        assert!(output.lines().count() <= 81);
        assert!(!output.contains("10_000"));
    }

    #[test]
    fn screen_reader_peer_activity_has_a_semantic_label() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::ScreenReader,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        let output = renderer.peer_activity(&PeerActivity {
            local_name: "Oreo",
            remote_name: "Miso",
            state: PeerActivityState::Waiting,
            elapsed: Duration::from_secs(3),
            artifact_count: 0,
        });

        assert_eq!(output, "Agent exchange: Oreo ↔ Miso · waiting · 3.0s");
    }

    #[test]
    fn screen_reader_agent_events_avoid_decorative_components() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::ScreenReader,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });

        assert_eq!(
            renderer.agent_tool_result("web_fetch", true),
            "Tool web_fetch completed"
        );
        assert_eq!(
            renderer.agent_approval_required("write_file"),
            "Approval required for tool write_file"
        );
        assert_eq!(
            renderer.agent_approval_prompt(
                "write_file",
                "workspace write",
                "0123456789abcdef",
                None
            ),
            "Approval required for write_file, risk workspace write, request 0123456789ab. Enter or y allows once; n or escape denies. Saved for this project: a always allows this tool; s switches to Auto; f to Unrestricted."
        );
        assert_eq!(
            renderer.peer_approval_prompt("share_peer_file", "fedcba9876543210", Some("Oreo")),
            "Peer communication approval required for share_peer_file, request fedcba987654. Enter or y allows this exchange once; n or escape denies. Selected peer: Oreo."
        );
    }

    #[test]
    fn selection_mode_hint_names_the_way_back() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });
        assert!(
            renderer
                .selection_mode_hint(100)
                .contains("F9 back to scrolling")
        );
        assert!(renderer.selection_mode_hint(40).contains("F9 back"));
        assert!(renderer.composer_hotkeys(100).contains("F9 select"));
    }

    #[test]
    fn styled_lines_wrap_to_width_and_keep_their_colour() {
        assert_eq!(super::wrap_styled_line("short", 10), ["short"]);
        assert_eq!(super::wrap_styled_line("abcdefgh", 3), ["abc", "def", "gh"]);
        assert_eq!(
            super::wrap_styled_line("\x1b[90mabcdef\x1b[0m!", 4),
            ["\x1b[90mabcd\x1b[0m", "\x1b[90mef\x1b[0m!"]
        );
        assert_eq!(super::wrap_styled_line("anything", 0), ["anything"]);
    }

    #[test]
    fn activity_lines_are_drawn_without_autowrap() {
        let inline = super::activity_line_frame("Running command · $ long", None);
        assert_eq!(
            inline,
            "\r\x1b[2K\x1b[?7l  Running command · $ long\x1b[?7h"
        );
        let pinned = super::activity_line_frame("Reading", Some(9));
        assert!(pinned.starts_with("\x1b7\x1b[10;1H\x1b[2K\x1b[?7l"));
        assert!(pinned.ends_with("\x1b[?7h\x1b8"));
    }

    #[test]
    fn reduced_motion_never_starts_an_activity_animation_thread() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Rich,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });

        let indicator = renderer.activity("Thinking");
        assert!(!indicator.visible);
        assert!(indicator.thread.is_none());
    }

    #[test]
    fn startup_status_contains_only_non_secret_readiness_metadata() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Plain,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Compact,
        });
        let status = renderer.startup_status(&StartupContext {
            version: "0.1.0",
            platform: Platform::Linux,
            instance_name: Some("Oreo"),
            model: Some("Balanced Crumb"),
            mode: "auto",
            effort: Some("medium"),
            session_budget_tokens: 64_000,
            context_tokens: 0,
            auto_compaction: true,
            agent_configured: true,
            cached_percent: None,
        });

        assert_eq!(
            status,
            " SESSION   crumb 0.1.0 · linux\n●  agent ready · instance Oreo · pack Balanced Crumb · auto"
        );
        let welcome = renderer.welcome(
            &StartupContext {
                version: "0.1.0",
                platform: Platform::Linux,
                instance_name: Some("Oreo"),
                model: Some("Balanced Crumb"),
                mode: "auto",
                effort: Some("medium"),
                session_budget_tokens: 64_000,
                context_tokens: 0,
                auto_compaction: true,
                agent_configured: true,
                cached_percent: None,
            },
            120,
        );
        // The header is the logo, the name and version, the folder and a tip.
        assert!(welcome.contains("Crumb v0.1.0"));
        assert!(!welcome.contains("Crumb CLI v0.1.0"));
        assert!(!welcome.contains("Balanced Crumb"));
        assert!(!welcome.contains("Model context"));
        assert!(!welcome.contains("compact"));
        assert!(welcome.contains("╭▄█▄╮"));

        let disconnected = renderer.startup_status(&StartupContext {
            version: "1.0.2",
            platform: Platform::Linux,
            instance_name: Some("Oreo"),
            model: Some("Balanced Crumb"),
            mode: "auto",
            effort: Some("medium"),
            session_budget_tokens: 256_000,
            context_tokens: 0,
            auto_compaction: true,
            agent_configured: false,
            cached_percent: None,
        });
        assert!(disconnected.contains("AI disconnected"));
        assert!(disconnected.contains("run /auth login to connect"));
    }

    #[test]
    fn welcome_layout_stays_inside_narrow_standard_and_wide_viewports() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Rich,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Full,
        });
        let context = StartupContext {
            version: "0.1.0",
            platform: Platform::Linux,
            instance_name: Some("Oreo"),
            model: Some("Deep Crumb"),
            mode: "auto",
            effort: Some("extra high"),
            session_budget_tokens: 64_000,
            context_tokens: 48_000,
            auto_compaction: true,
            agent_configured: true,
            cached_percent: None,
        };

        for width in [40_u16, 60, 80, 96, 120] {
            let welcome = renderer.welcome(&context, width);
            assert!(
                welcome
                    .lines()
                    .all(|line| line.chars().count() <= usize::from(width)),
                "welcome exceeded {width} columns:\n{welcome}"
            );
        }
        let wide = renderer.welcome(&context, 120);
        assert!(wide.contains("╭▄█▄╮   ╭▄█▄╮"), "the panda logo stays");
        assert!(wide.contains("Crumb v0.1.0"), "the name and version");
        assert!(wide.contains("Tip: "), "one tip");
        assert!(!wide.contains("░█████╗"), "no banner wordmark");
        assert_eq!(
            wide.lines().count(),
            7,
            "the header is as tall as the panda"
        );
        let narrow = renderer.welcome(&context, 40);
        assert!(narrow.contains("Crumb v0.1.0"));
        assert!(narrow.lines().count() <= 4, "narrow drops the panda");
    }

    #[test]
    fn folder_trust_keeps_the_workspace_and_selection_visible() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::Rich,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Full,
        });
        let dialog = renderer.folder_trust(Path::new("/workspace/crumb"), true, 80);

        assert!(dialog.contains("Confirm folder trust"));
        assert!(dialog.contains("/workspace/crumb"));
        assert!(dialog.contains("› 1. Yes"));
        assert!(dialog.contains("2. No (Esc)"));
    }

    #[test]
    fn hidden_reasoning_is_not_rendered() {
        assert_eq!(
            super::visible_agent_text(
                "<thinking>private chain</thinking>\nYou do not identify as x.\n\n\n\nanswer"
            ),
            "answer"
        );
        assert_eq!(
            super::visible_agent_text("answer<think>unfinished"),
            "answer"
        );
        assert_eq!(
            super::visible_agent_text("<response>\nexact answer\n</response>"),
            "exact answer"
        );
        assert_eq!(
            super::visible_agent_text(
                "<TASK>Processing</TASK><TASK>Analyzing image</TASK>\nImage result"
            ),
            "Image result"
        );
    }

    #[test]
    fn cookie_spinner_is_compact_ascii_art() {
        assert!(COOKIE_SPINNER.iter().all(|frame| frame.is_ascii()));
        assert!(COOKIE_SPINNER.iter().all(|frame| frame.len() == 4));
        assert!(COOKIE_SPINNER.iter().all(|frame| frame.starts_with('(')));
        assert!(COOKIE_SPINNER.iter().all(|frame| frame.ends_with(')')));
    }

    #[test]
    fn screen_reader_output_avoids_decorative_symbols() {
        let renderer = Renderer::new(UiSettings {
            color: false,
            output: OutputMode::ScreenReader,
            motion: MotionMode::Reduced,
            branding: BrandingMode::Disabled,
        });

        assert_eq!(
            renderer.agent_header("Deep Crumb", None, "plan", None),
            "Crumb agent\npack Deep Crumb, mode plan"
        );
        assert_eq!(
            renderer.agent_error("stopped", true),
            "Agent cancelled: stopped"
        );
        assert_eq!(renderer.branding(), "");
    }

    #[test]
    fn env_flag_enabled_parses_off_values_case_insensitively_and_trimmed() {
        for off in ["off", "OFF", "Off", " false ", "\tFalse\n", "0", "no", "NO"] {
            assert!(!super::env_flag_enabled(Some(off), true), "value={off:?}");
            assert!(!super::env_flag_enabled(Some(off), false), "value={off:?}");
        }
        for on in ["1", "on", "ON", "true", "yes", "model", " anything "] {
            assert!(super::env_flag_enabled(Some(on), true), "value={on:?}");
            assert!(super::env_flag_enabled(Some(on), false), "value={on:?}");
        }
        for unset in [None, Some(""), Some("   \t ")] {
            assert!(super::env_flag_enabled(unset, true), "value={unset:?}");
            assert!(!super::env_flag_enabled(unset, false), "value={unset:?}");
        }
    }
}
