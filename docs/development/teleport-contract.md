# Teleport and sign-in contract with chat.elixpo

**Confirmed** by chat.elixpo on 2026-12-23. Their side is
elixpo/chat.elixpo#77 (`docs/CRUMB_API.md` and `tests/devices.test.ts` on
`feat/crumb-sign-in`); Crumb's side is `crates/crumb-cli/src/chat_elixpo/`.
Tracking issue: #651; the channel with chat.elixpo is elixpo/chat.elixpo#71.

## Goal

A person signs in to chat.elixpo from Crumb, uses the models of their plan
there (charged to their credits), and runs `crumb --teleport <chat session
id>` to continue a session they started on the website. Later, the reverse:
a terminal session opens on the website.

Base URL: `https://chat.elixpo.com/api/crumb/v1`. Crumb sends the token to
that exact origin (scheme, host and port) and nowhere else, including after
a redirect; `ChatOrigin::allows` is the one check.

## Sign-in (RFC 8628 device flow)

```http
POST /device/authorize
Content-Type: application/json

{"client_name": "Crumb", "device_name": "Crumb on Linux"}
```

`200` answers `device_code`, `user_code`, `verification_uri`,
`verification_uri_complete`, `expires_in` (600) and `interval` (5). The
person approves at `https://chat.elixpo.com/device`, where they compare the
code, so Crumb always prints `user_code` next to the link, even when it opens
the browser. `device_name` is a label, at most 60 characters; Crumb sends
"Crumb on <OS>" and sends a host name only when given
`crumb chat login --device-name <name>`.

```http
POST /device/token
Content-Type: application/json

{"grant_type": "urn:ietf:params:oauth:grant-type:device_code", "device_code": "…"}
```

Until the person decides, `400` with a plain-string error, as in RFC 8628:
`{"error": "authorization_pending"}`, `slow_down` (Crumb waits 5 seconds
longer from then on), `access_denied` or `expired_token`. Then, once,
`200` with `access_token`, `token_type: "Bearer"`, `expires_in` (90 days)
and `scope`. Tokens start with `crumb_`; there is no refresh token. After a
401 Crumb deletes the token and asks the person to sign in again.

Crumb keeps the token in the OS keyring (service `crumb.elixpo`, account
`chat-elixpo-token`), or where there is none in `~/.crumb/chat-elixpo/token`,
readable only by its owner. Agent commands cannot read that folder.

## Signed-in requests

All send `Authorization: Bearer <token>`.

| Request | Answer | Crumb uses it for |
|---|---|---|
| `GET /me` | `user.name`, `plan`, `credits.daily`, `credits.extra`, `scope` | `crumb chat status`; the plan name in the 402 message |
| `DELETE /device` | Ends the token that asks | `crumb chat logout`, which deletes the local token even when this fails |
| `GET /models` | OpenAI list of the plan's tool-capable packs and models, each with `name`, `context_window` (integer or null) and `capabilities: {tools, vision, reasoning}` | The `chat/` catalogue in `/model` |
| `POST /chat/completions` | OpenAI format, `tools` and `stream` passed through; usage in the last event when the upstream sends it | The `chat/` provider |
| `GET /sessions` | Up to 100: `id`, `title`, `repo`, `branch`, `status`, `updated_at_ms` | `crumb chat sessions` |
| `GET /sessions/{id}/export` | One session file, version 1 | `crumb --teleport <id>` |

`/chat/completions` notes: the gateway may lower `max_tokens` to what the
credits cover, which Crumb accepts. A streamed tool call may arrive whole in
one delta rather than in pieces, and usage may be missing; Crumb handles
both. The request body is at most 4 MiB.

After a 200, the gateway relays the provider's SSE bytes unchanged, so an
error in the middle of a stream is the provider's own, usually
`data: {"error": {...}}` with any code. Crumb treats an `error` object in the
stream, or a stream that ends without `[DONE]`, as a failed answer, never as
a sign-out, whatever the code says. (Pollinations' own streams are read as
before.)

## Errors

Every route but `/device/token` answers errors as
`{"error": {"code": "…", "message": "…", "type": "…"}}`. Before a stream
starts, provider failures arrive as `upstream_error` with 502 or the
provider's own 5xx; the provider's 400, 413 and 422 pass through. So a 401 is
always about the Crumb token, and a 402 is always one of `out_of_credits`,
`upgrade_required` or `credit_limit`. Crumb prints `message` only after
removing control and direction-changing characters, and never more than 300
characters of it.

| Status | Meaning | Crumb shows |
|---|---|---|
| 400 | The model or the request is not valid | chat.elixpo's message |
| 401 | Token missing, too old or signed out | Deletes the token: "your chat.elixpo sign-in has expired or was revoked; run `crumb chat login` again" |
| 402 `out_of_credits` | Too few credits, or credits held for running calls | "You are out of chat.elixpo credits on the <plan> plan …" |
| 402 `upgrade_required` | The model needs a higher plan | "This chat.elixpo model needs a higher plan than <plan> …" |
| 402 `credit_limit` | A sandbox key's spending limit is reached | "This key's spending limit is reached …" |
| 404 | No such session, also when it belongs to someone else | "chat session <id> was not found, or it is not yours" |
| 409 | A turn is running in the session | "a turn is still running on the web …; wait for it to finish or stop it there" |
| 413 | A chat request over 4 MiB | "This request is too large for chat.elixpo (4 MiB at most). Run /compact or start a new session" |
| 429 | Over 120 chat requests a minute, or over 30 exports in 10 minutes; `Retry-After` in seconds, up to 600 for exports | Chat: waits for `Retry-After` up to 60 s and retries with backoff, and reports anything longer as "rate limiting". Export: never waits; "chat.elixpo allows 30 every 10 minutes. Try again in <N minutes>." |
| 502, other 5xx `upstream_error` | The model provider behind chat.elixpo failed | Retried with backoff, then "chat.elixpo's model provider failed; try again in a moment"; never a sign-out |

## Web to terminal: the export

```http
GET /api/crumb/v1/sessions/{id}/export
Authorization: Bearer <token>
Accept: application/json
```

- **`{id}`**: 1-64 ASCII letters, digits, `-` or `_`. `crumb --teleport X`
  treats `X` as a chat session id when it matches that rule and no file `X`
  exists in the current folder; otherwise it is a file path.
- **Response 200**: one session file, version 1, with `Content-Length`. Crumb
  treats it as untrusted, as any imported file: new id, mode ignored, no
  settings or permissions applied, at most 32 MiB.
- **What it holds**: the requests and answer text with known keys removed;
  for a GitHub session, `workspace.git_branch`, `git_commit` and the
  optional `git_remote` (the pushed ones after a push); `conversation.action_facts`
  lists changed files. Tool output and keys are never in it.
- **Long sessions**: over 3.5 MiB, the oldest turns are left out and
  `conversation.summary` says so. Export never answers 413; Crumb keeps a
  413 message only as a fallback.
- **Unpushed changes**: not in the export; `conversation.summary` says they
  exist only on the website. Crumb shows the summary after every import.
- **Branch**: Crumb compares `git_branch` and `git_commit` with the local
  checkout and only fetches or switches after the person says yes. It
  fetches from `origin`.
- **`git_remote`**: Crumb keeps the value only if it is an `https://` URL
  with no user name or password and at most 512 characters; otherwise it
  drops it and says so. When this folder's `origin` names another repository
  (compared as `host/owner/repo`, so the HTTPS and SSH spellings of one
  repository match), teleport warns: "This session came from <remote>, but
  this folder's origin is <origin>." It does nothing else about it.
  `crumb session export` writes `git_remote` when the local `origin` is an
  HTTPS URL, without any user name, password or query; SSH remotes are never
  exported.

## Terminal to web (later)

After the website can import a session file:

```http
POST /api/crumb/v1/sessions/import
Authorization: Bearer <token>
Content-Type: application/json
<body: one session file, version 1, at most 32 MiB>
```

`201` returns `{"id": "<chat session id>", "url": "https://chat.elixpo.com/c/<id>"}`
and Crumb prints or opens the URL. The website gives the session a new id,
treats the file as untrusted, and starts it in its own sandbox mode. Crumb
would offer this as `crumb session push <id>`; the same errors apply, plus
`422` for a file the website cannot read.
