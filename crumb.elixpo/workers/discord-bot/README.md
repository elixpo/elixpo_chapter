# crumb-discord

The Crumb relay for Discord (elixpo/crumb.elixpo#572, per-user routing).

Each server owner runs their own Discord bot with `crumb discord serve`. When someone else mentions
or DMs that bot, the bot sends a `route` to this relay, and the relay passes it to that person's own
Crumb. Their Crumb runs the turn with their connectors, memory, sessions and Pollinations balance,
asks them to approve the reply, and sends it back; the owner's bot posts it.

```
Discord ⇄ owner's bot (crumb discord serve) ⇄ CrumbRelay (owner) ⇄ CrumbRelay (user) ⇄ the user's Crumb
```

The relay never calls a model, never talks to Discord and holds no Discord credentials. It stores
no message text and logs ids only. The protocol is in [PROTOCOL.md](PROTOCOL.md).

## What it does

- `GET /relay`: the WebSocket for both kinds of connection, signed in with a Crumb CLI token:
  - **user**: an account's own Crumb (terminal, background job or VS Code);
  - **bot**: an owner's bot, which registers its Discord bot id and servers. The bot id is bound to
    the owner's account in D1 (`discord_bots`) on first use, and refused for any other account.
- `GET /`: a health note.
- `CrumbRelay`: one SQLite-backed Durable Object per crumb.elixpo account, using WebSocket
  hibernation, so idle connections cost no duration. Up to 10 connections per account, of which at
  most 2 distinct bots. Open requests (route → draft → post) are kept for 24 hours.
- Routing looks up `discord_links` (Discord user → Crumb account, from the site). Unlinked users get
  a link to `https://crumb.elixpo.com/connect/discord`; nobody spends anyone else's balance.

## Files

```
src/index.ts   entry: default fetch and the CrumbRelay export
src/app.ts     HTTP routes (GET /relay, GET /)
src/relay.ts   CrumbRelay Durable Object and protocol 2
src/auth.ts    Crumb CLI token check (same rules as crumb.elixpo/lib/accounts-device.ts)
src/env.ts     bindings, logging
test/*.test.ts node --test, no keys and no network
```

## Setup

There is no Discord application on the server side.

1. **Apply the site migrations** on the `crumb-elixpo` D1 database, through the site's normal
   deploy: `0005_discord.sql` (`discord_links`, from #573) and `0006_discord_bots.sql`
   (`discord_bots`).
2. **Set the one secret** (the value never goes in the repo):
   ```sh
   cd workers/discord-bot
   npx wrangler secret put ACCOUNTS_CLI_CLIENT_ID   # same value as the site's NEXT_PUBLIC_ELIXPO_CLIENT_ID_CLI
   ```
   Without it every connection is refused.
3. **Deploy the Worker:**
   ```sh
   npm ci
   npm test
   npx wrangler deploy
   ```

`wrangler.jsonc` also has the D1 binding, the `LIMITER` rate limit (20 routed events a minute per
linked account) and the Durable Object binding.

## Development

```sh
npm test           # node --test, Node 22.18+ (runs TypeScript directly)
npm run typecheck
npx wrangler dev
```

Tests fake D1, the Durable Object state and sockets, and wire several accounts' relays together
through a fake namespace, so they need no Cloudflare account, no Discord and no network.
