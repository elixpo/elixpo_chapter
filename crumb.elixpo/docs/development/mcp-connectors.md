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

| Service | Registration | Status |
| --- | --- | --- |
| *(none verified yet)* | | |

First candidates, in order: GitLab, Linear, Sentry, Atlassian, Supabase,
Cloudflare, Vercel, Notion, Hugging Face, Context7. GitHub's MCP server does
not offer dynamic registration, so it waits for a decision on a registered
Crumb OAuth app or a device flow.

## Open work

- **Client ID metadata document reachability.**
  `https://crumb.elixpo.com/oauth/client-metadata.json` is deployed, but
  Cloudflare's bot protection answers non-browser clients with `403`, so an
  authorization server cannot fetch it. The zone needs a rule that skips bot
  protection for `/oauth/*`. Dynamic registration is unaffected.
- **Per-server approval.** Every remote tool still needs its own
  `/plugins allow mcp__<server>__<tool>` grant. A grant for all tools of one
  signed-in server, chosen by the user and never by the model, would make
  connectors practical without weakening `sensitive-only`.
- **Named connectors.** Once a few are verified, a small built-in catalog
  (id, URL, default scopes) lets `crumb mcp add linear` work without a URL.
  Entries are added only for verified rows of the status table.
- **Website.** The Connectors page should list only verified rows.
