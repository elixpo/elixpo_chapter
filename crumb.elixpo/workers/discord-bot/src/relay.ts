/**
 * CrumbRelay: one Durable Object per crumb.elixpo account (`idFromName(user_id)`). Protocol 2.
 *
 * Two kinds of connection reach it, both signed in with the account's Crumb CLI token:
 * - **user**: the account's own Crumb (terminal, background job or VS Code). It receives `event`s
 *   for Discord messages addressed to it and answers with `draft`, `post`, `cancel` and
 *   `request_buttons`.
 * - **bot**: the account's Discord bot (`crumb discord serve` on the owner's machine). It registers
 *   its Discord bot user id (bound to this account in D1) and sends `route` for messages from other
 *   people. It receives their `post`, `cancel` and `request_buttons`, and answers with `post_result`
 *   and `button`.
 *
 * A route goes from the owner's relay to the linked user's relay, and the user's answers go back
 * the same way, only ever to the bot that routed the request. Each side keeps a small table of open
 * requests (`out:<request_id>` at the owner, `in:<request_id>` at the user) that expires after
 * ROUTE_TTL_MS.
 *
 * Uses the WebSocket Hibernation API, so an idle connection costs no duration; per-socket state lives
 * in socket attachments. `{"type":"ping"}` is answered by the runtime without waking the object.
 *
 * Discord content (message text, context, names) and draft text are untrusted data: the relay checks
 * types and sizes, passes them on, and never stores or logs them. Logs carry ids only.
 * Nothing here calls a model or talks to Discord. See PROTOCOL.md.
 *
 * Internal routes (reached only through the RELAY binding, never from the internet):
 *   GET  /connect   WebSocket upgrade, forwarded by the Worker after the offline claim check
 *   POST /deliver   {owner, bot, event}             at the user's relay → {delivered, duplicate?}
 *   POST /to-bot    {from, bot, request_id, message} at the owner's relay → {ok, reason?}
 *   POST /to-user   {from, bot, request_id, message} at the user's relay  → {ok}
 */

import { DEVICE_SCOPES, bearer, checkClaims, tokenHash, verifyWithAccounts } from "./auth.ts";
import { type Env, type Json, json, log, site } from "./env.ts";

export const PROTOCOL = 2;
/** At most this many connections per account at once, bots included. */
export const MAX_DEVICES = 10;
/** Of those, at most this many distinct bots. */
export const MAX_BOTS = 2;
/** A successful accounts.elixpo check is reused this long (and never past the token's expiry). */
export const VERIFY_CACHE_MS = 60_000;
/** An open request (route → draft → post) is forgotten this long after it was routed. */
export const ROUTE_TTL_MS = 24 * 60 * 60_000;
/** Largest frame the relay accepts, in bytes. */
export const MAX_FRAME = 64 * 1024;
export const MAX_CONTENT = 4000;
export const MAX_CONTEXT = 50;
/** Discord's message limit. */
export const MAX_TEXT = 2000;
export const MAX_GUILDS = 100;
const MAX_NAME = 100;
const MAX_ERROR = 200;

/** Close codes the client should know (also in PROTOCOL.md). */
export const CLOSE = {
  expired: 4001,
  protocol: 4002,
  botTaken: 4003,
  tooManyBots: 4004,
  replaced: 4005,
  tooBig: 1009,
  unavailable: 1011,
} as const;

export type Role = "user" | "bot";

export interface Attachment {
  account: string;
  exp: number; // token expiry, seconds
  ready: boolean; // sent a valid hello
  role: Role | null;
  device: string | null;
  bot_user_id?: string;
}

/** At the owner's relay: a request its bot routed to `user`. */
interface Outgoing {
  user: string;
  bot: string;
  exp: number; // ms
}

/** At the user's relay: a request routed to it by `owner`'s bot `bot`. */
interface Incoming {
  owner: string;
  bot: string;
  exp: number; // ms
}

/** The parts of DurableObjectState this class uses (kept small so tests can fake it). */
export interface RelayState {
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<boolean>;
    list<T>(options: { prefix: string }): Promise<Map<string, T>>;
    getAlarm(): Promise<number | null>;
    setAlarm(time: number): Promise<void>;
  };
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
  setWebSocketAutoResponse?(pair?: WebSocketRequestResponsePair): void;
}

const send = (ws: WebSocket, message: Json) => {
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // the socket is closing; the runtime will call webSocketClose
  }
};

const close = (ws: WebSocket, code: number, reason: string) => {
  try {
    ws.close(code, reason);
  } catch {
    // already closed
  }
};

const attachment = (ws: WebSocket): Attachment | null => {
  try {
    return (ws.deserializeAttachment() as Attachment | null) ?? null;
  } catch {
    return null;
  }
};

const error = (ws: WebSocket, code: string, message: string, extra: Json = {}) =>
  send(ws, { type: "error", code, message, ...extra });

/** A device label: printable, short, no newlines. */
export function deviceLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.replace(/[^\x20-\x7e]/g, "").trim().slice(0, 64);
  return clean || null;
}

/** A Discord snowflake id (decimal digits), or null. */
export const snowflake = (value: unknown): string | null =>
  typeof value === "string" && /^\d{1,25}$/.test(value) ? value : null;

/** A request id chosen by the bot: 8–64 of [A-Za-z0-9_-]. A UUID fits. */
export const requestId = (value: unknown): string | null =>
  typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : null;

const optionalName = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value.slice(0, MAX_NAME) : undefined;

/** Frame size in bytes, without encoding short frames that can't be too big. */
export function frameBytes(raw: string): number {
  if (raw.length * 3 <= MAX_FRAME) return raw.length;
  return new TextEncoder().encode(raw).length;
}

export interface Route {
  request_id: string;
  kind: "mention" | "dm" | "slash";
  discord_user_id: string;
  guild_id?: string;
  channel_id: string;
  message_id: string;
  content: string;
  context: unknown[];
  guild_name?: string;
  channel_name?: string;
}

/** Checks a `route` from a bot. Only types and sizes: the content itself is never looked at. */
export function parseRoute(msg: Json, botId: string): { ok: true; route: Route } | { ok: false; reason: string } {
  const request_id = requestId(msg.request_id);
  if (!request_id) return { ok: false, reason: "request_id must be 8-64 characters of [A-Za-z0-9_-]" };
  if (msg.bot_user_id !== botId) return { ok: false, reason: "bot_user_id is not the bot this connection registered" };
  const kind = msg.kind;
  if (kind !== "mention" && kind !== "dm" && kind !== "slash") return { ok: false, reason: "kind must be mention, dm or slash" };
  const discord_user_id = snowflake(msg.discord_user_id);
  const channel_id = snowflake(msg.channel_id);
  const message_id = snowflake(msg.message_id);
  if (!discord_user_id || !channel_id || !message_id) return { ok: false, reason: "discord_user_id, channel_id and message_id must be Discord ids" };
  if (discord_user_id === botId) return { ok: false, reason: "a bot can't route its own messages" };
  let guild_id: string | undefined;
  if (kind === "dm") {
    if (msg.guild_id != null) return { ok: false, reason: "a dm has no guild_id" };
  } else if (msg.guild_id != null || kind === "mention") {
    guild_id = snowflake(msg.guild_id) ?? undefined;
    if (!guild_id) return { ok: false, reason: "guild_id must be a Discord id" };
  }
  if (typeof msg.content !== "string" || msg.content.length > MAX_CONTENT) return { ok: false, reason: `content must be a string of at most ${MAX_CONTENT} characters` };
  const context = msg.context ?? [];
  if (!Array.isArray(context) || context.length > MAX_CONTEXT) return { ok: false, reason: `context must be a list of at most ${MAX_CONTEXT} messages` };
  return {
    ok: true,
    route: {
      request_id, kind, discord_user_id, guild_id, channel_id, message_id,
      content: msg.content, context,
      guild_name: guild_id ? optionalName(msg.guild_name) : undefined,
      channel_name: optionalName(msg.channel_name),
    },
  };
}

/** The `event` a user's Crumb receives for a route. */
export function eventFor(route: Route, botId: string): Json {
  return {
    type: "event",
    request_id: route.request_id,
    kind: route.kind,
    discord_user_id: route.discord_user_id,
    ...(route.guild_id ? { guild_id: route.guild_id } : {}),
    channel_id: route.channel_id,
    message_id: route.message_id,
    content: route.content,
    context: route.context,
    via_bot: {
      bot_user_id: botId,
      ...(route.guild_name ? { guild_name: route.guild_name } : {}),
      ...(route.channel_name ? { channel_name: route.channel_name } : {}),
    },
  };
}

/** Per-account limit. No binding (or a failing one) means no limit, so a missing binding never blocks anyone. */
export async function tooFast(env: Env, key: string): Promise<boolean> {
  if (!env.LIMITER) return false;
  try {
    return !(await env.LIMITER.limit({ key })).success;
  } catch {
    return false;
  }
}

export class CrumbRelay {
  state: RelayState;
  env: Env;
  /** token hash → verified until (ms). Memory only; lost on eviction, which only costs one more check. */
  verified = new Map<string, { sub: string; until: number }>();
  /** The clock, replaceable in tests. */
  now: () => number = () => Date.now();

  constructor(state: RelayState, env: Env) {
    this.state = state;
    this.env = env;
    try {
      if (typeof WebSocketRequestResponsePair === "function") {
        state.setWebSocketAutoResponse?.(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
      }
    } catch {
      // not available (tests): webSocketMessage answers pings instead
    }
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/connect") return this.connect(request);
    if (request.method === "POST" && (path === "/deliver" || path === "/to-bot" || path === "/to-user")) {
      return json(await this.internal(path, (await request.json()) as Json));
    }
    return new Response("Not found", { status: 404 });
  }

  internal(path: string, body: Json): Promise<Json> {
    if (path === "/deliver") return this.deliver(body);
    if (path === "/to-bot") return this.toBot(body);
    return this.toUser(body);
  }

  /** Calls another account's relay, or this one directly when it's the same account. */
  async call(self: string, target: string, path: string, body: Json): Promise<Json> {
    if (target === self) return this.internal(path, body);
    const stub = this.env.RELAY.get(this.env.RELAY.idFromName(target));
    const res = await stub.fetch(`https://relay.internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return (await res.json()) as Json;
  }

  /** Full sign-in check, then the upgrade. Every rejection happens before the upgrade. */
  async connect(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("Expected a WebSocket upgrade", { status: 426 });
    const token = bearer(request);
    const account = request.headers.get("x-crumb-account") || "";
    const claims = token ? checkClaims(this.env, token, this.now()) : null;
    if (!claims || !account || claims.sub !== account) return unauthorized();
    if (!(await this.verify(token, claims.sub, claims.exp))) return unauthorized();
    if (this.state.getWebSockets().length >= MAX_DEVICES) {
      return json({ error: "too_many_devices", limit: MAX_DEVICES }, 429);
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.state.acceptWebSocket(server);
    const att: Attachment = { account, exp: claims.exp, ready: false, role: null, device: null };
    server.serializeAttachment(att);
    return new Response(null, { status: 101, webSocket: client });
  }

  async verify(token: string, sub: string, exp: number): Promise<boolean> {
    const key = await tokenHash(token);
    const now = this.now();
    const hit = this.verified.get(key);
    if (hit && hit.sub === sub && hit.until > now) return true;
    for (const [k, v] of this.verified) if (v.until <= now) this.verified.delete(k);
    if (!(await verifyWithAccounts(this.env, token, sub))) return false;
    this.verified.set(key, { sub, until: Math.min(now + VERIFY_CACHE_MS, exp * 1000) });
    return true;
  }

  /** Ready connections of one role whose sign-in hasn't expired. Expired ones are closed. */
  sockets(role: Role): WebSocket[] {
    const now = this.now() / 1000;
    const out: WebSocket[] = [];
    for (const ws of this.state.getWebSockets()) {
      const att = attachment(ws);
      if (!att) continue;
      if (att.exp <= now) {
        expire(ws);
        continue;
      }
      if (att.ready && att.role === role) out.push(ws);
    }
    return out;
  }

  botSocket(botId: string): WebSocket | undefined {
    return this.sockets("bot").find((ws) => attachment(ws)?.bot_user_id === botId);
  }

  // ── open requests ────────────────────────────────────────────────────────────

  /** An open request, or undefined when there is none or it has expired (then it's removed). */
  async entry<T extends { exp: number }>(key: string): Promise<T | undefined> {
    const value = await this.state.storage.get<T>(key);
    if (!value) return undefined;
    if (value.exp <= this.now()) {
      await this.state.storage.delete(key);
      return undefined;
    }
    return value;
  }

  async remember(key: string, value: Outgoing | Incoming): Promise<void> {
    await this.state.storage.put(key, value);
    if ((await this.state.storage.getAlarm()) == null) await this.state.storage.setAlarm(value.exp);
  }

  /** Drops expired requests and sets the alarm for the next one to expire. */
  async alarm(): Promise<void> {
    const now = this.now();
    let next = Infinity;
    for (const prefix of ["out:", "in:"]) {
      for (const [key, value] of await this.state.storage.list<{ exp: number }>({ prefix })) {
        if (!value || value.exp <= now) await this.state.storage.delete(key);
        else next = Math.min(next, value.exp);
      }
    }
    if (next !== Infinity) await this.state.storage.setAlarm(next);
  }

  // ── internal calls between relays ───────────────────────────────────────────

  /** At the user's relay: hand a routed event to every ready user device. */
  async deliver(body: Json): Promise<Json> {
    const event = body.event as Json;
    const devices = this.sockets("user");
    if (!devices.length) return { delivered: 0 };
    const key = `in:${event.request_id}`;
    if (await this.entry(key)) return { delivered: 0, duplicate: true };
    await this.remember(key, { owner: String(body.owner), bot: String(body.bot), exp: this.now() + ROUTE_TTL_MS } satisfies Incoming);
    for (const ws of devices) send(ws, event);
    return { delivered: devices.length };
  }

  /** At the owner's relay: pass a user's answer to the bot that routed the request, and only to it. */
  async toBot(body: Json): Promise<Json> {
    const key = `out:${body.request_id}`;
    const entry = await this.entry<Outgoing>(key);
    if (!entry || entry.user !== body.from || entry.bot !== body.bot) return { ok: false, reason: "unknown_request" };
    const ws = this.botSocket(entry.bot);
    if (!ws) return { ok: false, reason: "bot_offline" };
    send(ws, body.message as Json);
    if ((body.message as Json).type === "cancel") await this.state.storage.delete(key);
    return { ok: true };
  }

  /** At the user's relay: pass the bot's answer to the user's devices. */
  async toUser(body: Json): Promise<Json> {
    const key = `in:${body.request_id}`;
    const entry = await this.entry<Incoming>(key);
    if (!entry || entry.owner !== body.from || entry.bot !== body.bot) return { ok: false };
    const message = body.message as Json;
    for (const ws of this.sockets("user")) send(ws, message);
    if (message.type === "post_result" && message.ok === true) await this.state.storage.delete(key);
    return { ok: true };
  }

  // ── WebSocket messages ─────────────────────────────────────────────────────

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const att = attachment(ws);
    if (!att) return close(ws, CLOSE.protocol, "no session");
    if (att.exp <= this.now() / 1000) return expire(ws);
    if (typeof raw !== "string") return error(ws, "text_only", "Send JSON text frames.");
    if (frameBytes(raw) > MAX_FRAME) {
      log("frame_too_big", { account: att.account, role: att.role ?? "none" });
      return close(ws, CLOSE.tooBig, "message too big");
    }

    let message: Json;
    try {
      message = JSON.parse(raw);
    } catch {
      return error(ws, "bad_json", "Messages are single JSON objects.");
    }
    if (!message || typeof message !== "object" || Array.isArray(message) || typeof message.type !== "string") {
      return error(ws, "bad_message", "Every message needs a string \"type\".");
    }

    if (message.type === "ping") return send(ws, { type: "pong" });
    if (message.type === "hello") return this.hello(ws, att, message);
    if (!att.ready) return error(ws, "not_ready", "Send hello first.");

    const userTypes = ["draft", "post", "cancel", "request_buttons"];
    const botTypes = ["route", "post_result", "button"];
    if (att.role === "user" && userTypes.includes(message.type)) return this.fromUser(ws, att, message);
    if (att.role === "bot" && message.type === "route") return this.route(ws, att, message);
    if (att.role === "bot" && botTypes.includes(message.type)) return this.fromBot(ws, att, message);
    if (userTypes.includes(message.type) || botTypes.includes(message.type)) {
      return error(ws, "wrong_role", `A ${att.role} connection can't send ${message.type}.`);
    }
    return error(ws, "unknown_type", `Unknown message type for protocol ${PROTOCOL}.`);
  }

  async hello(ws: WebSocket, att: Attachment, message: Json): Promise<void> {
    if (message.protocol !== PROTOCOL) {
      error(ws, "unsupported_protocol", `This relay speaks protocol ${PROTOCOL}.`, { protocol: PROTOCOL });
      return close(ws, CLOSE.protocol, "unsupported protocol");
    }
    const role: Role | null = message.role === undefined || message.role === "user" ? "user" : message.role === "bot" ? "bot" : null;
    if (!role) {
      error(ws, "bad_hello", "role must be \"user\" or \"bot\".");
      return close(ws, CLOSE.protocol, "bad hello");
    }
    if (att.ready && att.role !== role) {
      error(ws, "bad_hello", "A connection can't change its role. Reconnect instead.");
      return close(ws, CLOSE.protocol, "bad hello");
    }
    const device = deviceLabel(message.device);

    if (role === "user") {
      ws.serializeAttachment({ ...att, ready: true, role, device } satisfies Attachment);
      log("hello", { account: att.account, role });
      return send(ws, { type: "hello_ok", protocol: PROTOCOL, role, account: att.account, discord_linked: await this.linked(att.account) });
    }

    const botId = snowflake(message.bot_user_id);
    const guilds = Array.isArray(message.guild_ids) ? message.guild_ids.map(snowflake) : null;
    if (!botId || !guilds || guilds.length > MAX_GUILDS || guilds.some((g: string | null) => !g)) {
      error(ws, "bad_hello", `A bot hello needs bot_user_id and guild_ids (at most ${MAX_GUILDS} Discord ids).`);
      return close(ws, CLOSE.protocol, "bad hello");
    }
    if (att.ready && att.bot_user_id !== botId) {
      error(ws, "bad_hello", "A connection can't change its bot. Reconnect instead.");
      return close(ws, CLOSE.protocol, "bad hello");
    }
    const others = this.sockets("bot").filter((s) => s !== ws);
    const same = others.filter((s) => attachment(s)?.bot_user_id === botId);
    const distinct = new Set(others.map((s) => attachment(s)?.bot_user_id).filter((id) => id !== botId));
    if (distinct.size >= MAX_BOTS) {
      error(ws, "too_many_bots", `An account can connect at most ${MAX_BOTS} bots.`, { limit: MAX_BOTS });
      return close(ws, CLOSE.tooManyBots, "too many bots");
    }

    const bound = await this.bind(botId, att.account);
    if (bound === "taken") {
      log("bot_taken", { account: att.account, bot_user_id: botId });
      error(ws, "bot_taken", "This Discord bot is registered to another Crumb account.");
      return close(ws, CLOSE.botTaken, "bot registered to another account");
    }
    if (bound === "error") {
      error(ws, "unavailable", "Couldn't register the bot right now. Try again later.");
      return close(ws, CLOSE.unavailable, "try again later");
    }

    await this.state.storage.put(`guilds:${botId}`, guilds);
    ws.serializeAttachment({ ...att, ready: true, role, device, bot_user_id: botId } satisfies Attachment);
    // A newer connection for the same bot replaces the older one, so answers have one place to go.
    for (const old of same) {
      const oldAtt = attachment(old);
      if (oldAtt) old.serializeAttachment({ ...oldAtt, ready: false } satisfies Attachment);
      close(old, CLOSE.replaced, "replaced by a newer connection for this bot");
    }
    log("hello", { account: att.account, role, bot_user_id: botId, guilds: guilds.length });
    return send(ws, { type: "hello_ok", protocol: PROTOCOL, role, account: att.account, bot_user_id: botId, guilds: guilds.length });
  }

  /** Binds a Discord bot id to this account on first use. Another account can't take it later. */
  async bind(botId: string, account: string): Promise<"ok" | "taken" | "error"> {
    try {
      const owner = () => this.env.DB.prepare("SELECT user_id FROM discord_bots WHERE bot_user_id = ?").bind(botId).first<{ user_id: string }>();
      let row = await owner();
      if (!row) {
        await this.env.DB.prepare("INSERT INTO discord_bots (bot_user_id, user_id, created_at) VALUES (?, ?, unixepoch()) ON CONFLICT(bot_user_id) DO NOTHING")
          .bind(botId, account).run();
        row = await owner();
        if (row?.user_id === account) log("bot_bound", { account, bot_user_id: botId });
      }
      if (!row) return "error";
      return row.user_id === account ? "ok" : "taken";
    } catch {
      return "error";
    }
  }

  /** A `route` from this account's bot: find the Discord user's Crumb and hand it the event. */
  async route(ws: WebSocket, att: Attachment, message: Json): Promise<void> {
    const botId = att.bot_user_id as string;
    const parsed = parseRoute(message, botId);
    if (!parsed.ok) {
      const id = requestId(message.request_id);
      return error(ws, "bad_route", parsed.reason, id ? { request_id: id } : {});
    }
    const route = parsed.route;
    const result = (status: string, extra: Json = {}) => {
      log("route", { account: att.account, bot_user_id: botId, request_id: route.request_id, guild_id: route.guild_id, channel_id: route.channel_id, status });
      send(ws, { type: "route_result", request_id: route.request_id, status, ...extra });
    };

    if (route.guild_id) {
      const guilds = (await this.state.storage.get<string[]>(`guilds:${botId}`)) || [];
      if (!guilds.includes(route.guild_id)) {
        return error(ws, "bad_route", "guild_id is not one of the servers this bot registered in hello.", { request_id: route.request_id });
      }
    }

    let user: string | null;
    try {
      const row = await this.env.DB.prepare("SELECT user_id FROM discord_links WHERE discord_user_id = ?").bind(route.discord_user_id).first<{ user_id: string }>();
      user = row?.user_id || null;
    } catch {
      return result("unavailable");
    }
    if (!user) return result("unlinked", { link_url: `${site(this.env)}/connect/discord` });
    if (await tooFast(this.env, `route:${user}`)) return result("rate_limited");

    const outKey = `out:${route.request_id}`;
    if (await this.entry(outKey)) return result("duplicate");
    // Remembered before delivery, so a fast answer from the user's Crumb finds it.
    await this.remember(outKey, { user, bot: botId, exp: this.now() + ROUTE_TTL_MS } satisfies Outgoing);
    let delivered: Json;
    try {
      delivered = await this.call(att.account, user, "/deliver", { owner: att.account, bot: botId, event: eventFor(route, botId) });
    } catch {
      await this.state.storage.delete(outKey);
      return result("unavailable");
    }
    if (delivered.duplicate) {
      await this.state.storage.delete(outKey);
      return result("duplicate");
    }
    if (!delivered.delivered) {
      await this.state.storage.delete(outKey);
      return result("offline");
    }
    return result("delivered", { devices: Number(delivered.delivered) });
  }

  /** `draft`, `post`, `cancel` or `request_buttons` from the user's Crumb, for the bot that routed the request. */
  async fromUser(ws: WebSocket, att: Attachment, message: Json): Promise<void> {
    const id = requestId(message.request_id);
    if (!id) return error(ws, "bad_message", "request_id is missing or malformed.");
    const key = `in:${id}`;
    const entry = await this.entry<Incoming>(key);
    if (!entry) return error(ws, "unknown_request", "No open request with this id (it was answered, cancelled or expired).", { request_id: id });

    let out: Json;
    switch (message.type) {
      case "draft":
        // The draft's text stays with the user until they approve it; the bot only learns one exists.
        if (typeof message.text !== "string") return error(ws, "bad_message", "draft needs text.", { request_id: id });
        out = { type: "draft", request_id: id };
        break;
      case "post":
      case "request_buttons":
        if (typeof message.text !== "string" || !message.text.trim() || message.text.length > MAX_TEXT) {
          return error(ws, "bad_message", `${message.type} needs text of 1-${MAX_TEXT} characters.`, { request_id: id });
        }
        out = { type: message.type, request_id: id, text: message.text };
        break;
      default:
        out = { type: "cancel", request_id: id };
    }

    let res: Json;
    try {
      res = await this.call(att.account, entry.owner, "/to-bot", { from: att.account, bot: entry.bot, request_id: id, message: out });
    } catch {
      return error(ws, "unavailable", "Couldn't reach the bot's relay. Try again.", { request_id: id });
    }
    log("forward", { account: att.account, request_id: id, type: out.type, ok: Boolean(res.ok) });
    if (!res.ok && res.reason === "unknown_request") {
      await this.state.storage.delete(key);
      return error(ws, "unknown_request", "The bot's side no longer has this request.", { request_id: id });
    }
    if (out.type === "cancel") await this.state.storage.delete(key);
    if (!res.ok) return error(ws, "bot_offline", "The bot that routed this request isn't connected.", { request_id: id });
  }

  /** `post_result` or `button` from a bot, for the user its request was routed to. */
  async fromBot(ws: WebSocket, att: Attachment, message: Json): Promise<void> {
    const id = requestId(message.request_id);
    if (!id) return error(ws, "bad_message", "request_id is missing or malformed.");
    const key = `out:${id}`;
    const entry = await this.entry<Outgoing>(key);
    if (!entry || entry.bot !== att.bot_user_id) {
      return error(ws, "unknown_request", "This bot has no open request with this id.", { request_id: id });
    }

    let out: Json;
    if (message.type === "post_result") {
      if (typeof message.ok !== "boolean") return error(ws, "bad_message", "post_result needs ok.", { request_id: id });
      out = { type: "post_result", request_id: id, ok: message.ok };
      const messageId = snowflake(message.message_id);
      if (messageId) out.message_id = messageId;
      if (typeof message.error === "string" && message.error) out.error = message.error.slice(0, MAX_ERROR);
    } else {
      const action = message.action;
      if (action !== "approve" && action !== "edit" && action !== "reject") {
        return error(ws, "bad_message", "button action must be approve, edit or reject.", { request_id: id });
      }
      out = { type: "button", request_id: id, action };
      if (message.text !== undefined) {
        if (typeof message.text !== "string" || message.text.length > MAX_TEXT) {
          return error(ws, "bad_message", `button text must be at most ${MAX_TEXT} characters.`, { request_id: id });
        }
        out.text = message.text;
      }
    }

    let res: Json;
    try {
      res = await this.call(att.account, entry.user, "/to-user", { from: att.account, bot: entry.bot, request_id: id, message: out });
    } catch {
      return error(ws, "unavailable", "Couldn't reach the user's relay. Try again.", { request_id: id });
    }
    log("forward", { account: att.account, bot_user_id: entry.bot, request_id: id, type: out.type, ok: Boolean(res.ok) });
    if (!res.ok || (out.type === "post_result" && out.ok === true)) await this.state.storage.delete(key);
    if (!res.ok) return error(ws, "unknown_request", "The user's side no longer has this request.", { request_id: id });
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    close(ws, code, reason);
  }

  async webSocketError(): Promise<void> {
    // nothing to clean up: the socket's state lives in its attachment and goes with it
  }

  async linked(account: string): Promise<boolean> {
    try {
      return Boolean(await this.env.DB.prepare("SELECT 1 AS linked FROM discord_links WHERE user_id = ?").bind(account).first());
    } catch {
      return false;
    }
  }
}

function expire(ws: WebSocket): void {
  close(ws, CLOSE.expired, "sign-in expired; reconnect with a fresh token");
}

function unauthorized(): Response {
  return json({ error: "invalid_crumb_authorization", hint: `Sign in with \`crumb auth login\` (scopes: ${DEVICE_SCOPES.join(" ")}).` }, 401);
}
