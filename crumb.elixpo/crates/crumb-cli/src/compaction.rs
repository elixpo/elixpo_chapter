//! Model-written summaries for conversation compaction.
//!
//! When the context fills up, or the user runs `/compact`, older turns are
//! replaced by a short summary written by the active model. The request sends
//! only redacted, truncated turn text, and the answer is redacted again and
//! capped before it enters the history budget. Any failure (no provider, an
//! error, a timeout, an empty answer) falls back to plain compaction, which
//! still keeps every action fact, so a turn is never blocked or lost.
//!
//! When memory distillation is on (#647, phase 2), the same request also
//! asks for up to three candidate memories after a `MEMORY CANDIDATES:`
//! line. There is no second request. The candidates are split off before
//! the summary is stored, and the caller files them as proposals; anything
//! wrong with them is dropped without touching the compaction.

use std::sync::Arc;
use std::sync::mpsc;
use std::time::Duration;

use anyhow::Result;
use crumb_agent::{AgentConfig, ModelRoute};
use crumb_harness::{Conversation, MAX_SUMMARY_BYTES, SavedTurn, UsageRecorder};
use crumb_llm::{ChatEvent, ChatMessage, ChatRequest, ChatRole, LlmProvider, ToolChoice};
use crumb_memory::store::{
    COMPACTION_MEMORY_INSTRUCTION, IndexEntry, compaction_memory_prompt, split_compaction_answer,
};

/// Turns kept verbatim by automatic compaction.
pub(crate) const AUTO_KEEP_TURNS: usize = 3;
/// Turns kept verbatim by `/compact`.
pub(crate) const COMMAND_KEEP_TURNS: usize = 1;
/// Longest share of one message sent for summarising, in bytes.
const MAX_MESSAGE_BYTES: usize = 3_000;
/// Longest transcript sent for summarising, in bytes; the newest turns win.
const MAX_TRANSCRIPT_BYTES: usize = 24 * 1024;
/// Longest focus text accepted from `/compact <focus>`, in bytes.
const MAX_FOCUS_BYTES: usize = 300;
/// Output budget, about 2.8 KB of text: inside [`MAX_SUMMARY_BYTES`].
const MAX_OUTPUT_TOKENS: u32 = 700;
/// Output budget when memory candidates follow the summary: room for three
/// short JSON items after it.
const MAX_OUTPUT_TOKENS_WITH_MEMORY: u32 = 1_100;
/// The summary request gives up after this and compaction goes ahead without it.
pub(crate) const SUMMARY_TIMEOUT: Duration = Duration::from_secs(20);
const SHORTENED: &str = " […] ";

const SYSTEM_PROMPT: &str = "You compress the earlier part of a conversation between a developer \
and a terminal coding assistant so the assistant can continue the work. Write a concise summary in \
plain text: the user's goals, decisions made, files and commands involved, what was finished, and \
what is still open. Keep exact file paths and names. Do not invent details, do not include secrets \
or credentials, and do not address the user. Use at most 300 words.";

/// Runs `/compact [focus]`: summarises all but the newest turn now.
pub(crate) fn run_command(command: &str, context: &mut crate::InputContext<'_>) -> Result<()> {
    let focus = parse_focus(command);
    let turns = context
        .agent_runtime
        .as_ref()
        .map_or(0, crate::agent_runtime::AgentRuntime::conversation_turns);
    if turns <= COMMAND_KEEP_TURNS {
        writeln!(
            context.writer,
            "Nothing to compact yet: the conversation has fewer than two turns."
        )?;
        return Ok(());
    }
    let config = crate::load_effective_agent_config(context.cwd, context.writer)?;
    if let Some(reason) = context
        .agent_runtime
        .as_ref()
        .and_then(|runtime| runtime.run_pre_compact_hooks(&config, context.cwd, focus, false))
    {
        writeln!(
            context.writer,
            "Compaction cancelled by a pre_compact hook: {reason}"
        )?;
        return Ok(());
    }
    writeln!(context.writer, "◇ Summarising earlier turns…")?;
    context.writer.flush()?;
    let notice = context
        .agent_runtime
        .as_mut()
        .and_then(|runtime| runtime.compact_now(&config, context.cwd, focus));
    match notice {
        Some(notice) => writeln!(context.writer, "{}", notice.text())?,
        None => writeln!(context.writer, "Nothing was compacted.")?,
    }
    if let Some(memory) = context
        .agent_runtime
        .as_ref()
        .and_then(crate::agent_runtime::AgentRuntime::take_memory_notice)
    {
        writeln!(context.writer, "◇ {memory}")?;
    }
    Ok(())
}

/// The optional focus after `/compact`.
fn parse_focus(command: &str) -> Option<&str> {
    command
        .strip_prefix("/compact")
        .map(str::trim)
        .filter(|focus| !focus.is_empty())
}

/// What one compaction did, for the notice shown to the user.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct CompactionNotice {
    /// Turns removed from the verbatim history.
    pub(crate) turns: usize,
    /// Whether a model-written summary replaced them.
    pub(crate) summarised: bool,
    /// Whether the context limit triggered it, rather than `/compact`.
    pub(crate) automatic: bool,
}

impl CompactionNotice {
    pub(crate) fn text(self) -> String {
        let reason = if self.automatic {
            "Context was nearly full"
        } else {
            "Compacted"
        };
        let turns = if self.turns == 1 {
            "1 earlier turn".to_owned()
        } else {
            format!("{} earlier turns", self.turns)
        };
        if self.summarised {
            format!("◇ {reason}: {turns} replaced by a summary · actions and files are kept")
        } else {
            format!(
                "◇ {reason}: {turns} dropped (no summary available) · actions and files are kept"
            )
        }
    }
}

/// A provider and model to write summaries with.
pub(crate) struct Summariser {
    pub(crate) provider: Arc<dyn LlmProvider>,
    pub(crate) model: String,
    pub(crate) timeout: Duration,
    pub(crate) record: Option<UsageRecorder>,
}

impl Summariser {
    /// The summariser for `route`, if its provider can be built.
    pub(crate) fn for_route(config: &AgentConfig, route: &ModelRoute) -> Option<Self> {
        let provider_config = config.providers.get(&route.provider)?;
        let provider =
            crate::agent_runtime::native_chat_provider(&route.provider, provider_config).ok()?;
        Some(Self {
            provider,
            model: route.model.clone(),
            timeout: SUMMARY_TIMEOUT,
            record: None,
        })
    }
}

/// Compacts `conversation` down to its newest `keep` turns, replacing the
/// older ones with a summary when `summariser` can write one. Returns `None`
/// when there was nothing to compact.
#[cfg(test)]
pub(crate) fn compact(
    conversation: &mut Conversation,
    summariser: Option<&Summariser>,
    keep: usize,
    focus: Option<&str>,
    automatic: bool,
) -> Option<CompactionNotice> {
    compact_with_memory(conversation, summariser, (keep, focus, automatic), None)
        .map(|(notice, _)| notice)
}

/// Compacts like `compact`, and when `memory` holds the known entries, the same
/// summary request also asks for candidate memories. Returns the notice and
/// the raw candidate text (unparsed, unvalidated) for the caller to file as
/// proposals. The summary is stored without the candidate text.
pub(crate) fn compact_with_memory(
    conversation: &mut Conversation,
    summariser: Option<&Summariser>,
    (keep, focus, automatic): (usize, Option<&str>, bool),
    memory: Option<&[IndexEntry]>,
) -> Option<(CompactionNotice, Option<String>)> {
    let older = conversation.compactable_turns(keep);
    if older.is_empty() {
        return None;
    }
    let answer = summariser.and_then(|summariser| {
        let previous = conversation.summary();
        let request = match memory {
            Some(known) => build_memory_request(&summariser.model, previous, &older, focus, known),
            None => build_request(&summariser.model, previous, &older, focus),
        };
        request_text(
            Arc::clone(&summariser.provider),
            request,
            summariser.timeout,
            summariser.record.clone(),
        )
    });
    let (summary, candidates) = match answer.as_deref() {
        Some(text) if memory.is_some() => {
            let (summary, candidates) = split_compaction_answer(text);
            (clean_summary(summary), candidates.map(str::to_owned))
        }
        Some(text) => (clean_summary(text), None),
        None => (None, None),
    };
    let has_summary = summary.is_some();
    let turns = conversation.compact_history_keeping(keep, summary.as_deref());
    let notice = CompactionNotice {
        turns,
        summarised: has_summary,
        automatic,
    };
    Some((notice, candidates))
}

/// The summary request: the previous summary, then the older turns, all
/// redacted and truncated.
pub(crate) fn build_request(
    model: &str,
    previous: Option<&str>,
    turns: &[SavedTurn],
    focus: Option<&str>,
) -> ChatRequest {
    chat_request(
        model,
        SYSTEM_PROMPT.to_owned(),
        summary_prompt(previous, turns, focus),
        MAX_OUTPUT_TOKENS,
    )
}

/// The summary request with the memory candidates asked for after it: the
/// same transcript, plus the known entries so the model can skip them.
pub(crate) fn build_memory_request(
    model: &str,
    previous: Option<&str>,
    turns: &[SavedTurn],
    focus: Option<&str>,
    known: &[IndexEntry],
) -> ChatRequest {
    let mut prompt = summary_prompt(previous, turns, focus);
    prompt.push_str("\n\n");
    prompt.push_str(&compaction_memory_prompt(known));
    chat_request(
        model,
        format!("{SYSTEM_PROMPT} {COMPACTION_MEMORY_INSTRUCTION}"),
        prompt,
        MAX_OUTPUT_TOKENS_WITH_MEMORY,
    )
}

fn chat_request(model: &str, system: String, prompt: String, max_output: u32) -> ChatRequest {
    ChatRequest {
        model: model.to_owned(),
        messages: vec![
            ChatMessage::text(ChatRole::System, system),
            ChatMessage::text(ChatRole::User, prompt),
        ],
        tools: Vec::new(),
        tool_choice: ToolChoice::None,
        max_output_tokens: Some(max_output),
    }
}

fn summary_prompt(previous: Option<&str>, turns: &[SavedTurn], focus: Option<&str>) -> String {
    let mut transcript = Vec::new();
    let mut used = 0_usize;
    for turn in turns.iter().rev() {
        let entry = format!(
            "User:\n{}\n\nAssistant:\n{}",
            shorten(&redact(&turn.user), MAX_MESSAGE_BYTES),
            shorten(&redact(&turn.assistant), MAX_MESSAGE_BYTES)
        );
        if used.saturating_add(entry.len()) > MAX_TRANSCRIPT_BYTES && !transcript.is_empty() {
            break;
        }
        used = used.saturating_add(entry.len());
        transcript.push(entry);
    }
    transcript.reverse();
    let mut prompt = String::new();
    if let Some(previous) = previous.map(redact).filter(|text| !text.is_empty()) {
        prompt.push_str("Summary of even earlier turns:\n<<<\n");
        prompt.push_str(&previous);
        prompt.push_str("\n>>>\n\n");
    }
    prompt.push_str("Turns to summarise, oldest first:\n<<<\n");
    prompt.push_str(&transcript.join("\n\n---\n\n"));
    prompt.push_str("\n>>>\n\n");
    if let Some(focus) = focus
        .map(|focus| shorten(&redact(focus), MAX_FOCUS_BYTES))
        .filter(|focus| !focus.is_empty())
    {
        prompt.push_str("Pay particular attention to: ");
        prompt.push_str(&focus);
        prompt.push_str("\n\n");
    }
    prompt.push_str("Write the summary now, folding in the earlier summary if there is one.");
    prompt
}

/// Runs `request` on its own thread and runtime, so it works whether or not
/// the caller is inside a Tokio runtime, and gives up after `timeout`.
/// Returns the model's text as written, without redaction or shortening:
/// summaries go through [`clean_summary`], and memory candidates through
/// the store's secret scanner, which refuses instead of masking.
pub(crate) fn request_text(
    provider: Arc<dyn LlmProvider>,
    request: ChatRequest,
    timeout: Duration,
    record: Option<UsageRecorder>,
) -> Option<String> {
    let model = request.model.clone();
    let (sender, receiver) = mpsc::channel();
    std::thread::Builder::new()
        .name("crumb-compact".to_owned())
        .spawn(move || {
            let text = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .ok()
                .and_then(|runtime| {
                    runtime.block_on(async {
                        let collect = async {
                            let mut stream = provider.chat_stream(request).await.ok()?;
                            let mut text = String::new();
                            while let Some(event) = stream.next().await.ok()? {
                                match event {
                                    ChatEvent::TextDelta(delta) => text.push_str(&delta),
                                    ChatEvent::Usage(usage) => {
                                        if let Some(record) = &record {
                                            record(&model, usage);
                                        }
                                    }
                                    _ => {}
                                }
                            }
                            Some(text)
                        };
                        tokio::time::timeout(timeout, collect).await.ok().flatten()
                    })
                });
            // The receiver may have given up already; nothing to do then.
            let _ = sender.send(text);
        })
        .ok()?;
    receiver
        .recv_timeout(timeout.saturating_add(Duration::from_secs(1)))
        .ok()
        .flatten()
}

/// Redacts and bounds a model-written summary; blank answers are rejected.
pub(crate) fn clean_summary(text: &str) -> Option<String> {
    let text = redact(text);
    if text.is_empty() {
        return None;
    }
    Some(shorten(&text, MAX_SUMMARY_BYTES))
}

fn redact(text: &str) -> String {
    crumb_core::redact_sensitive_text(text.trim())
        .0
        .trim()
        .to_owned()
}

/// Keeps the head and tail of `text` within `max` bytes.
fn shorten(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_owned();
    }
    let budget = max.saturating_sub(SHORTENED.len());
    let mut head = budget.div_ceil(2);
    while !text.is_char_boundary(head) {
        head -= 1;
    }
    let mut tail = text.len() - budget / 2;
    while !text.is_char_boundary(tail) {
        tail += 1;
    }
    format!("{}{SHORTENED}{}", &text[..head], &text[tail..])
}

#[cfg(test)]
mod tests {
    use std::num::NonZeroUsize;
    use std::sync::Arc;
    use std::time::Duration;

    use crumb_harness::{Conversation, ConversationSnapshot, MAX_SUMMARY_BYTES, SavedTurn};
    use crumb_llm::{
        ChatEvent, ChatRole, EmbeddingResponse, FinishReason, MockProvider, ProviderError,
        ProviderErrorKind, TokenUsage,
    };

    use super::{
        AUTO_KEEP_TURNS, COMMAND_KEEP_TURNS, CompactionNotice, Summariser, build_memory_request,
        build_request, clean_summary, compact, compact_with_memory, parse_focus, shorten,
    };

    const TOKEN: &str = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

    fn conversation(turns: usize) -> Conversation {
        Conversation::restore(
            NonZeroUsize::new(20).expect("non-zero"),
            ConversationSnapshot {
                turns: (1..=turns)
                    .map(|index| SavedTurn {
                        user: format!("request {index}"),
                        assistant: format!("answer {index}"),
                    })
                    .collect(),
                action_facts: vec!["created src/lib.rs".to_owned()],
                ..ConversationSnapshot::default()
            },
        )
    }

    fn summariser(events: Vec<ChatEvent>) -> Summariser {
        Summariser {
            provider: Arc::new(MockProvider::new(
                Vec::new(),
                events,
                EmbeddingResponse {
                    vectors: Vec::new(),
                    usage: TokenUsage::default(),
                },
            )),
            model: "test-model".to_owned(),
            timeout: Duration::from_secs(5),
            record: None,
        }
    }

    #[test]
    fn a_scripted_summary_replaces_the_older_turns() {
        let mut conversation = conversation(5);
        let summariser = summariser(vec![
            ChatEvent::TextDelta("The user is building ".to_owned()),
            ChatEvent::TextDelta(format!("a parser.\nPushed with {TOKEN}.")),
            ChatEvent::Finished(FinishReason::Stop),
        ]);
        let notice = compact(
            &mut conversation,
            Some(&summariser),
            AUTO_KEEP_TURNS,
            None,
            true,
        )
        .expect("compacted");
        assert_eq!(
            notice,
            CompactionNotice {
                turns: 2,
                summarised: true,
                automatic: true,
            }
        );
        assert_eq!(conversation.len(), AUTO_KEEP_TURNS);
        let summary = conversation.summary().expect("summary");
        assert!(summary.starts_with("The user is building a parser.\n"));
        assert!(!summary.contains(TOKEN));
        let snapshot = conversation.snapshot();
        assert_eq!(snapshot.action_facts, vec!["created src/lib.rs".to_owned()]);
        assert_eq!(snapshot.turns[0].user, "request 3");
    }

    #[test]
    fn the_summary_request_reports_its_tokens() {
        let used = TokenUsage {
            input_tokens: 100,
            cached_input_tokens: 60,
            output_tokens: 7,
        };
        let recorded = Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = Arc::clone(&recorded);
        let mut summariser = summariser(vec![
            ChatEvent::TextDelta("Summary.".to_owned()),
            ChatEvent::Usage(used),
            ChatEvent::Finished(FinishReason::Stop),
        ]);
        summariser.record = Some(Arc::new(move |model: &str, used: TokenUsage| {
            log.lock()
                .expect("usage lock")
                .push((model.to_owned(), used));
        }));
        compact(
            &mut conversation(5),
            Some(&summariser),
            AUTO_KEEP_TURNS,
            None,
            true,
        )
        .expect("compacted");
        assert_eq!(
            *recorded.lock().expect("usage lock"),
            vec![("test-model".to_owned(), used)]
        );
    }

    #[test]
    fn a_failed_summary_still_compacts_and_keeps_action_facts() {
        let mut conversation = conversation(4);
        let failing = Summariser {
            provider: Arc::new(
                MockProvider::new(
                    Vec::new(),
                    Vec::new(),
                    EmbeddingResponse {
                        vectors: Vec::new(),
                        usage: TokenUsage::default(),
                    },
                )
                .with_failure(ProviderError::new(
                    ProviderErrorKind::Unavailable,
                    "offline",
                    false,
                )),
            ),
            model: "test-model".to_owned(),
            timeout: Duration::from_secs(5),
            record: None,
        };
        let notice = compact(
            &mut conversation,
            Some(&failing),
            COMMAND_KEEP_TURNS,
            None,
            false,
        )
        .expect("compacted");
        assert!(!notice.summarised);
        assert_eq!(notice.turns, 3);
        assert_eq!(conversation.summary(), None);
        assert_eq!(
            conversation.snapshot().action_facts,
            vec!["created src/lib.rs".to_owned()]
        );

        // A blank answer counts as a failure too, and no provider at all works.
        let mut conversation = self::conversation(3);
        let blank = summariser(vec![ChatEvent::TextDelta("   ".to_owned())]);
        let notice = compact(&mut conversation, Some(&blank), 1, None, true).expect("compacted");
        assert!(!notice.summarised);
        let notice = compact(&mut self::conversation(3), None, 1, None, true).expect("compacted");
        assert!(!notice.summarised);
    }

    #[test]
    fn nothing_to_compact_is_reported_as_none() {
        let mut conversation = conversation(1);
        assert_eq!(
            compact(&mut conversation, None, COMMAND_KEEP_TURNS, None, false),
            None
        );
        assert_eq!(conversation.len(), 1);
    }

    #[test]
    fn the_request_is_redacted_bounded_and_carries_the_focus() {
        let turns = vec![
            SavedTurn {
                user: "first request".to_owned(),
                assistant: "x".repeat(10_000),
            },
            SavedTurn {
                user: format!("push with {TOKEN}"),
                assistant: "second answer".to_owned(),
            },
        ];
        let request = build_request(
            "test-model",
            Some("Earlier: set up CI."),
            &turns,
            Some("the release checklist"),
        );
        assert_eq!(request.model, "test-model");
        assert_eq!(request.messages[0].role, ChatRole::System);
        let prompt = &request.messages[1].content;
        assert!(!prompt.contains(TOKEN));
        assert!(prompt.contains("Earlier: set up CI."));
        assert!(prompt.contains("Pay particular attention to: the release checklist"));
        assert!(
            prompt.find("first request").expect("first")
                < prompt.find("second answer").expect("second")
        );
        assert!(prompt.len() < 8_000);
    }

    #[test]
    fn summaries_are_capped_and_blank_ones_rejected() {
        assert_eq!(clean_summary("  \n "), None);
        let long = clean_summary(&"word ".repeat(MAX_SUMMARY_BYTES)).expect("summary");
        assert!(long.len() <= MAX_SUMMARY_BYTES);
        assert_eq!(shorten("short", 10), "short");
        assert!(shorten(&"🦀".repeat(50), 21).len() <= 21);
    }

    #[test]
    fn the_command_takes_an_optional_focus() {
        assert_eq!(parse_focus("/compact"), None);
        assert_eq!(parse_focus("/compact   "), None);
        assert_eq!(
            parse_focus("/compact the failing tests"),
            Some("the failing tests")
        );
    }

    #[test]
    fn the_notice_says_what_happened() {
        let notice = CompactionNotice {
            turns: 1,
            summarised: true,
            automatic: false,
        };
        assert_eq!(
            notice.text(),
            "◇ Compacted: 1 earlier turn replaced by a summary · actions and files are kept"
        );
        let notice = CompactionNotice {
            turns: 4,
            summarised: false,
            automatic: true,
        };
        assert!(
            notice
                .text()
                .starts_with("◇ Context was nearly full: 4 earlier turns dropped")
        );
    }

    fn memory_store() -> (
        tempfile::TempDir,
        crumb_memory::store::EntryStore,
        crumb_memory::store::ProjectId,
    ) {
        let directory = tempfile::tempdir().expect("tempdir");
        let store =
            crumb_memory::store::EntryStore::new(directory.path().join("home/.crumb/memory"));
        let project = crumb_memory::store::ProjectId::from_remote_url(
            "https://github.com/elixpo/crumb.elixpo",
        )
        .expect("project");
        (directory, store, project)
    }

    #[test]
    fn compaction_also_files_candidate_memories_from_the_same_answer() {
        use crate::memory_proposals::{CompactionMemory, SessionMemory};
        use crumb_memory::store::{EntryScope, EntryStatus};

        let (_directory, store, project) = memory_store();
        let memory = CompactionMemory::with_store(store.clone(), project.clone())
            .expect("distillation is on by default");
        let session = SessionMemory::default();
        session.mark_tainted();
        let candidates = r#"[{"type": "decision", "summary": "Imports always arrive as proposals"},
            {"type": "rule", "summary": "Run cargo fmt before committing"},
            {"type": "fact", "summary": "Third"}, {"type": "fact", "summary": "Fourth is over the cap"}]"#;
        let summariser = summariser(vec![
            ChatEvent::TextDelta("The user is adding memory import.\n\n".to_owned()),
            ChatEvent::TextDelta(format!("MEMORY CANDIDATES:\n{candidates}")),
            ChatEvent::Finished(FinishReason::Stop),
        ]);
        let mut conversation = conversation(5);
        let (notice, answer) = compact_with_memory(
            &mut conversation,
            Some(&summariser),
            (AUTO_KEEP_TURNS, None, true),
            Some(memory.known()),
        )
        .expect("compacted");
        assert!(notice.summarised);
        let summary = conversation.summary().expect("summary");
        assert_eq!(summary, "The user is adding memory import.");
        assert!(!summary.contains("MEMORY CANDIDATES"));

        let (proposed, accepted) = memory.save(&answer.expect("candidates"), &session);
        assert_eq!((proposed, accepted), (3, 0), "at most three per compaction");
        let scope = EntryScope::Project(project);
        assert_eq!(store.list(&scope).expect("list").entries.len(), 0);
        let proposals = store.proposals(&scope).expect("proposals").entries;
        assert_eq!(proposals.len(), 3);
        assert!(proposals.iter().all(|proposal| {
            proposal.status == EntryStatus::Proposed && proposal.provenance.tainted
        }));
        let notice = session.take_notice().expect("notice");
        assert!(notice.contains("3 memory proposals"), "{notice}");
    }

    #[test]
    fn memory_failures_never_break_compaction() {
        use crate::memory_proposals::{CompactionMemory, SessionMemory};

        // Unparseable candidates: the summary is kept, nothing is filed.
        let (_directory, store, project) = memory_store();
        let memory = CompactionMemory::with_store(store.clone(), project.clone()).expect("on");
        let garbage = summariser(vec![
            ChatEvent::TextDelta("Summary.\nMEMORY CANDIDATES: not json at all".to_owned()),
            ChatEvent::Finished(FinishReason::Stop),
        ]);
        let mut conversation = conversation(4);
        let (notice, answer) = compact_with_memory(
            &mut conversation,
            Some(&garbage),
            (COMMAND_KEEP_TURNS, None, false),
            Some(memory.known()),
        )
        .expect("compacted");
        assert!(notice.summarised);
        assert_eq!(conversation.summary(), Some("Summary."));
        let session = SessionMemory::default();
        assert_eq!(memory.save(&answer.expect("text"), &session), (0, 0));

        // A failed request still compacts, and returns no candidates.
        let failing = Summariser {
            provider: Arc::new(
                MockProvider::new(
                    Vec::new(),
                    Vec::new(),
                    EmbeddingResponse {
                        vectors: Vec::new(),
                        usage: TokenUsage::default(),
                    },
                )
                .with_failure(ProviderError::new(
                    ProviderErrorKind::Unavailable,
                    "offline",
                    false,
                )),
            ),
            model: "test-model".to_owned(),
            timeout: Duration::from_secs(5),
            record: None,
        };
        let mut conversation = self::conversation(4);
        let (notice, answer) = compact_with_memory(
            &mut conversation,
            Some(&failing),
            (COMMAND_KEEP_TURNS, None, false),
            Some(memory.known()),
        )
        .expect("compacted");
        assert!(!notice.summarised);
        assert_eq!(notice.turns, 3);
        assert_eq!(answer, None);

        // A store that cannot be written drops the candidates quietly.
        let directory = tempfile::tempdir().expect("tempdir");
        let blocked = directory.path().join("memory");
        std::fs::write(&blocked, "not a folder").expect("file");
        let broken =
            CompactionMemory::with_store(crumb_memory::store::EntryStore::new(&blocked), project)
                .expect("settings fall back to the defaults");
        let answer = r#"[{"type": "fact", "summary": "Never saved"}]"#;
        assert_eq!(broken.save(answer, &session), (0, 0));

        // Turning distillation off skips the step entirely.
        let mut settings = store.settings().expect("settings");
        settings.distill_on_exit = false;
        store.save_settings(&settings).expect("save");
        assert!(
            CompactionMemory::with_store(
                store,
                crumb_memory::store::ProjectId::from_remote_url(
                    "https://github.com/elixpo/crumb.elixpo"
                )
                .expect("project")
            )
            .is_none()
        );
    }

    #[test]
    fn the_memory_request_asks_for_candidates_in_the_same_call() {
        let turns = vec![SavedTurn {
            user: "add import".to_owned(),
            assistant: "done".to_owned(),
        }];
        let plain = build_request("model", None, &turns, None);
        let request = build_memory_request("model", None, &turns, None, &[]);
        assert!(request.messages[0].content.contains("MEMORY CANDIDATES:"));
        assert!(request.messages[1].content.contains("Known memory entries"));
        assert!(request.max_output_tokens > plain.max_output_tokens);
        assert!(!plain.messages[0].content.contains("MEMORY CANDIDATES:"));
    }
}
