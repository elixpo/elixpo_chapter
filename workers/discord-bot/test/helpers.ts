// Fakes for D1, Durable Object state, sockets and the RELAY namespace, so the tests need no keys and no network.

import type { Env } from "../src/env.ts";
import { CrumbRelay, type RelayState } from "../src/relay.ts";

export interface Call {
  sql: string;
  args: unknown[];
}

export interface FakeData {
  /** discord user id → crumb.elixpo account id */
  links?: Record<string, string>;
  /** discord bot user id → crumb.elixpo account id (the discord_bots table; inserts land here) */
  bots?: Record<string, string>;
  fail?: boolean;
}

/** A tiny D1 stand-in that understands the handful of queries the relay makes. */
export function fakeDB(data: FakeData = {}) {
  const calls: Call[] = [];
  data.bots ??= {};
  const first = (sql: string, args: unknown[]): unknown => {
    if (data.fail) throw new Error("D1 is down");
    if (/FROM discord_links WHERE discord_user_id/.test(sql)) {
      const user = data.links?.[String(args[0])];
      return user ? { user_id: user } : null;
    }
    if (/FROM discord_links WHERE user_id/.test(sql)) {
      return Object.values(data.links || {}).includes(String(args[0])) ? { linked: 1 } : null;
    }
    if (/FROM discord_bots WHERE bot_user_id/.test(sql)) {
      const user = data.bots![String(args[0])];
      return user ? { user_id: user } : null;
    }
    return null;
  };
  const db = {
    calls,
    data,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first() {
              calls.push({ sql, args });
              return first(sql, args);
            },
            async run() {
              calls.push({ sql, args });
              if (data.fail) throw new Error("D1 is down");
              if (/INSERT INTO discord_bots/.test(sql) && !data.bots![String(args[0])]) data.bots![String(args[0])] = String(args[1]);
              return { success: true };
            },
          };
        },
      };
    },
  };
  return db;
}

export interface RelayCall {
  name: string;
  url: string;
  init?: RequestInit | Request;
  body?: any;
}

/** A RELAY namespace whose stubs answer with `answer(url)` and record every call. */
export function fakeRelay(answer: (url: string, name: string) => unknown = () => ({})) {
  const calls: RelayCall[] = [];
  return {
    calls,
    idFromName: (name: string) => name,
    get: (name: string) => ({
      async fetch(input: string | Request, init?: RequestInit) {
        const url = typeof input === "string" ? input : input.url;
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ name, url, init: typeof input === "string" ? init : input, body });
        return new Response(JSON.stringify(answer(url, name)), { headers: { "content-type": "application/json" } });
      },
    }),
  };
}

export function makeEnv(overrides: Partial<Record<keyof Env, unknown>> & { db?: ReturnType<typeof fakeDB>; relay?: unknown } = {}): Env {
  const { db, relay, ...rest } = overrides;
  return {
    DB: db ?? fakeDB(),
    RELAY: relay ?? fakeRelay(),
    ACCOUNTS_CLI_CLIENT_ID: "crumb-cli",
    ACCOUNTS_ORIGIN: "https://accounts.test",
    ACCOUNTS_CLI_AUDIENCE: "crumb.elixpo.com",
    CRUMB_SITE: "https://crumb.test",
    ...rest,
  } as unknown as Env;
}

/** An unsigned JWT-shaped token with the given claims (only the claims are read offline). */
export function token(claims: Record<string, unknown> = {}): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const payload = {
    type: "access",
    client_id: "crumb-cli",
    iss: "https://accounts.test",
    aud: "crumb.elixpo.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
    sub: "acct-1",
    scopes: ["openid", "profile", "email"],
    ...claims,
  };
  return `${b64({ alg: "RS256" })}.${b64(payload)}.sig`;
}

/** Replaces global fetch for one test; returns the recorded calls. */
export function mockFetch(answer: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return answer(url, init);
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

export const future = () => Math.floor(Date.now() / 1000) + 3600;

export type FakeSocket = ReturnType<typeof fakeSocket>;

/** A socket stand-in that records what was sent and how it was closed. */
export function fakeSocket(attachment: Record<string, unknown> | null) {
  let att = attachment;
  const sent: any[] = [];
  const closed: { code?: number; reason?: string }[] = [];
  return {
    sent,
    closed,
    send: (s: string) => sent.push(JSON.parse(s)),
    close: (code?: number, reason?: string) => closed.push({ code, reason }),
    serializeAttachment: (v: Record<string, unknown>) => (att = v),
    deserializeAttachment: () => att,
    /** Sent messages of one type. */
    of: (type: string) => sent.filter((m) => m.type === type),
    last: () => sent[sent.length - 1],
  };
}

export function fakeState(sockets: FakeSocket[] = []) {
  const store = new Map<string, unknown>();
  let alarm: number | null = null;
  const state: RelayState & { store: Map<string, unknown>; sockets: FakeSocket[]; alarmAt: () => number | null } = {
    store,
    sockets,
    alarmAt: () => alarm,
    storage: {
      get: async <T>(k: string) => store.get(k) as T | undefined,
      put: async (k, v) => void store.set(k, structuredClone(v)),
      delete: async (k) => store.delete(k),
      list: async <T>({ prefix }: { prefix: string }) =>
        new Map([...store].filter(([k]) => k.startsWith(prefix))) as Map<string, T>,
      getAlarm: async () => alarm,
      setAlarm: async (t) => void (alarm = t),
    },
    acceptWebSocket: () => undefined,
    getWebSockets: () => sockets.filter((s) => !s.closed.length) as unknown as WebSocket[],
  };
  return state;
}

/**
 * Several accounts' relays wired together through one RELAY namespace, the way the runtime would:
 * `world.relay("acct-1")` is that account's CrumbRelay, and calls between relays go through `fetch`.
 */
export function world(data: FakeData = {}, extra: Partial<Record<keyof Env, unknown>> = {}) {
  const db = fakeDB(data);
  const relays = new Map<string, CrumbRelay>();
  const states = new Map<string, ReturnType<typeof fakeState>>();
  let clock = Date.now();
  const internalCalls: { name: string; path: string }[] = [];
  const namespace = {
    idFromName: (name: string) => name,
    get: (name: string) => ({
      async fetch(input: string, init?: RequestInit) {
        internalCalls.push({ name, path: new URL(input).pathname });
        return get(name).fetch(new Request(input, init));
      },
    }),
  };
  const env = makeEnv({ db, relay: namespace, ...extra });
  const get = (account: string): CrumbRelay => {
    let relay = relays.get(account);
    if (!relay) {
      const state = fakeState();
      states.set(account, state);
      relay = new CrumbRelay(state, env);
      relay.now = () => clock;
      relays.set(account, relay);
    }
    return relay;
  };

  /** Opens a socket for `account` (as if it passed /connect) and sends its hello. */
  const connect = async (account: string, hello: Record<string, unknown>) => {
    const relay = get(account);
    const ws = fakeSocket({ account, exp: Math.floor(clock / 1000) + 7 * 86400, ready: false, role: null, device: null });
    states.get(account)!.sockets.push(ws);
    await relay.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "hello", protocol: 2, ...hello }));
    return ws;
  };
  const say = (account: string, ws: FakeSocket, message: unknown) =>
    get(account).webSocketMessage(ws as unknown as WebSocket, typeof message === "string" ? message : JSON.stringify(message));

  return {
    db,
    env,
    relay: get,
    state: (account: string) => (get(account), states.get(account)!),
    connect,
    say,
    internalCalls,
    advance: (ms: number) => void (clock += ms),
  };
}
