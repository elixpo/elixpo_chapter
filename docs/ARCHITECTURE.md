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
```

## A chat turn

1. `POST /api/chat` checks the session, the plan, the daily credits and the rate limit, then saves the message.
2. `src/lib/agent/harness.ts` streams the model, runs the tools it asks for, and repeats until there is an answer or the pack's step limit is reached.
3. Each event goes to the browser as one JSON line and is folded into the message by `applyEvent`. The same function builds the saved copy, so a reload shows what was streamed.
4. When a model is missing, busy or failing before it has sent text, the next one in the pack takes over.
5. Closing the page or pressing Stop ends the turn. What was written so far is kept.

## Models

- `src/lib/models/packs.ts` lists the models for each pack (Quick, Balanced, Deep, Code) and each media task. The first choice in a pack is the route Crumb uses.
- The cron job stores the live catalogue in D1 and records what changed. `/models` shows both.
- `snapshot.json` is the committed copy, used before the first refresh. The Model sync workflow keeps it current through pull requests and says when a route in use has lost its model.
- Adding a model: change `packs.ts`, run `npm test`.

## Credits

One credit is 0.001 pollen of model cost, taken from the catalogue's own prices. Every call writes a row to `usage_ledger`. The daily allowance per plan is in `src/lib/billing/plans.ts`. Elixpo Pay owns the charged price: `billing/catalog.json` is what it is sent.

## Crumb

Crumb is a Rust process that works in a real folder with a shell. A Worker has neither, so there are two lanes:

| Lane | Runs | For |
|---|---|---|
| Edge (built) | The TypeScript harness in this repo | Chat, search, media, artifacts |
| Workspace (planned) | `crumb exec --stream-json` in a sandbox | Repositories, running code, long tasks |

Both speak the same events, so the interface does not change. The edge lane adds `id` on tool events, and `asset`, `artifact`, `sources` and `result` events. Crumb needs these before the workspace lane can be built. If the harness crate compiles to WebAssembly, the edge lane can use it directly.

## Security

- The browser holds a random session token. D1 stores only its hash. Accounts tokens are dropped after sign-in.
- Every API route checks the session and ownership itself. The middleware is only a convenience.
- Requests from another site are refused. Limits are counted in D1.
- `read_page` opens public addresses only, checks every redirect, and only opens addresses the user, a search or an opened page supplied. A page cannot make the agent send data to an address it invented.
- Artifacts run in a sandboxed frame with no network, cookies or storage.
- Uploads are typed by their contents. HTML and SVG are never served as pages.
- Webhooks are verified by signature and time. An older payment event cannot undo a newer one.
- Files: see [STORAGE.md](STORAGE.md).
