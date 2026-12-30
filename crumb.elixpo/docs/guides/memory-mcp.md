# Share Crumb memory with other agents

`crumb memory serve` is an MCP server that gives other agents, such as Claude
Code, Codex or Cursor, the same memory Crumb uses: your rules, preferences,
decisions and open threads. When you switch from Crumb to another agent, it
starts with the same context.

It is separate from `crumb mcp serve`. A client that adds it gets memory only,
not Crumb's workspace tools.

```bash
crumb memory serve [--scope read|propose] [--project <path>] [--client <name>]
```

| Flag | Default | What it does |
|---|---|---|
| `--scope` | `read` | `read` lets the client read memory. `propose` also lets it suggest new entries for you to review. |
| `--project` | the folder the server starts in | The project whose memory is served, as a folder path. Global memory is always included. |
| `--client` | `unknown` | A name recorded on the client's proposals, shown as `mcp:<name>` when you review them. |

## Tools

| Tool | Scope | What it does |
|---|---|---|
| `memory_index` | read | One line per approved entry (id, type and summary), with rules and pinned entries first, within 2 KiB. An optional `query` ranks matching entries higher. |
| `memory_recall` | read | Full entries by `ids` (up to 8), or a summary search with `query` and an optional `type`. |
| `memory_threads` | read | Open threads for the project, newest first, so the agent can pick up where the last session stopped. |
| `memory_propose` | propose | Adds a proposal. It does not become memory until you accept it in Crumb with `/memory review`. |

## Limits

- **No changes to existing memory.** No tool can accept, reject, edit, forget
  or delete an entry. Only you can, in Crumb.
- **Approved memory only.** The server shows active entries that you approved.
  It never shows proposals, so a client cannot write text and read it back as
  memory.
- **One project.** The server sees global memory and one project, which is set
  when it starts. No tool argument can reach another project.
- **Proposals wait for you.** Every proposal from another agent is marked as
  untrusted and is never accepted automatically, even if you turn auto-accept
  on later.
- **No secrets.** A proposal that contains a secret is refused, not masked.
- **Guidance, not permission.** Every result says the memory is context and
  not permission. Memory never changes what any agent is allowed to do.
- **Offline.** The server reads local files under `~/.crumb/memory` and never
  uses the network.

## Claude Code

Add it for every project, with proposals allowed:

```bash
claude mcp add --scope user crumb-memory -- crumb memory serve --scope propose --client claude-code
```

For read-only access, leave out `--scope propose`. To share the setting with
a repository, add it to `.mcp.json` at the repository root:

```json
{
  "mcpServers": {
    "crumb-memory": {
      "command": "crumb",
      "args": ["memory", "serve", "--client", "claude-code"]
    }
  }
}
```

## Codex

Add it from the command line:

```bash
codex mcp add crumb-memory -- crumb memory serve --scope propose --client codex
```

or in `~/.codex/config.toml`:

```toml
[mcp_servers.crumb-memory]
command = "crumb"
args = ["memory", "serve", "--scope", "propose", "--client", "codex"]
```

## Other MCP clients

Any client that starts stdio MCP servers works the same way. Run
`crumb memory serve`, add the flags you want, and name the client with
`--client`.

The server picks the project from the folder it starts in. If your client
starts servers somewhere else, pass the repository with
`--project /path/to/repo`. Every clone and worktree of one repository shares
the same project memory.

A good first instruction for the other agent is: "Call `memory_index` and
`memory_threads` before you start."
