//! Retries of the main chat request, told to an editor that asked for them.
//!
//! The provider adapter owns retries (`crumb_pollinations::send_with_retry`).
//! When an ACP editor opts in (see `acp::retry`), the turn's provider gets a
//! longer policy, [`EDITOR_POLICY`], and a [`Watch`] that queues a notice for
//! each retry. The ACP loop sends the queue on as `_crumb/retry`
//! notifications and can end a wait early with `_crumb/retry_now`. The
//! terminal never listens, so its retries stay short and silent.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use crumb_llm::ProviderErrorKind;
use crumb_pollinations::{PollinationsConfig, RetryNotice, RetryPolicy, RetryWatch};
use serde_json::{Value, json};

/// Ten attempts, waiting 1 s, 2 s, 4 s … and at most 30 s between them.
pub(crate) const EDITOR_POLICY: RetryPolicy = RetryPolicy {
    max_attempts: 10,
    base_delay: Duration::from_secs(1),
};

static LISTENING: AtomicBool = AtomicBool::new(false);
static RETRIES: Retries = Retries::new();

/// Queued retry notices and whether the user asked to retry at once.
struct Retries {
    now: AtomicBool,
    notices: Mutex<Vec<Value>>,
}

impl Retries {
    const fn new() -> Self {
        Self {
            now: AtomicBool::new(false),
            notices: Mutex::new(Vec::new()),
        }
    }

    fn push(&self, notice: Value) {
        self.now.store(false, Ordering::Relaxed);
        self.notices
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(notice);
    }

    fn take(&self) -> Vec<Value> {
        std::mem::take(&mut *self.notices.lock().unwrap_or_else(PoisonError::into_inner))
    }

    fn clear(&self) {
        self.now.store(false, Ordering::Relaxed);
        self.take();
    }
}

/// Turns retry notices on or off for this process.
pub(crate) fn listen(on: bool) {
    LISTENING.store(on, Ordering::Relaxed);
}

fn listening() -> bool {
    LISTENING.load(Ordering::Relaxed)
}

/// Watches the main turn's retries when an editor listens. A provider
/// with its own `retry` settings keeps them, and a local server keeps the
/// short default, since a stopped one will not come back by waiting.
pub(crate) fn watch(
    client: &mut PollinationsConfig,
    name: &str,
    provider: &crumb_agent::ProviderConfig,
) {
    if !listening() {
        return;
    }
    if provider.retry.max_retries == 0 && !crate::local_models::is_local_provider(name, provider) {
        client.retry = EDITOR_POLICY;
    }
    client.retry_watch = Some(Arc::new(Watch(&RETRIES)));
}

/// Ends the wait of a retry now running, if there is one.
pub(crate) fn retry_now() {
    RETRIES.now.store(true, Ordering::Relaxed);
}

/// The notices queued since the last call, oldest first.
pub(crate) fn take() -> Vec<Value> {
    RETRIES.take()
}

/// Drops queued notices and any early retry asked for, after a turn.
pub(crate) fn clear() {
    RETRIES.clear();
}

/// What a retry's cause is called in `_crumb/retry`.
fn kind(notice: &RetryNotice) -> &'static str {
    match notice.kind {
        ProviderErrorKind::RateLimited => "rate_limited",
        ProviderErrorKind::Timeout => "timeout",
        _ if notice.status.is_none() => "offline",
        _ => "server",
    }
}

/// `{kind, attempt, maxAttempts, retryInMs, status, message}` for one retry.
pub(crate) fn notice_json(notice: &RetryNotice) -> Value {
    json!({
        "kind": kind(notice),
        "attempt": notice.attempt,
        "maxAttempts": notice.max_attempts,
        "retryInMs": u64::try_from(notice.wait.as_millis()).unwrap_or(u64::MAX),
        "status": notice.status,
        "message": notice.message,
    })
}

/// Queues each retry for the ACP loop.
struct Watch(&'static Retries);

impl RetryWatch for Watch {
    fn retrying(&self, notice: &RetryNotice) {
        self.0.push(notice_json(notice));
    }

    fn retry_now(&self) -> bool {
        self.0.now.swap(false, Ordering::Relaxed)
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use crumb_llm::ProviderErrorKind;
    use crumb_pollinations::{RetryNotice, RetryWatch};
    use serde_json::Value;

    use super::{Retries, Watch, notice_json};

    fn notice(kind: ProviderErrorKind, status: Option<u16>) -> RetryNotice {
        RetryNotice {
            kind,
            status,
            attempt: 2,
            max_attempts: 10,
            wait: Duration::from_secs(4),
            message: "Pollinations is unavailable".to_owned(),
        }
    }

    #[test]
    fn notices_name_the_cause_and_the_wait() {
        let offline = notice_json(&notice(ProviderErrorKind::Unavailable, None));
        assert_eq!(offline["kind"], "offline");
        assert_eq!(offline["attempt"], 2);
        assert_eq!(offline["maxAttempts"], 10);
        assert_eq!(offline["retryInMs"], 4000);
        assert_eq!(
            notice_json(&notice(ProviderErrorKind::Unavailable, Some(503)))["kind"],
            "server"
        );
        assert_eq!(
            notice_json(&notice(ProviderErrorKind::RateLimited, Some(429)))["kind"],
            "rate_limited"
        );
        assert_eq!(
            notice_json(&notice(ProviderErrorKind::Timeout, None))["kind"],
            "timeout"
        );
    }

    #[test]
    fn retry_now_is_answered_once() {
        // Its own queue: ACP tests running alongside use the shared one.
        static QUEUE: Retries = Retries::new();
        let watch = Watch(&QUEUE);
        watch.retrying(&notice(ProviderErrorKind::Unavailable, None));
        assert_eq!(QUEUE.take().len(), 1);
        assert!(!watch.retry_now());
        QUEUE.now.store(true, std::sync::atomic::Ordering::Relaxed);
        assert!(watch.retry_now());
        assert!(!watch.retry_now());
        watch.retrying(&notice(ProviderErrorKind::Timeout, None));
        QUEUE.clear();
        assert_eq!(QUEUE.take(), Vec::<Value>::new());
    }
}
