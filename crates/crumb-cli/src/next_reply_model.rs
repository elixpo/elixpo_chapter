//! Model fallback for the predicted next reply.
//!
//! When next-prompt suggestions are on (`suggestions.next_prompt`, the
//! default; `CRUMB_SUGGESTIONS=off` turns them off), an agent turn that
//! finished cleanly and for which the local rules in [`crate::next_reply`]
//! found nothing sends one tiny background request to the router model: the
//! redacted, truncated last exchange, the changed files and check verdict, a
//! fixed system prompt, and a 40-token budget. A usable answer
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
use crumb_llm::{ChatEvent, ChatMessage, ChatRequest, ChatRole, LlmProvider, ToolChoice};

/// Longest share of the last user message sent, in bytes.
const MAX_REQUEST_BYTES: usize = 1_500;
/// Longest share of the last answer sent (its end), in bytes.
const MAX_ANSWER_BYTES: usize = 1_500;
/// Output budget: one short line.
const MAX_OUTPUT_TOKENS: u32 = 40;
/// Longest suggestion accepted, in characters.
const MAX_SUGGESTION_CHARS: usize = 80;
/// The whole request, retries included, gives up after this.
pub(crate) const REQUEST_TIMEOUT: Duration = Duration::from_secs(4);

/// Requests a composer repaint. Reedline does not export its signal type, so
/// the handle travels inside this closure; dropping it releases the handle.
pub(crate) type Repaint = Box<dyn Fn() + Send>;

const SYSTEM_PROMPT: &str = "You predict what a developer will type next to a coding \
assistant. Given their last message, the end of the assistant's answer, the files it changed and \
whether its checks failed, reply with only ONE short imperative next step the developer would \
plausibly type, such as: Run the tests / Commit these changes / Fix the remaining clippy warning. \
A few words, no quotes, no explanation. Never suggest pushing, publishing, merging, releasing, \
deploying, or granting permissions. If no next step is clearly likely, reply NONE.";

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
    if !crate::next_prompt::enabled(config)
        || crate::next_reply::has_prediction()
        || answer.trim().is_empty()
    {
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
        request: build_request(
            &route.model,
            request,
            answer,
            &crate::next_reply::last_turn_facts(),
        ),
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
        let suggestion = self.ask();
        finish(suggestion, self.generation);
    }

    fn ask(&self) -> Option<String> {
        let provider =
            crate::agent_runtime::native_chat_provider(&self.provider, &self.provider_config)
                .ok()?;
        ask(provider.as_ref(), self.request.clone(), REQUEST_TIMEOUT)
    }
}

/// Sends one suggestion request and waits up to `timeout` for the whole
/// reply. Tokens count as side usage (see [`usage`]); any failure is `None`.
pub(crate) fn ask(
    provider: &dyn LlmProvider,
    request: ChatRequest,
    timeout: Duration,
) -> Option<String> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .ok()?;
    let prompt_chars = request
        .messages
        .iter()
        .map(|message| message.content.len())
        .sum::<usize>();
    runtime.block_on(async {
        let collect = async {
            let mut stream = provider.chat_stream(request).await.ok()?;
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
        let (text, reported) = tokio::time::timeout(timeout, collect).await.ok()??;
        let (input, output) = reported.map_or_else(
            || (estimate_tokens(prompt_chars), estimate_tokens(text.len())),
            |usage| (usage.input_tokens, usage.output_tokens),
        );
        INPUT_TOKENS.fetch_add(input, Ordering::Relaxed);
        OUTPUT_TOKENS.fetch_add(output, Ordering::Relaxed);
        clean_suggestion(&text)
    })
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
pub(crate) fn build_request(
    model: &str,
    request: &str,
    answer: &str,
    facts: &crate::next_prompt::TurnFacts,
) -> ChatRequest {
    let request = head(&redact(request), MAX_REQUEST_BYTES);
    let answer = tail(&redact(answer), MAX_ANSWER_BYTES);
    let facts = redact(&facts.describe());
    ChatRequest {
        model: model.to_owned(),
        messages: vec![
            ChatMessage::text(ChatRole::System, SYSTEM_PROMPT),
            ChatMessage::text(
                ChatRole::User,
                format!(
                    "My last message:\n<<<\n{request}\n>>>\n\nThe end of the assistant's answer:\n<<<\n{answer}\n>>>\n\n{facts}\n\nMy most likely next step, or NONE:"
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
/// rambled, produced anything that does not look like a short reply, or
/// suggested granting permissions or shipping something.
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
        || !crate::next_prompt::allowed(text)
    {
        return None;
    }
    Some(text.to_owned())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::AtomicBool;

    use crumb_llm::{
        ChatStream, EmbeddingRequest, EmbeddingResponse, MockProvider, ModelInfo, ProviderFuture,
        TokenUsage,
    };

    use super::*;

    fn scripted(events: Vec<ChatEvent>) -> MockProvider {
        MockProvider::new(
            Vec::new(),
            events,
            EmbeddingResponse {
                vectors: Vec::new(),
                usage: TokenUsage::default(),
            },
        )
    }

    fn small_request() -> ChatRequest {
        build_request(
            "router",
            "fix the parser",
            "Fixed the parser.",
            &crate::next_prompt::TurnFacts::default(),
        )
    }

    /// A provider whose reply never arrives.
    struct Silent;

    impl LlmProvider for Silent {
        fn name(&self) -> &'static str {
            "silent"
        }

        fn list_models(&self) -> ProviderFuture<'_, Vec<ModelInfo>> {
            Box::pin(std::future::ready(Ok(Vec::new())))
        }

        fn chat_stream(&self, _request: ChatRequest) -> ProviderFuture<'_, Box<dyn ChatStream>> {
            Box::pin(std::future::pending())
        }

        fn embeddings(&self, _request: EmbeddingRequest) -> ProviderFuture<'_, EmbeddingResponse> {
            Box::pin(std::future::pending())
        }
    }

    #[test]
    fn the_model_answer_becomes_the_suggestion() {
        let provider = scripted(vec![
            ChatEvent::TextDelta("\"Run the".to_owned()),
            ChatEvent::TextDelta(" tests\"".to_owned()),
        ]);
        assert_eq!(
            ask(&provider, small_request(), REQUEST_TIMEOUT),
            Some("Run the tests".to_owned())
        );
        let declined = scripted(vec![ChatEvent::TextDelta("NONE".to_owned())]);
        assert_eq!(ask(&declined, small_request(), REQUEST_TIMEOUT), None);
        let shipping = scripted(vec![ChatEvent::TextDelta("Publish the crate".to_owned())]);
        assert_eq!(ask(&shipping, small_request(), REQUEST_TIMEOUT), None);
    }

    #[test]
    fn a_slow_model_is_dropped() {
        let started = std::time::Instant::now();
        assert_eq!(
            ask(&Silent, small_request(), Duration::from_millis(50)),
            None
        );
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn request_carries_the_exchange_with_a_small_budget() {
        let facts = crate::next_prompt::TurnFacts {
            changed_files: vec!["src/parser.rs".to_owned()],
            checks_failed: false,
        };
        let request = build_request("openai", "fix the parser", "Fixed. Run the tests?", &facts);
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
        assert!(user.contains("Changed files: src/parser.rs"));
        assert!(user.contains("Automatic checks: passed or not run"));
    }

    #[test]
    fn request_redacts_secrets() {
        let secret = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD";
        let facts = crate::next_prompt::TurnFacts::default();
        let request = build_request(
            "m",
            &format!("use OPENAI_API_KEY={secret}"),
            &format!("Saved {secret} to .env"),
            &facts,
        );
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
            clean_suggestion("  \"run the tests again\"  "),
            Some("run the tests again".to_owned())
        );
        // Shipping is never suggested.
        assert_eq!(clean_suggestion("commit and push"), None);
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
            "git push origin main",
            "Allow network access",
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
