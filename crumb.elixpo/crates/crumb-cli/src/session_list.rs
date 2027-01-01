//! The detailed `/sessions` list, `/sessions <id>` and `/resume <id>`.
//!
//! Each row shows a session's short id, title, when it was last active,
//! its turns, model and tokens, and badges: `latest`, `this window`,
//! `running` (open in another live window), `interrupted` (stopped in the
//! middle of a turn) and `archived`. Sessions are named by their full id, a
//! unique prefix of it, or the short id the list shows.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use crumb_agent::{SessionSummary, list_sessions};

use crate::agent_runtime::AgentRuntime;
use crate::session_resume::{InterruptedTurn, interrupted_turn, load_conversation, redact};

/// Rows `/sessions` prints; older sessions are counted, not listed.
const MAX_ROWS: usize = 20;
/// The longest title a row shows.
const TITLE_CHARS: usize = 48;
/// The longest interrupted request `/sessions <id>` shows.
const REQUEST_CHARS: usize = 120;
/// The short id is the end of the full id, where ids differ.
const SHORT_ID_CHARS: usize = 8;
/// Printed under the list.
const LIST_HINT: &str = "/resume <id> to continue one · /sessions all for other folders";

/// What a row is marked with, in the order rows show them.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Badge {
    Latest,
    ThisWindow,
    Running,
    Interrupted,
    Archived,
}

impl Badge {
    const fn label(self) -> &'static str {
        match self {
            Self::Latest => "latest",
            Self::ThisWindow => "this window",
            Self::Running => "running",
            Self::Interrupted => "interrupted",
            Self::Archived => "archived",
        }
    }
}

fn labels(badges: &[Badge]) -> Vec<&'static str> {
    badges.iter().copied().map(Badge::label).collect()
}

/// One session as the list sees it.
struct Row {
    summary: SessionSummary,
    /// `interrupted.json` is present.
    stopped_mid_turn: bool,
    badges: Vec<Badge>,
}

/// What other windows and this one know about sessions.
struct Live<'a> {
    /// The session this window has open.
    active: Option<&'a str>,
    /// Sessions open in other live windows.
    elsewhere: &'a BTreeSet<String>,
    /// A session a crash marker says stopped during a turn.
    crashed: Option<&'a str>,
}

/// Shown under a row: model, tokens and title, read from the session folder.
struct Details {
    title: String,
    model: Option<String>,
    tokens: u64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| {
            u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
        })
}

fn root_of(cwd: &Path) -> PathBuf {
    let workspace = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    crate::sessions_view::session_root(&workspace)
}

/// The last characters of `id`, where ids of one process differ.
fn short_id(id: &str) -> &str {
    let start = id.len().saturating_sub(SHORT_ID_CHARS);
    id.get(start..).unwrap_or(id)
}

fn clip(text: &str, limit: usize) -> String {
    let line = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default();
    if line.chars().count() <= limit {
        return line.to_owned();
    }
    let mut clipped: String = line.chars().take(limit - 1).collect();
    clipped.push('…');
    clipped
}

/// The session's label, else its first saved request, else the request a
/// crash cut off. Redacted again: titles never show secrets.
fn title(root: &Path, summary: &SessionSummary) -> Option<String> {
    if let Some(label) = &summary.label {
        return Some(clip(label, TITLE_CHARS));
    }
    let folder = root.join(summary.id.as_str());
    let request = load_conversation(&folder)
        .and_then(|saved| saved.turns.into_iter().next().map(|turn| turn.user))
        .or_else(|| interrupted_turn(&folder).map(|turn| turn.request))?;
    let title = clip(&redact(&request), TITLE_CHARS);
    (!title.is_empty()).then_some(title)
}

fn details(root: &Path, summary: &SessionSummary) -> Details {
    let usage = crumb_agent::usage::session_usage(root, summary.id.as_str()).unwrap_or_default();
    let tokens = usage
        .values()
        .map(|total| total.input_tokens.saturating_add(total.output_tokens))
        .fold(0_u64, u64::saturating_add);
    let model = usage
        .iter()
        .max_by_key(|(_, total)| (total.turns, total.input_tokens))
        .map(|((_, model), _)| model.clone());
    Details {
        title: title(root, summary).unwrap_or_else(|| "(no saved request)".to_owned()),
        model,
        tokens,
    }
}

/// Sessions that ran a turn or were stopped in their first one.
fn load_rows(root: &Path) -> Vec<Row> {
    list_sessions(root)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|summary| {
            let stopped_mid_turn = interrupted_turn(&root.join(summary.id.as_str())).is_some();
            (summary.turns > 0 || stopped_mid_turn).then_some(Row {
                summary,
                stopped_mid_turn,
                badges: Vec::new(),
            })
        })
        .collect()
}

/// Sorts newest first and sets each row's badges. A session open in another
/// window is running, not interrupted: its `interrupted.json` is the turn it
/// is working on now.
fn mark(rows: &mut [Row], live: &Live<'_>) {
    rows.sort_by(|left, right| {
        right
            .summary
            .last_event_at_ms
            .cmp(&left.summary.last_event_at_ms)
            .then_with(|| left.summary.id.as_str().cmp(right.summary.id.as_str()))
    });
    let latest = rows.iter().position(|row| !row.summary.archived);
    for (index, row) in rows.iter_mut().enumerate() {
        let id = row.summary.id.as_str();
        let running = live.elsewhere.contains(id) && live.active != Some(id);
        let interrupted = !running && (row.stopped_mid_turn || live.crashed == Some(id));
        row.badges = [
            (latest == Some(index), Badge::Latest),
            (live.active == Some(id), Badge::ThisWindow),
            (running, Badge::Running),
            (interrupted, Badge::Interrupted),
            (row.summary.archived, Badge::Archived),
        ]
        .into_iter()
        .filter_map(|(on, badge)| on.then_some(badge))
        .collect();
    }
}

/// `2026-12-31 14:02` in local time.
fn absolute_time(ms: u64) -> String {
    i64::try_from(ms)
        .ok()
        .and_then(chrono::DateTime::from_timestamp_millis)
        .map_or_else(
            || "unknown".to_owned(),
            |time| {
                time.with_timezone(&chrono::Local)
                    .format("%Y-%m-%d %H:%M")
                    .to_string()
            },
        )
}

fn plural(count: u32, word: &str) -> String {
    format!("{count} {word}{}", if count == 1 { "" } else { "s" })
}

/// The two lines one session takes in `/sessions`.
fn row_lines(row: &Row, details: &Details, now: u64) -> [String; 2] {
    let summary = &row.summary;
    let marker = if row.badges.contains(&Badge::Latest) {
        "▸"
    } else {
        " "
    };
    let badges = labels(&row.badges)
        .iter()
        .map(|label| format!("[{label}]"))
        .collect::<Vec<_>>()
        .join(" ");
    let badges = if badges.is_empty() {
        String::new()
    } else {
        format!("  {badges}")
    };
    let first = format!(
        "  {marker} {:<width$}  {}{badges}",
        short_id(summary.id.as_str()),
        details.title,
        width = SHORT_ID_CHARS,
    );
    let second = format!(
        "      {} ({}) · {} · {} · {} tokens",
        crate::sessions_view::relative_time(now, summary.last_event_at_ms),
        absolute_time(summary.last_event_at_ms),
        plural(summary.turns, "turn"),
        details.model.as_deref().unwrap_or("no model yet"),
        crate::compact_token_count(details.tokens),
    );
    [first, second]
}

fn live_state(
    context: &crate::InputContext<'_>,
) -> (Option<String>, BTreeSet<String>, Option<String>) {
    let active = context
        .agent_runtime
        .as_ref()
        .and_then(AgentRuntime::active_session_id)
        .map(str::to_owned);
    let crashed = crate::crash_recovery::pending_session()
        .filter(|pending| pending.in_turn)
        .map(|pending| pending.session_id);
    (
        active,
        crate::crash_recovery::sessions_open_elsewhere(),
        crashed,
    )
}

fn marked_rows(context: &crate::InputContext<'_>) -> (PathBuf, Vec<Row>) {
    let root = root_of(context.cwd);
    let mut rows = load_rows(&root);
    let (active, elsewhere, crashed) = live_state(context);
    mark(
        &mut rows,
        &Live {
            active: active.as_deref(),
            elsewhere: &elsewhere,
            crashed: crashed.as_deref(),
        },
    );
    (root, rows)
}

/// `/sessions`: this folder's sessions, newest first.
pub(crate) fn show_list(context: &mut crate::InputContext<'_>) -> Result<()> {
    let (root, rows) = marked_rows(context);
    let writer = &mut *context.writer;
    if rows.is_empty() {
        writeln!(writer, "◆ No agent sessions in this folder yet")?;
        writeln!(writer, "  /sessions all for other folders")?;
        return Ok(());
    }
    writeln!(writer, "◆ Sessions in this folder · {}", rows.len())?;
    let now = now_ms();
    for row in rows.iter().take(MAX_ROWS) {
        for line in row_lines(row, &details(&root, &row.summary), now) {
            writeln!(writer, "{line}")?;
        }
    }
    if rows.len() > MAX_ROWS {
        writeln!(
            writer,
            "  … {} older · /session search <text> finds them",
            rows.len() - MAX_ROWS
        )?;
    }
    writeln!(writer, "  {LIST_HINT}")?;
    Ok(())
}

/// The one session `query` names: its full id, a unique prefix of it (with
/// or without `crumb-`), or the short id `/sessions` shows.
fn resolve<'a>(ids: &[&'a str], query: &str) -> Result<&'a str> {
    let query = query.trim();
    if query.is_empty() {
        bail!("name a session · /sessions lists them");
    }
    if let Some(id) = ids.iter().copied().find(|id| *id == query) {
        return Ok(id);
    }
    let matches = ids
        .iter()
        .copied()
        .filter(|id| {
            id.starts_with(query)
                || id
                    .strip_prefix("crumb-")
                    .is_some_and(|rest| rest.starts_with(query))
                || short_id(id) == query
        })
        .collect::<Vec<_>>();
    match matches.as_slice() {
        [] => bail!("no session in this folder matches {query} · /sessions lists them"),
        [id] => Ok(*id),
        several => bail!(
            "{query} matches {} sessions ({}) · type more of the id",
            several.len(),
            several
                .iter()
                .take(3)
                .copied()
                .map(short_id)
                .collect::<Vec<_>>()
                .join(", ")
        ),
    }
}

/// The id of the session in `root` that `query` names.
pub(crate) fn resolve_id(root: &Path, query: &str) -> Result<String> {
    let sessions = list_sessions(root)?;
    let ids = sessions
        .iter()
        .map(|summary| summary.id.as_str())
        .collect::<Vec<_>>();
    resolve(&ids, query).map(str::to_owned)
}

/// The id `crumb --resume` names in `cwd`, resolving a prefix or short id.
pub(crate) fn resolve_in(cwd: &Path, query: &str) -> Result<String> {
    resolve_id(&root_of(cwd), query)
}

/// `/sessions <id>`: everything saved about one session, redacted.
pub(crate) fn show_session(query: &str, context: &mut crate::InputContext<'_>) -> Result<()> {
    let (root, rows) = marked_rows(context);
    let ids = rows
        .iter()
        .map(|row| row.summary.id.as_str())
        .collect::<Vec<_>>();
    let id = match resolve(&ids, query) {
        Ok(id) => id.to_owned(),
        Err(error) => {
            writeln!(context.writer, "◇ {error}")?;
            return Ok(());
        }
    };
    let Some(row) = rows.iter().find(|row| row.summary.id.as_str() == id) else {
        return Ok(());
    };
    let interrupted = interrupted_turn(&root.join(&id));
    for line in detail_lines(&root, row, interrupted.as_ref(), now_ms()) {
        writeln!(context.writer, "{line}")?;
    }
    Ok(())
}

fn detail_lines(
    root: &Path,
    row: &Row,
    interrupted: Option<&InterruptedTurn>,
    now: u64,
) -> Vec<String> {
    let summary = &row.summary;
    let id = summary.id.as_str();
    let details = details(root, summary);
    let when = |ms: u64| {
        format!(
            "{} ({})",
            absolute_time(ms),
            crate::sessions_view::relative_time(now, ms)
        )
    };
    let badges = labels(&row.badges).join(" · ");
    let mut lines = vec![
        format!("◆ Session {id} · {}", details.title),
        format!("  short id     {}", short_id(id)),
        format!(
            "  state        {}",
            if badges.is_empty() {
                "—"
            } else {
                badges.as_str()
            }
        ),
        format!("  workspace    {}", summary.workspace.display()),
        format!("  created      {}", when(summary.started_at_ms)),
        format!("  last active  {}", when(summary.last_event_at_ms)),
        format!("  turns        {}", summary.turns),
        format!(
            "  tokens       {}",
            crate::compact_token_count(details.tokens)
        ),
    ];
    let usage = crumb_agent::usage::session_usage(root, id).unwrap_or_default();
    if usage.is_empty() {
        lines.push("  models       —".to_owned());
    }
    for ((provider, model), total) in usage {
        lines.push(format!(
            "  model        {provider}/{model} · {} · {} in ({} cached) · {} out",
            plural(u32::try_from(total.turns).unwrap_or(u32::MAX), "turn"),
            crate::compact_token_count(total.input_tokens),
            crate::compact_token_count(total.cached_input_tokens),
            crate::compact_token_count(total.output_tokens),
        ));
    }
    if let Some(turn) = interrupted.filter(|_| !row.badges.contains(&Badge::Running)) {
        lines.push(format!(
            "  interrupted  {} · started {}",
            clip(&redact(&turn.request), REQUEST_CHARS),
            when(turn.started_unix.saturating_mul(1_000)),
        ));
    }
    lines.push(format!("  /resume {} to continue it", short_id(id)));
    lines
}

/// `/resume <id>`: resumes a session by id, prefix or short id. A session
/// stopped during a turn is offered for pickup the way `/continue` does.
/// Without an id it lists the sessions.
pub(crate) fn resume_command(command: &str, context: &mut crate::InputContext<'_>) -> Result<()> {
    let query = command.strip_prefix("/resume").unwrap_or_default().trim();
    if query.is_empty() {
        return show_list(context);
    }
    let root = root_of(context.cwd);
    let id = match resolve_id(&root, query) {
        Ok(id) => id,
        Err(error) => {
            writeln!(context.writer, "◇ {error}")?;
            return Ok(());
        }
    };
    if context.agent_runtime.is_none() {
        *context.agent_runtime = Some(AgentRuntime::new()?);
    }
    let continuity = context
        .agent_runtime
        .as_mut()
        .context("agent runtime is unavailable")?
        .resume(context.cwd, &id)?;
    let summary = crumb_agent::session_summary(&root, &id)?;
    let title = title(&root, &summary).map_or(String::new(), |title| format!(" · {title}"));
    writeln!(
        context.writer,
        "◆ Resumed session {id}{title}{}",
        crate::resume_continuity_suffix(continuity)
    )?;
    crate::write_interrupted_note(context.agent_runtime.as_ref(), context.cwd, context.writer)
}

/// A session's title for messages outside the list.
pub(crate) fn title_of(cwd: &Path, id: &str) -> Option<String> {
    let root = root_of(cwd);
    let summary = crumb_agent::session_summary(&root, id).ok()?;
    title(&root, &summary)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crumb_agent::{AgentMode, SessionId};

    fn summary(id: &str, last_event_at_ms: u64, turns: u32, archived: bool) -> SessionSummary {
        SessionSummary {
            id: SessionId::new(id).expect("id"),
            label: None,
            archived,
            workspace: PathBuf::from("/work"),
            mode: AgentMode::default(),
            started_at_ms: 0,
            last_event_at_ms,
            turns,
            last_status: None,
        }
    }

    fn row(id: &str, at: u64, archived: bool, stopped_mid_turn: bool) -> Row {
        Row {
            summary: summary(id, at, 2, archived),
            stopped_mid_turn,
            badges: Vec::new(),
        }
    }

    #[test]
    fn rows_are_newest_first_with_the_latest_marked() {
        let mut rows = vec![
            row("crumb-1-1000", 1_000, false, false),
            row("crumb-1-3000", 3_000, true, false),
            row("crumb-1-2000", 2_000, false, false),
        ];
        let elsewhere = BTreeSet::new();
        let live = Live {
            active: None,
            elsewhere: &elsewhere,
            crashed: None,
        };
        mark(&mut rows, &live);
        let order = rows
            .iter()
            .map(|row| row.summary.id.as_str())
            .collect::<Vec<_>>();
        assert_eq!(order, ["crumb-1-3000", "crumb-1-2000", "crumb-1-1000"]);
        assert_eq!(labels(&rows[0].badges), ["archived"]);
        assert_eq!(labels(&rows[1].badges), ["latest"]);
        assert_eq!(labels(&rows[2].badges), Vec::<&str>::new());
    }

    #[test]
    fn badges_tell_running_from_interrupted() {
        let mut rows = vec![
            row("crumb-1-4000", 4_000, false, true),
            row("crumb-2-3000", 3_000, false, true),
            row("crumb-3-2000", 2_000, false, false),
            row("crumb-4-1000", 1_000, false, false),
        ];
        let elsewhere = BTreeSet::from(["crumb-1-4000".to_owned()]);
        let live = Live {
            active: Some("crumb-3-2000"),
            elsewhere: &elsewhere,
            crashed: Some("crumb-4-1000"),
        };
        mark(&mut rows, &live);
        assert_eq!(labels(&rows[0].badges), ["latest", "running"]);
        assert_eq!(labels(&rows[1].badges), ["interrupted"]);
        assert_eq!(labels(&rows[2].badges), ["this window"]);
        assert_eq!(labels(&rows[3].badges), ["interrupted"]);
    }

    #[test]
    fn a_row_shows_id_title_time_turns_model_tokens_and_badges() {
        let mut row = row("crumb-9930-1766486400000", 1_000_000, false, true);
        row.badges = vec![Badge::Latest, Badge::Interrupted];
        let details = Details {
            title: "Fix the flaky login test".to_owned(),
            model: Some("gpt-5".to_owned()),
            tokens: 48_200,
        };
        let [first, second] = row_lines(&row, &details, 1_000_000 + 12 * 60_000);
        assert_eq!(
            first,
            "  ▸ 86400000  Fix the flaky login test  [latest] [interrupted]"
        );
        assert!(second.starts_with("      12 min ago ("), "{second}");
        assert!(
            second.ends_with(") · 2 turns · gpt-5 · 48.2k tokens"),
            "{second}"
        );
        row.badges.clear();
        let details = Details {
            model: None,
            ..details
        };
        let [first, second] = row_lines(&row, &details, 1_000_000);
        assert_eq!(first, "    86400000  Fix the flaky login test");
        assert!(second.contains("no model yet · 48.2k tokens"), "{second}");
    }

    #[test]
    fn ids_resolve_by_full_id_prefix_or_short_id() {
        let ids = [
            "crumb-9930-1766486400000",
            "crumb-9930-1766490000000",
            "crumb-1200-1766400000000",
        ];
        assert_eq!(
            resolve(&ids, "crumb-1200-1766400000000").expect("full"),
            ids[2]
        );
        assert_eq!(resolve(&ids, "crumb-12").expect("prefix"), ids[2]);
        assert_eq!(resolve(&ids, "1200").expect("without crumb-"), ids[2]);
        assert_eq!(resolve(&ids, "90000000").expect("short id"), ids[1]);
        assert_eq!(resolve(&ids, " 86400000 ").expect("trimmed"), ids[0]);
        let ambiguous = resolve(&ids, "9930").expect_err("two sessions");
        assert_eq!(
            ambiguous.to_string(),
            "9930 matches 2 sessions (86400000, 90000000) · type more of the id"
        );
        let missing = resolve(&ids, "nope").expect_err("no session");
        assert_eq!(
            missing.to_string(),
            "no session in this folder matches nope · /sessions lists them"
        );
        assert!(resolve(&ids, "  ").is_err());
    }

    #[test]
    fn titles_and_short_ids_are_clipped() {
        assert_eq!(short_id("crumb-9930-1766486400000"), "86400000");
        assert_eq!(short_id("abc"), "abc");
        assert_eq!(clip("\n  first line \nsecond", 48), "first line");
        let long = "x".repeat(60);
        let clipped = clip(&long, TITLE_CHARS);
        assert_eq!(clipped.chars().count(), TITLE_CHARS);
        assert!(clipped.ends_with('…'));
    }

    #[test]
    fn untitled_sessions_fall_back_to_the_cut_off_request_redacted() {
        let workspace = tempfile::tempdir().expect("workspace");
        let root = workspace.path();
        for (id, request) in [
            ("crumb-1-1", "\n  fix the login test\nthen run it"),
            ("crumb-1-2", "token=abc\nfix it"),
        ] {
            fs::create_dir_all(root.join(id)).expect("session folder");
            crate::session_resume::mark_turn_started(&root.join(id), request).expect("interrupted");
        }
        let plain = title(root, &summary("crumb-1-1", 0, 0, false));
        assert_eq!(plain.as_deref(), Some("fix the login test"));
        let secret = title(root, &summary("crumb-1-2", 0, 0, false)).expect("title");
        assert!(!secret.contains("abc"), "{secret}");
        let mut labelled = summary("crumb-1-2", 0, 0, false);
        labelled.label = Some("Release prep".to_owned());
        assert_eq!(title(root, &labelled).as_deref(), Some("Release prep"));
        assert_eq!(title(root, &summary("crumb-1-3", 0, 0, false)), None);
    }

    #[test]
    fn the_hint_names_resume_and_other_folders() {
        assert_eq!(
            LIST_HINT,
            "/resume <id> to continue one · /sessions all for other folders"
        );
    }
}
