//! Pollinations-specific configuration and wire protocol adapter.

mod decisions;
mod lazy_client;
mod messages;
mod protocol;
mod responses;
mod search;
mod wire;

pub use decisions::{JevDecisionConfig, register_jev_decision_tool};
pub use protocol::{ApiProtocol, ProtocolProvider};
pub use search::{PollinationsSearchConfig, register_web_search_tool};
pub use wire::{PromptCacheLifetime, prompt_cache_lifetime};

use std::collections::VecDeque;
use std::fmt;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use crumb_agent::CacheRetention;
use crumb_llm::{
    ChatEvent, ChatRequest, ChatStream, EmbeddingRequest, EmbeddingResponse, LlmProvider,
    ModelInfo, ProviderError, ProviderErrorKind, ProviderFuture, ProviderResult,
};
use futures_util::{Stream, StreamExt};
use lazy_client::LazyClient;
use reqwest::header::{HeaderValue, RETRY_AFTER};
use reqwest::{Client, RequestBuilder, Response, StatusCode};
use wire::{
    ChatCompletionRequest, SseDecoder, TextModelsResponse, WireEmbeddingRequest,
    WireEmbeddingResponse,
};

pub(crate) const DEFAULT_BASE_URL: &str = "https://gen.pollinations.ai";

/// Bounded retry behavior for retryable Pollinations requests.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RetryPolicy {
    pub max_attempts: u8,
    pub base_delay: Duration,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            max_attempts: 3,
            base_delay: Duration::from_millis(200),
        }
    }
}

/// One retry a provider is about to make, for whoever watches its retries.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RetryNotice {
    /// Why the last attempt failed.
    pub kind: ProviderErrorKind,
    /// The HTTP status of the failed attempt; `None` when no response came,
    /// such as with no network connection.
    pub status: Option<u16>,
    /// The attempt about to be made, counted from 1.
    pub attempt: u8,
    /// How many attempts the request gets in all.
    pub max_attempts: u8,
    /// How long Crumb waits before the attempt.
    pub wait: Duration,
    /// The failed attempt's error, as safe to show as any provider error.
    pub message: String,
}

/// Watches a provider's retries, such as to show them in an editor.
pub trait RetryWatch: Send + Sync {
    /// Called before each wait between attempts.
    fn retrying(&self, notice: &RetryNotice);

    /// Whether to end the current wait and try again at once. Asked about
    /// ten times a second while waiting.
    fn retry_now(&self) -> bool {
        false
    }
}

/// Configuration required to construct the Pollinations provider.
#[derive(Clone)]
pub struct PollinationsConfig {
    base_url: String,
    api_key: String,
    /// Total time allowed for non-streaming requests such as model listing.
    pub request_timeout: Duration,
    /// Time allowed to establish a connection.
    pub connect_timeout: Duration,
    /// Longest silence tolerated while waiting for response bytes. It resets
    /// after every chunk, so long streamed answers are never cut off.
    pub stream_idle_timeout: Duration,
    pub retry: RetryPolicy,
    /// How long cacheable prompt prefixes should stay cached. Defaults to
    /// the provider's short lifetime.
    pub cache_retention: CacheRetention,
    /// Sent as `reasoning_effort`; unset keeps the model's default.
    pub reasoning_effort: Option<String>,
    /// Whether HTTP redirects are followed. Providers whose key may only go
    /// to one origin turn this off, so a redirect is reported as an error
    /// and never sent anywhere.
    pub follow_redirects: bool,
    /// Whether a streamed answer must end with `[DONE]` and fails on an
    /// `error` object inside the stream. Off for Pollinations, which may
    /// end with only a finish reason; on for relays that pass upstream
    /// errors through mid-stream.
    pub strict_stream: bool,
    /// Told about each retry of a chat request, and asked whether to stop
    /// waiting early. Unset keeps retries silent.
    pub retry_watch: Option<Arc<dyn RetryWatch>>,
}

impl PollinationsConfig {
    /// Creates configuration for the production Pollinations endpoint.
    ///
    /// # Errors
    ///
    /// Returns an authentication error when the supplied API key is empty.
    pub fn new(api_key: impl Into<String>) -> ProviderResult<Self> {
        let api_key = api_key.into();
        if api_key.trim().is_empty() {
            return Err(ProviderError::new(
                ProviderErrorKind::Authentication,
                "Pollinations API key is empty",
                false,
            ));
        }
        Ok(Self {
            base_url: DEFAULT_BASE_URL.to_owned(),
            api_key,
            request_timeout: Duration::from_mins(1),
            connect_timeout: Duration::from_secs(10),
            stream_idle_timeout: Duration::from_mins(3),
            retry: RetryPolicy::default(),
            cache_retention: CacheRetention::Short,
            reasoning_effort: None,
            follow_redirects: true,
            strict_stream: false,
            retry_watch: None,
        })
    }

    /// Creates configuration for a keyless OpenAI-compatible server, such as
    /// a local model runtime. Requests carry no `Authorization` header.
    #[must_use]
    pub fn without_key() -> Self {
        Self {
            base_url: DEFAULT_BASE_URL.to_owned(),
            api_key: String::new(),
            request_timeout: Duration::from_mins(1),
            connect_timeout: Duration::from_secs(10),
            stream_idle_timeout: Duration::from_mins(3),
            retry: RetryPolicy::default(),
            cache_retention: CacheRetention::Short,
            reasoning_effort: None,
            follow_redirects: true,
            strict_stream: false,
            retry_watch: None,
        }
    }

    /// Overrides the API origin, primarily for deterministic HTTP tests.
    ///
    /// # Errors
    ///
    /// Returns an invalid-request error when the origin is empty.
    pub fn with_base_url(mut self, base_url: impl Into<String>) -> ProviderResult<Self> {
        let base_url = base_url.into();
        if base_url.trim().is_empty() {
            return Err(ProviderError::new(
                ProviderErrorKind::InvalidRequest,
                "Pollinations base URL is empty",
                false,
            ));
        }
        base_url
            .trim_end_matches('/')
            .clone_into(&mut self.base_url);
        Ok(self)
    }

    pub(crate) fn endpoint(&self, path: &str) -> String {
        format!("{}{path}", self.base_url)
    }

    /// Adds bearer authentication when this configuration has a key.
    pub(crate) fn authorize(&self, request: RequestBuilder) -> RequestBuilder {
        if self.api_key.is_empty() {
            request
        } else {
            request.bearer_auth(&self.api_key)
        }
    }
}

impl fmt::Debug for PollinationsConfig {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PollinationsConfig")
            .field("base_url", &self.base_url)
            .field("api_key", &"[REDACTED]")
            .field("request_timeout", &self.request_timeout)
            .field("connect_timeout", &self.connect_timeout)
            .field("stream_idle_timeout", &self.stream_idle_timeout)
            .field("retry", &self.retry)
            .field("cache_retention", &self.cache_retention)
            .field("reasoning_effort", &self.reasoning_effort)
            .field("follow_redirects", &self.follow_redirects)
            .field("strict_stream", &self.strict_stream)
            .field("retry_watch", &self.retry_watch.is_some())
            .finish()
    }
}

/// Pollinations implementation of the provider-neutral model interface.
pub struct PollinationsProvider {
    config: PollinationsConfig,
    client: LazyClient,
}

impl PollinationsProvider {
    /// Creates a lazy provider client without making a network request.
    ///
    /// # Errors
    ///
    /// Returns an invalid-request error if the HTTP client cannot be built.
    pub fn new(config: PollinationsConfig) -> ProviderResult<Self> {
        let (connect, idle) = (config.connect_timeout, config.stream_idle_timeout);
        let follow_redirects = config.follow_redirects;
        let client = LazyClient::new(move || {
            let builder = Client::builder()
                .connect_timeout(connect)
                .read_timeout(idle);
            if follow_redirects {
                builder
            } else {
                builder.redirect(reqwest::redirect::Policy::none())
            }
        });
        Ok(Self { config, client })
    }

    fn client(&self) -> ProviderResult<&Client> {
        self.client.get().map_err(|_| {
            ProviderError::new(
                ProviderErrorKind::InvalidRequest,
                "failed to construct Pollinations HTTP client",
                false,
            )
        })
    }

    async fn list_models_inner(&self) -> ProviderResult<Vec<ModelInfo>> {
        let endpoint = self.config.endpoint("/text/models");
        let client = self.client()?;
        let response = send_with_retry(self.config.retry, None, || {
            client.get(&endpoint).timeout(self.config.request_timeout)
        })
        .await?;
        let payload = response
            .json::<TextModelsResponse>()
            .await
            .map_err(|error| map_reqwest_error(&error))?;
        Ok(payload.into_models())
    }

    async fn chat_stream_inner(
        &self,
        request: &ChatRequest,
    ) -> ProviderResult<Box<dyn ChatStream>> {
        let endpoint = self.config.endpoint("/v1/chat/completions");
        let mut body = ChatCompletionRequest::new(request, self.config.cache_retention);
        body.reasoning_effort = self.config.reasoning_effort.as_deref();
        let client = self.client()?;
        // Retrying is safe: it only happens before any response arrives, and
        // Pollinations documents that resending an identical request is fine.
        let watch = self.config.retry_watch.as_deref();
        let response = send_with_retry(self.config.retry, watch, || {
            self.config.authorize(client.post(&endpoint)).json(&body)
        })
        .await?;
        Ok(Box::new(PollinationsChatStream::new(
            response.bytes_stream(),
            self.config.strict_stream,
        )))
    }

    async fn embeddings_inner(
        &self,
        request: &EmbeddingRequest,
    ) -> ProviderResult<EmbeddingResponse> {
        let endpoint = self.config.endpoint("/v1/embeddings");
        let body = WireEmbeddingRequest::from(request);
        let response = self
            .send_once(
                self.config
                    .authorize(self.client()?.post(endpoint))
                    .timeout(self.config.request_timeout)
                    .json(&body),
            )
            .await?;
        let payload = response
            .json::<WireEmbeddingResponse>()
            .await
            .map_err(|error| map_reqwest_error(&error))?;
        Ok(payload.into())
    }

    async fn send_once(&self, request: RequestBuilder) -> ProviderResult<Response> {
        let response = request
            .send()
            .await
            .map_err(|error| map_reqwest_error(&error))?;
        checked_response(response).await
    }
}

async fn send_with_retry(
    retry: RetryPolicy,
    watch: Option<&dyn RetryWatch>,
    build_request: impl Fn() -> RequestBuilder,
) -> ProviderResult<Response> {
    let attempts = retry.max_attempts.max(1);
    for attempt in 0..attempts {
        let (result, retry_after, status) = match build_request().send().await {
            Ok(response) => {
                let wait = retry_after(response.headers().get(RETRY_AFTER));
                let status = response.status().as_u16();
                (checked_response(response).await, wait, Some(status))
            }
            Err(error) => (Err(map_reqwest_error(&error)), None, None),
        };
        match result {
            Ok(response) => return Ok(response),
            Err(error) if error.retryable && attempt + 1 < attempts => {
                let backoff = backoff(retry.base_delay, attempt);
                // A server that asks for a longer wait than Crumb is
                // willing to block for gets its error reported instead.
                let wait = match retry_after {
                    Some(wait) if wait > MAX_RETRY_AFTER => return Err(error),
                    Some(wait) => wait.max(backoff),
                    None => backoff,
                };
                let Some(watch) = watch else {
                    tokio::time::sleep(wait).await;
                    continue;
                };
                watch.retrying(&RetryNotice {
                    kind: error.kind,
                    status,
                    attempt: attempt + 2,
                    max_attempts: attempts,
                    wait,
                    message: error.message,
                });
                wait_or_retry_now(wait, watch).await;
            }
            Err(error) => return Err(error),
        }
    }
    unreachable!("retry loop executes at least once")
}

/// The longest wait between two attempts, however many have failed.
const MAX_BACKOFF: Duration = Duration::from_secs(30);

/// The wait before the attempt after `attempt` (counted from 0): `base`
/// doubled for each earlier failure, at most [`MAX_BACKOFF`].
fn backoff(base: Duration, attempt: u8) -> Duration {
    base.saturating_mul(1_u32 << u32::from(attempt.min(16)))
        .min(MAX_BACKOFF)
}

/// Sleeps for `wait`, in short slices so `watch` can end it early.
async fn wait_or_retry_now(wait: Duration, watch: &dyn RetryWatch) {
    const SLICE: Duration = Duration::from_millis(100);
    let mut left = wait;
    while !left.is_zero() {
        let step = left.min(SLICE);
        tokio::time::sleep(step).await;
        left = left.saturating_sub(step);
        if watch.retry_now() {
            return;
        }
    }
}

impl fmt::Debug for PollinationsProvider {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PollinationsProvider")
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

impl LlmProvider for PollinationsProvider {
    fn name(&self) -> &'static str {
        "pollinations"
    }

    fn list_models(&self) -> ProviderFuture<'_, Vec<ModelInfo>> {
        Box::pin(self.list_models_inner())
    }

    fn chat_stream(&self, request: ChatRequest) -> ProviderFuture<'_, Box<dyn ChatStream>> {
        Box::pin(async move { self.chat_stream_inner(&request).await })
    }

    fn embeddings(&self, request: EmbeddingRequest) -> ProviderFuture<'_, EmbeddingResponse> {
        Box::pin(async move { self.embeddings_inner(&request).await })
    }
}

type ResponseByteStream = Pin<Box<dyn Stream<Item = Result<Bytes, reqwest::Error>> + Send>>;

struct PollinationsChatStream {
    source: ResponseByteStream,
    decoder: SseDecoder,
    queued: VecDeque<ChatEvent>,
    source_finished: bool,
}

impl PollinationsChatStream {
    fn new(
        source: impl Stream<Item = Result<Bytes, reqwest::Error>> + Send + 'static,
        strict: bool,
    ) -> Self {
        Self {
            source: Box::pin(source),
            decoder: if strict {
                SseDecoder::strict()
            } else {
                SseDecoder::default()
            },
            queued: VecDeque::new(),
            source_finished: false,
        }
    }
}

impl ChatStream for PollinationsChatStream {
    fn next(&mut self) -> ProviderFuture<'_, Option<ChatEvent>> {
        Box::pin(async move {
            loop {
                if let Some(event) = self.queued.pop_front() {
                    return Ok(Some(event));
                }
                if self.source_finished {
                    return Ok(None);
                }
                match self.source.next().await {
                    Some(Ok(bytes)) => self.queued.extend(self.decoder.push(&bytes)?),
                    Some(Err(error)) => return Err(map_reqwest_error(&error)),
                    None => {
                        self.source_finished = true;
                        self.queued
                            .extend(std::mem::take(&mut self.decoder).finish()?);
                    }
                }
            }
        })
    }
}

/// The longest `Retry-After` a retry waits for.
const MAX_RETRY_AFTER: Duration = Duration::from_secs(60);

/// A `Retry-After` header given in seconds. The HTTP-date form is ignored,
/// and the ordinary backoff applies.
fn retry_after(value: Option<&HeaderValue>) -> Option<Duration> {
    value?
        .to_str()
        .ok()?
        .trim()
        .parse::<u64>()
        .ok()
        .map(Duration::from_secs)
}

async fn checked_response(response: Response) -> ProviderResult<Response> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let mut error = map_status(status);
    // An OpenAI-style error code tells apart failures that share a status,
    // such as running out of credits and needing a higher plan.
    let body = response.bytes().await.unwrap_or_default();
    if let Some(code) = error_code(&body) {
        error.message = format!("{} ({code})", error.message);
    }
    Err(error)
}

/// The `error.code` of `{"error": {"code": …}}` (or `{"error": "…"}`), when
/// it is a short identifier. Messages are left out: they are the server's
/// free text.
fn error_code(body: &[u8]) -> Option<String> {
    if body.len() > 64 * 1024 {
        return None;
    }
    let value = serde_json::from_slice::<serde_json::Value>(body).ok()?;
    let error = value.get("error")?;
    let code = error
        .get("code")
        .or_else(|| error.get("type"))
        .unwrap_or(error)
        .as_str()?;
    (!code.is_empty()
        && code.len() <= 64
        && code.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '_' | '-' | '.')
        }))
    .then(|| code.to_owned())
}

fn map_status(status: StatusCode) -> ProviderError {
    let (kind, retryable) = match status.as_u16() {
        401 | 403 => (ProviderErrorKind::Authentication, false),
        400 | 404 | 409 | 422 => (ProviderErrorKind::InvalidRequest, false),
        408 => (ProviderErrorKind::Timeout, true),
        429 => (ProviderErrorKind::RateLimited, true),
        500..=599 => (ProviderErrorKind::Unavailable, true),
        _ => (ProviderErrorKind::Other, false),
    };
    ProviderError::new(
        kind,
        format!("Pollinations request failed with HTTP {status}"),
        retryable,
    )
}

fn map_reqwest_error(error: &reqwest::Error) -> ProviderError {
    if error.is_timeout() {
        ProviderError::new(
            ProviderErrorKind::Timeout,
            "Pollinations request timed out",
            true,
        )
    } else if error.is_connect() || error.is_request() {
        ProviderError::new(
            ProviderErrorKind::Unavailable,
            "Pollinations is unavailable",
            true,
        )
    } else if error.is_decode() {
        ProviderError::new(
            ProviderErrorKind::Protocol,
            "Pollinations returned an invalid response",
            false,
        )
    } else {
        ProviderError::new(
            ProviderErrorKind::Other,
            "Pollinations request failed",
            false,
        )
    }
}

#[cfg(test)]
mod tests {
    use crumb_llm::ProviderErrorKind;
    use reqwest::StatusCode;

    use std::time::Duration;

    use super::{MAX_BACKOFF, PollinationsConfig, backoff, error_code, map_status, retry_after};

    #[test]
    fn backoff_doubles_and_stops_at_thirty_seconds() {
        let base = Duration::from_secs(1);
        assert_eq!(backoff(base, 0), base);
        assert_eq!(backoff(base, 1), Duration::from_secs(2));
        assert_eq!(backoff(base, 3), Duration::from_secs(8));
        assert_eq!(backoff(base, 5), MAX_BACKOFF);
        assert_eq!(backoff(base, 200), MAX_BACKOFF);
        assert_eq!(
            backoff(Duration::from_millis(200), 1),
            Duration::from_millis(400)
        );
    }

    #[test]
    fn configuration_debug_output_redacts_api_key() {
        let config = PollinationsConfig::new("sk_top_secret").expect("config should be valid");
        let debug = format!("{config:?}");

        assert!(debug.contains("[REDACTED]"));
        assert!(!debug.contains("sk_top_secret"));
    }

    #[test]
    fn error_codes_are_read_from_openai_style_bodies() {
        assert_eq!(
            error_code(br#"{"error":{"code":"upgrade_required","message":"Pick a higher plan"}}"#)
                .as_deref(),
            Some("upgrade_required")
        );
        assert_eq!(
            error_code(br#"{"error":"authorization_pending"}"#).as_deref(),
            Some("authorization_pending")
        );
        assert_eq!(error_code(br#"{"error":{"code":"has space"}}"#), None);
        assert_eq!(error_code(b"<html>bad gateway</html>"), None);
        assert_eq!(error_code(br#"{"message":"no error field"}"#), None);
    }

    #[test]
    fn retry_after_is_read_in_seconds_only() {
        use reqwest::header::HeaderValue;
        use std::time::Duration;

        let header = |value: &'static str| HeaderValue::from_static(value);
        assert_eq!(
            retry_after(Some(&header("7"))),
            Some(Duration::from_secs(7))
        );
        assert_eq!(retry_after(Some(&header(" 0 "))), Some(Duration::ZERO));
        assert_eq!(
            retry_after(Some(&header("Wed, 21 Oct 2026 07:28:00 GMT"))),
            None
        );
        assert_eq!(retry_after(None), None);
    }

    #[test]
    fn endpoint_join_has_one_separator() {
        let config = PollinationsConfig::new("sk_test")
            .expect("config should be valid")
            .with_base_url("http://127.0.0.1:8080/")
            .expect("test URL should be valid");

        assert_eq!(
            config.endpoint("/v1/chat/completions"),
            "http://127.0.0.1:8080/v1/chat/completions"
        );
    }

    #[test]
    fn status_mapping_is_neutral_and_retry_aware() {
        let authentication = map_status(StatusCode::UNAUTHORIZED);
        let rate_limit = map_status(StatusCode::TOO_MANY_REQUESTS);
        let server = map_status(StatusCode::BAD_GATEWAY);

        assert_eq!(authentication.kind, ProviderErrorKind::Authentication);
        assert!(!authentication.retryable);
        assert_eq!(rate_limit.kind, ProviderErrorKind::RateLimited);
        assert!(rate_limit.retryable);
        assert_eq!(server.kind, ProviderErrorKind::Unavailable);
        assert!(server.retryable);
    }
}

#[cfg(test)]
mod http_tests;
