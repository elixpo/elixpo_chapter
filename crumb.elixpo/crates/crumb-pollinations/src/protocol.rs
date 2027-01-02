//! Chat providers for the `OpenAI` Responses and Anthropic Messages APIs.
//!
//! Both stream server-sent events, so they share one transport. Each also
//! wants the reasoning it produced returned along with the tool results. That
//! data is opaque to Crumb, so it stays in memory here, keyed by the call it
//! led to, and is never written to a session.

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::sync::{Arc, Mutex, PoisonError};

use bytes::Bytes;
use crumb_llm::{
    ChatEvent, ChatRequest, ChatStream, EmbeddingRequest, EmbeddingResponse, LlmProvider,
    ModelInfo, ProviderError, ProviderErrorKind, ProviderFuture, ProviderResult,
};
use futures_util::{Stream, StreamExt};
use reqwest::{Client, RequestBuilder};
use serde_json::Value;

use crate::lazy_client::LazyClient;
use crate::wire::{find_event_boundary, protocol_error};
use crate::{PollinationsConfig, map_reqwest_error, messages, responses, send_with_retry};

/// The most bytes held while waiting for the end of one stream event.
const MAX_EVENT_BYTES: usize = 8 * 1024 * 1024;
/// The most tool rounds whose reasoning is kept.
const MAX_REPLAYED_ROUNDS: usize = 256;

/// The wire format a [`ProtocolProvider`] speaks.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ApiProtocol {
    /// `POST /v1/responses`.
    Responses,
    /// `POST /v1/messages`.
    Messages,
}

/// Reasoning to send back, keyed by the first tool call of its round.
pub(crate) type Replay = Arc<Mutex<HashMap<String, Vec<Value>>>>;

pub(crate) fn remember(replay: &Replay, call_id: &str, items: Vec<Value>) {
    let mut rounds = replay.lock().unwrap_or_else(PoisonError::into_inner);
    if rounds.len() >= MAX_REPLAYED_ROUNDS {
        rounds.clear();
    }
    rounds.insert(call_id.to_owned(), items);
}

pub(crate) fn recall(replay: &Replay, call_id: &str) -> Option<Vec<Value>> {
    let rounds = replay.lock().unwrap_or_else(PoisonError::into_inner);
    rounds.get(call_id).cloned()
}

/// A model provider reached over the Responses or Messages API.
///
/// Redirects are never followed, so the key only reaches the configured
/// origin.
pub struct ProtocolProvider {
    api: ApiProtocol,
    config: PollinationsConfig,
    client: LazyClient,
    replay: Replay,
}

impl ProtocolProvider {
    /// Creates a lazy provider client without making a network request.
    ///
    /// # Errors
    ///
    /// Returns an invalid-request error when a key would travel over plain
    /// HTTP to another machine.
    pub fn new(api: ApiProtocol, config: PollinationsConfig) -> ProviderResult<Self> {
        let url = reqwest::Url::parse(&config.base_url).map_err(|_| invalid("invalid base URL"))?;
        let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if url.scheme() != "https" && !loopback && !config.api_key.is_empty() {
            return Err(invalid(
                "the base URL must use HTTPS unless it is on localhost",
            ));
        }
        let (connect, idle) = (config.connect_timeout, config.stream_idle_timeout);
        let client = LazyClient::new(move || {
            Client::builder()
                .connect_timeout(connect)
                .read_timeout(idle)
                .redirect(reqwest::redirect::Policy::none())
        });
        Ok(Self {
            api,
            config,
            client,
            replay: Replay::default(),
        })
    }

    fn client(&self) -> ProviderResult<&Client> {
        self.client
            .get()
            .map_err(|_| invalid("failed to construct the HTTP client"))
    }

    fn authorize(&self, request: RequestBuilder) -> RequestBuilder {
        if self.api == ApiProtocol::Responses {
            return self.config.authorize(request);
        }
        let request = request.header("anthropic-version", "2023-06-01");
        if self.config.api_key.is_empty() {
            return request;
        }
        let request = request.header("x-api-key", &self.config.api_key);
        // Gateways that serve this API mostly expect a bearer token.
        if self
            .config
            .base_url
            .starts_with("https://api.anthropic.com")
        {
            request
        } else {
            self.config.authorize(request)
        }
    }

    async fn chat_stream_inner(
        &self,
        request: &ChatRequest,
    ) -> ProviderResult<Box<dyn ChatStream>> {
        let effort = self.config.reasoning_effort.as_deref();
        let (path, body, decoder) = match self.api {
            ApiProtocol::Responses => (
                "/v1/responses",
                responses::body(request, effort, &self.replay),
                Decoder::Responses(responses::Decoder::new(self.replay.clone())),
            ),
            ApiProtocol::Messages => (
                "/v1/messages",
                messages::body(request, effort, self.config.cache_retention, &self.replay),
                Decoder::Messages(messages::Decoder::new(self.replay.clone())),
            ),
        };
        let endpoint = self.config.endpoint(path);
        let client = self.client()?;
        let watch = self.config.retry_watch.as_deref();
        let response = send_with_retry(self.config.retry, watch, || {
            self.authorize(client.post(&endpoint)).json(&body)
        })
        .await
        .map_err(neutral)?;
        Ok(Box::new(ProtocolStream {
            source: Box::pin(response.bytes_stream()),
            events: EventReader::new(decoder),
            queued: VecDeque::new(),
            source_finished: false,
        }))
    }

    async fn list_models_inner(&self) -> ProviderResult<Vec<ModelInfo>> {
        let endpoint = self.config.endpoint("/v1/models");
        let client = self.client()?;
        let response = send_with_retry(self.config.retry, None, || {
            self.authorize(client.get(&endpoint))
                .timeout(self.config.request_timeout)
        })
        .await
        .map_err(neutral)?;
        let payload = response
            .json::<Value>()
            .await
            .map_err(|error| neutral(map_reqwest_error(&error)))?;
        Ok(payload["data"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|model| model["id"].as_str())
            .map(|id| ModelInfo {
                id: id.to_owned(),
                display_name: id.to_owned(),
                capabilities: Vec::new(),
                context_window: None,
            })
            .collect())
    }
}

impl fmt::Debug for ProtocolProvider {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ProtocolProvider")
            .field("api", &self.api)
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

impl LlmProvider for ProtocolProvider {
    fn name(&self) -> &'static str {
        match self.api {
            ApiProtocol::Responses => "openai-responses",
            ApiProtocol::Messages => "anthropic-messages",
        }
    }

    fn list_models(&self) -> ProviderFuture<'_, Vec<ModelInfo>> {
        Box::pin(self.list_models_inner())
    }

    fn chat_stream(&self, request: ChatRequest) -> ProviderFuture<'_, Box<dyn ChatStream>> {
        Box::pin(async move { self.chat_stream_inner(&request).await })
    }

    fn embeddings(&self, _request: EmbeddingRequest) -> ProviderFuture<'_, EmbeddingResponse> {
        Box::pin(async { Err(invalid("this provider protocol has no embeddings")) })
    }
}

fn invalid(message: &str) -> ProviderError {
    ProviderError::new(ProviderErrorKind::InvalidRequest, message, false)
}

/// The shared transport names Pollinations; these providers may be another.
fn neutral(mut error: ProviderError) -> ProviderError {
    error.message = error.message.replacen("Pollinations", "Model provider", 1);
    error
}

/// An error reported inside a stream. Only its short code is kept, because
/// the message is the server's free text.
pub(crate) fn stream_failure(error: &Value) -> ProviderError {
    let code = error["code"]
        .as_str()
        .or_else(|| error["type"].as_str())
        .filter(|code| {
            code.len() <= 64
                && code
                    .chars()
                    .all(|character| character.is_ascii_alphanumeric() || character == '_')
        })
        .unwrap_or("unknown");
    let (kind, retryable) = match code {
        "rate_limit_error" | "rate_limit_exceeded" => (ProviderErrorKind::RateLimited, true),
        "overloaded_error" | "api_error" | "server_error" => (ProviderErrorKind::Unavailable, true),
        "authentication_error" | "permission_error" => (ProviderErrorKind::Authentication, false),
        "invalid_request_error" | "context_length_exceeded" => {
            (ProviderErrorKind::InvalidRequest, false)
        }
        _ => (ProviderErrorKind::Other, false),
    };
    ProviderError::new(
        kind,
        format!("Model provider failed during the answer ({code})"),
        retryable,
    )
}

pub(crate) enum Decoder {
    Responses(responses::Decoder),
    Messages(messages::Decoder),
}

/// Splits a byte stream into events and decodes their JSON.
pub(crate) struct EventReader {
    pending: Vec<u8>,
    decoder: Decoder,
}

impl EventReader {
    pub(crate) fn new(decoder: Decoder) -> Self {
        Self {
            pending: Vec::new(),
            decoder,
        }
    }

    pub(crate) fn push(&mut self, bytes: &[u8]) -> ProviderResult<Vec<ChatEvent>> {
        self.pending.extend_from_slice(bytes);
        let mut events = Vec::new();
        while let Some((end, delimiter)) = find_event_boundary(&self.pending) {
            let event = self.pending.drain(..end).collect::<Vec<_>>();
            self.pending.drain(..delimiter);
            self.decode(&event, &mut events)?;
        }
        if self.pending.len() > MAX_EVENT_BYTES {
            return Err(protocol_error("stream event is too large"));
        }
        Ok(events)
    }

    pub(crate) fn finish(&mut self) -> ProviderResult<Vec<ChatEvent>> {
        let mut events = Vec::new();
        let rest = std::mem::take(&mut self.pending);
        if !rest.iter().all(u8::is_ascii_whitespace) {
            self.decode(&rest, &mut events)?;
        }
        let done = match &self.decoder {
            Decoder::Responses(decoder) => decoder.done,
            Decoder::Messages(decoder) => decoder.done,
        };
        if done {
            Ok(events)
        } else {
            Err(protocol_error("the answer stopped before it was complete"))
        }
    }

    fn decode(&mut self, event: &[u8], output: &mut Vec<ChatEvent>) -> ProviderResult<()> {
        let text = std::str::from_utf8(event)
            .map_err(|_| protocol_error("stream event is not valid UTF-8"))?;
        let data = text
            .lines()
            .filter_map(|line| line.strip_prefix("data:"))
            .map(str::trim_start)
            .collect::<Vec<_>>()
            .join("\n");
        if data.is_empty() || data == "[DONE]" {
            return Ok(());
        }
        let value: Value = serde_json::from_str(&data)
            .map_err(|_| protocol_error("stream contains malformed JSON"))?;
        match &mut self.decoder {
            Decoder::Responses(decoder) => decoder.event(&value, output),
            Decoder::Messages(decoder) => decoder.event(value, output),
        }
    }
}

type ByteStream = std::pin::Pin<Box<dyn Stream<Item = Result<Bytes, reqwest::Error>> + Send>>;

struct ProtocolStream {
    source: ByteStream,
    events: EventReader,
    queued: VecDeque<ChatEvent>,
    source_finished: bool,
}

impl ChatStream for ProtocolStream {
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
                    Some(Ok(bytes)) => self.queued.extend(self.events.push(&bytes)?),
                    Some(Err(error)) => return Err(neutral(map_reqwest_error(&error))),
                    None => {
                        self.source_finished = true;
                        self.queued.extend(self.events.finish()?);
                    }
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{ApiProtocol, ProtocolProvider};
    use crate::PollinationsConfig;

    #[test]
    fn keys_are_not_sent_over_plain_http_to_other_machines() {
        let config = |url: &str| {
            PollinationsConfig::new("sk_top_secret")
                .and_then(|config| config.with_base_url(url))
                .expect("config")
        };
        for api in [ApiProtocol::Responses, ApiProtocol::Messages] {
            assert!(ProtocolProvider::new(api, config("http://example.com")).is_err());
            assert!(ProtocolProvider::new(api, config("http://127.0.0.1:9")).is_ok());
            let provider =
                ProtocolProvider::new(api, config("https://example.com")).expect("https");
            assert!(!format!("{provider:?}").contains("sk_top_secret"));
        }
    }
}
