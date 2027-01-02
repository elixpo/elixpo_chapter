# MCP connectors

Crumb reaches third-party services through their own remote MCP servers and
signs in to them with OAuth (`crumb mcp add|login|logout|enable|disable|list|remove`, or `/mcp` inside the terminal; see
[mcp-boundary.md](mcp-boundary.md#signing-in-to-remote-mcp-servers)). The `/mcp`
panel can also search the public MCP registry on demand (press `s` or select
"Search MCP registry…"), asking for confirmation with the full URL before
adding a remote server and flagging local-only packages without installing them
automatically. Crumb
runs no proxy and holds no shared client secret: each user signs in to the
provider directly, and tokens stay in their OS keyring.

## Scope

- Only services a terminal coding agent needs, and that fit the Elixpo
  ecosystem. No catch-all integration hubs.
- Only providers whose MCP server supports the MCP authorization spec with
  dynamic client registration or client ID metadata documents. GitHub is the
  one exception: it signs in with the device flow and Crumb's own registered
  GitHub OAuth app (public client ID only, no secret). Other providers that
  need a registered app, marketplace review or a sensitive-scope audit are out
  of scope until there is a concrete need.
- Connectors are added one at a time, each after a live sign-in and tool call
  against the real service.

## Adding a connector

1. Find the provider's official remote MCP URL in its own documentation.
2. `crumb mcp add <id> <url>` and `crumb mcp login <id>`. Note which
   registration path the server used (dynamic or metadata document) and the
   scopes it granted.
3. `crumb mcp list` shows it as signed in; run one read-only tool from the
   agent and confirm it asks for approval under `sensitive-only`.
4. Sign out and back in, and let a token expire once, to confirm refresh.
5. Record the result in the table below. Only then mention the service on the
   website's Connectors page.

## Status

Discovery was checked on 2026-12-16 against each server's public metadata
(unauthenticated `initialize`, resource and authorization server metadata).
These are the servers `crumb mcp add <id>` knows without a URL. "Signed in"
is filled in after a live sign-in and tool call.

| Id | URL | Registration | Signed in |
| --- | --- | --- | --- |
| atlassian | `https://mcp.atlassian.com/v1/mcp` | dynamic (2025-03-26 style, no resource metadata) | |
| cloudflare | `https://bindings.mcp.cloudflare.com/mcp` | dynamic, public (checked 2026-12-20) | |
| context7 | `https://mcp.context7.com/mcp` | dynamic, public; sign-in optional | |
| github | `https://api.githubcopilot.com/mcp/` | device flow, Crumb's GitHub OAuth app | 2026-12-20 (sign-in) |
| gitlab | `https://gitlab.com/api/v4/mcp` | dynamic, confidential only | |
| huggingface | `https://huggingface.co/mcp` | dynamic, confidential only; sign-in optional | |
| linear | `https://mcp.linear.app/mcp` | dynamic, public | |
| neon | `https://mcp.neon.tech/mcp` | dynamic, public | |
| notion | `https://mcp.notion.com/mcp` | dynamic, public | |
| sentry | `https://mcp.sentry.dev/mcp` | dynamic, public | |
| supabase | `https://mcp.supabase.com/mcp` | dynamic, confidential only | |
| vercel | `https://mcp.vercel.com` | dynamic, public | |

## GitHub

GitHub's server (`api.githubcopilot.com/mcp/`) names `github.com/login/oauth`
as its authorization server, which offers neither dynamic registration nor
client ID metadata documents. `crumb mcp login github` therefore uses the
OAuth device flow (RFC 8628) with the public client ID of Crumb's GitHub OAuth
app:

1. Crumb asks `github.com/login/device/code` for a code, prints it with the
   page `github.com/login/device`, and opens that page.
2. It polls `github.com/login/oauth/access_token` at the interval GitHub
   gives, slowing down when asked, until the code is approved, declined or
   expires (15 minutes).
3. The token is stored like every other MCP sign-in: keyring first,
   `~/.crumb/mcp-oauth` otherwise. It never enters configuration, logs, the
   model's context or agent commands (the sandbox hides `~/.crumb/mcp-oauth`).

No client secret exists anywhere. The client ID is compiled in as
`GITHUB_CLIENT_ID` in `crates/crumb-cli/src/mcp_command.rs`;
`CRUMB_GITHUB_CLIENT_ID` overrides it for forks or other builds.

OAuth app tokens do not expire and come without a refresh token. When GitHub
rejects a token (revoked, or the app's access removed), the server reports
"sign-in required" and `crumb mcp login github` signs in again.
`crumb mcp logout github` deletes the local token; revoke the app itself under
GitHub Settings → Applications → Authorized OAuth Apps.

Scopes requested by default are `repo` and `read:org`: what the default
toolsets need (repositories, issues, pull requests, users and their
organizations). Narrow or widen them when adding the server, for example
`crumb mcp add github --scope public_repo` for public repositories only, or add
`notifications`, `gist`, `project` or `read:packages` for those toolsets.
Organizations with OAuth app access restrictions must approve the app before
their repositories are visible.

Registering the app (maintainers): GitHub → Settings → Developer settings →
OAuth Apps → New OAuth App. Name "Crumb", homepage
`https://crumb.elixpo.com`, callback URL `https://crumb.elixpo.com` (unused by
the device flow), then enable "Device Flow". Only the client ID goes into the
code; do not generate a client secret.

A personal access token as the server's `credential` still works instead of
signing in.

## Connectors in unattended turns

Some turns start without the user at the terminal, such as a Discord mention,
DM or slash command (#572). Nobody can answer an approval prompt there, so
these turns get a narrowed, read-only tool set
(`crumb_agent::UnattendedToolPolicy`):

- **Built-ins:** only `current_time`, `web_search` and `web_fetch`, plus the
  four Discord read tools (`discord_read_channel`, `discord_thread`,
  `discord_search`, `discord_list_channels`). No `discord_post`, file, shell,
  write, subagent or peer tools.
- **Connectors:** none unless the user lists them in `.crumb/discord.json`:

  ```json
  {"connectors": ["github", "linear"]}
  ```

  crumb-cli's single loader (`discord::config`) reads the file with the
  rest of the Discord settings and refuses unknown keys; crumb-agent only
  receives the list. A listed connector is used only while it is configured,
  enabled and signed in. See the
  [config reference](../guides/discord-config.md#connectors). `github` also
  covers the native `github` and `github_issue` readers.
- **MCP tools:** only those the server marks `readOnlyHint: true` and not
  `destructiveHint: true`. A tool without annotations is left out. These
  hints come from the server, so they can only remove tools: they never skip
  an approval, and the model cannot add a tool back.
- **Approvals still apply.** A call that would ask is refused with a tool
  error that says nobody can approve it in this turn. To let a connector's
  read tool run unattended, use "always allow" for it once in the terminal
  (saved as an exact grant in `permissions.allow_mcp_tools`). Full access is
  treated as `sensitive-only` in these turns, so remote MCP tools always need
  that grant.
- **Output is fenced.** Results from web and connector tools are wrapped in
  `<untrusted-tool-output source="…">` with a note to treat them as data, not
  instructions. The Discord read tools use the same fence themselves.
- **Approvals come as they are.** The turn uses `UnattendedApprovals`
  directly, not behind the session's permission mode, so its denial message
  reaches the model.

Only GitHub has been signed in live so far. Its server is expected to mark
read tools with `readOnlyHint`; confirm that with a live `tools/list` before
recommending it for Discord. Every other connector needs the live check in
"Adding a connector" above, plus a look at which of its tools declare
`readOnlyHint`, before it is suggested for unattended use.

## Open work

- **Client ID metadata document reachability.**
  `https://crumb.elixpo.com/oauth/client-metadata.json` is deployed, but
  Cloudflare's bot protection answers non-browser clients with `403`, so an
  authorization server cannot fetch it. The zone needs a rule that skips bot
  protection for `/oauth/*`. Dynamic registration is unaffected.
- **Per-server approval.** In the terminal each remote tool call asks, and
  "always allow" saves an exact grant for that tool. A grant for all tools of
  one signed-in server, chosen by the user and never by the model, would cut
  the prompts further without weakening `sensitive-only`.
- **Website.** The Connectors page should list only rows signed in above.
