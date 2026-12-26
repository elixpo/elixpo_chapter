/**
 * Lumi's live connection to Discord, so she can see @mentions and replies (slash commands don't need it).
 *
 * One Durable Object holds the Gateway WebSocket. A cron trigger pokes it every minute, so a dropped
 * or evicted connection comes back within a minute. After a drop Lumi resumes the old session
 * instead of logging in again, which keeps her far below Discord's 1000 logins a day.
 * Only MESSAGE_CREATE events are used, and chat.ts ignores every message not meant for Lumi.
 */

import { onMessage } from "./chat.ts";
import type { Env, Json } from "./env.ts";

const GATEWAY = "https://gateway.discord.gg";
// GUILDS (threads and channels), GUILD_MESSAGES, MESSAGE_CONTENT (privileged: turn it on in the Developer Portal).
export const INTENTS = (1 << 0) | (1 << 9) | (1 << 15);

interface Storage {
  get(key: string): Promise<any>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  setAlarm(when: number): Promise<void>;
}

export class LumiGateway {
  state: { storage: Storage };
  env: Env;
  ws: WebSocket | null = null;
  interval = 41_250;
  acked = true;
  seq: number | null = null;
  me = "";
  handle: (env: Env, msg: Json, me: string) => Promise<void> = onMessage;

  constructor(state: { storage: Storage }, env: Env) {
    this.state = state;
    this.env = env;
  }

  /** The cron (and anyone curious) calls this; it connects if needed and reports the state. */
  async fetch(_request: Request): Promise<Response> {
    let error = (await this.state.storage.get("error")) as string | undefined;
    try {
      await this.ensure();
    } catch (err) {
      error = `${new Date().toISOString()} ${(err as Error).message}`;
      await this.state.storage.put("error", error);
    }
    const ready = this.me ? `, logged in as ${this.me}` : "";
    const status = this.ws ? `connected${ready}` : "not connected";
    return new Response(`${status}${error ? `; last error: ${error}` : ""}`);
  }

  /** Heartbeats run on alarms, which also bring a dead connection back. */
  async alarm(): Promise<void> {
    if (!this.ws) {
      await this.ensure();
      return;
    }
    if (!this.acked) { // Discord stopped answering: drop the zombie connection and resume
      this.drop();
      await this.ensure();
      return;
    }
    this.acked = false;
    this.send({ op: 1, d: this.seq });
    await this.state.storage.setAlarm(Date.now() + this.interval);
  }

  send(payload: Json): void {
    try {
      this.ws?.send(JSON.stringify(payload));
    } catch {
      // a closed socket is handled by the close event
    }
  }

  drop(): void {
    try {
      this.ws?.close(4000, "reconnect");
    } catch {
      // already closed
    }
    this.ws = null;
  }

  async ensure(): Promise<void> {
    if (this.ws || !this.env.DISCORD_BOT_TOKEN) return;
    const resume = (await this.state.storage.get("resume")) as string | undefined;
    this.seq = ((await this.state.storage.get("seq")) as number | undefined) ?? null;
    this.me = ((await this.state.storage.get("me")) as string | undefined) || this.me;
    const base = resume ? resume.replace(/^wss:/, "https:") : GATEWAY;
    const res = await fetch(`${base}/?v=10&encoding=json`, { headers: { Upgrade: "websocket" } });
    const ws = (res as Response & { webSocket?: WebSocket }).webSocket;
    if (!ws) throw new Error(`the Gateway answered ${res.status}`);
    (ws as WebSocket & { accept(): void }).accept();
    this.ws = ws;
    ws.addEventListener("message", (event: MessageEvent) => {
      this.frame(String(event.data)).catch(() => undefined);
    });
    const lost = (event?: Event) => {
      if (this.ws === ws) this.ws = null;
      const code = (event as CloseEvent | undefined)?.code;
      if (code) {
        // 4004: bad token, 4013/4014: intents not allowed (turn on Message Content Intent).
        this.state.storage.put("error", `${new Date().toISOString()} closed ${code} ${(event as CloseEvent).reason || ""}`.trim()).catch(() => undefined);
      }
      this.state.storage.setAlarm(Date.now() + 5_000).catch(() => undefined);
    };
    ws.addEventListener("close", lost);
    ws.addEventListener("error", () => lost());
  }

  async frame(raw: string): Promise<void> {
    const p = JSON.parse(raw) as Json;
    if (typeof p.s === "number") {
      this.seq = p.s;
      await this.state.storage.put("seq", p.s);
    }
    switch (p.op) {
      case 10: { // HELLO: log in (or resume), then start heartbeats
        this.interval = p.d.heartbeat_interval;
        this.acked = true;
        const session = (await this.state.storage.get("session")) as string | undefined;
        if (session && this.seq !== null) {
          this.send({ op: 6, d: { token: this.env.DISCORD_BOT_TOKEN, session_id: session, seq: this.seq } });
        } else {
          this.send({ op: 2, d: { token: this.env.DISCORD_BOT_TOKEN, intents: INTENTS, properties: { os: "cloudflare", browser: "lumi", device: "lumi" } } });
        }
        await this.state.storage.setAlarm(Date.now() + Math.floor(this.interval * Math.random()));
        return;
      }
      case 11: // HEARTBEAT ACK
        this.acked = true;
        return;
      case 1: // Discord asks for a heartbeat now
        this.send({ op: 1, d: this.seq });
        return;
      case 7: // RECONNECT: resume on a new connection
        this.drop();
        await this.ensure();
        return;
      case 9: // INVALID SESSION: resume if Discord allows it, otherwise log in again
        if (!p.d) {
          await this.state.storage.delete("session");
          await this.state.storage.delete("resume");
          await this.state.storage.delete("seq");
          this.seq = null;
        }
        this.drop();
        await this.state.storage.setAlarm(Date.now() + 2_000);
        return;
      case 0:
        if (p.t === "READY") {
          this.me = String(p.d.user?.id || "");
          await this.state.storage.put("me", this.me);
          await this.state.storage.put("session", p.d.session_id);
          await this.state.storage.put("resume", p.d.resume_gateway_url);
          await this.state.storage.delete("error");
        } else if (p.t === "MESSAGE_CREATE") {
          await this.handle(this.env, p.d, this.me);
        }
        return;
    }
  }
}
