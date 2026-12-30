//! Opt-in model fallback for the predicted next reply.
//!
//! With `CRUMB_SUGGESTIONS=model`, an agent turn that finished cleanly and for
//! which the local rules in [`crate::next_reply`] found nothing sends one tiny
//! background request to the active provider: the redacted, truncated last
//! exchange, a fixed system prompt, and a 24-token budget. A usable answer
//! fills the empty-composer suggestion, but only while no newer event (a
//! submission, a shell command, a keystroke, another turn) has superseded it.
//!
//! The request never blocks the prompt: it runs on its own thread with a hard
//! timeout, and every failure simply means no suggestion. Reedline repaints the
//! composer when the reply lands through reedline's repaint signal. Reedline
//! polls for input instead of blocking only while another handle to that
//! signal exists, so the handle is held only while a request is in flight and
//! an idle prompt still blocks on input.

use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use crumb_agent::{AgentConfig, ProviderConfig};
use crumb_harness_dsh::RunResult;
use crumb_llm::{ChatEvent, ChatMessage, ChatRequest, ChatRole, ToolChoice};

/// Longest share of the last user message sent, in bytes.
const MAX_REQUEST_BYTES: usize = 1_500;
/// Longest share of the last answer sent (its end), in bytes.
const MAX_ANSWER_BYTES: usize = 2_000;
/// Output budget: one short line.
const MAX_OUTPUT_TOKENS: u32 = 24;
/// Longest suggestion accepted, in characters.
const MAX_SUGGESTION_CHARS: usize = 80;
/// The whole request, retries included, gives up after this.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(4);

/// Requests a composer repaint. Reedline does not export its signal type, so
/// the handle travels inside this closure; dropping it releases the handle.
pub(crate) type Repaint = Box<dyn Fn() + Send>;

const SYSTEM_PROMPT: &str = "You predict what a developer will type next to a terminal coding \
assistant. Given their last message and the assistant's answer, reply with only the single most \
likely next message from the user: a few words, at most one short sentence, no quotes, no \
explanation. If no reply is clearly likely, reply NONE.";

/// Shared between the terminal thread and request threads.
struct State {
    /// Bumped by every event that makes an in-flight answer stale.
    generation: u64,
    /// Requests still running.
    in_flight: usize,
    /// Repaint handle for the composer, held only while requests run.
    repaint: Option<Repaint>,
}

static STATE: Mutex<State> = Mutex::new(State {
    generation: 0,
    in_flight: 0,
    repaint: None,
});
static INPUT_TOKENS: AtomicU64 = AtomicU64::new(0);
static OUTPUT_TOKENS: AtomicU64 = AtomicU64::new(0);

fn state() -> std::sync::MutexGuard<'static, State> {
    STATE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn enabled() -> bool {
    std::env::var("CRUMB_SUGGESTIONS").is_ok_and(|value| value.trim().eq_ignore_ascii_case("model"))
}

/// Makes any in-flight answer stale: the user typed, submitted, or something
/// newer than the last turn happened.
pub(crate) fn invalidate() {
    let mut state = state();
    state.generation = state.generation.wrapping_add(1);
}

/// Lends the composer's repaint handle to running requests, so a late answer
/// shows without a keypress. Dropped at once when nothing is in flight, which
/// keeps reedline blocking on input instead of polling.
pub(crate) fn attach_repaint(repaint: Repaint) {
    let mut state = state();
    if state.in_flight > 0 {
        state.repaint = Some(repaint);
    }
}

/// Provider-reported (or estimated) tokens spent on suggestions so far.
pub(crate) fn usage() -> (u64, u64) {
    (
        INPUT_TOKENS.load(Ordering::Relaxed),
        OUTPUT_TOKENS.load(Ordering::Relaxed),
    )
}

/// Asks the model for a next reply after a successful turn (`result` is
/// `None` for any other), in the background, when enabled and the local rules
/// found nothing.
pub(crate) fn after_turn(request: &str, result: Option<&RunResult>, config: &AgentConfig) {
    let Some(answer) = result.map(|result| result.final_response.as_str()) else {
        return;
    };
    if !enabled() || crate::next_reply::has_prediction() || answer.trim().is_empty() {
        return;
    }
    let Some(route) = crate::selected_text_route(config) else {
        return;
    };
    let Some(provider_config) = config.providers.get(&route.provider).cloned() else {
        return;
    };
    let job = Job {
        provider: route.provider.clone(),
        provider_config,
        request: build_request(&route.model, request, answer),
        generation: begin(),
    };
    if std::thread::Builder::new()
        .name("crumb-suggest".to_owned())
        .spawn(move || job.run())
        .is_err()
    {
        finish(None, u64::MAX);
    }
}

struct Job {
    provider: String,
    provider_config: ProviderConfig,
    request: ChatRequest,
    generation: u64,
}

impl Job {
    fn run(self) {
        let suggestion = self.ask().and_then(|text| clean_suggestion(&text));
        finish(suggestion, self.generation);
    }

    fn ask(&self) -> Option<String> {
        let provider =
            crate::agent_runtime::native_chat_provider(&self.provider, &self.provider_config)
                .ok()?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .ok()?;
        let prompt_chars = self
            .request
            .messages
            .iter()
            .map(|message| message.content.len())
            .sum::<usize>();
        runtime.block_on(async {
            let collect = async {
                let mut stream = provider.chat_stream(self.request.clone()).await.ok()?;
                let mut text = String::new();
                let mut reported = None;
                while let Some(event) = stream.next().await.ok()? {
                    match event {
                        ChatEvent::TextDelta(delta) => text.push_str(&delta),
                        ChatEvent::Usage(usage) => reported = Some(usage),
                        _ => {}
                    }
                }
                Some((text, reported))
            };
            let (text, reported) = tokio::time::timeout(REQUEST_TIMEOUT, collect)
                .await
                .ok()??;
            let (input, output) = reported.map_or_else(
                || (estimate_tokens(prompt_chars), estimate_tokens(text.len())),
                |usage| (usage.input_tokens, usage.output_tokens),
            );
            INPUT_TOKENS.fetch_add(input, Ordering::Relaxed);
            OUTPUT_TOKENS.fetch_add(output, Ordering::Relaxed);
            Some(text)
        })
    }
}

fn estimate_tokens(bytes: usize) -> u64 {
    u64::try_from(bytes.div_ceil(4)).unwrap_or(u64::MAX)
}

/// Registers a request and returns the generation its answer must match.
fn begin() -> u64 {
    let mut state = state();
    state.in_flight += 1;
    state.generation
}

/// Ends a request: shows `suggestion` if nothing newer happened since
/// `generation`, and releases the repaint handle once no request is left.
fn finish(suggestion: Option<String>, generation: u64) {
    let mut state = state();
    state.in_flight = state.in_flight.saturating_sub(1);
    if let Some(suggestion) = suggestion
        && accepts(&state, generation)
    {
        crate::next_reply::offer(suggestion);
        if let Some(repaint) = &state.repaint {
            repaint();
        }
    }
    if state.in_flight == 0 {
        state.repaint = None;
    }
}

fn accepts(state: &State, generation: u64) -> bool {
    state.generation == generation
}

/// The chat request for one prediction, with secrets redacted.
fn build_request(model: &str, request: &str, answer: &str) -> ChatRequest {
    let request = head(&redact(request), MAX_REQUEST_BYTES);
    let answer = tail(&redact(answer), MAX_ANSWER_BYTES);
    ChatRequest {
        model: model.to_owned(),
        messages: vec![
            ChatMessage::text(ChatRole::System, SYSTEM_PROMPT),
            ChatMessage::text(
                ChatRole::User,
                format!(
                    "My last message:\n<<<\n{request}\n>>>\n\nThe assistant's answer:\n<<<\n{answer}\n>>>\n\nMy most likely next message, or NONE:"
                ),
            ),
        ],
        tools: Vec::new(),
        tool_choice: ToolChoice::None,
        max_output_tokens: Some(MAX_OUTPUT_TOKENS),
    }
}

fn redact(text: &str) -> String {
    crumb_core::redact_sensitive_text(text.trim()).0
}

/// The first `max` bytes of `text`, cut at a character boundary.
fn head(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_owned();
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", text[..end].trim_end())
}

/// The last `max` bytes of `text`, cut at a character boundary. The end of an
/// answer is where its question or conclusion usually sits.
fn tail(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_owned();
    }
    let mut start = text.len() - max;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!("…{}", text[start..].trim_start())
}

/// The model output as a one-line suggestion, or `None` when it declined,
/// rambled, or produced anything that does not look like a short reply.
fn clean_suggestion(output: &str) -> Option<String> {
    let mut text = output.trim();
    for prefix in ["User:", "user:", "Next message:", "Reply:"] {
        if let Some(rest) = text.strip_prefix(prefix) {
            text = rest.trim_start();
        }
    }
    let quotes = ['"', '\'', '`', '“', '”', '‘', '’'];
    let text = text
        .trim_matches(|character: char| quotes.contains(&character) || character.is_whitespace());
    let bare = text.trim_end_matches(['.', '!']).trim();
    if text.is_empty()
        || bare.eq_ignore_ascii_case("none")
        || text.contains(['\n', '\r'])
        || text.chars().any(char::is_control)
        || text.chars().count() > MAX_SUGGESTION_CHARS
    {
        return None;
    }
    Some(text.to_owned())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::AtomicBool;

    use super::*;

    #[test]
    fn request_carries_the_exchange_with_a_small_budget() {
        let request = build_request("openai", "fix the parser", "Fixed. Run the tests?");
        assert_eq!(request.model, "openai");
        assert_eq!(request.max_output_tokens, Some(MAX_OUTPUT_TOKENS));
        assert_eq!(request.tools, Vec::new());
        assert_eq!(request.tool_choice, ToolChoice::None);
        assert_eq!(request.messages.len(), 2);
        assert_eq!(request.messages[0].role, ChatRole::System);
        assert!(request.messages[0].content.contains("NONE"));
        let user = &request.messages[1].content;
        assert!(user.contains("fix the parser"));
        assert!(user.contains("Fixed. Run the tests?"));
    }

    #[test]
    fn request_redacts_secrets() {
        let secret = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD";
        let request = build_request("m", &format!("use OPENAI_API_KEY={secret}"), "ok");
        assert!(!request.messages[1].content.contains(secret));
    }

    #[test]
    fn long_text_is_truncated_on_char_boundaries() {
        let request = "é".repeat(2_000);
        let kept = head(&request, MAX_REQUEST_BYTES);
        assert!(kept.len() <= MAX_REQUEST_BYTES + '…'.len_utf8());
        assert!(kept.ends_with('…'));
        let answer = format!("{}Should I commit?", "ü".repeat(3_000));
        let kept = tail(&answer, MAX_ANSWER_BYTES);
        assert!(kept.len() <= MAX_ANSWER_BYTES + '…'.len_utf8());
        assert!(kept.starts_with('…') && kept.ends_with("Should I commit?"));
        assert_eq!(head("short", 10), "short");
        assert_eq!(tail("short", 10), "short");
    }

    #[test]
    fn output_is_cleaned_or_rejected() {
        assert_eq!(
            clean_suggestion("  \"commit and push\"  "),
            Some("commit and push".to_owned())
        );
        assert_eq!(
            clean_suggestion("`cargo test`"),
            Some("cargo test".to_owned())
        );
        assert_eq!(
            clean_suggestion("User: “open a PR”"),
            Some("open a PR".to_owned())
        );
        for rejected in [
            "",
            "  ",
            "NONE",
            "none.",
            "\"NONE\"",
            "first line\nsecond line",
            &"word ".repeat(30),
        ] {
            assert_eq!(clean_suggestion(rejected), None, "{rejected:?}");
        }
    }

    #[test]
    fn stale_generations_are_rejected() {
        let state = State {
            generation: 7,
            in_flight: 1,
            repaint: None,
        };
        assert!(accepts(&state, 7));
        assert!(!accepts(&state, 6));
    }

    #[test]
    fn invalidation_makes_a_running_request_stale() {
        // The process-wide state is shared with other tests only through
        // this function, so exercise it in one test.
        let generation = begin();
        assert!(accepts(&state(), generation));
        invalidate();
        assert!(!accepts(&state(), generation));
        let painted = Arc::new(AtomicBool::new(false));
        let repaint = |painted: &Arc<AtomicBool>| -> Repaint {
            let painted = Arc::clone(painted);
            Box::new(move || painted.store(true, Ordering::Relaxed))
        };
        attach_repaint(repaint(&painted));
        finish(Some("stale".to_owned()), generation);
        assert!(
            !painted.load(Ordering::Relaxed),
            "a stale answer must not repaint"
        );
        assert!(
            state().repaint.is_none(),
            "the handle is released when idle"
        );
        attach_repaint(repaint(&painted));
        assert!(
            state().repaint.is_none(),
            "nothing in flight keeps no handle"
        );
    }
}
