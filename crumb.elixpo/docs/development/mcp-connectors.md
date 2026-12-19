# MCP connectors

Crumb reaches third-party services through their own remote MCP servers and
signs in to them with OAuth (`crumb mcp add|login|logout|list|remove`; see
[mcp-boundary.md](mcp-boundary.md#signing-in-to-remote-mcp-servers)). Crumb
runs no proxy and holds no shared client secret: each user signs in to the
provider directly, and tokens stay in their OS keyring.

## Scope

- Only services a terminal coding agent needs, and that fit the Elixpo
  ecosystem. No catch-all integration hubs.
- Only providers whose MCP server supports the MCP authorization spec with
  dynamic client registration or client ID metadata documents. Providers that
  need a registered OAuth app, marketplace review or a sensitive-scope audit
  are out of scope until there is a concrete need.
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
| context7 | `https://mcp.context7.com/mcp` | dynamic, public; sign-in optional | |
| gitlab | `https://gitlab.com/api/v4/mcp` | dynamic, confidential only | |
| huggingface | `https://huggingface.co/mcp` | dynamic, confidential only; sign-in optional | |
| linear | `https://mcp.linear.app/mcp` | dynamic, public | |
| neon | `https://mcp.neon.tech/mcp` | dynamic, public | |
| notion | `https://mcp.notion.com/mcp` | dynamic, public | |
| sentry | `https://mcp.sentry.dev/mcp` | dynamic, public | |
| supabase | `https://mcp.supabase.com/mcp` | dynamic, confidential only | |
| vercel | `https://mcp.vercel.com` | dynamic, public | |

Not supported: GitHub (`api.githubcopilot.com/mcp/`) offers neither dynamic
registration nor client ID metadata documents, so it needs a registered Crumb
OAuth app; until then a personal access token works as a `credential`.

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
