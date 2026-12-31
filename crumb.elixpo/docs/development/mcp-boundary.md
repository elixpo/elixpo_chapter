# Crumb MCP boundary

Crumb exposes its own tools through a Rust-owned MCP server rather than granting
the Harness direct shell or filesystem capabilities. It also consumes optional
third-party MCP servers through supervised local STDIO and remote Streamable
HTTP clients. All three paths terminate at the same Rust-owned tool registry and
approval boundary.

## Policy

- `plan` denies every tool call.
- `auto` permits only tools registered as read-only without interaction.
- `negotiate` and all mutating risk classes require either a user-owned
  allow-once decision or an exact persistent grant in live configuration.
- No approval channel means deny, never allow.
- Approval metadata contains a digest of arguments, not raw arguments.
- Cancellation is shared with the agent session and tool handler.
- Unknown tools are protocol errors; expected execution failures are MCP tool
  results with `isError: true` so the model may self-correct.

Tool annotations are derived from trusted Rust metadata. Model-provided or
third-party annotations never change Crumb's risk class or approval decision.

## Third-party MCP supervision

- Installing or configuring a server does not enable it or grant any tool.
- Local servers start with a cleared environment in the canonical workspace;
  recursive Crumb launches are rejected.
- Remote credentials are resolved by the trusted caller and held only in
  secret wrappers. Configuration and diagnostics contain references, not values.
- Discovered tools become `mcp__<server>__<tool>`. Duplicate or colliding names
  reject the server instead of replacing an existing capability.
- STDIO tools are classified as process execution. Streamable HTTP tools are
  classified as network access. Publisher annotations cannot lower either risk.
  Crumb keeps a tool's `readOnlyHint` and `destructiveHint` only to leave
  tools out of unattended turns (see
  [mcp-connectors.md](mcp-connectors.md#connectors-in-unattended-turns)).
- Remote discovery follows `nextCursor` pages (at most 64, no repeated
  cursor); the tool limit counts every page.
- A remote `404` to a request carrying `Mcp-Session-Id` means the session is
  gone: the client initializes a new session and sends the request once more.
- Discovery count, schema, frame, response, startup, request, and shutdown
  limits are enforced before results reach the model.
- Cancellation reaches active local and remote requests. Local children are
  terminated and reaped; one failed server does not disable the terminal.
- External errors are reduced to a bounded allowlist of diagnostics so secrets
  and arbitrary server text cannot cross into logs or UI errors.

## Signing in to remote MCP servers

Remote servers that follow the MCP authorization specification sign in with
OAuth instead of a stored credential:

```sh
crumb mcp add linear       # known server, or: crumb mcp add <id> <url>
crumb mcp login linear     # opens the browser
crumb mcp list             # shows each server's sign-in
crumb mcp logout linear
```

`add` records `"oauth": {}` (optionally `{"scopes": [...]}`) on a Streamable
HTTP server. The configuration never holds tokens; a server cannot combine
`oauth` with `credential`, and STDIO servers cannot use it.

`login` follows the 2025-11-25 authorization flow:

- An unauthenticated `initialize` yields the `WWW-Authenticate` challenge;
  protected resource metadata (RFC 9728) must name the same origin and cover
  the server URL, and authorization server metadata (RFC 8414 or OpenID
  discovery) must echo its issuer and support PKCE `S256`. The `resource`
  parameter is sent exactly as the metadata spells it.
- A server that answers `initialize` without a token can still be signed in
  to when it publishes resource metadata (Hugging Face, Context7); otherwise
  `login` reports that no sign-in is needed. A server that requires a token
  but publishes no resource metadata (the 2025-03-26 specification, such as
  Atlassian) uses its own origin as the authorization server.
- The client registers dynamically (RFC 7591) as a public client. Servers that
  only accept confidential clients (GitLab, Supabase) get
  `client_secret_basic` or `client_secret_post`, and the issued secret is
  stored with the grant. When dynamic registration is unavailable and the
  server supports client ID metadata documents, Crumb uses
  `https://crumb.elixpo.com/oauth/client-metadata.json` as its client ID.
- The browser returns to a one-shot `127.0.0.1` listener on a random port
  (RFC 8252). `state`, the PKCE verifier, the `resource` indicator (RFC 8707),
  and `iss` (RFC 9207) are all checked.
- The grant is stored in the operating system keyring under
  `mcp-oauth:<canonical server URL>`. Where there is no keyring (headless
  Linux, the Debian build) it goes to `~/.crumb/mcp-oauth/<sha256>.json`,
  created 0600 in a 0700 directory; a file others can read is refused. A
  grant for another URL is never sent.

At runtime the access token is refreshed shortly before it expires and once
after a `401`. A server whose sign-in is missing or revoked is skipped with the
diagnostic ``external MCP sign-in required · run `crumb mcp login <id>` ``; it never
blocks the terminal or the rest of the turn.

Which servers Crumb supports, and how a new one is added, is tracked in
[mcp-connectors.md](mcp-connectors.md).

## Workspace reads

`crumb-tools` supplies `read_file` and `list_directory` as native, read-only
tools. The host canonicalizes the workspace and every requested target before
access, so parent traversal and symlink escapes are rejected. Callers provide
the output-byte and directory-entry ceilings; tool arguments may only lower
those limits. Results are sorted where applicable, UTF-8 only, bounded, and
share the session cancellation token.

## Checkpointed workspace writes

`write_file` is registered as `write_workspace` and remains denied unless its
exact tool name appears in the user-owned workspace permission allowlist. Every
successful write records a bounded preimage and post-edit digest under
`.crumb/checkpoints`. Credential-sensitive paths, private keys, symlinks, and
workspace escapes are refused before mutation. Rewind restores only when the
current file still matches Crumb's post-edit digest; it never invokes Git reset
or overwrites a later user change. `/review` shows bounded file summaries before
diffs, accepts per-file or all-pending decisions, and exports stable JSON.
Review comments stay only in process memory and are consumed by the next agent
turn. `crumb review export <id|all>` provides prompt-free JSON for automation.

## Notebooks

`read_file` shows a Jupyter notebook (`.ipynb`, nbformat 4) as numbered cells
instead of raw JSON. Each cell lists its index, type (code, markdown or raw),
id when it has one, execution count and source. Outputs are summarised: text
is cut to 40 lines or 2,000 bytes, images and other rich outputs become a
placeholder such as `[image/png output, 12 KB]`, and errors show their name
and value without the traceback. The usual output limit still applies. Pass
`raw: true`, or an `offset_bytes`, to read the JSON itself.

`notebook_edit` changes one cell, named by `cell_index` (0-based) or
`cell_id`:

- `replace` (the default) sets the cell's source, and may change its
  `cell_type`. Editing a code cell clears its outputs and execution count, as
  Jupyter does.
- `insert` adds a cell at `cell_index` (0 to the cell count; leaving it out
  appends) or after `cell_id`. It needs `cell_type`. New cells get an id in
  nbformat 4.5 notebooks.
- `delete` removes the cell.

Everything outside the edited cell is kept byte for byte: metadata, other
cells and their outputs, indentation, key order and the final newline. Only
the changed values are rewritten, in the notebook's own indent with sorted
keys, as nbformat writes them. `notebook_edit` is a `write_workspace` tool like
`edit_file`: it asks for approval, stays inside the workspace, records a
checkpoint, and can be undone with `/rewind`. The terminal shows its diff as
cell text; editors connected over ACP get the file's JSON.

## Isolated shell

`run_shell` starts a fresh non-interactive process for each approved call. It
never reuses the interactive terminal PTY, inherits no environment variables,
and runs from the canonical workspace. The caller selects the shell program,
arguments, safe `PATH`, output ceiling, and timeout. Tool input may shorten the
timeout but cannot raise it. Standard output keeps its head while standard
error keeps its tail, preserving the most useful diagnostics within the shared
result budget. Cancellation and timeout terminate and reap the child; Unix
builds terminate the complete process group.

## Interactive approvals

The bounded approval channel transfers one pending request from execution to a
trusted terminal UI. Metadata carries the stable request identifier, tool,
risk, and argument digest; raw arguments are transient and accessible only from
the UI-side pending value. A decision is consumed once. Dropping the pending
value, losing either channel endpoint, or cancelling the session denies the
request. A full UI queue is polled with cancellation instead of blocking the
agent indefinitely.

## Next slices

1. [x] Workspace-confined read and directory-list tools.
2. [x] Isolated shell execution with output/time ceilings.
3. [x] Interactive allow-once approval bridge for negotiate mode.
4. [x] `crumb mcp serve` entry point and Harness Cordis composition.
5. [x] Supervised local STDIO client with namespaced discovery and cancellation.
6. [x] Supervised remote Streamable HTTP client with scoped credential resolution.
7. [x] OAuth sign-in for remote servers (`crumb mcp add|login|logout|list|remove`).

The stdio entry point registers `read_file`, `list_directory`, and checkpointed
`write_file`. Its stdout is MCP-only and it loads limits, mode, and exact
user-owned permission allowlists from the workspace's live
`.crumb/agent.json`. The checked-in Cordis composition exposes these tools as
`mcp__crumb__...` and omits Harness-native shell and filesystem plugins.

## Delegating a task to Crumb

`crumb mcp serve` also offers `crumb_agent`, which lets another agent hand
Crumb a whole task instead of calling its tools one by one. The call runs one
non-interactive turn, as `crumb exec` does, in the workspace the server started
in, and returns the final answer as text plus `session_id`, `finish_reason`,
and token usage as structured content. The inner agent cannot ask questions,
and its tool calls follow the same configured approvals, so delegating grants
nothing the user's `.crumb/agent.json` does not. The call itself is classed as
network access because it reaches the model provider and spends the user's
credit; the default `sensitive-only` mode allows it, and `always-ask` requires
listing `crumb_agent` in `allow_network_tools`.

A delegated task can run for many minutes, and clients drop a server that stays
silent too long. When a `tools/call` request carries `_meta.progressToken`, the
server runs the call on a worker thread and sends `notifications/progress`
every 15 seconds until the response is ready.

The server reads stdin while a call runs, so `notifications/cancelled` stops
that call, which returns `tool call cancelled`. Requests still run one at a time
and are answered in the order they arrived. Up to 64 are read ahead; beyond
that, reading pauses until one finishes.
