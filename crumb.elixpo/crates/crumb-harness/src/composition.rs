//! What one model request carried, measured by source.
//!
//! Sizes are the bytes of message text and tool schemas as the request holds
//! them, after stale tool results were shortened. They are not tokens: the
//! caller converts them with its own estimate. Image data is not counted.

use std::cmp::Ordering;

use crumb_llm::{ChatMessage, ChatRequest, ChatRole, ToolDefinition};

use crate::{
    ACTIVE_SKILLS_HEADING, LOAD_TOOLS, PROJECT_INSTRUCTIONS_PREAMBLE, SKILL_RECEIPTS_PREAMBLE,
    TRUSTED_CONTEXT_HEADING,
};

/// Byte sizes of the text one model request carried, grouped by source.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct RequestComposition {
    /// Crumb's base system prompt and the selected persona.
    pub system_prompt: usize,
    /// Repository instruction files (`AGENTS.md`, `CLAUDE.md`).
    pub project_instructions: usize,
    /// Active skill instructions and the retained skill receipts.
    pub skills: usize,
    /// Trusted runtime context: approved memory, workspace and session facts.
    pub runtime_context: usize,
    /// Earlier turns, the compaction summary, action facts and artifact
    /// references.
    pub history: usize,
    /// The current user message, attached references included.
    pub user_message: usize,
    /// This turn's tool calls with their results, in call order.
    pub tool_activity: Vec<ToolActivity>,
    /// This turn's other messages: narration between tool rounds, harness
    /// notes, retries and verification output.
    pub turn_notes: usize,
    /// Tool schemas offered with the request, by tool name.
    pub tool_schemas: Vec<(String, usize)>,
    /// The `load_tools` schema, which lists the tools held back.
    pub deferred_tools: usize,
    /// The model's reply to the request.
    pub reply: usize,
}

/// One tool call and its result.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ToolActivity {
    pub name: String,
    pub bytes: usize,
    id: String,
}

impl ToolActivity {
    #[must_use]
    pub fn new(name: impl Into<String>, bytes: usize) -> Self {
        Self {
            name: name.into(),
            bytes,
            id: String::new(),
        }
    }
}

impl RequestComposition {
    /// Measures `request`. Messages before the last user message equal to
    /// `user_message` are system context or history; messages after it
    /// belong to the turn in progress.
    #[must_use]
    pub fn of_request(request: &ChatRequest, user_message: &str) -> Self {
        let mut composition = Self::default();
        let boundary = request
            .messages
            .iter()
            .rposition(|message| message.role == ChatRole::User && message.content == user_message)
            .unwrap_or(request.messages.len());
        for (index, message) in request.messages.iter().enumerate() {
            match index.cmp(&boundary) {
                Ordering::Less => composition.add_context(index, message),
                Ordering::Equal => composition.user_message = message.content.len(),
                Ordering::Greater => composition.add_turn_message(message),
            }
        }
        for tool in &request.tools {
            let bytes = schema_bytes(tool);
            if tool.name == LOAD_TOOLS {
                composition.deferred_tools = composition.deferred_tools.saturating_add(bytes);
            } else {
                composition.tool_schemas.push((tool.name.clone(), bytes));
            }
        }
        composition
    }

    fn add_context(&mut self, index: usize, message: &ChatMessage) {
        let bytes = message.content.len();
        let slot = if message.role == ChatRole::System && index == 0 {
            &mut self.system_prompt
        } else if message.role != ChatRole::System {
            &mut self.history
        } else if message.content.starts_with(PROJECT_INSTRUCTIONS_PREAMBLE) {
            &mut self.project_instructions
        } else if message.content.starts_with(ACTIVE_SKILLS_HEADING)
            || message.content.starts_with(SKILL_RECEIPTS_PREAMBLE)
        {
            &mut self.skills
        } else if message.content.starts_with(TRUSTED_CONTEXT_HEADING) {
            &mut self.runtime_context
        } else {
            &mut self.history
        };
        *slot = slot.saturating_add(bytes);
    }

    fn add_turn_message(&mut self, message: &ChatMessage) {
        if message.role == ChatRole::Tool {
            let bytes = message.content.len();
            let call = message
                .tool_call_id
                .as_deref()
                .and_then(|id| self.tool_activity.iter_mut().find(|call| call.id == id));
            if let Some(call) = call {
                call.bytes = call.bytes.saturating_add(bytes);
            } else {
                self.tool_activity
                    .push(ToolActivity::new("tool result", bytes));
            }
            return;
        }
        self.turn_notes = self.turn_notes.saturating_add(message.content.len());
        for call in &message.tool_calls {
            let arguments = call.arguments.to_string().len();
            self.tool_activity.push(ToolActivity {
                name: call.name.clone(),
                bytes: call.name.len().saturating_add(arguments),
                id: call.id.clone(),
            });
        }
    }

    /// Every byte this composition counts.
    #[must_use]
    pub fn total_bytes(&self) -> usize {
        [
            self.system_prompt,
            self.project_instructions,
            self.skills,
            self.runtime_context,
            self.history,
            self.user_message,
            self.turn_notes,
            self.deferred_tools,
            self.reply,
        ]
        .into_iter()
        .chain(self.tool_activity.iter().map(|call| call.bytes))
        .chain(self.tool_schemas.iter().map(|(_, bytes)| *bytes))
        .fold(0, usize::saturating_add)
    }
}

fn schema_bytes(tool: &ToolDefinition) -> usize {
    tool.name
        .len()
        .saturating_add(tool.description.len())
        .saturating_add(tool.input_schema.to_string().len())
}

#[cfg(test)]
mod tests {
    use crumb_llm::{ChatMessage, ChatRequest, ChatRole, ToolCall, ToolChoice, ToolDefinition};

    use super::RequestComposition;

    fn system(content: &str) -> ChatMessage {
        ChatMessage::text(ChatRole::System, content)
    }

    fn request(messages: Vec<ChatMessage>, tools: Vec<ToolDefinition>) -> ChatRequest {
        ChatRequest {
            model: "model".to_owned(),
            messages,
            tools,
            tool_choice: ToolChoice::Auto,
            max_output_tokens: None,
        }
    }

    #[test]
    fn sorts_each_message_into_its_source() {
        let instructions = format!("{}rules", super::PROJECT_INSTRUCTIONS_PREAMBLE);
        let skills = format!("{}skill", super::ACTIVE_SKILLS_HEADING);
        let runtime = format!("{}memory", super::TRUSTED_CONTEXT_HEADING);
        let mut call = ChatMessage::text(ChatRole::Assistant, "checking");
        call.tool_calls.push(ToolCall {
            id: "call-1".to_owned(),
            name: "read_file".to_owned(),
            arguments: serde_json::json!({"path": "a"}),
        });
        let messages = vec![
            system("base"),
            system(&instructions),
            system(&skills),
            system(&runtime),
            ChatMessage::text(ChatRole::User, "earlier"),
            ChatMessage::text(ChatRole::Assistant, "answer"),
            ChatMessage::text(ChatRole::User, "now"),
            call,
            ChatMessage::tool_result("call-1", "contents"),
        ];
        let tools = vec![ToolDefinition {
            name: "read_file".to_owned(),
            description: "Read".to_owned(),
            input_schema: serde_json::json!({}),
        }];
        let composition = RequestComposition::of_request(&request(messages, tools), "now");

        assert_eq!(composition.system_prompt, 4);
        assert_eq!(composition.project_instructions, instructions.len());
        assert_eq!(composition.skills, skills.len());
        assert_eq!(composition.runtime_context, runtime.len());
        assert_eq!(composition.history, "earlier".len() + "answer".len());
        assert_eq!(composition.user_message, 3);
        assert_eq!(composition.turn_notes, "checking".len());
        assert_eq!(composition.tool_activity.len(), 1);
        assert_eq!(composition.tool_activity[0].name, "read_file");
        let arguments = r#"{"path":"a"}"#.len();
        assert_eq!(
            composition.tool_activity[0].bytes,
            "read_file".len() + arguments + "contents".len()
        );
        assert_eq!(composition.tool_schemas, vec![("read_file".to_owned(), 15)]);
    }

    #[test]
    fn the_total_is_the_sum_of_the_sources() {
        let messages = vec![system("base"), ChatMessage::text(ChatRole::User, "hi")];
        let tools = vec![ToolDefinition {
            name: super::LOAD_TOOLS.to_owned(),
            description: "more".to_owned(),
            input_schema: serde_json::json!({}),
        }];
        let mut composition = RequestComposition::of_request(&request(messages, tools), "hi");
        composition.reply = 5;

        assert_eq!(composition.deferred_tools, "load_tools".len() + 4 + 2);
        assert_eq!(composition.tool_schemas, Vec::<(String, usize)>::new());
        assert_eq!(composition.total_bytes(), 4 + 2 + 16 + 5);
    }
}
