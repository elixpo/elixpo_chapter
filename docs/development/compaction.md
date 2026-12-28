# Conversation compaction

The native harness keeps completed turns verbatim in `crumb_harness::Conversation`
and sends them within a 24 KiB history budget. Compaction shortens that history.

## When it runs

- **Automatically**, after a turn, when the context estimate reaches 80% of the
  model's context window and the conversation holds more than three turns. The
  newest three turns stay verbatim. A notice follows the answer, for example
  `◇ Context was nearly full: 4 earlier turns replaced by a summary · actions and files are kept`.
- **On request**, with `/compact [focus]`. The newest turn stays verbatim; the
  optional focus is passed to the summary request as a hint.

## The summary

`crates/crumb-cli/src/compaction.rs` sends one request to the active provider
and model, without tools:

- the previous summary, if any, then the turns being removed, oldest first;
- every message redacted with `crumb_core::redact_sensitive_text` and cut to
  3 KB, the whole transcript to 24 KB (the newest turns are kept);
- a 700-token output budget and a 20-second timeout. The request runs on its
  own thread and runtime, so it never nests inside the turn's runtime.

The answer is redacted again and capped at `MAX_SUMMARY_BYTES` (4 KiB). It is
sent as a system message before the remaining turns, and its size comes out of
the history budget. It is saved with the conversation (redacted once more) when
`sessions.save_conversation` is on, so a resumed session keeps it.

## Failure

Any failure (no provider, an error, a timeout, a blank answer) falls back to
plain compaction: the older turns are dropped and the previous summary, if any,
stays. Action facts, artifact references and selected skills are never removed
by compaction, with or without a summary, and the turn itself is never blocked.

Rewinding past the compacted turns clears the summary, since it describes work
that was undone.
