//! The `OpenAI` Responses wire format.
//!
//! Requests are stateless (`store: false`), so reasoning items come back
//! encrypted and are returned with the tool results that follow them.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use crumb_llm::{
    ChatEvent, ChatMessage, ChatRequest, ChatRole, FinishReason, ProviderResult, TokenUsage,
    ToolCall, ToolChoice,
};
use serde_json::{Value, json};

use crate::protocol::{Replay, recall, remember, stream_failure};
use crate::wire::protocol_error;

pub(crate) fn body(request: &ChatRequest, effort: Option<&str>, replay: &Replay) -> Value {
    let mut input = Vec::new();
    for message in &request.messages {
        push_items(&mut input, message, replay);
    }
    let mut body = json!({
        "model": request.model,
        "input": input,
        "stream": true,
        "store": false,
        "include": ["reasoning.encrypted_content"],
    });
    if !request.tools.is_empty() {
        body["tools"] = request
            .tools
            .iter()
            .map(|tool| {
                json!({
                    "type": "function",
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": tool.input_schema,
                    // Crumb's schemas have optional fields, which strict
                    // mode does not allow.
                    "strict": false,
                })
            })
            .collect();
        body["tool_choice"] = json!(match request.tool_choice {
            ToolChoice::Auto => "auto",
            ToolChoice::None => "none",
            ToolChoice::Required => "required",
        });
    }
    if let Some(limit) = request.max_output_tokens {
        body["max_output_tokens"] = json!(limit);
    }
    if let Some(effort) = effort {
        body["reasoning"] = json!({ "effort": effort });
    }
    body
}

fn push_items(input: &mut Vec<Value>, message: &ChatMessage, replay: &Replay) {
    match message.role {
        ChatRole::System => {
            input.push(json!({ "role": "system", "content": message.content }));
        }
        ChatRole::User => {
            let mut content = vec![json!({ "type": "input_text", "text": message.content })];
            content.extend(message.images.iter().map(|image| {
                json!({
                    "type": "input_image",
                    "image_url": format!(
                        "data:{};base64,{}",
                        image.media_type,
                        STANDARD.encode(&image.data)
                    ),
                })
            }));
            input.push(json!({ "role": "user", "content": content }));
        }
        ChatRole::Assistant => {
            if !message.content.is_empty() {
                input.push(json!({ "role": "assistant", "content": message.content }));
            }
            if let Some(first) = message.tool_calls.first() {
                input.extend(recall(replay, &first.id).unwrap_or_default());
            }
            input.extend(message.tool_calls.iter().map(|call| {
                json!({
                    "type": "function_call",
                    "call_id": call.id,
                    "name": call.name,
                    "arguments": call.arguments.to_string(),
                })
            }));
        }
        ChatRole::Tool => input.push(json!({
            "type": "function_call_output",
            "call_id": message.tool_call_id.as_deref().unwrap_or_default(),
            "output": message.content,
        })),
    }
}

pub(crate) struct Decoder {
    pub(crate) done: bool,
    replay: Replay,
    reasoning: Vec<Value>,
    first_call: Option<String>,
}

impl Decoder {
    pub(crate) fn new(replay: Replay) -> Self {
        Self {
            done: false,
            replay,
            reasoning: Vec::new(),
            first_call: None,
        }
    }

    pub(crate) fn event(
        &mut self,
        event: &Value,
        output: &mut Vec<ChatEvent>,
    ) -> ProviderResult<()> {
        let delta = || {
            event["delta"]
                .as_str()
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
        };
        match event["type"].as_str().unwrap_or_default() {
            "response.output_text.delta" | "response.refusal.delta" => {
                output.extend(delta().map(ChatEvent::TextDelta));
            }
            "response.reasoning_summary_text.delta" => {
                output.extend(delta().map(ChatEvent::ReasoningDelta));
            }
            "response.output_item.done" => self.item(&event["item"], output)?,
            "response.completed" => self.complete(&event["response"], None, output),
            "response.incomplete" => {
                let response = &event["response"];
                let reason = match response["incomplete_details"]["reason"].as_str() {
                    Some("max_output_tokens") => FinishReason::Length,
                    other => FinishReason::Other(other.unwrap_or("incomplete").to_owned()),
                };
                self.complete(response, Some(reason), output);
            }
            "response.failed" => return Err(stream_failure(&event["response"]["error"])),
            "error" => {
                let error = event.get("error").unwrap_or(event);
                return Err(stream_failure(error));
            }
            _ => {}
        }
        Ok(())
    }

    fn item(&mut self, item: &Value, output: &mut Vec<ChatEvent>) -> ProviderResult<()> {
        match item["type"].as_str() {
            // Without the encrypted content, a stateless request cannot
            // refer to the item again.
            Some("reasoning") if item["encrypted_content"].is_string() => {
                self.reasoning.push(item.clone());
            }
            Some("function_call") => {
                let id = item["call_id"]
                    .as_str()
                    .ok_or_else(|| protocol_error("tool call has no ID"))?;
                let name = item["name"]
                    .as_str()
                    .filter(|name| !name.is_empty())
                    .ok_or_else(|| protocol_error("tool call has no name"))?;
                let arguments = match item["arguments"].as_str() {
                    None | Some("") => json!({}),
                    Some(text) => serde_json::from_str(text)
                        .map_err(|_| protocol_error("tool call arguments are not JSON"))?,
                };
                self.first_call.get_or_insert_with(|| id.to_owned());
                output.push(ChatEvent::ToolCall(ToolCall {
                    id: id.to_owned(),
                    name: name.to_owned(),
                    arguments,
                }));
            }
            _ => {}
        }
        Ok(())
    }

    fn complete(
        &mut self,
        response: &Value,
        reason: Option<FinishReason>,
        output: &mut Vec<ChatEvent>,
    ) {
        let usage = &response["usage"];
        if usage.is_object() {
            output.push(ChatEvent::Usage(TokenUsage {
                input_tokens: usage["input_tokens"].as_u64().unwrap_or(0),
                cached_input_tokens: usage["input_tokens_details"]["cached_tokens"]
                    .as_u64()
                    .unwrap_or(0),
                output_tokens: usage["output_tokens"].as_u64().unwrap_or(0),
            }));
        }
        if let Some(call) = &self.first_call
            && !self.reasoning.is_empty()
        {
            remember(&self.replay, call, std::mem::take(&mut self.reasoning));
        }
        let reason = reason.unwrap_or(if self.first_call.is_some() {
            FinishReason::ToolCall
        } else {
            FinishReason::Stop
        });
        output.push(ChatEvent::Finished(reason));
        self.done = true;
    }
}

#[cfg(test)]
mod tests {
    use crumb_llm::{
        ChatEvent, ChatMessage, ChatRequest, ChatRole, FinishReason, TokenUsage, ToolCall,
        ToolChoice,
    };
    use serde_json::json;

    use super::{Decoder, body};
    use crate::protocol::{self, EventReader, Replay};

    fn reader(replay: &Replay) -> EventReader {
        EventReader::new(protocol::Decoder::Responses(Decoder::new(replay.clone())))
    }

    #[test]
    fn a_tool_round_is_decoded_and_its_reasoning_returned() {
        let replay = Replay::default();
        let mut events = reader(&replay);
        let stream = concat!(
            "event: response.output_text.delta\n",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}\n\n",
            "data: {\"type\":\"response.output_item.done\",\"item\":{\"type\":\"reasoning\",",
            "\"id\":\"rs_1\",\"encrypted_content\":\"opaque\"}}\n\n",
            "data: {\"type\":\"response.output_item.done\",\"item\":{\"type\":\"function_call\",",
            "\"call_id\":\"call_1\",\"name\":\"read_file\",",
            "\"arguments\":\"{\\\"path\\\":\\\"a\\\"}\"}}\n\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"usage\":",
            "{\"input_tokens\":10,\"input_tokens_details\":{\"cached_tokens\":4},",
            "\"output_tokens\":2}}}\n\n",
        );
        let call = ToolCall {
            id: "call_1".to_owned(),
            name: "read_file".to_owned(),
            arguments: json!({"path": "a"}),
        };

        let decoded = events.push(stream.as_bytes()).expect("valid stream");

        assert_eq!(
            decoded,
            vec![
                ChatEvent::TextDelta("ok".to_owned()),
                ChatEvent::ToolCall(call.clone()),
                ChatEvent::Usage(TokenUsage {
                    input_tokens: 10,
                    cached_input_tokens: 4,
                    output_tokens: 2,
                }),
                ChatEvent::Finished(FinishReason::ToolCall),
            ]
        );
        assert_eq!(events.finish().expect("complete"), Vec::new());

        let request = ChatRequest {
            model: "m".to_owned(),
            messages: vec![
                ChatMessage::text(ChatRole::User, "go"),
                ChatMessage::assistant_tool_calls(vec![call]),
                ChatMessage::tool_result("call_1", "contents"),
            ],
            tools: Vec::new(),
            tool_choice: ToolChoice::Auto,
            max_output_tokens: Some(64),
        };
        let body = body(&request, Some("high"), &replay);

        assert_eq!(body["input"][1]["encrypted_content"], "opaque");
        assert_eq!(body["input"][2]["type"], "function_call");
        assert_eq!(body["input"][3]["output"], "contents");
        assert_eq!(body["reasoning"]["effort"], "high");
        assert_eq!(body["max_output_tokens"], 64);
        assert_eq!(body["store"], false);
        assert!(body.get("tools").is_none());
    }

    #[test]
    fn failures_and_cut_off_streams_are_errors() {
        let replay = Replay::default();
        let failed = reader(&replay).push(
            b"data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"server_error\",\"message\":\"secret text\"}}}\n\n",
        );
        let error = failed.expect_err("failed response");
        assert!(error.retryable);
        assert!(!error.message.contains("secret text"));

        let mut cut = reader(&replay);
        cut.push(b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"a\"}\n\n")
            .expect("delta");
        assert!(cut.finish().is_err());
    }
}
