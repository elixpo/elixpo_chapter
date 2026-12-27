# Context breakdown

`/context` starts with what fills the model context window, by source, then
lists the inline reference syntax and the session's attached references.

```
◆ Context usage (estimated)
  41.2k / 128.0k tokens · 32% used
  System prompt            ━───────── 1.3k   1%
  Project instructions     ━─────────  410  <1%
  Tool schemas (loaded)    ━───────── 9.8k   7%
  Conversation             ━───────── 6.1k   4%
  Tool calls and results   ━━──────── 23.6k  18%
  Free space               ━━━━━━━─── 86.8k  67%
  Cached: 45% of this session's prompt tokens
  Largest items
    read_file call and result          12.3k
  Estimated at 4 bytes per token from the last request, scaled to the footer total.
```
## Sources

The native harness measures every model request it sends
(`crumb_harness::RequestComposition`, in `crates/crumb-harness/src/composition.rs`).
The sizes are the bytes of the request as sent, after older tool results were
shortened. `/context` shows the last request of the last turn:

| Row | What it counts |
| --- | --- |
| System prompt | Crumb's base system prompt and the selected persona |
| Project instructions | `AGENTS.md` / `CLAUDE.md` files and their preamble |
| Memory | approved memory sent as trusted runtime context |
| Runtime context | the rest of the trusted runtime context (workspace, session facts, background jobs) |
| Skills | active skill instructions and retained skill receipts |
| Tool schemas (loaded) | the tool definitions offered with the request |
| Tool schemas (deferred) | the `load_tools` schema, which lists the tools held back |
| Attached references | `@file:` and `@folder:` sections of the user message |
| Conversation | earlier turns, the compaction summary, action facts, the user message and the reply |
| Tool calls and results | this turn's tool calls, their results, and the notes between tool rounds |
| Not in last request | see below |

Images are not counted.

## How the numbers add up

Bytes become tokens at 4 bytes per token, the estimate the runtime uses for
compaction. The rows are then scaled to the provider-reported size of the
request, when the provider reports one, and they add up exactly to the
footer's context total:

- The footer keeps the session's largest request until compaction, and when
  the provider reports no usage it adds an estimate per turn. When it is
  larger than the last request, the difference is the "Not in last request"
  row.
- When the footer is smaller than the last request, the rows are scaled down
  to it.

Free space is the context window minus the footer total. The cached share is
the share of the session's prompt tokens the provider served from its cache,
as in the footer.

After a compaction, or a turn on an external harness, there is no breakdown
until the next native reply; `/context` says so.

## What it never shows

Only sizes and names: tool names, reference paths and source labels. The text
of memory, instructions, tool results and attached files is never printed.
