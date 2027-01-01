//! The prompt-cache countdown: the footer's `· cache 4:12`, the details
//! `/cache` prints, and the `_meta` an ACP editor gets with usage updates.
//!
//! After a native agent turn on a model that caches prompts, the provider
//! keeps the cached prefix warm for its lifetime, counted from the latest
//! request, which refreshes it. Providers do not report that lifetime, so it
//! comes from the provider's `cache_ttl_seconds` when set, from the one hour
//! `/cache long` asks for, or from Crumb's estimate of the usual five
//! minutes. Cached input tokens on the latest turn confirm the cache is live.
//! While idle in full screen, a background ticker redraws only the footer's
//! context row; it never sends requests to keep the cache warm.

use std::fmt::Write as _;
use std::io::{self, Write as _};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use chrono::{DateTime, Local, SecondsFormat, Utc};
use crumb_agent::{AgentConfig, ModelRoute};
use crumb_pollinations::PromptCacheLifetime;
use crumb_ui::{FooterItem, Renderer};
use serde_json::{Value, json};

/// Crumb's estimate of the provider's default prompt-cache lifetime.
/// Anthropic and Bedrock, behind Pollinations' cached models, keep cached
/// prefixes for five minutes, refreshed on every hit.
const DEFAULT_LIFETIME: Duration = Duration::from_mins(5);
const ONE_HOUR: Duration = Duration::from_hours(1);
/// The shortest lifetime `OpenAI` documents for automatic prompt caching from
/// GPT-5.6 on (the default `30m` `prompt_cache_options.ttl`). Earlier
/// models keep prefixes about 5 to 10 minutes idle, so they get
/// [`DEFAULT_LIFETIME`].
const OPENAI_MIN_LIFETIME: Duration = Duration::from_mins(30);

/// How often the idle footer is redrawn while a countdown shows.
const TICK: Duration = Duration::from_secs(15);

/// What the countdown appends to the footer's context item.
const LABEL_PREFIX: &str = " · cache ";

/// The `_meta` key of the countdown in ACP `usage_update`s.
pub(crate) const ACP_META_KEY: &str = "com.elixpo.crumb/cache";

/// The prompt cache the latest turn wrote, if a countdown is showing.
static WINDOW: Mutex<Option<CacheWindow>> = Mutex::new(None);

/// Where a countdown's lifetime comes from.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum TtlSource {
    /// Crumb's estimate of the provider's default lifetime.
    ProviderDefault,
    /// The one-hour lifetime asked for with `/cache long`.
    OneHour,
    /// The provider's `cache_ttl_seconds`.
    Configured,
    /// Crumb's estimate from `OpenAI`'s documented automatic-cache retention.
    OpenAiAutomatic,
}

impl TtlSource {
    /// Whether the lifetime is Crumb's guess rather than asked for or set.
    pub(crate) const fn estimated(self) -> bool {
        matches!(self, Self::ProviderDefault | Self::OpenAiAutomatic)
    }

    const fn describe(self) -> &'static str {
        match self {
            Self::ProviderDefault => {
                "estimated: the provider's usual five minutes; set it with `/provider set <id> cache-ttl-seconds <n>`"
            }
            Self::OneHour => "the one hour `/cache long` asks for",
            Self::Configured => "the provider's `cache_ttl_seconds`",
            Self::OpenAiAutomatic => {
                "estimated: the least OpenAI documents for automatic caching (30 minutes from GPT-5.6, 5 before); set it with `/provider set <id> cache-ttl-seconds <n>`"
            }
        }
    }
}

/// The prompt cache a finished turn wrote or refreshed.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct CacheWindow {
    refreshed: Instant,
    refreshed_at: SystemTime,
    ttl: Duration,
    source: TtlSource,
    /// Input tokens the turn read from the cache; above zero confirms the
    /// cache is live.
    cached_tokens: u64,
}

impl CacheWindow {
    /// A cache refreshed now that stays warm for `ttl`.
    pub(crate) fn starting_now(ttl: Duration, source: TtlSource, cached_tokens: u64) -> Self {
        Self {
            refreshed: Instant::now(),
            refreshed_at: SystemTime::now(),
            ttl,
            source,
            cached_tokens,
        }
    }

    /// Warm time left at `now`; zero once the cache has gone cold.
    pub(crate) fn remaining(&self, now: Instant) -> Duration {
        (self.refreshed + self.ttl).saturating_duration_since(now)
    }

    /// When the cache goes cold, by the wall clock.
    pub(crate) fn expires_at(&self) -> SystemTime {
        self.refreshed_at + self.ttl
    }

    /// The `_meta["com.elixpo.crumb/cache"]` value for an ACP editor.
    pub(crate) fn acp_meta(&self) -> Value {
        json!({
            "expiresAt": DateTime::<Utc>::from(self.expires_at())
                .to_rfc3339_opts(SecondsFormat::Secs, true),
            "ttlSeconds": self.ttl.as_secs(),
            "estimated": self.source.estimated(),
            "cachedTokens": self.cached_tokens,
        })
    }

    /// The lines `/cache` adds about this session's cache at `now`.
    pub(crate) fn details(&self, now: Instant) -> Vec<String> {
        let remaining = self.remaining(now);
        let expires = DateTime::<Local>::from(self.expires_at()).format("%H:%M:%S");
        let state = if remaining.is_zero() {
            format!("expired at {expires}; the next turn reads the whole prompt again")
        } else {
            format!("{} left, until {expires}", clock(remaining))
        };
        let hit = if self.cached_tokens > 0 {
            format!("{} input tokens read from the cache", self.cached_tokens)
        } else {
            "written, not read back yet".to_owned()
        };
        vec![
            "◆ This session's cache".to_owned(),
            format!("  warm   {state}"),
            format!(
                "  last   refreshed {} ago · {hit}",
                clock(now.saturating_duration_since(self.refreshed))
            ),
            format!("  ttl    {} · {}", clock(self.ttl), self.source.describe()),
        ]
    }
}

/// How long a native turn on `route` keeps the prompt cache warm, and where
/// that comes from. `None` when nothing is cached: caching is off, the model
/// is not cached, or the provider's lifetime is unknown and not configured.
/// `cached_tokens` are what the turn read from the cache; above zero they
/// show the model caches even when nothing else says so. A
/// `cache_ttl_seconds` of `0` turns the countdown off.
pub(crate) fn route_ttl(
    config: &AgentConfig,
    route: &ModelRoute,
    cached_tokens: u64,
) -> Option<(Duration, TtlSource)> {
    let lifetime = crate::cache_command::route_lifetime(config, route);
    let marked = match lifetime {
        Some(PromptCacheLifetime::Off) => return None,
        Some(PromptCacheLifetime::Default) => Some((DEFAULT_LIFETIME, TtlSource::ProviderDefault)),
        Some(PromptCacheLifetime::OneHour) => Some((ONE_HOUR, TtlSource::OneHour)),
        Some(PromptCacheLifetime::Unsupported) | None => None,
    };
    let estimate = marked.or_else(|| automatic_ttl(config, route, cached_tokens));
    let configured = config
        .providers
        .get(&route.provider)
        .and_then(|provider| provider.cache_ttl_seconds);
    match configured {
        Some(0) => None,
        Some(seconds) if estimate.is_some() || lifetime.is_none() => {
            Some((Duration::from_secs(seconds), TtlSource::Configured))
        }
        _ => estimate,
    }
}

/// The lifetime of a cache the provider keeps without markers, as `OpenAI`
/// models do, when the catalog prices cached input for the model or the
/// turn read from the cache.
fn automatic_ttl(
    config: &AgentConfig,
    route: &ModelRoute,
    cached_tokens: u64,
) -> Option<(Duration, TtlSource)> {
    if cached_tokens == 0
        && !crate::model_catalog::has_cache_price(config, &route.provider, &route.model)
    {
        return None;
    }
    Some(match openai_version(&route.model) {
        Some(version) if version >= (5, 6) => (OPENAI_MIN_LIFETIME, TtlSource::OpenAiAutomatic),
        Some(_) => (DEFAULT_LIFETIME, TtlSource::OpenAiAutomatic),
        None => (DEFAULT_LIFETIME, TtlSource::ProviderDefault),
    })
}

/// The major and minor version of an `OpenAI` `gpt-` model, such as `(6, 2)`
/// for `openai/gpt-6.2-sol` and `(6, 0)` for `openai/gpt-6-luna`.
fn openai_version(model: &str) -> Option<(u32, u32)> {
    let name = model.rsplit('/').next()?.to_ascii_lowercase();
    let version = name
        .strip_prefix("gpt-")?
        .chars()
        .take_while(|character| character.is_ascii_digit() || *character == '.')
        .collect::<String>();
    let mut parts = version.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = match parts.next() {
        Some(minor) => minor.parse().ok()?,
        None => 0,
    };
    Some((major, minor))
}

/// Records the prompt cache written by the latest turn, or `None` to hide
/// the countdown.
pub(crate) fn set_window(window: Option<CacheWindow>) {
    *WINDOW.lock().unwrap_or_else(PoisonError::into_inner) = window;
}

fn window() -> Option<CacheWindow> {
    *WINDOW.lock().unwrap_or_else(PoisonError::into_inner)
}

/// `remaining` as `m:ss`, or `h:mm:ss` from an hour, rounded up to the
/// second.
fn clock(remaining: Duration) -> String {
    let seconds = remaining.as_millis().div_ceil(1000);
    let (hours, minutes, seconds) = (seconds / 3600, seconds / 60 % 60, seconds % 60);
    if hours > 0 {
        format!("{hours}:{minutes:02}:{seconds:02}")
    } else {
        format!("{minutes}:{seconds:02}")
    }
}

/// The countdown text: the warm time left, or `expired`.
fn label(remaining: Duration) -> String {
    if remaining.is_zero() {
        "expired".to_owned()
    } else {
        clock(remaining)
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
    if let Some(window) = window() {
        let _ = write!(text, "{LABEL_PREFIX}{}", label(window.remaining(now)));
    }
    *text != before
}

/// How long the ticker sleeps: a tick, or less so `expired` shows on time.
fn next_tick(now: Instant) -> Duration {
    window()
        .map(|window| window.remaining(now))
        .filter(|remaining| !remaining.is_zero())
        .map_or(TICK, |remaining| {
            remaining
                .saturating_add(Duration::from_millis(50))
                .min(TICK)
        })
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
                    thread::sleep(next_tick(Instant::now()));
                    let Some(transcript) = transcript.upgrade() else {
                        return;
                    };
                    if window().is_none() || turn_on_screen() {
                        continue;
                    }
                    let mut state = transcript.lock().unwrap_or_else(PoisonError::into_inner);
                    if decorate(&mut state.footer_items, Instant::now()) {
                        let _ = redraw_context_row(&state, renderer, header_rows);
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
// Fixed wall-clock instants read best in seconds.
#[allow(clippy::duration_suboptimal_units)]
mod tests {
    use super::*;
    use crumb_agent::{CacheRetention, ProviderConfig, ProviderProtocol};

    fn window_at(refreshed: Instant, ttl: Duration, source: TtlSource) -> CacheWindow {
        CacheWindow {
            refreshed,
            refreshed_at: SystemTime::UNIX_EPOCH + Duration::from_secs(1_798_761_600),
            ttl,
            source,
            cached_tokens: 12_345,
        }
    }

    fn pollinations(model: &str) -> (AgentConfig, ModelRoute) {
        let mut config = AgentConfig::default();
        config.providers.insert(
            "pollinations".to_owned(),
            ProviderConfig::new(
                "Pollinations",
                ProviderProtocol::OpenAiCompletions,
                "https://gen.pollinations.ai/v1",
            ),
        );
        let route = ModelRoute {
            provider: "pollinations".to_owned(),
            model: model.to_owned(),
            reasoning_effort: None,
        };
        (config, route)
    }

    #[test]
    fn route_ttl_follows_retention_and_configuration() {
        let (mut config, route) = pollinations("claude");
        assert_eq!(
            route_ttl(&config, &route, 0),
            Some((Duration::from_mins(5), TtlSource::ProviderDefault))
        );
        let provider = config.providers.get_mut("pollinations").unwrap();
        provider.cache_retention = Some(CacheRetention::Long);
        assert_eq!(
            route_ttl(&config, &route, 0),
            Some((Duration::from_hours(1), TtlSource::OneHour))
        );
        let provider = config.providers.get_mut("pollinations").unwrap();
        provider.cache_ttl_seconds = Some(600);
        assert_eq!(
            route_ttl(&config, &route, 0),
            Some((Duration::from_secs(600), TtlSource::Configured))
        );
        let provider = config.providers.get_mut("pollinations").unwrap();
        provider.cache_ttl_seconds = Some(0);
        assert_eq!(route_ttl(&config, &route, 0), None);
        let provider = config.providers.get_mut("pollinations").unwrap();
        provider.cache_ttl_seconds = Some(600);
        provider.cache_retention = Some(CacheRetention::None);
        assert_eq!(route_ttl(&config, &route, 0), None);
    }

    #[test]
    fn route_ttl_needs_a_cached_model_or_a_configured_lifetime() {
        let (config, route) = pollinations("openai");
        assert_eq!(route_ttl(&config, &route, 0), None);

        let (mut config, route) = pollinations("gpt-5");
        let provider = config.providers.get_mut("pollinations").unwrap();
        provider.protocol = ProviderProtocol::OpenAiResponses;
        assert_eq!(route_ttl(&config, &route, 0), None);
        let provider = config.providers.get_mut("pollinations").unwrap();
        provider.cache_ttl_seconds = Some(300);
        assert_eq!(
            route_ttl(&config, &route, 0),
            Some((Duration::from_secs(300), TtlSource::Configured))
        );
    }

    #[test]
    fn openai_models_cache_when_priced_or_seen_reading_the_cache() {
        let mut config = crate::builtin_agent_config();
        let route = |model: &str| ModelRoute {
            provider: "pollinations".to_owned(),
            model: model.to_owned(),
            reasoning_effort: None,
        };
        let automatic = |minutes| Some((Duration::from_mins(minutes), TtlSource::OpenAiAutomatic));
        for model in [
            "openai/gpt-6-luna",
            "openai/gpt-6.2-sol",
            "openai/gpt-6.1-terra",
        ] {
            assert_eq!(
                route_ttl(&config, &route(model), 0),
                automatic(30),
                "{model}"
            );
        }
        assert_eq!(
            route_ttl(&config, &route("openai/gpt-5.4-nano"), 0),
            automatic(5)
        );
        // OpenAI caches on its own, so `/cache off` does not stop it.
        let provider = config.providers.get_mut("pollinations").unwrap();
        provider.cache_retention = Some(CacheRetention::None);
        assert_eq!(
            route_ttl(&config, &route("openai/gpt-6-luna"), 0),
            automatic(30)
        );
        // Unpriced models count once a turn reads from the cache.
        assert_eq!(route_ttl(&config, &route("mistral"), 0), None);
        assert_eq!(
            route_ttl(&config, &route("mistral"), 640),
            Some((Duration::from_mins(5), TtlSource::ProviderDefault))
        );
        assert_eq!(
            route_ttl(&config, &route("openai/gpt-5"), 640),
            automatic(5)
        );
        // A configured lifetime still wins.
        let provider = config.providers.get_mut("pollinations").unwrap();
        provider.cache_ttl_seconds = Some(120);
        assert_eq!(
            route_ttl(&config, &route("openai/gpt-6-luna"), 0),
            Some((Duration::from_secs(120), TtlSource::Configured))
        );
    }

    #[test]
    fn openai_versions_parse_from_the_model_id() {
        assert_eq!(openai_version("openai/gpt-6.2-sol"), Some((6, 2)));
        assert_eq!(openai_version("openai/gpt-6-luna"), Some((6, 0)));
        assert_eq!(openai_version("gpt-5.4-nano"), Some((5, 4)));
        assert_eq!(openai_version("claude"), None);
        assert_eq!(openai_version("openai/o3"), None);
    }

    #[test]
    fn expiry_is_the_refresh_plus_the_lifetime() {
        let now = Instant::now();
        let window = window_at(now, Duration::from_mins(5), TtlSource::ProviderDefault);
        assert_eq!(window.remaining(now), Duration::from_mins(5));
        assert_eq!(
            window.remaining(now + Duration::from_secs(48)),
            Duration::from_secs(252)
        );
        assert_eq!(
            window.remaining(now + Duration::from_mins(5)),
            Duration::ZERO
        );
        assert_eq!(
            window.remaining(now + Duration::from_hours(1)),
            Duration::ZERO
        );
        assert_eq!(
            window.expires_at(),
            SystemTime::UNIX_EPOCH + Duration::from_secs(1_798_761_900)
        );
    }

    #[test]
    fn acp_meta_has_the_documented_shape() {
        let estimated = window_at(
            Instant::now(),
            Duration::from_mins(5),
            TtlSource::ProviderDefault,
        );
        assert_eq!(
            estimated.acp_meta(),
            json!({
                "expiresAt": "2027-01-01T00:05:00Z",
                "ttlSeconds": 300,
                "estimated": true,
                "cachedTokens": 12_345,
            })
        );
        let asked = window_at(Instant::now(), Duration::from_hours(1), TtlSource::OneHour);
        assert_eq!(asked.acp_meta()["estimated"], false);
        assert_eq!(asked.acp_meta()["ttlSeconds"], 3600);
    }

    #[test]
    fn clock_rounds_up_to_the_second() {
        assert_eq!(clock(Duration::from_secs(300)), "5:00");
        assert_eq!(clock(Duration::from_millis(251_200)), "4:12");
        assert_eq!(clock(Duration::from_secs(59)), "0:59");
        assert_eq!(clock(Duration::from_hours(1)), "1:00:00");
        assert_eq!(label(Duration::ZERO), "expired");
    }

    #[test]
    fn details_say_what_is_left_and_where_the_lifetime_comes_from() {
        let now = Instant::now();
        let window = window_at(now, Duration::from_mins(5), TtlSource::ProviderDefault);
        let lines = window.details(now + Duration::from_secs(48));
        assert_eq!(lines[0], "◆ This session's cache");
        assert!(
            lines[1].starts_with("  warm   4:12 left, until "),
            "{}",
            lines[1]
        );
        assert_eq!(
            lines[2],
            "  last   refreshed 0:48 ago · 12345 input tokens read from the cache"
        );
        assert!(
            lines[3].starts_with("  ttl    5:00 · estimated"),
            "{}",
            lines[3]
        );
        let expired = window.details(now + Duration::from_mins(6));
        assert!(
            expired[1].starts_with("  warm   expired at "),
            "{}",
            expired[1]
        );
    }

    // The window is process-wide, so every step that touches it runs in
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

        set_window(None);
        assert!(!decorate(&mut items, now));
        assert_eq!(items[0].1, "18.6k / 256.0k · 87% cached");
        assert_eq!(next_tick(now), TICK);

        set_window(Some(window_at(
            now,
            Duration::from_secs(270),
            TtlSource::ProviderDefault,
        )));
        assert!(decorate(&mut items, now));
        assert_eq!(items[0].1, "18.6k / 256.0k · 87% cached · cache 4:30");
        assert!(!decorate(&mut items, now));
        assert_eq!(next_tick(now), TICK);

        assert!(decorate(&mut items, now + Duration::from_secs(18)));
        assert_eq!(items[0].1, "18.6k / 256.0k · 87% cached · cache 4:12");
        assert_eq!(
            next_tick(now + Duration::from_secs(265)),
            Duration::from_millis(5_050)
        );

        assert!(decorate(&mut items, now + Duration::from_secs(270)));
        assert_eq!(items[0].1, "18.6k / 256.0k · 87% cached · cache expired");
        assert!(!decorate(&mut items, now + Duration::from_secs(400)));
        assert_eq!(next_tick(now + Duration::from_secs(400)), TICK);

        set_window(None);
        assert!(decorate(&mut items, now));
        assert_eq!(items[0].1, "18.6k / 256.0k · 87% cached");
        assert_eq!(items[1].1, "auto");
    }
}
