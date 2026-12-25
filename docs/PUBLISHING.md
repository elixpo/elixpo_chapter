# Published pages

A person can publish one version of an artifact at its own address. The code is in `src/lib/publish/`.

## Who can read what

- One query, `readPublished`, answers every public address. It returns the published version only. The chat, other versions and the owner are never in the answer.
- Unpublishing deletes the address. Publishing again makes a new one.
- Artifacts of a temporary chat cannot be published. A copy made by branching a chat is not public.
- Pages ask search engines to stay away until the owner turns listing on.
- Views are a plain number. No address, cookie or visitor id is stored.
- A generated picture in a published document opens for visitors while the document is public. An uploaded one does not.

## Where code runs

HTML apps, React components and diagrams run in a sandboxed frame: no cookies, no storage, no requests, and no way to move the page around it. Documents, code and drawings are laid out by the app and run nothing.

| `PUBLISHED_ORIGIN` | Address of a page that runs code |
|---|---|
| Not set | `https://chat.elixpo.com/p/<id>`, inside the frame |
| Set | `https://<that host>/<id>`, a host with no app on it |

Set it before opening publishing to many people. If a browser flaw ever broke the sandbox, the page would still be on another site than the app.

1. Pick a domain that is **not** under `elixpo.com`, since sites under one domain can share cookies.
2. Add it to the Worker as a custom domain in Cloudflare.
3. Set `PUBLISHED_ORIGIN = "https://that-domain"` under `[vars]` in `wrangler.toml`. An address on the app's own host, or without https, is ignored and logged.

`src/lib/publish/pages.ts` answers that host before the app does, so no app route exists there.

**Known limit.** Chromium ignores the rule against WebRTC, so code written for it can still open a peer connection. It can only send what is in the artifact or what a visitor types into it. Reports and take-down are the answer to a page that asks for private data.

## Reports and take-down

Every page has a Report link. Limits: 5 an hour for one visitor, 40 an hour for one page. Set `MODERATION_SECRET` (`openssl rand -hex 32`) to use the operator routes. Without it they refuse everyone.

```bash
AUTH="Authorization: Bearer $MODERATION_SECRET"
# Open reports, oldest first
curl -H "$AUTH" https://chat.elixpo.com/api/moderation/reports
# Take a page down. The owner sees the reason and cannot publish it again.
curl -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"action":"take_down","reason":"It asked for passwords."}' \
  https://chat.elixpo.com/api/moderation/published/<id>
```

`restore` brings a page back. `dismiss` closes its reports and leaves it public. Nobody is told about a new report, so look at the list regularly.

## The frame files

`public/frame/` holds Mermaid, React and the compiler for components. Each is loaded on first use. After updating one of those packages, run `npm run frame:build`. It also rewrites the licence notices.
