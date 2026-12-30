use base64::Engine as _;
use crumb_agent::CacheRetention;
use crumb_llm::{
    ChatEvent, ChatRequest, ChatRole, EmbeddingRequest, EmbeddingResponse, FinishReason,
    ModelCapability, ModelInfo, ProviderError, ProviderErrorKind, ProviderResult, TokenUsage,
    ToolCall, ToolChoice, ToolDefinition,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Serialize)]
pub(crate) struct ChatCompletionRequest<'a> {
    model: &'a str,
    messages: Vec<ChatCompletionMessage<'a>>,
    stream: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    tools: Vec<ChatTool<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_choice: Option<&'static str>,
    stream_options: StreamOptions,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reasoning_effort: Option<&'a str>,
}

impl<'a> From<&'a ChatRequest> for ChatCompletionRequest<'a> {
    fn from(request: &'a ChatRequest) -> Self {
        Self::new(request, CacheRetention::Short)
    }
}

impl<'a> ChatCompletionRequest<'a> {
    /// Builds the request body, marking cacheable messages according to the
    /// provider's prompt-cache retention.
    pub(crate) fn new(request: &'a ChatRequest, retention: CacheRetention) -> Self {
        let cache_control = cache_control(retention, &request.model);
        let prompt_cache_supported = cache_control.is_some()
            && supports_prompt_cache(&request.model, request.tools.is_empty());
        let cacheable_user_messages = if prompt_cache_supported {
            request
                .messages
                .iter()
                .enumerate()
                .rev()
                .filter_map(|(index, message)| (message.role == ChatRole::User).then_some(index))
                .take(2)
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        Self {
            model: &request.model,
            messages: request
                .messages
                .iter()
                .enumerate()
                .map(|(index, message)| {
                    let cacheable = prompt_cache_supported
                        && ((index < 2 && message.role == ChatRole::System)
                            || cacheable_user_messages.contains(&index));
                    ChatCompletionMessage::new(message, cache_control.filter(|_| cacheable))
                })
                .collect(),
            stream: true,
            max_tokens: request.max_output_tokens,
            tools: request.tools.iter().map(ChatTool::from).collect(),
            tool_choice: (!request.tools.is_empty()).then(|| tool_choice_name(request.tool_choice)),
            stream_options: StreamOptions {
                include_usage: true,
            },
            reasoning_effort: None,
        }
    }
}

#[derive(Debug, Serialize)]
struct ChatCompletionMessage<'a> {
    role: &'static str,
    content: ChatCompletionContent<'a>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_call_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    tool_calls: Vec<AssistantToolCall<'a>>,
}

impl<'a> ChatCompletionMessage<'a> {
    fn new(message: &'a crumb_llm::ChatMessage, cache_control: Option<CacheControl>) -> Self {
        Self {
            role: role_name(message.role),
            content: if !message.images.is_empty() {
                let mut parts = vec![ChatContentBlock::Text {
                    text: &message.content,
                }];
                parts.extend(message.images.iter().map(ChatContentBlock::media));
                ChatCompletionContent::Parts(parts)
            } else if let Some(cache_control) = cache_control {
                ChatCompletionContent::Cached([CachedTextBlock {
                    kind: "text",
                    text: &message.content,
                    cache_control,
                }])
            } else {
                ChatCompletionContent::Text(&message.content)
            },
            tool_call_id: message.tool_call_id.as_deref(),
            tool_calls: message
                .tool_calls
                .iter()
                .map(AssistantToolCall::from)
                .collect(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum ChatCompletionContent<'a> {
    Text(&'a str),
    Cached([CachedTextBlock<'a>; 1]),
    Parts(Vec<ChatContentBlock<'a>>),
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ChatContentBlock<'a> {
    Text { text: &'a str },
    ImageUrl { image_url: ImageUrl },
    InputAudio { input_audio: InputAudio },
}

impl ChatContentBlock<'_> {
    fn media(media: &crumb_llm::ImageInput) -> Self {
        let data = base64::engine::general_purpose::STANDARD.encode(&media.data);
        let format = match media.media_type.as_str() {
            "audio/wav" => "wav",
            "audio/mpeg" => "mp3",
            media_type => {
                return Self::ImageUrl {
                    image_url: ImageUrl {
                        url: format!("data:{media_type};base64,{data}"),
                    },
                };
            }
        };
        Self::InputAudio {
            input_audio: InputAudio { data, format },
        }
    }
}

#[derive(Debug, Serialize)]
struct InputAudio {
    data: String,
    format: &'static str,
}

#[derive(Debug, Serialize)]
struct ImageUrl {
    url: String,
}

#[derive(Debug, Serialize)]
struct CachedTextBlock<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    text: &'a str,
    cache_control: CacheControl,
}

#[derive(Clone, Copy, Debug, Serialize)]
struct CacheControl {
    #[serde(rename = "type")]
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    ttl: Option<&'static str>,
}

/// Maps the configured retention to a cache marker. `none` sends no marker,
/// `short` asks for the provider's default lifetime, and `long` asks for the
/// one-hour lifetime on Claude models, which are the only ones that accept a
/// `ttl`; other models fall back to the default lifetime.
fn cache_control(retention: CacheRetention, model: &str) -> Option<CacheControl> {
    let ttl = match retention {
        CacheRetention::None => return None,
        CacheRetention::Short => None,
        CacheRetention::Long => supports_long_cache(model).then_some("1h"),
    };
    Some(CacheControl {
        kind: "ephemeral",
        ttl,
    })
}

/// What a model's cacheable prompt prefix gets under a retention setting.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PromptCacheLifetime {
    /// The model does not accept cache markers in agent turns.
    Unsupported,
    /// Retention is `none`, so no markers are sent.
    Off,
    /// The provider's default lifetime.
    Default,
    /// The one-hour lifetime.
    OneHour,
}

/// Reports what an agent turn's prompt cache gets on `model`. Agent turns
/// always carry tools, which rules out caching on some models.
#[must_use]
pub fn prompt_cache_lifetime(model: &str, retention: CacheRetention) -> PromptCacheLifetime {
    if !supports_prompt_cache(model, false) {
        return PromptCacheLifetime::Unsupported;
    }
    match cache_control(retention, model) {
        None => PromptCacheLifetime::Off,
        Some(CacheControl { ttl: Some(_), .. }) => PromptCacheLifetime::OneHour,
        Some(_) => PromptCacheLifetime::Default,
    }
}

/// Reports whether `long` retention gets the one-hour lifetime on `model`,
/// rather than falling back to the default lifetime.
fn supports_long_cache(model: &str) -> bool {
    model_name(model).starts_with("claude")
}

fn model_name(model: &str) -> String {
    model
        .rsplit('/')
        .next()
        .unwrap_or(model)
        .to_ascii_lowercase()
}

fn supports_prompt_cache(model: &str, tools_empty: bool) -> bool {
    let model = model_name(model);
    matches!(model.as_str(), "nova" | "nova-fast")
        || model.starts_with("claude")
        || (tools_empty && model.starts_with("gemini"))
}

#[derive(Debug, Serialize)]
struct ChatTool<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    function: ChatFunction<'a>,
}

impl<'a> From<&'a ToolDefinition> for ChatTool<'a> {
    fn from(tool: &'a ToolDefinition) -> Self {
        Self {
            kind: "function",
            function: ChatFunction {
                name: &tool.name,
                description: &tool.description,
                parameters: &tool.input_schema,
            },
        }
    }
}

#[derive(Debug, Serialize)]
struct ChatFunction<'a> {
    name: &'a str,
    description: &'a str,
    parameters: &'a serde_json::Value,
}

#[derive(Debug, Serialize)]
struct AssistantToolCall<'a> {
    id: &'a str,
    #[serde(rename = "type")]
    kind: &'static str,
    function: AssistantFunction<'a>,
}

impl<'a> From<&'a ToolCall> for AssistantToolCall<'a> {
    fn from(call: &'a ToolCall) -> Self {
        Self {
            id: &call.id,
            kind: "function",
            function: AssistantFunction {
                name: &call.name,
                arguments: call.arguments.to_string(),
            },
        }
    }
}

#[derive(Debug, Serialize)]
struct AssistantFunction<'a> {
    name: &'a str,
    arguments: String,
}

#[derive(Debug, Serialize)]
struct StreamOptions {
    include_usage: bool,
}

const fn role_name(role: ChatRole) -> &'static str {
    match role {
        ChatRole::System => "system",
        ChatRole::User => "user",
        ChatRole::Assistant => "assistant",
        ChatRole::Tool => "tool",
    }
}

const fn tool_choice_name(choice: ToolChoice) -> &'static str {
    match choice {
        ToolChoice::Auto => "auto",
        ToolChoice::None => "none",
        ToolChoice::Required => "required",
    }
}

#[derive(Debug, Deserialize)]
struct ChatCompletionChunk {
    #[serde(default)]
    choices: Vec<ChatChoice>,
    usage: Option<WireUsage>,
    /// An upstream error relayed mid-stream; only a strict decoder acts on it.
    #[serde(default)]
    error: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
struct ChatChoice {
    #[serde(default)]
    delta: ChatDelta,
    finish_reason: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct ChatDelta {
    content: Option<String>,
    /// Reasoning text; OpenAI-compatible servers use either field name.
    #[serde(alias = "reasoning")]
    reasoning_content: Option<String>,
    #[serde(default)]
    tool_calls: Vec<ToolCallDelta>,
}

#[derive(Debug, Deserialize)]
struct ToolCallDelta {
    /// Missing when a relay sends each call whole; the call's place in the
    /// list stands in for it then.
    index: Option<usize>,
    id: Option<String>,
    function: Option<FunctionDelta>,
}

#[derive(Debug, Deserialize)]
struct FunctionDelta {
    name: Option<String>,
    arguments: Option<String>,
}

#[derive(Debug, Default)]
struct PendingToolCall {
    id: Option<String>,
    name: String,
    arguments: String,
}

#[derive(Debug, Deserialize)]
struct WireUsage {
    prompt_tokens: u64,
    completion_tokens: u64,
    #[serde(default)]
    prompt_tokens_details: Option<WirePromptTokenDetails>,
}

#[derive(Debug, Default, Deserialize)]
struct WirePromptTokenDetails {
    #[serde(default)]
    cached_tokens: u64,
}

#[derive(Debug, Serialize)]
pub(crate) struct WireEmbeddingRequest<'a> {
    model: &'a str,
    input: &'a [String],
    #[serde(skip_serializing_if = "Option::is_none")]
    dimensions: Option<u32>,
}

impl<'a> From<&'a EmbeddingRequest> for WireEmbeddingRequest<'a> {
    fn from(request: &'a EmbeddingRequest) -> Self {
        Self {
            model: &request.model,
            input: &request.input,
            dimensions: request.dimensions,
        }
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct WireEmbeddingResponse {
    data: Vec<WireEmbedding>,
    usage: WireEmbeddingUsage,
}

#[derive(Debug, Deserialize)]
struct WireEmbedding {
    embedding: Vec<f32>,
    index: usize,
}

#[derive(Debug, Deserialize)]
struct WireEmbeddingUsage {
    prompt_tokens: u64,
}

impl From<WireEmbeddingResponse> for EmbeddingResponse {
    fn from(mut response: WireEmbeddingResponse) -> Self {
        response.data.sort_by_key(|item| item.index);
        Self {
            vectors: response
                .data
                .into_iter()
                .map(|item| item.embedding)
                .collect(),
            usage: TokenUsage {
                input_tokens: response.usage.prompt_tokens,
                cached_input_tokens: 0,
                output_tokens: 0,
            },
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub(crate) enum TextModelsResponse {
    Models(Vec<WireModel>),
    Wrapped { data: Vec<WireModel> },
}

impl TextModelsResponse {
    pub(crate) fn into_models(self) -> Vec<ModelInfo> {
        let models = match self {
            Self::Models(models) | Self::Wrapped { data: models } => models,
        };
        models.into_iter().map(WireModel::into_model).collect()
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct WireModel {
    #[serde(alias = "name")]
    id: String,
    #[serde(default, alias = "displayName")]
    display_name: Option<String>,
    #[serde(default, alias = "contextLength")]
    context_window: Option<u64>,
    #[serde(default)]
    capabilities: serde_json::Value,
    #[serde(default, alias = "inputModalities")]
    input_modalities: Vec<String>,
}

impl WireModel {
    fn into_model(self) -> ModelInfo {
        let mut capabilities = vec![ModelCapability::Chat, ModelCapability::Streaming];
        if capability_enabled(&self.capabilities, "tool_calling") {
            capabilities.push(ModelCapability::Tools);
        }
        if self
            .input_modalities
            .iter()
            .any(|modality| modality == "image")
        {
            capabilities.push(ModelCapability::Vision);
        }
        ModelInfo {
            display_name: self.display_name.unwrap_or_else(|| self.id.clone()),
            id: self.id,
            capabilities,
            context_window: self.context_window,
        }
    }
}

fn capability_enabled(capabilities: &serde_json::Value, name: &str) -> bool {
    match capabilities {
        serde_json::Value::Array(values) => values.iter().any(|value| value == name),
        serde_json::Value::Object(values) => {
            values.get(name).and_then(serde_json::Value::as_bool) == Some(true)
        }
        _ => false,
    }
}

/// Incremental decoder for OpenAI-compatible server-sent events.
#[derive(Debug, Default)]
pub(crate) struct SseDecoder {
    pending: Vec<u8>,
    done: bool,
    /// Require `[DONE]` and fail on an `error` object in the stream.
    strict: bool,
    finish_reason: Option<FinishReason>,
    tool_calls: BTreeMap<usize, PendingToolCall>,
}

impl SseDecoder {
    /// A decoder for relays: the answer must end with `[DONE]`, and an
    /// `error` object inside the stream fails it.
    pub(crate) fn strict() -> Self {
        Self {
            strict: true,
            ..Self::default()
        }
    }

    pub(crate) fn push(&mut self, bytes: &[u8]) -> ProviderResult<Vec<ChatEvent>> {
        if self.done && !bytes.is_empty() {
            return Err(protocol_error("received data after the stream finished"));
        }
        self.pending.extend_from_slice(bytes);
        let mut events = Vec::new();

        while let Some((end, delimiter_length)) = find_event_boundary(&self.pending) {
            let event = self.pending.drain(..end).collect::<Vec<_>>();
            self.pending.drain(..delimiter_length);
            self.decode_event(&event, &mut events)?;
        }
        Ok(events)
    }

    pub(crate) fn finish(mut self) -> ProviderResult<Vec<ChatEvent>> {
        let mut events = Vec::new();
        if !self.pending.iter().all(u8::is_ascii_whitespace) {
            let pending = std::mem::take(&mut self.pending);
            self.decode_event(&pending, &mut events)?;
        }
        if self.done {
            return Ok(events);
        }
        if self.strict {
            return Err(protocol_error("the answer stopped before it was complete"));
        }
        let Some(reason) = self.finish_reason.take() else {
            return Err(protocol_error(
                "stream ended before a completion marker or finish reason",
            ));
        };
        self.emit_tool_calls(&mut events)?;
        events.push(ChatEvent::Finished(reason));
        Ok(events)
    }

    fn decode_event(&mut self, event: &[u8], output: &mut Vec<ChatEvent>) -> ProviderResult<()> {
        let text = std::str::from_utf8(event)
            .map_err(|_| protocol_error("stream event is not valid UTF-8"))?;
        let data = text
            .lines()
            .filter_map(|line| line.strip_prefix("data:"))
            .map(str::trim_start)
            .collect::<Vec<_>>()
            .join("\n");
        if data.is_empty() {
            return Ok(());
        }
        if data == "[DONE]" {
            self.emit_tool_calls(output)?;
            output.push(ChatEvent::Finished(
                self.finish_reason
                    .take()
                    .unwrap_or_else(|| FinishReason::Other("done".to_owned())),
            ));
            self.done = true;
            return Ok(());
        }

        let chunk: ChatCompletionChunk = serde_json::from_str(&data)
            .map_err(|_| protocol_error("stream contains malformed chat JSON"))?;
        if self.strict
            && let Some(error) = &chunk.error
        {
            return Err(stream_error(error));
        }
        for choice in chunk.choices {
            if let Some(reasoning) = choice.delta.reasoning_content
                && !reasoning.is_empty()
            {
                output.push(ChatEvent::ReasoningDelta(reasoning));
            }
            if let Some(content) = choice.delta.content
                && !content.is_empty()
            {
                output.push(ChatEvent::TextDelta(content));
            }
            for (position, delta) in choice.delta.tool_calls.into_iter().enumerate() {
                let pending = self
                    .tool_calls
                    .entry(delta.index.unwrap_or(position))
                    .or_default();
                if let Some(id) = delta.id {
                    pending.id = Some(id);
                }
                if let Some(function) = delta.function {
                    if let Some(name) = function.name {
                        pending.name.push_str(&name);
                    }
                    if let Some(arguments) = function.arguments {
                        pending.arguments.push_str(&arguments);
                    }
                }
            }
            if let Some(reason) = choice.finish_reason {
                self.finish_reason = Some(map_finish_reason(&reason));
            }
        }
        if let Some(usage) = chunk.usage {
            output.push(ChatEvent::Usage(TokenUsage {
                input_tokens: usage.prompt_tokens,
                cached_input_tokens: usage
                    .prompt_tokens_details
                    .map_or(0, |details| details.cached_tokens),
                output_tokens: usage.completion_tokens,
            }));
        }
        Ok(())
    }

    fn emit_tool_calls(&mut self, output: &mut Vec<ChatEvent>) -> ProviderResult<()> {
        for (_, pending) in std::mem::take(&mut self.tool_calls) {
            let id = pending
                .id
                .filter(|value| !value.is_empty())
                .ok_or_else(|| protocol_error("streamed tool call is missing an id"))?;
            if pending.name.is_empty() {
                return Err(protocol_error("streamed tool call is missing a name"));
            }
            // Malformed arguments are the model's mistake, not a broken
            // stream: pass the raw text on so the tool rejects it and the
            // model can retry, instead of failing the whole response.
            let arguments = if pending.arguments.trim().is_empty() {
                serde_json::Value::Object(serde_json::Map::new())
            } else {
                serde_json::from_str(&pending.arguments)
                    .unwrap_or(serde_json::Value::String(pending.arguments))
            };
            output.push(ChatEvent::ToolCall(ToolCall {
                id,
                name: pending.name,
                arguments,
            }));
        }
        Ok(())
    }
}

pub(crate) fn find_event_boundary(bytes: &[u8]) -> Option<(usize, usize)> {
    let lf = bytes.windows(2).position(|window| window == b"\n\n");
    let crlf = bytes.windows(4).position(|window| window == b"\r\n\r\n");
    match (lf, crlf) {
        (Some(left), Some(right)) if left <= right => Some((left, 2)),
        (Some(_) | None, Some(right)) => Some((right, 4)),
        (Some(left), None) => Some((left, 2)),
        (None, None) => None,
    }
}

fn map_finish_reason(reason: &str) -> FinishReason {
    match reason {
        "stop" => FinishReason::Stop,
        "length" => FinishReason::Length,
        "tool_calls" | "function_call" => FinishReason::ToolCall,
        other => FinishReason::Other(other.to_owned()),
    }
}

/// An error the upstream model provider wrote into the stream. Whatever its
/// code says, it is a failed answer, not a failed sign-in: it never names an
/// HTTP status, so callers cannot read it as one.
fn stream_error(error: &serde_json::Value) -> ProviderError {
    let code = error
        .get("code")
        .or_else(|| error.get("type"))
        .and_then(|code| match code {
            serde_json::Value::String(text) => Some(text.clone()),
            serde_json::Value::Number(number) => Some(number.to_string()),
            _ => None,
        })
        .filter(|code| {
            !code.is_empty()
                && code.len() <= 64
                && code.chars().all(|character| {
                    character.is_ascii_alphanumeric() || matches!(character, '_' | '-' | '.')
                })
        });
    let message = code.map_or_else(
        || "the model provider failed during the answer".to_owned(),
        |code| format!("the model provider failed during the answer (code {code})"),
    );
    ProviderError::new(ProviderErrorKind::Other, message, false)
}

pub(crate) fn protocol_error(message: &'static str) -> ProviderError {
    ProviderError::new(ProviderErrorKind::Protocol, message, false)
}

#[cfg(test)]
mod tests {
    use crumb_llm::{
        ChatEvent, ChatMessage, ChatRequest, ChatRole, FinishReason, ImageInput, ProviderErrorKind,
        TokenUsage, ToolChoice, ToolDefinition,
    };

    use crumb_agent::CacheRetention;

    use super::{ChatCompletionRequest, SseDecoder};

    fn cached_request(model: &str) -> ChatRequest {
        ChatRequest {
            model: model.to_owned(),
            messages: vec![
                ChatMessage::text(ChatRole::System, "stable"),
                ChatMessage::text(ChatRole::User, "hello"),
            ],
            tools: Vec::new(),
            tool_choice: ToolChoice::None,
            max_output_tokens: None,
        }
    }

    #[test]
    fn reasoning_effort_is_sent_only_when_set() {
        let request = cached_request("model");
        let mut body = ChatCompletionRequest::from(&request);
        let unset = serde_json::to_value(&body).expect("body");
        assert!(unset.get("reasoning_effort").is_none());
        body.reasoning_effort = Some("high");
        let set = serde_json::to_value(&body).expect("body");
        assert_eq!(set["reasoning_effort"], "high");
    }

    fn cache_markers(model: &str, retention: CacheRetention) -> Vec<serde_json::Value> {
        let request = cached_request(model);
        let json = serde_json::to_value(ChatCompletionRequest::new(&request, retention))
            .expect("request should serialize");
        json["messages"]
            .as_array()
            .expect("messages should be an array")
            .iter()
            .map(|message| message["content"][0]["cache_control"].clone())
            .collect()
    }

    #[test]
    fn retention_none_sends_no_cache_markers() {
        for model in ["claude", "nova-fast", "openai"] {
            let request = cached_request(model);
            let json =
                serde_json::to_value(ChatCompletionRequest::new(&request, CacheRetention::None))
                    .expect("request should serialize");
            assert_eq!(json["messages"][0]["content"], "stable", "{model}");
            assert_eq!(json["messages"][1]["content"], "hello", "{model}");
        }
    }

    #[test]
    fn retention_short_sends_the_default_marker() {
        for model in ["claude", "nova-fast"] {
            for marker in cache_markers(model, CacheRetention::Short) {
                assert_eq!(marker, serde_json::json!({"type": "ephemeral"}), "{model}");
            }
        }
    }

    #[test]
    fn retention_long_asks_claude_for_one_hour() {
        for marker in cache_markers("anthropic/claude-sonnet", CacheRetention::Long) {
            assert_eq!(
                marker,
                serde_json::json!({"type": "ephemeral", "ttl": "1h"})
            );
        }
    }

    #[test]
    fn retention_long_falls_back_to_the_default_marker_elsewhere() {
        for marker in cache_markers("nova-fast", CacheRetention::Long) {
            assert_eq!(marker, serde_json::json!({"type": "ephemeral"}));
        }
    }

    #[test]
    fn lifetime_reports_what_agent_turns_get() {
        use super::{PromptCacheLifetime, prompt_cache_lifetime};

        assert_eq!(
            prompt_cache_lifetime("claude", CacheRetention::Long),
            PromptCacheLifetime::OneHour
        );
        assert_eq!(
            prompt_cache_lifetime("nova-fast", CacheRetention::Long),
            PromptCacheLifetime::Default
        );
        assert_eq!(
            prompt_cache_lifetime("claude", CacheRetention::Short),
            PromptCacheLifetime::Default
        );
        assert_eq!(
            prompt_cache_lifetime("claude", CacheRetention::None),
            PromptCacheLifetime::Off
        );
        // Gemini caches only requests without tools, and agent turns have tools.
        assert_eq!(
            prompt_cache_lifetime("gemini", CacheRetention::Long),
            PromptCacheLifetime::Unsupported
        );
        assert_eq!(
            prompt_cache_lifetime("openai", CacheRetention::Short),
            PromptCacheLifetime::Unsupported
        );
    }

    #[test]
    fn non_caching_model_ignores_every_retention() {
        for retention in [
            CacheRetention::None,
            CacheRetention::Short,
            CacheRetention::Long,
        ] {
            let request = cached_request("openai");
            let json = serde_json::to_value(ChatCompletionRequest::new(&request, retention))
                .expect("request should serialize");
            assert_eq!(json["messages"][0]["content"], "stable");
            assert_eq!(json["messages"][1]["content"], "hello");
        }
    }

    #[test]
    fn chat_request_uses_openai_roles_and_streaming() {
        let request = ChatRequest {
            model: "openai".to_owned(),
            messages: vec![ChatMessage::text(ChatRole::User, "hello")],
            tools: Vec::new(),
            tool_choice: ToolChoice::None,
            max_output_tokens: Some(64),
        };

        let json = serde_json::to_value(ChatCompletionRequest::from(&request))
            .expect("request should serialize");

        assert_eq!(json["model"], "openai");
        assert_eq!(json["messages"][0]["role"], "user");
        assert_eq!(json["messages"][0]["content"], "hello");
        assert_eq!(json["stream"], true);
        assert_eq!(json["stream_options"]["include_usage"], true);
        assert_eq!(json["max_tokens"], 64);
        assert!(json.get("tools").is_none());
        assert!(json.get("tool_choice").is_none());
    }

    #[test]
    fn nova_request_caches_the_system_prefix_and_latest_user_turn() {
        let request = ChatRequest {
            model: "nova-fast".to_owned(),
            messages: vec![
                ChatMessage::text(ChatRole::System, "stable"),
                ChatMessage::text(ChatRole::System, "dynamic"),
                ChatMessage::text(ChatRole::User, "hello"),
            ],
            tools: vec![ToolDefinition {
                name: "run_shell".to_owned(),
                description: "run a bounded command".to_owned(),
                input_schema: serde_json::json!({"type":"object"}),
            }],
            tool_choice: ToolChoice::Auto,
            max_output_tokens: None,
        };

        let json = serde_json::to_value(ChatCompletionRequest::from(&request))
            .expect("request should serialize");

        assert_eq!(json["messages"][0]["content"][0]["type"], "text");
        assert_eq!(json["messages"][0]["content"][0]["text"], "stable");
        assert_eq!(
            json["messages"][0]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
        assert_eq!(json["messages"][1]["content"][0]["text"], "dynamic");
        assert_eq!(
            json["messages"][1]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
        assert_eq!(json["messages"][2]["content"][0]["text"], "hello");
        assert_eq!(
            json["messages"][2]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
        assert_eq!(json["tools"][0]["function"]["name"], "run_shell");
    }

    #[test]
    fn unsupported_model_keeps_plain_string_messages() {
        let request = ChatRequest {
            model: "openai".to_owned(),
            messages: vec![ChatMessage::text(ChatRole::System, "stable")],
            tools: Vec::new(),
            tool_choice: ToolChoice::None,
            max_output_tokens: None,
        };

        let json = serde_json::to_value(ChatCompletionRequest::from(&request))
            .expect("request should serialize");

        assert_eq!(json["messages"][0]["content"], "stable");
    }

    #[test]
    fn vision_request_serializes_text_and_data_url_parts() {
        let request = ChatRequest {
            model: "vision".to_owned(),
            messages: vec![ChatMessage::user_with_images(
                "describe this",
                vec![ImageInput {
                    media_type: "image/png".to_owned(),
                    data: vec![0, 1, 2],
                }],
            )],
            tools: Vec::new(),
            tool_choice: ToolChoice::None,
            max_output_tokens: None,
        };

        let json = serde_json::to_value(ChatCompletionRequest::from(&request))
            .expect("vision request should serialize");

        assert_eq!(json["messages"][0]["content"][0]["type"], "text");
        assert_eq!(json["messages"][0]["content"][0]["text"], "describe this");
        assert_eq!(json["messages"][0]["content"][1]["type"], "image_url");
        assert_eq!(
            json["messages"][0]["content"][1]["image_url"]["url"],
            "data:image/png;base64,AAEC"
        );
    }

    #[test]
    fn chat_request_serializes_tools_and_choice() {
        let request = ChatRequest {
            model: "openai".to_owned(),
            messages: vec![ChatMessage::text(ChatRole::User, "weather")],
            tools: vec![ToolDefinition {
                name: "weather".to_owned(),
                description: "Read the forecast".to_owned(),
                input_schema: serde_json::json!({"type":"object"}),
            }],
            tool_choice: ToolChoice::Auto,
            max_output_tokens: None,
        };
        let json = serde_json::to_value(ChatCompletionRequest::from(&request))
            .expect("request should serialize");

        assert_eq!(json["tool_choice"], "auto");
        assert_eq!(json["tools"][0]["type"], "function");
        assert_eq!(json["tools"][0]["function"]["name"], "weather");
    }

    #[test]
    fn chat_request_serializes_correlated_tool_history() {
        let call = crumb_llm::ToolCall {
            id: "call_1".to_owned(),
            name: "weather".to_owned(),
            arguments: serde_json::json!({"city":"Pune"}),
        };
        let request = ChatRequest {
            model: "openai".to_owned(),
            messages: vec![
                ChatMessage::assistant_tool_calls(vec![call]),
                ChatMessage::tool_result("call_1", "sunny"),
            ],
            tools: Vec::new(),
            tool_choice: ToolChoice::None,
            max_output_tokens: None,
        };
        let json = serde_json::to_value(ChatCompletionRequest::from(&request))
            .expect("request should serialize");

        assert_eq!(
            json["messages"][0]["tool_calls"][0]["function"]["arguments"],
            r#"{"city":"Pune"}"#
        );
        assert_eq!(json["messages"][1]["role"], "tool");
        assert_eq!(json["messages"][1]["tool_call_id"], "call_1");
    }

    #[test]
    fn decoder_assembles_streamed_tool_calls() {
        let payload = concat!(
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"wea","arguments":"{\"city\":"}}]},"finish_reason":null}]}

"#,
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"ther","arguments":"\"Pune\"}"}}]},"finish_reason":"tool_calls"}]}

"#,
            "data: [DONE]\n\n"
        );
        let mut decoder = SseDecoder::default();
        let events = decoder.push(payload.as_bytes()).expect("valid tool stream");

        assert_eq!(
            events,
            vec![
                ChatEvent::ToolCall(crumb_llm::ToolCall {
                    id: "call_1".to_owned(),
                    name: "weather".to_owned(),
                    arguments: serde_json::json!({"city":"Pune"}),
                }),
                ChatEvent::Finished(FinishReason::ToolCall),
            ]
        );
    }

    #[test]
    fn decoder_accepts_a_tool_call_sent_whole_in_one_delta() {
        // Some gateways relay a tool call in one piece instead of fragments.
        let payload = concat!(
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_9","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"a.rs\"}"}}]},"finish_reason":"tool_calls"}]}

"#,
            "data: [DONE]\n\n"
        );
        let mut decoder = SseDecoder::default();
        let events = decoder.push(payload.as_bytes()).expect("valid tool stream");

        assert_eq!(
            events,
            vec![
                ChatEvent::ToolCall(crumb_llm::ToolCall {
                    id: "call_9".to_owned(),
                    name: "read_file".to_owned(),
                    arguments: serde_json::json!({"path": "a.rs"}),
                }),
                ChatEvent::Finished(FinishReason::ToolCall),
            ]
        );
    }

    #[test]
    fn decoder_accepts_whole_tool_calls_without_an_index() {
        let payload = concat!(
            r#"data: {"choices":[{"delta":{"tool_calls":[{"id":"call_a","function":{"name":"one","arguments":"{}"}},{"id":"call_b","function":{"name":"two","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}

"#,
            "data: [DONE]\n\n"
        );
        let mut decoder = SseDecoder::default();
        let events = decoder.push(payload.as_bytes()).expect("valid tool stream");
        let names = events
            .iter()
            .filter_map(|event| match event {
                ChatEvent::ToolCall(call) => Some(call.name.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(names, ["one", "two"]);
    }

    #[test]
    fn a_strict_decoder_fails_on_an_error_inside_the_stream() {
        let payload = concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"par\"},\"finish_reason\":null}]}\n\n",
            "data: {\"error\":{\"code\":\"401\",\"message\":\"upstream key rejected\"}}\n\n",
        );
        let error = SseDecoder::strict()
            .push(payload.as_bytes())
            .expect_err("the relayed error fails the answer");
        assert_eq!(error.kind, ProviderErrorKind::Other);
        assert!(!error.retryable);
        assert!(error.message.contains("code 401"));
        assert!(!error.message.contains("HTTP"), "{}", error.message);
        assert!(!error.message.contains("upstream key rejected"));

        // Pollinations' own decoder is unchanged: it skips such a chunk.
        let mut lenient = SseDecoder::default();
        assert_eq!(
            lenient.push(payload.as_bytes()).expect("lenient"),
            vec![ChatEvent::TextDelta("par".to_owned())]
        );
    }

    #[test]
    fn a_strict_decoder_needs_the_done_marker() {
        let payload = "data: {\"choices\":[{\"delta\":{\"content\":\"half\"},\"finish_reason\":\"stop\"}]}\n\n";
        let mut strict = SseDecoder::strict();
        strict.push(payload.as_bytes()).expect("chunk decodes");
        assert_eq!(
            strict.finish().expect_err("no [DONE]").kind,
            ProviderErrorKind::Protocol
        );
        // Pollinations may end on a finish reason alone, as before.
        let mut lenient = SseDecoder::default();
        lenient.push(payload.as_bytes()).expect("chunk decodes");
        assert_eq!(
            lenient.finish().expect("finish reason ends it"),
            vec![ChatEvent::Finished(FinishReason::Stop)]
        );
    }

    #[test]
    fn decoder_finishes_without_a_usage_chunk() {
        // Usage is asked for, but a relay may still leave it out.
        let payload = concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"done\"},\"finish_reason\":null}]}\n\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
            "data: [DONE]\n\n"
        );
        let mut decoder = SseDecoder::default();
        let events = decoder.push(payload.as_bytes()).expect("valid stream");

        assert_eq!(
            events,
            vec![
                ChatEvent::TextDelta("done".to_owned()),
                ChatEvent::Finished(FinishReason::Stop),
            ]
        );
    }

    #[test]
    fn decoder_handles_split_unicode_sse_and_usage() {
        let payload = concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"hé\"},\"finish_reason\":null}]}\n\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],",
            "\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":1,\"prompt_tokens_details\":{\"cached_tokens\":2}}}\n\n",
            "data: [DONE]\n\n"
        );
        let split = payload.find("é").expect("unicode text should exist") + 1;
        let mut decoder = SseDecoder::default();

        let mut events = decoder
            .push(&payload.as_bytes()[..split])
            .expect("partial event should be retained");
        events.extend(
            decoder
                .push(&payload.as_bytes()[split..])
                .expect("remaining events should decode"),
        );
        assert_eq!(
            decoder
                .finish()
                .expect("stream should finish cleanly")
                .len(),
            0
        );

        assert_eq!(
            events,
            vec![
                ChatEvent::TextDelta("hé".to_owned()),
                ChatEvent::Usage(TokenUsage {
                    input_tokens: 3,
                    cached_input_tokens: 2,
                    output_tokens: 1,
                }),
                ChatEvent::Finished(FinishReason::Stop),
            ]
        );
    }

    #[test]
    fn malformed_chat_payload_is_a_non_retryable_protocol_error() {
        let mut decoder = SseDecoder::default();

        let error = decoder
            .push(b"data: {not-json}\n\n")
            .expect_err("malformed JSON should fail");

        assert_eq!(error.kind, ProviderErrorKind::Protocol);
        assert!(!error.retryable);
    }

    #[test]
    fn decoder_emits_reasoning_separately_from_answer_text() {
        let payload = concat!(
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"think\"},\"finish_reason\":null}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"reasoning\":\"ing\"},\"finish_reason\":null}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"answer\"},\"finish_reason\":\"stop\"}]}\n\n",
            "data: [DONE]\n\n"
        );
        let mut decoder = SseDecoder::default();

        let events = decoder.push(payload.as_bytes()).expect("valid stream");

        assert_eq!(
            events,
            vec![
                ChatEvent::ReasoningDelta("think".to_owned()),
                ChatEvent::ReasoningDelta("ing".to_owned()),
                ChatEvent::TextDelta("answer".to_owned()),
                ChatEvent::Finished(FinishReason::Stop),
            ]
        );
    }

    #[test]
    fn malformed_tool_arguments_reach_the_harness_as_raw_text() {
        let payload = concat!(
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"{\"path\": "}}]},"finish_reason":"tool_calls"}]}

"#,
            "data: [DONE]\n\n"
        );
        let mut decoder = SseDecoder::default();

        let events = decoder
            .push(payload.as_bytes())
            .expect("a model's malformed arguments must not fail the stream");

        assert_eq!(
            events[0],
            ChatEvent::ToolCall(crumb_llm::ToolCall {
                id: "call_1".to_owned(),
                name: "read_file".to_owned(),
                arguments: serde_json::Value::String("{\"path\": ".to_owned()),
            })
        );
    }

    #[test]
    fn decoder_accepts_finish_reason_when_provider_omits_done_sentinel() {
        let mut decoder = SseDecoder::default();
        let events = decoder
            .push(
                b"data: {\"choices\":[{\"delta\":{\"content\":\"seen\"},\"finish_reason\":\"stop\"}]}\n\n",
            )
            .expect("completion chunk");
        assert_eq!(events, vec![ChatEvent::TextDelta("seen".to_owned())]);
        assert_eq!(
            decoder.finish().expect("finish reason closes stream"),
            vec![ChatEvent::Finished(FinishReason::Stop)]
        );
    }
}
