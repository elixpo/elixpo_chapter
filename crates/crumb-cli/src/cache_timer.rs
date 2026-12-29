//! The footer's prompt-cache countdown (`· cache 4m`).
//!
//! After a native agent turn on a model that caches prompts, the provider
//! keeps the cached prefix warm for its lifetime (about five minutes by
//! default, an hour with `/cache long` on models that allow it). The footer
//! shows how long is left, so the user knows whether a follow-up will be
//! cheap. While idle in full screen, a background ticker redraws only the
//! footer's context row; it never sends requests to keep the cache warm.

use std::fmt::Write as _;
use std::io::{self, Write as _};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::thread;
use std::time::{Duration, Instant};

use crumb_pollinations::PromptCacheLifetime;
use crumb_ui::{FooterItem, Renderer};

/// The provider's default prompt-cache lifetime. Anthropic and Bedrock both
/// keep cached prefixes for five minutes, refreshed on every hit.
const DEFAULT_LIFETIME: Duration = Duration::from_mins(5);
const ONE_HOUR: Duration = Duration::from_hours(1);

/// How often the idle footer is redrawn while a countdown shows.
const TICK: Duration = Duration::from_secs(15);

/// What the countdown appends to the footer's context item.
const LABEL_PREFIX: &str = " · cache ";

/// When the current prompt cache goes cold, if a countdown is showing.
static WARM_UNTIL: Mutex<Option<Instant>> = Mutex::new(None);

/// How long a request keeps the prompt cache warm under `lifetime`.
pub(crate) const fn warm_time(lifetime: PromptCacheLifetime) -> Option<Duration> {
    match lifetime {
        PromptCacheLifetime::Default => Some(DEFAULT_LIFETIME),
        PromptCacheLifetime::OneHour => Some(ONE_HOUR),
        PromptCacheLifetime::Unsupported | PromptCacheLifetime::Off => None,
    }
}

/// Records when the prompt cache written by the latest turn goes cold.
pub(crate) fn set_deadline(warm_until: Option<Instant>) {
    *WARM_UNTIL.lock().unwrap_or_else(PoisonError::into_inner) = warm_until;
}

fn deadline() -> Option<Instant> {
    *WARM_UNTIL.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The countdown text for `remaining` warm time: whole minutes, rounded up,
/// or `<1m` in the last minute.
fn label(remaining: Duration) -> String {
    let seconds = remaining.as_secs();
    if seconds < 60 {
        "<1m".to_owned()
    } else {
        format!("{}m", seconds.div_ceil(60))
    }
}

/// Puts the current countdown on the context item, replacing an older one,
/// and reports whether the text changed.
pub(crate) fn decorate(items: &mut [(FooterItem, String)], now: Instant) -> bool {
    let Some((_, text)) = items
        .iter_mut()
        .find(|(item, _)| *item == FooterItem::Context)
    else {
        return false;
    };
    let before = text.clone();
    if let Some(start) = text.find(LABEL_PREFIX) {
        text.truncate(start);
    }
    if let Some(remaining) = deadline()
        .and_then(|until| until.checked_duration_since(now))
        .filter(|remaining| !remaining.is_zero())
    {
        let _ = write!(text, "{LABEL_PREFIX}{}", label(remaining));
    }
    *text != before
}

/// Starts the idle ticker for the full-screen footer. It stops when the
/// transcript is dropped, and skips ticks while a turn or approval is on
/// screen, since those draw their own footer.
pub(crate) fn start_ticker(
    renderer: Renderer,
    transcript: &Arc<Mutex<crate::TranscriptState>>,
    header_rows: u16,
) {
    let transcript: Weak<_> = Arc::downgrade(transcript);
    drop(
        thread::Builder::new()
            .name("crumb-cache-timer".to_owned())
            .spawn(move || {
                loop {
                    thread::sleep(TICK);
                    let Some(transcript) = transcript.upgrade() else {
                        return;
                    };
                    if deadline().is_none() || turn_on_screen() {
                        continue;
                    }
                    let mut state = transcript.lock().unwrap_or_else(PoisonError::into_inner);
                    if decorate(&mut state.footer_items, Instant::now()) {
                        let _ = redraw_context_row(&state, renderer, header_rows);
                    }
                    if deadline().is_some_and(|until| until <= Instant::now()) {
                        set_deadline(None);
                    }
                }
            }),
    );
}

fn turn_on_screen() -> bool {
    crate::ACTIVE_AGENTS.load(Ordering::Relaxed) > 0
        || crate::APPROVAL_WAITING.load(Ordering::Relaxed) != crate::APPROVAL_NONE
}

fn redraw_context_row(
    state: &crate::TranscriptState,
    renderer: Renderer,
    header_rows: u16,
) -> io::Result<()> {
    let (columns, rows) = crossterm::terminal::size()?;
    let (_, _, composer_row, _) = crate::fullscreen_rows_for_height(header_rows, rows);
    let context_row = crate::composer_context_row(composer_row).saturating_add(1);
    let frame = format!(
        "\x1b7\x1b[?7l\x1b[{context_row};1H\x1b[2K{}\x1b[?7h\x1b8",
        renderer.render_footer_items(&crate::live_footer_items(&state.footer_items), columns)
    );
    let _frame = crumb_ui::lock_terminal_output();
    let mut stdout = io::stdout();
    stdout.write_all(frame.as_bytes())?;
    stdout.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn warm_time_follows_the_lifetime() {
        assert_eq!(
            warm_time(PromptCacheLifetime::Default),
            Some(Duration::from_mins(5))
        );
        assert_eq!(
            warm_time(PromptCacheLifetime::OneHour),
            Some(Duration::from_hours(1))
        );
        assert_eq!(warm_time(PromptCacheLifetime::Off), None);
        assert_eq!(warm_time(PromptCacheLifetime::Unsupported), None);
    }

    #[test]
    fn label_rounds_minutes_up() {
        assert_eq!(label(Duration::from_secs(300)), "5m");
        assert_eq!(label(Duration::from_secs(241)), "5m");
        assert_eq!(label(Duration::from_secs(240)), "4m");
        assert_eq!(label(Duration::from_secs(60)), "1m");
        assert_eq!(label(Duration::from_secs(59)), "<1m");
    }

    // The deadline is process-wide, so every step that touches it runs in
    // this one test.
    #[test]
    fn decorate_adds_replaces_and_clears_the_countdown() {
        let now = Instant::now();
        let mut items = vec![
            (
                FooterItem::Context,
                "18.6k / 256.0k · 87% cached".to_owned(),
            ),
            (FooterItem::Mode, "auto".to_owned()),
        ];

        set_deadline(None);
        assert!(!decorate(&mut items, now));
        assert_eq!(items[0].1, "18.6k / 256.0k · 87% cached");

        set_deadline(Some(now + Duration::from_secs(270)));
        assert!(decorate(&mut items, now));
        assert_eq!(items[0].1, "18.6k / 256.0k · 87% cached · cache 5m");
        assert!(!decorate(&mut items, now));

        assert!(decorate(&mut items, now + Duration::from_secs(60)));
        assert_eq!(items[0].1, "18.6k / 256.0k · 87% cached · cache 4m");

        assert!(decorate(&mut items, now + Duration::from_secs(270)));
        assert_eq!(items[0].1, "18.6k / 256.0k · 87% cached");
        assert_eq!(items[1].1, "auto");
        set_deadline(None);
    }
}
