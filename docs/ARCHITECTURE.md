# Architecture

One Next.js app on Cloudflare Workers. It holds chat, Studio, the library, projects, news, podcasts and weather.

```mermaid
graph LR
  B[Browser] -->|POST /api/chat, NDJSON events| W[Worker]
  W --> H[Agent harness<br/>src/lib/agent]
  H -->|models, search, media| P[Pollinations]
  H --> T[Tools]
  W --> D[(D1)]
  W --> C[(Cloudinary)]
  W --> A[Elixpo Accounts]
  W --> Y[Elixpo Pay]
  W --> M[Elixpo Mails]
  K[Cron, every 6 hours] -->|model catalogue| W
  S[Cron, every 5 minutes] -->|scheduled tasks, sandboxes| W
```

## A chat turn

1. `POST /api/chat` checks the session, the plan, the daily credits and the rate limit, then saves the message.
2. `src/lib/agent/harness.ts` streams the model, runs the tools it asks for, and repeats until there is an answer or the pack's step limit is reached.
3. Each event goes to the browser as one JSON line and is folded into the message by `applyEvent`. The same function builds the saved copy, so a reload shows what was streamed.
4. When a model is missing, busy or failing before it has sent text, the next one in the pack takes over.
5. A Durable Object owns the running turn, so it goes on when the page is closed and any tab can join it. Stop ends it and keeps what was written. See [LIVE_TURNS.md](LIVE_TURNS.md).

## A voice call

1. The browser opens a WebSocket to `/api/voice`. `worker/voice.ts` answers it before Next.js does, because a route handler cannot hold a socket.
2. The Worker asks `POST /api/voice` to check the session, credits and rate limit and to write the instructions. Only the Worker knows the secret for that route.
3. `src/lib/voice/relay.ts` joins the browser to the realtime model. The browser can send sound, interruptions and a hang-up, and nothing else.
4. Each reply is charged and saved when it ends. A reply cut off by hanging up is charged by the sound already sent.

`npm run dev` has no Worker. For calls, also run `npm run dev:voice` and open port 8787.

## Models

- `src/lib/models/packs.ts` lists the models for each pack (Quick, Balanced, Deep, Code) and each media task. The first choice in a pack is the route Crumb uses.
- The cron job stores the live catalogue in D1 and records what changed. `/models` shows both.
- `snapshot.json` is the committed copy, used before the first refresh. The Model sync workflow keeps it current through pull requests and says when a route in use has lost its model.
- Adding a model: change `packs.ts`, run `npm test`.

## Credits

One credit is 0.001 pollen of model cost, taken from the catalogue's own prices. Every call writes a row to `usage_ledger`. The daily allowance is used first, then extra credits from `credit_purchases`. The daily allowance per plan is in `src/lib/billing/plans.ts`. Elixpo Pay owns the charged price: `billing/catalog.json` is what it is sent.

## Crumb

Crumb is a Rust process that works in a real folder with a shell. A Worker has neither, so there are two lanes:

| Lane | Runs | For |
|---|---|---|
| Edge (built) | The TypeScript harness in this repo | Chat, search, media, artifacts |
| Workspace (built) | `crumb exec --stream-json` in a sandbox | Code sessions: repositories, running code, long tasks |

Both speak the same events, so the interface does not change. The edge lane adds `id` on tool events, and `asset`, `artifact`, `sources` and `result` events. `src/lib/code/crumb-events.ts` adds what Crumb does not send. See [CODE_SESSIONS.md](CODE_SESSIONS.md). If the harness crate compiles to WebAssembly, the edge lane can use it directly.

## Security

- The browser holds a random session token. D1 stores only its hash. Accounts tokens are dropped after sign-in.
- Every API route checks the session and ownership itself. The middleware is only a convenience.
- Requests from another site are refused. Limits are counted in D1.
- `read_page` opens public addresses only, checks every redirect, and only opens addresses the user, a search or an opened page supplied. A page cannot make the agent send data to an address it invented.
- Connected apps: a tool that changes something waits for the person. See [CONNECTORS.md](CONNECTORS.md).
- Artifacts run in a sandboxed frame that cannot send requests or read cookies or storage. Published ones: [PUBLISHING.md](PUBLISHING.md).
- Uploads are typed by their contents. HTML and SVG are never served as pages.
- Webhooks are verified by signature and time. An older payment event cannot undo a newer one.
- Files: see [STORAGE.md](STORAGE.md).
