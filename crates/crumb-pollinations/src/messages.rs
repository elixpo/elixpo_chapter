//! The Anthropic Messages wire format.
//!
//! A round that called tools after thinking is sent back exactly as it was
//! received, because the API checks the signatures of its thinking blocks.

use std::collections::BTreeMap;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use crumb_agent::CacheRetention;
use crumb_llm::{
    ChatEvent, ChatMessage, ChatRequest, ChatRole, FinishReason, ProviderResult, TokenUsage,
    ToolCall, ToolChoice,
};
use serde_json::{Value, json};

use crate::protocol::{Replay, recall, remember, stream_failure};
use crate::wire::protocol_error;

/// The API requires a limit; this applies when the model declares none.
const DEFAULT_MAX_TOKENS: u32 = 8192;

pub(crate) fn body(
    request: &ChatRequest,
    effort: Option<&str>,
    cache: CacheRetention,
    replay: &Replay,
) -> Value {
    let mut system = Vec::new();
    let mut messages: Vec<(&str, Vec<Value>)> = Vec::new();
    for message in &request.messages {
        if message.role == ChatRole::System {
            system.push(message.content.as_str());
            continue;
        }
        let role = if message.role == ChatRole::Assistant {
            "assistant"
        } else {
            "user"
        };
        let content = blocks(message, replay);
        // Results of parallel calls must share one user message.
        match messages.last_mut() {
            Some((last, existing)) if *last == role => existing.extend(content),
            _ if content.is_empty() => {}
            _ => messages.push((role, content)),
        }
    }
    let mut body = json!({
        "model": request.model,
        "max_tokens": request.max_output_tokens.unwrap_or(DEFAULT_MAX_TOKENS),
        "messages": messages
            .into_iter()
            .map(|(role, content)| json!({ "role": role, "content": content }))
            .collect::<Vec<_>>(),
        "stream": true,
    });
    if !system.is_empty() {
        body["system"] = json!(system.join("\n\n"));
    }
    if !request.tools.is_empty() {
        body["tools"] = request
            .tools
            .iter()
            .map(|tool| {
                json!({
                    "name": tool.name,
                    "description": tool.description,
                    "input_schema": tool.input_schema,
                })
            })
            .collect();
        body["tool_choice"] = json!({ "type": match request.tool_choice {
            ToolChoice::Auto => "auto",
            ToolChoice::None => "none",
            ToolChoice::Required => "any",
        }});
    }
    if let Some(effort) = effort {
        body["output_config"] = json!({ "effort": effort });
    }
    match cache {
        CacheRetention::None => {}
        CacheRetention::Short => body["cache_control"] = json!({ "type": "ephemeral" }),
        CacheRetention::Long => {
            body["cache_control"] = json!({ "type": "ephemeral", "ttl": "1h" });
        }
    }
    body
}

fn blocks(message: &ChatMessage, replay: &Replay) -> Vec<Value> {
    if let Some(received) = message
        .tool_calls
        .first()
        .and_then(|call| recall(replay, &call.id))
    {
        return received;
    }
    if message.role == ChatRole::Tool {
        return vec![json!({
            "type": "tool_result",
            "tool_use_id": message.tool_call_id.as_deref().unwrap_or_default(),
            "content": message.content,
        })];
    }
    let mut content = Vec::new();
    content.extend(message.images.iter().map(|image| {
        json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": image.media_type,
                "data": STANDARD.encode(&image.data),
            },
        })
    }));
    // Empty text blocks are rejected.
    if !message.content.is_empty() {
        content.push(json!({ "type": "text", "text": message.content }));
    }
    content.extend(message.tool_calls.iter().map(|call| {
        json!({
            "type": "tool_use",
            "id": call.id,
            "name": call.name,
            "input": call.arguments,
        })
    }));
    content
}

pub(crate) struct Decoder {
    pub(crate) done: bool,
    replay: Replay,
    /// Content blocks by index, as they will be sent back.
    blocks: BTreeMap<u64, Value>,
    /// Partial tool arguments by block index.
    arguments: BTreeMap<u64, String>,
    usage: TokenUsage,
    reason: Option<FinishReason>,
}

impl Decoder {
    pub(crate) fn new(replay: Replay) -> Self {
        Self {
            done: false,
            replay,
            blocks: BTreeMap::new(),
            arguments: BTreeMap::new(),
            usage: TokenUsage::default(),
            reason: None,
        }
    }

    pub(crate) fn event(
        &mut self,
        mut event: Value,
        output: &mut Vec<ChatEvent>,
    ) -> ProviderResult<()> {
        let index = event["index"].as_u64().unwrap_or(0);
        match event["type"].as_str().unwrap_or_default() {
            "message_start" => self.count(&event["message"]["usage"]),
            "content_block_start" => {
                self.blocks.insert(index, event["content_block"].take());
            }
            "content_block_delta" => self.delta(index, &event["delta"], output),
            "content_block_stop" => self.close(index, output)?,
            "message_delta" => {
                self.count(&event["usage"]);
                if let Some(reason) = event["delta"]["stop_reason"].as_str() {
                    self.reason = Some(match reason {
                        "end_turn" | "stop_sequence" => FinishReason::Stop,
                        "max_tokens" | "model_context_window_exceeded" => FinishReason::Length,
                        "tool_use" => FinishReason::ToolCall,
                        other => FinishReason::Other(other.to_owned()),
                    });
                }
            }
            "message_stop" => self.complete(output),
            "error" => return Err(stream_failure(&event["error"])),
            _ => {}
        }
        Ok(())
    }

    /// Counts are cumulative, and the input count leaves out cached tokens.
    fn count(&mut self, usage: &Value) {
        if let Some(input) = usage["input_tokens"].as_u64() {
            let cached = usage["cache_read_input_tokens"].as_u64().unwrap_or(0);
            let written = usage["cache_creation_input_tokens"].as_u64().unwrap_or(0);
            self.usage.input_tokens = input.saturating_add(cached).saturating_add(written);
            self.usage.cached_input_tokens = cached;
        }
        if let Some(out) = usage["output_tokens"].as_u64() {
            self.usage.output_tokens = out;
        }
    }

    fn delta(&mut self, index: u64, delta: &Value, output: &mut Vec<ChatEvent>) {
        type Emit = fn(String) -> ChatEvent;
        let (field, event): (&str, Option<Emit>) = match delta["type"].as_str() {
            Some("text_delta") => ("text", Some(ChatEvent::TextDelta)),
            Some("thinking_delta") => ("thinking", Some(ChatEvent::ReasoningDelta)),
            Some("signature_delta") => ("signature", None),
            Some("input_json_delta") => {
                let part = delta["partial_json"].as_str().unwrap_or_default();
                self.arguments.entry(index).or_default().push_str(part);
                return;
            }
            _ => return,
        };
        let Some(part) = delta[field].as_str().filter(|part| !part.is_empty()) else {
            return;
        };
        if let Some(block) = self.blocks.get_mut(&index) {
            let joined = format!("{}{part}", block[field].as_str().unwrap_or_default());
            block[field] = Value::String(joined);
        }
        if let Some(event) = event {
            output.push(event(part.to_owned()));
        }
    }

    fn close(&mut self, index: u64, output: &mut Vec<ChatEvent>) -> ProviderResult<()> {
        let Some(block) = self.blocks.get_mut(&index) else {
            return Ok(());
        };
        if block["type"] != "tool_use" {
            return Ok(());
        }
        if let Some(text) = self
            .arguments
            .remove(&index)
            .filter(|text| !text.is_empty())
        {
            block["input"] = serde_json::from_str(&text)
                .map_err(|_| protocol_error("tool call arguments are not JSON"))?;
        }
        let (Some(id), Some(name)) = (block["id"].as_str(), block["name"].as_str()) else {
            return Err(protocol_error("tool call has no ID or name"));
        };
        output.push(ChatEvent::ToolCall(ToolCall {
            id: id.to_owned(),
            name: name.to_owned(),
            arguments: block["input"].clone(),
        }));
        Ok(())
    }

    fn complete(&mut self, output: &mut Vec<ChatEvent>) {
        let blocks = std::mem::take(&mut self.blocks)
            .into_values()
            .collect::<Vec<_>>();
        let thought = blocks.iter().any(|block| {
            matches!(
                block["type"].as_str(),
                Some("thinking" | "redacted_thinking")
            )
        });
        let first_call = blocks
            .iter()
            .find(|block| block["type"] == "tool_use")
            .and_then(|block| block["id"].as_str())
            .map(str::to_owned);
        if thought && let Some(call) = first_call {
            remember(&self.replay, &call, blocks);
        }
        output.push(ChatEvent::Usage(self.usage));
        output.push(ChatEvent::Finished(
            self.reason
                .take()
                .unwrap_or_else(|| FinishReason::Other("done".to_owned())),
        ));
        self.done = true;
    }
}

#[cfg(test)]
mod tests {
    use crumb_agent::CacheRetention;
    use crumb_llm::{
        ChatEvent, ChatMessage, ChatRequest, ChatRole, FinishReason, TokenUsage, ToolCall,
        ToolChoice, ToolDefinition,
    };
    use serde_json::json;

    use super::{Decoder, body};
    use crate::protocol::{self, EventReader, Replay};

    fn reader(replay: &Replay) -> EventReader {
        EventReader::new(protocol::Decoder::Messages(Decoder::new(replay.clone())))
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn a_tool_round_is_decoded_and_returned_as_received() {
        let replay = Replay::default();
        let stream = [
            json!({"type": "message_start", "message": {"usage": {
                "input_tokens": 6, "cache_read_input_tokens": 4, "output_tokens": 1}}}),
            json!({"type": "content_block_start", "index": 0,
                "content_block": {"type": "thinking", "thinking": "", "signature": ""}}),
            json!({"type": "content_block_delta", "index": 0,
                "delta": {"type": "thinking_delta", "thinking": "hm"}}),
            json!({"type": "content_block_delta", "index": 0,
                "delta": {"type": "signature_delta", "signature": "signed"}}),
            json!({"type": "content_block_stop", "index": 0}),
            json!({"type": "content_block_start", "index": 1, "content_block":
                {"type": "tool_use", "id": "toolu_1", "name": "read_file", "input": {}}}),
            json!({"type": "content_block_delta", "index": 1,
                "delta": {"type": "input_json_delta", "partial_json": "{\"path\":"}}),
            json!({"type": "content_block_delta", "index": 1,
                "delta": {"type": "input_json_delta", "partial_json": "\"a\"}"}}),
            json!({"type": "content_block_stop", "index": 1}),
            json!({"type": "message_delta", "delta": {"stop_reason": "tool_use"},
                "usage": {"output_tokens": 9}}),
            json!({"type": "message_stop"}),
        ]
        .map(|event| format!("data: {event}\n\n"))
        .concat();
        let call = ToolCall {
            id: "toolu_1".to_owned(),
            name: "read_file".to_owned(),
            arguments: json!({"path": "a"}),
        };
        let mut events = reader(&replay);

        let decoded = events.push(stream.as_bytes()).expect("valid stream");

        assert_eq!(
            decoded,
            vec![
                ChatEvent::ReasoningDelta("hm".to_owned()),
                ChatEvent::ToolCall(call.clone()),
                ChatEvent::Usage(TokenUsage {
                    input_tokens: 10,
                    cached_input_tokens: 4,
                    output_tokens: 9,
                }),
                ChatEvent::Finished(FinishReason::ToolCall),
            ]
        );
        assert_eq!(events.finish().expect("complete"), Vec::new());

        let request = ChatRequest {
            model: "m".to_owned(),
            messages: vec![
                ChatMessage::text(ChatRole::System, "rules"),
                ChatMessage::text(ChatRole::User, "go"),
                ChatMessage::assistant_tool_calls(vec![call]),
                ChatMessage::tool_result("toolu_1", "contents"),
                ChatMessage::text(ChatRole::User, "also"),
            ],
            tools: vec![ToolDefinition {
                name: "read_file".to_owned(),
                description: "read".to_owned(),
                input_schema: json!({"type": "object"}),
            }],
            tool_choice: ToolChoice::Required,
            max_output_tokens: None,
        };
        let body = body(&request, Some("low"), CacheRetention::Short, &replay);

        assert_eq!(body["system"], "rules");
        assert_eq!(body["messages"].as_array().map(Vec::len), Some(3));
        assert_eq!(body["messages"][1]["content"][0]["signature"], "signed");
        assert_eq!(body["messages"][1]["content"][1]["input"]["path"], "a");
        assert_eq!(body["messages"][2]["content"][0]["type"], "tool_result");
        assert_eq!(body["messages"][2]["content"][1]["text"], "also");
        assert_eq!(body["tool_choice"]["type"], "any");
        assert_eq!(body["output_config"]["effort"], "low");
        assert_eq!(body["cache_control"]["type"], "ephemeral");
        assert_eq!(body["max_tokens"], 8192);
    }

    #[test]
    fn overload_errors_are_retryable() {
        let error = reader(&Replay::default())
            .push(b"data: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\"}}\n\n")
            .expect_err("stream error");

        assert!(error.retryable);
    }
}
