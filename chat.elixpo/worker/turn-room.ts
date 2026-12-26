import { LiveTurn, stopHere } from "../src/lib/chat/live";
import { closeLost } from "../src/lib/chat/lost";

type App = (request: Request, env: CloudflareEnv, ctx: ExecutionContext) => Promise<Response>;

/** While a turn runs, an alarm this often keeps the object in memory and renews its CPU time. */
const HEARTBEAT_MS = 20_000;
/** Events are written down this often, so a restart loses no more than this. */
const SAVE_MS = 2000;
/** How long to wait after a round of a code turn failed, doubled each time. */
const CODE_RETRY_MS = 2000;
/** How long a finished turn can still be read. */
const KEEP_MS = 5 * 60_000;

/**
 * Owns one running turn. It calls the app itself and reads the turn to its end,
 * so nothing depends on a browser being connected. `src/lib/chat/rooms.ts` is
 * the only caller and has checked who is asking.
 *
 * If the object restarts, the work in memory is gone. The next alarm or reader
 * finds a run that never ended, closes it as failed and keeps what was written.
 */
export const turnRoom = (app: App) =>
  class TurnRoom {
    turn: LiveTurn | null = null;
    saved = 0;
    recovering: Promise<LiveTurn | null> | null = null;

    constructor(
      readonly state: DurableObjectState,
      readonly env: CloudflareEnv,
    ) {
      state.storage.sql.exec("CREATE TABLE IF NOT EXISTS events (n INTEGER PRIMARY KEY, lines TEXT NOT NULL)");
    }

    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === "/start") {
        const run = url.searchParams.get("run") ?? "";
        if (url.searchParams.has("code")) return this.startCode(run);
        if (await this.state.storage.get("run")) return new Response(null, { status: 409 });
        this.turn = new LiveTurn();
        await this.state.storage.put("run", run);
        await this.state.storage.setAlarm(Date.now() + HEARTBEAT_MS);
        this.state.waitUntil(this.work(run, this.turn));
        return new Response(null, { status: 202 });
      }
      if (await this.state.storage.get("code")) {
        const code = this.codeTurn();
        return new Response(code.read(code.snapshot));
      }
      const turn = this.turn ?? (await this.recover());
      if (!turn) return new Response(null, { status: 404 });
      if (url.pathname === "/stop") {
        await stopHere((await this.state.storage.get<string>("run")) ?? "", turn);
        return new Response(null, { status: 204 });
      }
      return new Response(turn.read(Number(url.searchParams.get("from")) || 0));
    }

    /**
     * A code turn is worked on by the alarm, one round at a time. Each round is a new call with
     * limits of its own, and Cloudflare repeats an alarm that a restart cut off. The next round
     * reads on from what the last one saved, so nothing is kept here but the name of the turn.
     */
    async startCode(run: string): Promise<Response> {
      if (!(await this.state.storage.get("code")) || (await this.state.storage.get("ended"))) {
        await this.state.storage.delete("ended");
        await this.state.storage.put({ run, code: true });
        this.turn = null;
        await this.state.storage.setAlarm(Date.now());
      } else if ((await this.state.storage.getAlarm()) === null) await this.state.storage.setAlarm(Date.now() + 1000);
      return new Response(null, { status: 202 });
    }

    codeTurn(): LiveTurn {
      this.turn ??= new LiveTurn();
      return this.turn;
    }

    async codeRound() {
      const turn = this.codeTurn();
      const run = (await this.state.storage.get<string>("run")) ?? "";
      let failed = 0;
      const before = turn.lines.length;
      try {
        const context = {
          waitUntil: (work: Promise<unknown>) => this.state.waitUntil(work),
          passThroughOnException() {},
          props: {},
        } as unknown as ExecutionContext;
        const base = this.env.APP_URL ?? "https://chat.elixpo.com";
        const request = new Request(`${base}/api/code/turns/${encodeURIComponent(run)}/round`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.env.CRON_SECRET ?? ""}` },
        });
        const response = await app(request, this.env, context);
        if (!response.ok || !response.body) throw new Error(`The round did not start: HTTP ${response.status}`);
        await turn.follow(response.body);
      } catch (error) {
        console.error("Code round failed", error);
        failed = ((await this.state.storage.get<number>("failures")) ?? 0) + 1;
      }
      await this.state.storage.put("failures", failed);
      // A round without a single event means that the session was deleted.
      if (turn.complete || (!failed && turn.lines.length === before)) {
        await this.state.storage.put("ended", Date.now());
        await this.state.storage.setAlarm(Date.now() + KEEP_MS);
        turn.end();
      } else
        await this.state.storage.setAlarm(Date.now() + (failed ? Math.min(300_000, CODE_RETRY_MS * 2 ** failed) : 0));
    }

    async work(run: string, turn: LiveTurn) {
      const saving = setInterval(() => this.save(turn), SAVE_MS);
      try {
        const context = {
          waitUntil: (work: Promise<unknown>) => this.state.waitUntil(work),
          passThroughOnException() {},
          props: {},
        } as unknown as ExecutionContext;
        const base = this.env.APP_URL ?? "https://chat.elixpo.com";
        const request = new Request(`${base}/api/runs/${encodeURIComponent(run)}/start`, { method: "POST" });
        const response = await app(request, this.env, context);
        if (!response.ok || !response.body) throw new Error(`The turn did not start: HTTP ${response.status}`);
        await turn.follow(response.body);
      } catch (error) {
        console.error("Turn failed", error);
      } finally {
        clearInterval(saving);
      }
      await this.finish(run, turn);
    }

    async finish(run: string, turn: LiveTurn) {
      if (!turn.complete) turn.add(...(await closeLost(this.env.DB, run, turn.lines)));
      this.save(turn);
      await this.state.storage.put("ended", Date.now());
      await this.state.storage.setAlarm(Date.now() + KEEP_MS);
      turn.end();
    }

    save(turn: LiveTurn) {
      if (this.saved >= turn.lines.length) return;
      const lines = turn.lines.slice(this.saved).join("\n");
      this.state.storage.sql.exec("INSERT OR REPLACE INTO events (n, lines) VALUES (?, ?)", this.saved, lines);
      this.saved = turn.lines.length;
    }

    /** Called when the turn is not in memory: reads what was saved, and closes a turn that was cut off. */
    recover(): Promise<LiveTurn | null> {
      this.recovering ??= (async () => {
        const run = await this.state.storage.get<string>("run");
        if (!run) return null;
        const rows = this.state.storage.sql.exec<{ lines: string }>("SELECT lines FROM events ORDER BY n").toArray();
        const lines = rows.flatMap((row) => row.lines.split("\n"));
        const ended = Boolean(await this.state.storage.get("ended"));
        const turn = new LiveTurn(lines, ended);
        this.saved = lines.length;
        if (!ended) await this.finish(run, turn);
        this.turn = turn;
        return turn;
      })().finally(() => {
        this.recovering = null;
      });
      return this.recovering;
    }

    async alarm() {
      const ended = await this.state.storage.get<number>("ended");
      if (ended) {
        await this.state.storage.deleteAll();
        this.turn = null;
        this.saved = 0;
      } else if (await this.state.storage.get("code")) await this.codeRound();
      else if (this.turn) await this.state.storage.setAlarm(Date.now() + HEARTBEAT_MS);
      else await this.recover();
    }
  };
