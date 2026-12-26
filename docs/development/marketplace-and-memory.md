# Marketplace and memory boundaries

Crumb's marketplace is an offline-first package catalog. The binary ships a public catalog,
and the website publishes the same metadata and artifacts at `/marketplace/catalog.json`.
Adding a marketplace never happens during terminal startup.

## Package lifecycle

1. A namespaced package (`publisher/name`) declares a version, license, source, capabilities,
   artifacts, and one or more skill or MCP entries.
2. Crumb rejects unknown fields, unsafe paths, duplicate identifiers, oversized files, and
   malformed environment-variable references.
3. Installation copies only declared regular files into an immutable project or user cache,
   verifies every SHA-256 digest, and atomically publishes the version.
4. Installation registers components disabled. It does not run hooks, start MCP processes,
   resolve secret values, or grant permissions.
5. A later explicit user action may load a skill or enable an installed MCP entry. Crumb's supervised
   MCP boundary owns discovery, approval, cancellation, output filtering, health, and per-call audit
   events. Marketplace MCPs are never passed directly into a provider CLI, so they cannot bypass
   Crumb's permission broker.

The schema lives at `marketplace/schema/catalog.schema.json`. The initial public catalog contains
two inspectable skills and one descriptor for Crumb's built-in policy-controlled workspace MCP.

The user-facing skill protocol is available both as `crumb skill ...` and the
interactive `/skill ...` namespace. Search is metadata-only; inspect performs
no mutation; install leaves every component disabled; and enable/disable stays
separate from package installation and removal. `run <publisher/name>[@version]
-- <task>` verifies the active installed release and executes only its already
enabled instruction skill. Running never installs, enables, or expands tool
permissions. The plural `/skills` namespace
remains as a compatibility surface for local registrations.

Explicit remote search downloads only the bounded, Sigstore-authenticated
`/marketplace/discovery.json` index. An offline search may use a cached index only after rechecking
its cached signature bundle, then the bundled index; it never downloads skill instructions. A
reachable index with invalid authentication fails visibly instead of silently downgrading. Explicit inspection resolves
one immutable `publisher/name@version` reference and downloads only
`/marketplace/manifests/<publisher>/<name>/<version>.json`. The full manifest must match the byte
length and SHA-256 digest pinned by the discovery index before it is displayed or cached. HTTP
redirects remain disabled, every response keeps its type, time, and byte limits, and no marketplace
network request runs during terminal startup. Remote installation retains the existing verified
catalog and publisher-artifact Sigstore chain while its multi-package atomic installer is completed.

## Memory lifecycle

Since v2.5 (#647) memory lives in one store in `~/.crumb/memory/`: one Markdown file per entry,
in `global/` for every project and `projects/<project-id>/` for one repository (all its clones
and worktrees share the id).

### What happened to the old `MEMORY.md` files

Before v2.5 memory was kept in two files:

- project: `<workspace>/.crumb/MEMORY.md`
- user: `~/.crumb/memory/MEMORY.md`

The first time Crumb reads memory (the first agent turn, or the first `/memory` or `crumb memory`
command) it moves their entries into the store, once. User entries become global `preference`
entries, project entries become `fact` entries in the project's area, and each keeps its `mem_`
id. A short notice says how many moved, for example `Moved 12 memories to Crumb's new memory
store (old file kept)`. Entries that look like secrets are refused and counted, never printed.

- The old files are kept and never changed. No command writes them any more.
- Each moved file is recorded in `~/.crumb/memory/migrations.json`, so it is never moved twice.
  Once a file is recorded, agent turns stop reading it inline; the store's index and the
  `recall_memory` tool serve those entries instead.
- If a file cannot be read or its entries cannot be written, it is not recorded. Crumb keeps
  reading it the old way and tries again in a later session.
- Terminal startup never touches memory, and a failed move never fails a turn.
- `crumb memory migrate --dry-run` shows what would move, and `crumb memory migrate` runs it by
  hand.

### `/memory` commands

| Command | What it does |
| --- | --- |
| `/memory remember [project\|global] <text>` | Saves an entry. In a git checkout it goes to the project unless you say `global` (`user` still works). Text that reads as an instruction (it starts with a word like "use", "run", "avoid", "never", or contains "must", "should", "never", "always" or "don't") is a `rule`; anything else is a `fact`. |
| `/memory list` (or `/memory show`) | Active entries, global and this project. |
| `/memory show project\|global` | One area, numbered. |
| `/memory show <id>` | One entry with its history and provenance. `/memory inspect <scope> <id>` still works. |
| `/memory forget <id>` | Moves the entry to the trash (deleted after 7 days). `/memory forget <scope> <number>` uses the number from `/memory show <scope>`. |
| `/memory replace <id> <text>`, `/memory tag\|untag <id> <tag>` | Writes a correction that supersedes the entry, so history is kept. The old `<scope>` word is optional. |
| `/memory search <words>` | Searches summaries, bodies and tags. |
| `/memory status` | Counts, pending proposals, and whether each old file was moved. |
| `/memory review`, `auto-accept`, `distill` | Agent proposals; see below. |

`/memory compact`, `conflicts`, `resolve` and `repair` worked on the old files and are retired:
the store keeps no duplicates and corrections keep their history.

Models have no direct write path: they can only propose (below). Every write runs the full
secret scanner and refuses the entry on a hit. Agent turns receive memory as user-approved
context, never as permission.

### Unified memory proposals (v2.5, #647)

The unified store in `~/.crumb/memory/` adds a write path for agents that never makes anything
active on its own:

- The `propose_memory` tool writes only into `proposals/`. It is a workspace-write tool, so it
  follows the current mode's approval rules. Helper agents get their own copy whose proposals
  always wait for review, even with auto-accept on; unattended turns give helpers none.
- When you leave the interactive terminal, one bounded request (15 seconds, about 400 output
  tokens) over the redacted conversation proposes up to 5 entries. Ctrl+C skips it, and so do
  `/memory distill off` and `CRUMB_MEMORY_DISTILL=off`. Any failure is silent.
- When `/compact` or automatic compaction runs (phase 2), the summary request also asks for up to
  3 candidate memories after a `MEMORY CANDIDATES:` line. This is the same request, not a second
  one. The candidates are cut off before the summary is stored, parsed by the same code as the
  session-end pass, and filed as proposals with the same taint rule. The same switches turn it
  off, and a failure in this step never changes the compaction.
- A session that ran `web_fetch`, `web_search`, a GitHub reader or any MCP tool, came from Discord,
  or was restored from disk marks its proposals `tainted`.
- `/memory review` steps through proposals: accept, edit the summary, reject, or keep for later.
  Tainted proposals are listed after the others. An agent `rule` that mentions tools, permissions,
  network or credentials asks a second time.
- `/memory auto-accept reference thread fact` is an opt-in user setting, off by default, saved in
  `~/.crumb/memory/settings.json`. It never covers other types, tainted proposals, MCP or Discord
  proposals, or corrections (`supersedes`). No tool can change it.
- `/memory list`, `/memory show <id>` and `/memory forget <id>` read and forget entries; see the
  table above for the older forms.

Every write runs the full secret scanner and refuses the entry on a hit.

### Importing other agents' files (phase 2)

`crumb memory import` turns the instruction files other agents already use into proposals for
the current project. Run it from inside the repository:

```bash
crumb memory import --dry-run          # counts and summaries; writes nothing
crumb memory import                    # every source below
crumb memory import --from cursor      # one tool: claude, agents, cursor, windsurf or all
```

| `--from` | Files read |
| --- | --- |
| `claude` | `CLAUDE.md` and `.claude/CLAUDE.md` in the checkout, and Claude Code's auto memory topic files in `~/.claude/projects/<project>/memory/` (`$CLAUDE_CONFIG_DIR` instead of `~/.claude` when set). `MEMORY.md` there is only an index and is skipped. |
| `agents` | `AGENTS.md` |
| `cursor` | `.cursor/rules/**/*.mdc` and the legacy `.cursorrules` |
| `windsurf` | `.devin/rules/*.md`, the legacy `.windsurf/rules/*.md` and `.windsurfrules` |

How a file is split:

- Front matter (as in `.mdc` files) is skipped.
- Each top-level bullet or numbered item is one candidate: its first line is the summary and
  its indented lines are the body.
- Prose under a heading is one candidate: the heading is the summary and the prose the body.
- A summary over 120 characters is cut at a word, and the full text goes into the body.
- Each candidate is tagged `imported` and with its heading.
- Under a heading that mentions a decision, or when the text does ("decided", "chose"), it is a
  `decision`. Otherwise items in rule files are `rule`s, and in `CLAUDE.md` or `AGENTS.md` text
  that reads as an instruction (the `/memory remember` test above) is a `rule` and the rest a
  `fact`.
- A Claude Code auto memory file is one candidate. Its `description` is the summary, and its
  `type` maps across: `user` becomes `preference`, `feedback` becomes `rule`, `project` becomes
  `fact`, and `reference` stays `reference`.

Every candidate becomes a proposal, never an active entry, with provenance `surface: import` and
the source path. Auto-accept never covers imports. Candidates that the secret scanner flags or that
are over the size limits are refused and counted, and their text is never printed. A candidate
whose summary (ignoring case and spacing) matches an entry or proposal already in memory, or an
earlier candidate, is skipped. The review queue holds at most 50 proposals per project; anything
beyond that is counted, so you can review and run the import again. The source files are only
read, never changed. Accept what you want to keep with `/memory review`.

Claude Code names its project folder after the repository path, with every character other than
a letter or digit replaced by `-`. If that name would be over 200 characters, Claude Code shortens
it with a hash that Crumb cannot reproduce, so auto memory is skipped. A custom
`autoMemoryDirectory` setting is not read either.

Session state stays in the existing session journal and bounded recent-command context. It is not
silently promoted into durable memory. This prevents transient tool output, provider payloads, and
secrets from becoming long-lived preferences.

## Optimizer coverage

Normal shell output is printed unchanged. When recent command output is later attached to an agent
request, Crumb first redacts and bounds it, then lazily invokes configured optimizers such as RTK.
An external result is accepted only when it is smaller and preserves every critical diagnostic.
Optimizer absence, timeout, or failure falls back to the native filtered result.

## Competitive interoperability decisions

The manifest follows the strongest common conventions rather than cloning one product:
namespaced IDs and metadata-only registry entries from MCP Registry, versioned cached packages and
separate install/enable phases from established CLI marketplaces, and portable `SKILL.md` content.
Crumb adds digest verification, explicit capability declarations, no lifecycle scripts in schema
v1, secret references instead of values, and project/user install scopes.

The policy-owning MCP client/proxy, server identity checks, tool-schema snapshots, per-call
approvals, cancellation, health status, and bounded outputs are implemented in the native runtime.
General third-party connector rollout remains a separate release decision; the current production
scope exposes Pollinations only until the selective-prompt smoke-test gate passes.
