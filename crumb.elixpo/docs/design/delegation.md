# Delegation: background sub-agents

The main agent hands work to background sub-agents and stays free for the
user. It hears back when each one reports, can steer a running one, and goes
on without the user prompting again. This is the native counterpart of
background agents with `SendMessage`, built on what Crumb already had:
`spawn_agents` helpers (`crates/crumb-harness/src/parallel.rs`), the
`TeamRegistry` behind the agent map, `/running` and `_crumb/running`, and
the `TurnInbox` the harness reads between model steps.

`spawn_agents` stays as it is: a blocking team whose combined report is the
tool result. Delegation is the non-blocking path.

## Tools the main agent gets

All three are always offered (they are not situational) when
`delegation.enabled` is on, and never to sub-agents.

`delegate` returns at once with the sub-agent's id; the sub-agent runs on its
own thread.

```json
{
  "title": "string, 1-60 chars, shown to the user",
  "brief": "string, at least 120 bytes and 20 words: goal, scope/files, constraints, what to report",
  "access": "read | write (default read)",
  "files": ["files or folders it works on; a writer claims them"],
  "budget_tokens": "integer, capped by delegation.max_agent_tokens"
}
```

It returns `Agent "<title>" (d1) · queued|working`, then `Prompt:` and the
complete brief, with `structured = {"agents": [<agent>]}`. A missing title or
a thin brief is refused with a message that says what a good brief holds.

`message_agent {id, message}` queues text in the sub-agent's own
`TurnInbox`, prefixed `Message from the main agent:`. The harness reads it at
the sub-agent's next step boundary, as it does for the user's steering.

`stop_agent {id}` cancels it; a partial report still arrives.

The tool description is the prompt guidance: delegate when a request splits
into independent parts or needs a long investigation or a multi-file change;
do quick questions, lookups and one-line edits yourself; write
self-contained briefs; never wait or poll for a report.

## Reports wake the main agent

A finished sub-agent's report goes to whoever can read it:

- While a main turn runs, it is pushed into that turn's inbox and read at
  the next step, framed as a sub-agent report. When the turn ends, a report
  it never read moves back to the waiting ones and wakes the main agent as
  below; the user's own unread messages stay where they were.
- While the main agent is idle, it waits on the board, and the board's
  waker fires.
  - Terminal: the waker sets Reedline's break signal. With nothing typed,
    the prompt returns and runs `/reports continue`, a main turn whose input
    holds the full reports. With text typed, the text stays and the follow-up
    runs after the next command.
  - ACP: see below. An editor that does not opt in gets waiting reports
    at the start of its next prompt, because a starting turn takes them.

The user sees `◆ Report from "<title>" · done · 12k tokens · 63s: <first
line> › /reports d1`. `/reports` lists sub-agents, `/reports d1` shows the
full brief and report, and `/agents` and `/running` show them with the
other helpers, because each sub-agent is also on the `TeamRegistry`.

## Limits

Settings in `.crumb/agent.json` (`delegation`), changed only by a person:

| key | default | meaning |
| --- | --- | --- |
| `enabled` | `true` | offer the tools |
| `auto_assign` | `true` | route requests sent while busy (below) |
| `max_running` | 3 | sub-agents working at once; the rest queue |
| `max_queued` | 8 | queued sub-agents; more are refused |
| `max_agent_tokens` | 400000 | one sub-agent's budget |
| `max_total_tokens` | 2000000 | the session's sub-agents together |

At 80% of its budget a sub-agent is told to write its report; at 100%, or
when the session total is spent, it is stopped and reports what it had.
Steps, tool calls and wall time follow `limits.max_subagent_steps`,
`max_subagent_tool_calls` and the turn timeout, like `spawn_agents`.

Depth is 1: sub-agent tools are the main agent's minus the parent-only list
(`spawn_agents`, the delegation tools, `ask_user`, `update_tasks`,
background-job and peer tools). Nesting is not configurable yet.

## Permissions

Sub-agents never get wider permissions than the main agent. Their tools are a
copy of the main agent's (read-only ones for `access: read`), and their
approvals go through the main agent's:

- while a main turn runs, through that turn's broker, so their prompts
  reach the user in the terminal or as `session/request_permission`, and the
  running view marks them as waiting for approval;
- while it is idle, through the session's policy without the prompt (the
  permission mode, its grants and the sandbox). Whatever would need a
  person is denied, and the sub-agent is told to list it in its report.

A model cannot change any of this: the settings are user config, and the
broker is chosen by the runtime.

## Conflicts: one writer

Write sub-agents run one at a time; read-only ones run in parallel. A second
writer waits in the queue until the first reports. This is the simplest rule
that cannot produce a lost update between sub-agents, and it needs no
worktrees, so the user sees changes as they land. A writer's `files` are its
claim: `delegate` refuses a writer whose files overlap an active writer's,
and points at `message_agent` instead. The main agent is told not to edit
claimed files. Worktree isolation, as `spawn_agents` uses, is a later step
for parallel writers.

## Requests sent while the main agent is busy

With `auto_assign` on, each request typed during a turn is triaged in order
(`crumb_harness::triage`, no model call):

1. If it names a file or folder that an active sub-agent claimed or
   changed, it goes to that sub-agent as a steering message: `→ sent to
   agent "<title>" (d1)`.
2. Fewer than 30 words, a reply that starts like a follow-up (`no`,
   `also`, `actually`, `instead`, …), or a question shorter than 60 words
   stays with the main agent: `↳ → handled here · added to current work · <message>`.
3. A long request with a work verb (`implement`, `refactor`,
   `investigate`, `write tests`, …) goes to a new write sub-agent, with the
   request wrapped in a complete brief: `→ handed to agent "<title>" (d2)`
   plus the agent row and folded prompt. Beyond `max_running` it is shown as
   queued.
4. Anything else stays with the main agent.

## ACP

| what | shape |
| --- | --- |
| capability | `agentCapabilities._meta["com.elixpo.crumb/delegation"] = true` |
| opt in to agent-started turns | `clientCapabilities._meta["com.elixpo.crumb/delegation"] = true` |
| delegating tool call | the `tool_call_update` that finishes `delegate`, `message_agent`, `stop_agent` or `spawn_agents` carries `_meta["com.elixpo.crumb/agents"] = [{id, title, brief, status, activity, tokens, model, elapsedMs}]` for the agents started since the previous delegating call |
| `_crumb/running` items | agent items add optional `title`, `brief` and `model` |
| `_crumb/agent_started` | `{sessionId, agent: {id, title, brief, status, activity, tokens, model, elapsedMs, write, files}}` |
| `_crumb/agent_report` | `{sessionId, report: {id, title, status, report, firstLine, tokens, model, elapsedMs, changedFiles}}`, with the full text in `report` |
| `_crumb/turn_started` | `{sessionId, reason: "agent_report"}`, before a turn the agent starts itself |
| `_crumb/turn_finished` | `{sessionId, stopReason}` or `{sessionId, error}` |

`status` is `queued`, `working`, `done`, `failed` or `stopped` for
sub-agents. During an agent-started turn, `session/prompt` is refused as for
any running turn; `_crumb/steer` works. A report pill reads `Report from
"<title>": <firstLine> ›` and expands to `report`. The `spawn_agents` team
report text format is unchanged.

## Code

- `crates/crumb-harness/src/delegation.rs`: board, runner, tools.
- `crates/crumb-harness/src/delegation/intake.rs`: triage.
- `crates/crumb-cli/src/delegation.rs`: wake-up, `/reports`, routing,
  `_meta` entries.
- `crates/crumb-cli/src/acp/agents.rs`: ACP notifications and agent-started
  turns.
- `crates/crumb-cli/src/agent_runtime.rs`: registration per turn and the
  parent attach and detach around it.
