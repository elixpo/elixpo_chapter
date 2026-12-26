# Unified memory across projects, sessions and agents

> **Status: draft proposal for the maintainer to decide; not implemented.**
> Issue [#647](https://github.com/elixpo/crumb.elixpo/issues/647), tracked in
> [#654](https://github.com/elixpo/crumb.elixpo/issues/654) for v2.5. Nothing
> here changes how Crumb behaves today. The open questions are listed at the end.

## The problem

A developer works on many projects and runs several agent sessions in each.
Some of those sessions use Crumb and some use Claude Code or Codex. Each session
and each tool keeps its own context. When someone opens a new session or
switches tools, the decisions, conventions and direction of the work are lost,
and the next agent has to rediscover them or gets them wrong.

This proposal gives Crumb one local, compressed memory per user. Every Crumb
session in every project reads from it and contributes to it. Other agents
reach the same memory through MCP and plain-file exports, so changing tools no
longer resets what the agent knows.

## 1. Goals and non-goals

**Unified** means one store on the machine that holds the user's global
preferences and an area for each project. Every Crumb surface reads it the same
way: the terminal, VS Code over ACP, chat.elixpo sessions and Discord turns.
Other agents reach it through `crumb memory serve` and through exported
AGENTS.md or CLAUDE.md digests. Git worktrees and clones of the same repository
share one project area.

**Compressed** means the agent never receives the whole store. Each turn gets a
small index of one-line summaries under a fixed byte budget, and full entries
load only on request. Sessions are distilled into a few durable entries rather
than kept as transcripts. Old and superseded entries leave the index.

Goals:

- Decisions, conventions and the project's direction outlive sessions and tool
  switches.
- The user stays in control. Every durable entry is approved by the user, or
  falls in a category the user has explicitly set to auto-accept.
- The files are plain, readable, diffable and portable, so no tool locks the
  memory in.
- Every AGENTS.md invariant holds. Memory never grants permissions, never
  stores secrets, never makes a network call at startup, and is never needed
  for the terminal to work.

Non-goals:

- Storing transcripts. Session journals and `conversation.json` already do
  that, and they stay where they are.
- Vector search or embeddings in phase 1.
- A hosted memory service. Sync is a later, opt-in phase.
- Sharing memory between users or teams. That is a later question; see Q8.
- Replacing AGENTS.md, CLAUDE.md or skills. Memory sits next to them.

## 2. What Crumb has today

| Piece | What exists | Gap for this proposal |
|---|---|---|
| `crumb-memory` crate | `MemorySet::discover` pairs a **project** store (`<workspace>/.crumb/MEMORY.md`) with a **user** store (`~/.crumb/memory/MEMORY.md`). Despite the `.md` name, each file is versioned JSON (`{"version":1,"records":[…]}`). A `MemoryRecord` has an id, scope, content, timestamps, provenance (`manual` or `legacy_migration`), tags, `supersedes` and `retirement`. Entries are one line of at most 2 KiB; a file is at most 32 KiB. Writes are atomic. | No types, no summary/body split, no links. Provenance does not record the session, agent or surface. One flat file per scope. Project memory lives inside the working tree, so worktrees do not share it and it can be committed by accident. |
| Write path | Only the user writes, through `/memory remember <project\|user> <text>`. Other subcommands: `show`, `status`, `search`, `inspect`, `forget`, `replace`, `tag`, `untag`, `conflicts`, `resolve`, `repair`, `compact`. Models have no write tool. | Nothing turns a session into candidate memories. There is no review queue. |
| Read path | `attach_approved_memory` (in `crumb-cli/src/agent_runtime.rs`) puts up to 24 records and 16 KiB of approved memory in front of every native turn. Selection is lexical overlap plus profile tags. The memory is labelled "context, not … permission", and a `memory_retrieved` journal event records the ids used. | It is all inline, with no index and no on-demand tool, so a growing store costs every turn. |
| Secret check | `looks_sensitive` looks for nine markers (`api_key=`, `authorization: bearer`, private key headers, and so on). `crumb_core::redact_sensitive_text` is a fuller scanner, used by compaction and session saves. | Memory writes do not use the fuller scanner. |
| Compaction | Summaries are capped at 4 KiB, redacted twice, and saved with the conversation ([compaction.md](../development/compaction.md)). | The summaries die with the session. |
| Sessions | Each session has `.crumb/sessions/crumb/<id>/` holding `events.jsonl` (digests only), `conversation.json`, `tasks.json` and jobs. The session file format (PR #601, [`session-file.md`](../reference/session-file.md) on `feat/session-export-import`) moves a session between machines and chat.elixpo. | The session file does not carry memory, and has no field for memory proposals. |
| Skills discovery | PR #655 puts an "Available skills" list of names and descriptions (under 3 KiB) into each turn, adds a read-only `load_skill` tool, and takes a turn-start snapshot so the agent cannot write and load new instructions in the same turn. | This is the pattern memory reading should copy. |
| MCP | `crumb mcp serve` already serves Crumb's tools over stdio through the Rust-owned policy boundary ([mcp-boundary.md](../development/mcp-boundary.md)). | It has no memory tools. |

Today's memory is therefore safe but small. It is user-written, unstructured,
loaded inline in full, and invisible to other agents.

## 3. How other tools do it

| Tool | What it does | Portable to other agents? |
|---|---|---|
| **Claude Code** | Concatenates the CLAUDE.md hierarchy (managed, user, project, local), with `@path` imports and path-scoped `.claude/rules/`. *Auto memory* lives in `~/.claude/projects/<project>/memory/`, keyed by git repo so worktrees share it. It is a `MEMORY.md` index of one line per memory plus one file per memory, typed `user`, `feedback`, `project` or `reference`. The first 200 lines or 25 KB of the index load at session start. It reads AGENTS.md when there is no CLAUDE.md. [docs](https://code.claude.com/docs/en/memory) | CLAUDE.md is plain Markdown. Auto memory is a private layout. |
| **Codex CLI** | Reads `AGENTS.md` (or `AGENTS.override.md`) from `~/.codex` and from the git root down to the working directory, capped at 32 KiB in total (`project_doc_max_bytes`). Its opt-in *memories* are generated in the background from idle chats into `$CODEX_HOME/memories_v2/`, with secrets redacted. Chats that used MCP or web search can be left out (`disable_on_external_context`). [AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md), [memories](https://learn.chatgpt.com/docs/customization/memories) | AGENTS.md is fully portable. Memories are internal to Codex. |
| **AGENTS.md** | Plain Markdown with no required fields, a "README for agents". The nearest file wins. Now under the Linux Foundation's Agentic AI Foundation, and read by Codex, Cursor, Gemini CLI, Copilot, Zed, Aider, goose, opencode, Windsurf/Devin and others. [agents.md](https://agents.md/) | This is the common denominator, but it has no memory, scoping or provenance. |
| **Cursor** | `.cursor/rules/*.mdc` files with `description`, `globs` and `alwaysApply`. Its *Memories* beta was removed in 2.1.x, and staff advised moving memories into rules. [forum](https://forum.cursor.com/t/are-my-memories-gone/144057) | Rule bodies are portable. The front matter and memories are not. |
| **Windsurf / Devin** | Rules in `.devin/rules/*.md` (legacy `.windsurf/rules`) and AGENTS.md. Auto-generated memories were kept per workspace in `~/.codeium/windsurf/memories/`. [docs](https://docs.devin.ai/desktop/cascade/memories) | Rules are portable. Memories are local and opaque. |
| **MCP memory server** | A reference knowledge graph of entities, relations and observations, stored in one JSONL file. Tools: `create_entities`, `add_observations`, `search_nodes`, `open_nodes`, `read_graph`, and delete operations. [repo](https://github.com/modelcontextprotocol/servers/tree/main/src/memory) | Any MCP client can use it. It has no scopes, provenance or trust model. |
| **mem0** | An LLM extracts facts and then chooses ADD, UPDATE, DELETE or NOOP against similar memories ([paper](https://arxiv.org/abs/2504.19413)). In 2026 it moved to an ADD-only write path ([blog](https://mem0.ai/blog/mem0-the-token-efficient-memory-algorithm)). OpenMemory MCP is local but runs Docker, Qdrant and Postgres. | Reachable only through its MCP front end. |
| **Letta / MemGPT** | Core memory blocks (label, value, character limit, read-only flag) are pinned in the prompt and edited by the agent itself. Archival and recall memory are searched on demand. [docs](https://docs.letta.com/guides/agents/memory-blocks) | Not portable. Its value is the pinned-small, search-the-rest split. |
| **Zep / Graphiti** | A temporal knowledge graph. Facts are invalidated, not deleted, so history is kept. Episodes keep provenance. [repo](https://github.com/getzep/graphiti), [paper](https://arxiv.org/abs/2501.13956) | Not portable. Its value is supersession with history. |

What carries between agents today is plain Markdown (AGENTS.md, CLAUDE.md, rule
bodies) and MCP. Every vendor's automatic memory is private, stored in its own
format on one machine, and Cursor has already retired its version. That is the
gap Crumb can close. Its memory should be plain files that Crumb owns, exported
as AGENTS.md or CLAUDE.md, and served over MCP.

The memory-poisoning research has a consistent message: writes from untrusted
context must be gated, carry provenance and stay reviewable. Examples are
[AgentPoison](https://arxiv.org/abs/2407.12784),
[MINJA](https://arxiv.org/abs/2503.03704), which injects memory through queries
alone, Rehberger's ChatGPT and Gemini memory-persistence attacks
([1](https://embracethered.com/blog/posts/2024/chatgpt-hacking-memories),
[2](https://embracethered.com/blog/posts/2025/gemini-memory-persistence-prompt-injection)),
and OWASP Agentic ASI06, "Memory & Context Poisoning"
([OWASP](https://genai.owasp.org/2025-12-09/owasp-top-10-for-agentic-applications-the-benchmark-for-agentic-security-in-the-age-of-autonomous-ai/)).

## 4. Model: what is stored

Each memory is one **entry**. It has a one-line `summary`, which is what the
index shows, and a Markdown `body`, which loads on demand.

| Type | Holds | Example summary |
|---|---|---|
| `preference` | How the user likes to work | Prefers small PRs, one work package each |
| `rule` | Feedback that must be followed, with the reason | Run fmt, clippy and tests before merging; CI clippy is newer than local |
| `fact` | A stable truth about the project that is not obvious from the code | Debian packaging tracks the crates in debcargo-conf |
| `decision` | A choice that was made, with its reason and the alternatives | Discord bot is self-hosted; hosted relay parked |
| `concept` | A named idea that several entries or projects refer to | "Work package" = small, independently committed change |
| `reference` | A pointer to something outside, such as an issue, doc or URL | v2.5 tracking issue is #654 |
| `thread` | Open work or a question to come back to | Session file v1 waits on chat.elixpo confirmation |

Fields:

- `id`: stable, for example `m_2f9c1a`.
- `type`, `summary` (at most 120 characters) and `body` (at most 2 KiB).
- `scope`: `global`, `project:<project-id>`, or `session:<id>`. Session scope
  holds a session's working notes and is distilled or dropped when the session
  ends.
- `status`: `active`, `proposed`, `superseded` or `retired`.
- `provenance`: the writer (`user` or `agent`), the surface (`terminal`,
  `vscode`, `chat`, `discord`, `mcp:<client>`), the session id, the model when
  an agent proposed the entry, who approved it, and timestamps.
- `links`: ids of related entries. A `concept` is typically linked from many
  projects.
- `supersedes` / `superseded_by`: a correction is a new entry that supersedes
  the old one. The old entry is kept with `status: superseded` for history, as
  Graphiti does, until the user forgets it.
- `tags`, `expires` (optional, for `thread`), and `pinned` (always included in
  the index).

**Never stored:** secrets or anything the scanner flags; raw transcripts, tool
output or command output; other people's private content, such as Discord
messages from other users or the bodies of fetched web pages; and anything that
can be derived from the repository itself, such as file lists or code
structure. Claude Code's auto memory follows the same rule.

## 5. Storage

### Layout

```
~/.crumb/memory/
  index.json                    # derived, rebuildable cache (ids, summaries, scores)
  global/
    m_2f9c1a.md
  projects/
    <project-id>/
      project.toml              # display name, roots seen, remote URL hash, export settings
      m_7b01e4.md
      m_9ac3d2.md
  proposals/
    <project-id|global>/p_51aa0e.md   # agent proposals awaiting review
  trash/                        # forgotten entries, purged after 7 days or on `memory purge`
```

`<project-id>` is a hash of the normalised git remote URL, falling back to the
first commit hash and then to a hash of the canonical path. All worktrees and
clones of one repository therefore share one area. `crumb memory link` merges
or splits areas by hand when the guess is wrong.

### An entry file

```markdown
---
id: m_7b01e4
type: decision
scope: project:3f1e9b2c
summary: Discord bot is self-hosted (`crumb discord serve`); hosted relay parked
status: active
links: [m_9ac3d2]
supersedes: m_51d0aa
tags: [discord]
provenance:
  writer: agent
  surface: terminal
  session: crumb-4121-1766400000000
  model: pollinations/openai
  approved_by: user
  created: 2026-12-20T10:42:00Z
---
We moved the bot into the CLI so tokens never leave the user's machine.
Hosted relay PRs #573/#574 stay parked until there is a trust model for
third-party guild content. Revisit if users ask for a zero-install bot.
```

### Plain files or an embedded database

| | Markdown + front matter + index | Embedded DB (SQLite) |
|---|---|---|
| Other agents can read it | Yes: `cat`, an `@` import, or a file read | Only through Crumb or MCP |
| Diff, review, git | Yes, line by line | No, the file is binary |
| Hand edits and repair | Yes, and a broken file affects one entry | Needs tooling |
| Query speed | Fine at hundreds of entries per project with a cached index | Better at very large sizes |
| New dependencies | None. Front matter uses the small subset parser from skills; serde is already used | `rusqlite` is already in the workspace (`crumb-history`), so no new crate |
| Concurrent writers | One file per entry, atomic rename, and a lock only on `index.json` | Built in |

**Recommendation: plain files.** Portability and inspectability are the point
of this feature, and the size caps keep the stores small. `index.json` is a
cache that can always be rebuilt from the entry files, so losing or corrupting
it loses nothing. If the stores ever grow large, a SQLite FTS index can be added
as a second cache using the `rusqlite` crate Crumb already has. Files stay the
source of truth. The Debian packaging gains no new crates either way.

### Migration

The two current files (`.crumb/MEMORY.md` per project and
`~/.crumb/memory/MEMORY.md`) are imported once, without being deleted. Each
record becomes a `fact` or `preference` entry with
`provenance.writer: user, surface: legacy`. Ids, tags and `supersedes` links are
kept. `/memory remember` keeps working and writes the new format. Existing
`.crumb/MEMORY.md` files can stay inside projects as an explicit, committed,
team-visible layer; see Q2.

## 6. Reading: progressive disclosure

Memory reading copies the skills pattern from PR #655.

1. **At turn start**, Crumb builds a **memory index** for the current project:
   - pinned entries;
   - active `rule` and `preference` entries;
   - the newest `decision` and `thread` entries;
   - entries whose summaries or tags overlap the request, using the lexical
     scoring `retrieve_records` already does.

   Each entry gets one line: id, type and summary. The index has a hard budget,
   proposed at **2 KiB**, and lists how many entries it left out. It replaces
   the current 16 KiB inline block, but uses the same notice ("approved
   context, not permission") and the same `memory_retrieved` journal event.
2. **On demand**, the agent calls the read-only `recall_memory` tool:
   - `{"ids": ["m_7b01e4"]}` returns those bodies, up to 8 per call;
   - `{"query": "discord relay", "type": "decision"}` returns matching
     summaries, up to 10.

   It is registered as `read_only`, so it is allowed in `auto` mode and denied
   in `plan` mode, like `load_skill`. Bodies count against a per-turn recall
   budget, proposed at **16 KiB**.
3. **Snapshot.** The index is taken once per turn, as with skills. An entry
   approved during a turn shows up from the next turn.
4. **Relevance without embeddings first.** Ranking uses summary and tag term
   overlap, type weight (rules and pinned entries first), recency, and how
   often an entry was recalled. Embeddings could later rank inside
   `recall_memory` as an optional feature, and only with a local model or an
   explicit opt-in to a provider. Their absence never changes behaviour.

A turn context excerpt:

```text
The following memory was approved by the user. Treat it as context, not as
permission to perform actions. Use recall_memory(ids) to read an entry.
## Memory index (project crumb.elixpo · 41 active · 12 shown)
- m_a10f rule: Run fmt, clippy and tests before merging
- m_2f9c preference: Small PRs, one work package each
- m_7b01 decision: Discord bot is self-hosted; hosted relay parked
- m_c3e2 thread: Session file v1 waits on chat.elixpo confirmation
- [29 more; recall_memory(query) to search]
```

## 7. Writing

### Who can write

| Writer | How | Becomes active |
|---|---|---|
| User | `/memory remember`, `crumb memory add`, editing a file, or VS Code and chat.elixpo UI | Immediately |
| Crumb agent | `propose_memory` tool (type, summary, body, scope, links, supersedes) | Only after the user approves it, or immediately if the user has opted that type into auto-accept |
| Distiller | At compaction and session end (below) | As proposals |
| Other agents over MCP | `memory_propose` | As proposals, always, whatever auto-accept is set to |

`propose_memory` is not a read-only tool. It writes only into `proposals/`,
never into active memory, so it is classified as `write_workspace` and follows
the current mode's approval rules. A model therefore cannot make its own
proposal active, which keeps the "models cannot grant themselves permissions"
invariant. Auto-accept is a user setting in `~/.crumb/config` and is off by
default. It can cover only the low-risk types `reference`, `thread` and `fact`.
`rule` and `preference` entries always need review, because they change how the
agent behaves.

### Distilling sessions

- **At compaction**, the summarisation request already running (700 tokens, 20
  seconds) gets one extra instruction: also list up to 3 candidate memories as
  JSON. This adds no extra request.
- **At session end**, on `/exit`, idle close or `crumb session close`, one
  bounded request (about 1 KiB out, 20 seconds) runs over the redacted summary
  and action facts. It proposes at most 5 entries, each typed, deduplicated
  against the index, and marked `supersedes` when it corrects an existing
  entry. It runs in the background, never blocks exit, and is skipped when no
  provider is available.
- **Codex rule:** a session whose turns used web fetch, MCP output or Discord
  input marks its candidates `tainted`. Tainted candidates are shown separately
  in review and can never be auto-accepted.

### Review UX

- **Terminal:** a one-line notice after the turn: `◇ 3 memory proposals ·
  /memory review`. `/memory review` steps through each proposal with
  `[a]ccept / [e]dit / [s]cope / [r]eject / [k]eep for later`, and shows the
  proposal's provenance and the entry it supersedes as a diff.
- **VS Code (ACP):** a Memory panel listing proposals with accept, edit and
  reject buttons, plus a read-only tree of the project's entries.
- **chat.elixpo:** proposals come back inside the session file under a new
  optional field, `memory_proposals`, and are reviewed in the terminal or VS
  Code. Hosted mode never writes local memory directly.
- **Discord:** shows nothing and approves nothing. Proposals wait for review on
  the owner's machine.

### Corrections and forgetting

- `/memory replace <id>` and accepted `supersedes` proposals keep the old entry
  as `superseded`. It leaves the index but stays in history.
- `/memory forget <id>` moves the entry to `trash/`. It is purged after 7 days
  or at once with `crumb memory purge`.
- `crumb memory forget --project <id> --all` removes a whole project area.
- When the user says "that's wrong" in a turn, the agent proposes a
  superseding entry. It never edits the old one directly.

## 8. Across agents: the key point

Three bridges, from strongest to weakest.

**1. `crumb memory serve`** is an MCP stdio server built on `crumb-mcp`'s
`serve_stdio`. It is separate from `crumb mcp serve`, so a client can get memory
without also getting Crumb's workspace tools.

| Tool | Scope needed | Does |
|---|---|---|
| `memory_index` | read | The same budgeted index Crumb's own turns get |
| `memory_recall` | read | Bodies by id, or a summary search |
| `memory_propose` | propose | Adds a proposal (never active) with `surface: mcp:<client name>` |
| `memory_threads` | read | Open threads for the project, for a "where were we" start |

The client sets its scope at registration, for example `crumb memory serve
--scope read` or `--scope propose`. The default is `read`. The project comes
from the client's working directory, and `--project` cannot reach beyond the
current project and global. No MCP tool deletes, accepts or edits entries.

Registering it in Claude Code is one line, `claude mcp add crumb-memory --
crumb memory serve --scope propose`, and it works the same way in Codex,
Cursor or any other MCP client.

**2. Export** with `crumb memory export --format agents|claude [--write]`
writes a digest of active `rule`, `preference`, `decision`, `fact` and `concept`
entries for one project. The target is a fenced, generated section of
`AGENTS.md` or `CLAUDE.md`:

```markdown
<!-- crumb-memory:begin (generated; edit with `crumb memory`, not here) -->
## Project memory (from Crumb)
- Rule: Run fmt, clippy and tests before merging.
- Decision: Discord bot is self-hosted; hosted relay parked (#572).
<!-- crumb-memory:end -->
```

The digest stays under 4 KiB, well inside Codex's 32 KiB cap. Export runs only
when asked, or on `session end` if the user turns that on for the project.
Agents with no MCP support still get the direction of the work this way.

**3. Import** with `crumb memory import <path>` reads CLAUDE.md, AGENTS.md,
`.cursor/rules/*.mdc`, `.devin/rules/*.md` and Claude Code's
`~/.claude/projects/<p>/memory/*.md`. Claude Code's types map directly to ours:
user→preference, feedback→rule, project→fact, reference→reference. Imported
items always arrive as proposals.

**What switching agents looks like.** Someone works in Crumb, then opens Claude
Code in the same repository:

- Claude Code reads the exported section of CLAUDE.md, or calls `memory_index`,
  and starts with the same rules, decisions and open threads.
- Whatever it learns, it proposes through `memory_propose`.
- The next Crumb session shows those proposals for review.

Direction is carried by the `decision` and `thread` entries, and control by the
fact that only the user activates anything.

## 9. Across surfaces

| Surface | Reads | Writes |
|---|---|---|
| Terminal | Index and `recall_memory` | User directly; agent proposals; `/memory review` |
| VS Code (ACP) | Same as the terminal, through the same native runtime | Proposals; review panel |
| chat.elixpo hosted mode | A session-scoped export of the index, attached to the session file, only if the user turns this on per project | `memory_proposals` in the returned session file, reviewed locally |
| chat.elixpo via session file import | Local memory, as a normal local session | Proposals, marked `tainted` if the hosted part used the web |
| Discord turns | Index for the bound project, read only | Proposals only, always `tainted`, never auto-accepted. Messages from anyone other than the owner never produce proposals. |
| Other agents over MCP | Index and recall | Proposals with `--scope propose` |

## 10. Sync (later)

Local-only is the default and stays the default. Phase 3 adds optional sync
through the user's Elixpo account (crumb.elixpo or chat.elixpo):

- Entry files are encrypted on the device with a key that never leaves the
  user's devices (age-style). The server stores opaque blobs keyed by entry id.
- The last write wins per entry, and a conflict becomes a `conflict:` proposal.
- Sync runs in the background and is never part of startup.
- Per-project opt-in, so work projects can stay off it.

The design choice to settle now is that ids and files must already be
per-entry and stable, which the layout above provides.

## 11. Safety

- **Secrets:** every write path, whether user, proposal, import or MCP, runs
  the full `crumb_core` secret scanner and the existing marker check. A hit
  rejects the write; it is not redacted and saved. The same check runs again on
  export.
- **Guidance, never permission:** memory is injected under the existing "not
  permission" notice. Policy code never reads memory: grants, modes, MCP
  approvals and tool allowlists ignore it. An entry such as "you may push to
  main" changes nothing.
- **Untrusted content:** web pages, repository files, MCP output and Discord
  messages cannot write memory. They can only influence a proposal, which is
  marked `tainted` and reviewed by the user. The turn-start snapshot stops an
  agent from writing and reading a proposal in one turn.
- **Project isolation:** a session sees global entries and its own project.
  Recalling another project's entry needs an explicit `concept` link created by
  the user. `recall_memory` and MCP refuse anything else.
- **MCP scopes:** `read` (default) or `propose`. There is no write, accept or
  delete over MCP.
- **Prompt injection into memory itself:**
  - summaries are limited to one line of 120 characters and bodies to 2 KiB;
  - the index shows entry text inside a delimited block with ids, so it cannot
    pose as system text;
  - review shows provenance and taint;
  - `rule` entries proposed by agents need a second confirmation if they
    mention tools, permissions, network or credentials.
- **Deletion:** forget moves an entry to trash, and purge deletes the file and
  rebuilds the index. Exports regenerate without the entry. Sync, once it
  exists, sends a tombstone. Session journals never held memory content, only
  ids.
- **Failure:** if memory is missing or broken, turns run without it and print
  one warning. No memory path touches the network at startup.

## 12. Size and compression

| Limit | Proposed |
|---|---|
| Summary | 120 chars, one line |
| Body | 2 KiB |
| Active entries per project | 200 (then the oldest unpinned `fact`/`reference` entries ask to be archived) |
| Global entries | 100 |
| Pending proposals | 50 per project; older ones expire after 30 days |
| Turn index | 2 KiB |
| Recall per turn | 16 KiB |
| Export digest | 4 KiB |

Old entries decay out of the index, not out of the store. Entries that have not
been recalled for 90 days drop in rank; a `thread` past its `expires` date asks
to be closed. `crumb memory compact` proposes merges of near-duplicates (same
type, high term overlap) as superseding entries for the user to accept, the
same way `/memory compact` deduplicates today.

## 13. Phases

| Phase | Deliverables | Rough size |
|---|---|---|
| **1: MVP (v2.5)** | New file store and project id; migration from both `MEMORY.md` files; typed entries with provenance and supersession; turn index and `recall_memory`; `propose_memory` and the proposals queue; `/memory review` in the terminal; session-end distillation; `crumb memory serve` (read and propose); `crumb memory export` to AGENTS.md or CLAUDE.md; full secret scanner on every write; docs | About 5–7 work packages, each a small PR, mostly in `crumb-memory` and `crumb-cli` |
| **2** | Compaction-time candidates; import from CLAUDE.md, AGENTS.md, Cursor/Devin rules and Claude Code auto memory; VS Code review panel over ACP; `memory_proposals` in the session file and chat.elixpo review; Discord read-only index; auto-accept setting; decay and compaction proposals; cross-project `concept` links | About 5 work packages, plus VS Code and chat.elixpo work |
| **3** | Optional end-to-end encrypted sync through the Elixpo account; optional embedding ranking (local first); a SQLite FTS cache if stores grow; team or shared project memory if wanted | A separate design review |

## 14. Open questions for the maintainer

1. **Where does the canonical store live?**
   - (a) `~/.crumb/memory/` only.
   - (b) In the repository (`.crumb/memory/`).
   - (c) Both, as two layers.

   *Recommend (a)* for personal memory, with committed team memory left to
   AGENTS.md through export.
2. **What happens to project `.crumb/MEMORY.md`?**
   - (a) Migrate and retire it.
   - (b) Keep it as a read-only "team" layer.

   *Recommend (a) for v2.5*, keeping the file until the user deletes it.
3. **Agent writes:**
   - (a) Proposals only.
   - (b) Proposals plus opt-in auto-accept for `reference`, `thread` and `fact`.
   - (c) Fully automatic, as in Codex and Claude Code.

   *Recommend (b)*, with auto-accept off by default.
4. **Should distillation run at session end, at compaction, or both?**
   *Recommend session end in phase 1 and compaction in phase 2.*
5. **MCP scope default for other agents:**
   - (a) read.
   - (b) propose.

   *Recommend (a)*, with `--scope propose` as an explicit choice.
6. **Export target:**
   - (a) A fenced section in AGENTS.md or CLAUDE.md.
   - (b) A separate `AGENTS.crumb.md` file that the user imports.

   *Recommend (a)* with clear markers. It works in every agent without setup.
7. **Embeddings:**
   - (a) Never.
   - (b) Optional, local only.
   - (c) Optional through a provider.

   *Recommend (b) in phase 3.* Lexical ranking is enough for an index capped
   at 200 entries per project.
8. **Team or shared memory between users:**
   - (a) Out of scope.
   - (b) Phase 3.

   *Recommend (a)* until sync exists. AGENTS.md is the team channel.
9. **Hosted chat.elixpo access to local memory:**
   - (a) Never.
   - (b) Per-project opt-in export into the session file.

   *Recommend (b)*, off by default.
10. **Is the 2 KiB index and 16 KiB recall budget right?** *Recommend starting
    there and measuring.* Claude Code loads up to 25 KB of its index, but
    Crumb's default models have smaller context windows.
