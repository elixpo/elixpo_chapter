import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { SessionUser } from "@/lib/auth/session";
import { getDb, getEnv } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import { LiveTurn, stopHere } from "./live";
import { closeLost } from "./lost";
import { prepareTurn, runPrepared, type TurnRequest } from "./turn";

/** Where running turns live. Both kinds are built on LiveTurn and behave the same. */
interface Rooms {
  start(runId: string): Promise<void>;
  /** The turn's events from number `from`, or null when it is not known here. */
  read(runId: string, from: number): Promise<ReadableStream<Uint8Array> | null>;
  stop(runId: string): Promise<void>;
}

/** How long a finished turn can still be read. */
const KEEP_MS = 60_000;
/** A turn between being saved and being started. */
const STARTING_MS = 30_000;

const KEY = Symbol.for("elixpo.live-turns");
function localTurns(): Map<string, LiveTurn> {
  const store = globalThis as unknown as Record<symbol, Map<string, LiveTurn> | undefined>;
  store[KEY] ??= new Map();
  return store[KEY];
}

const local: Rooms = {
  async start(runId) {
    const turn = new LiveTurn();
    localTurns().set(runId, turn);
    const db = await getDb();
    const work = (async () => {
      try {
        const { body } = await runPrepared(runId);
        if (body) await turn.follow(body);
      } catch (error) {
        console.error("Turn failed", error);
      }
      if (!turn.complete) turn.add(...(await closeLost(db, runId, turn.lines)));
      turn.end();
      const timer = setTimeout(() => localTurns().delete(runId), KEEP_MS) as unknown as { unref?: () => void };
      timer.unref?.();
    })();
    (await getCloudflareContext({ async: true })).ctx.waitUntil(work);
  },
  read: async (runId, from) => localTurns().get(runId)?.read(from) ?? null,
  async stop(runId) {
    const turn = localTurns().get(runId);
    if (turn) await stopHere(runId, turn);
  },
};

const durable = (rooms: DurableObjectNamespace): Rooms => {
  const ask = (runId: string, path: string, method = "GET") =>
    rooms.get(rooms.idFromName(runId)).fetch(`https://turn${path}`, { method });
  return {
    async start(runId) {
      const response = await ask(runId, `/start?run=${encodeURIComponent(runId)}`, "POST");
      if (!response.ok) throw new Error(`Turn room: HTTP ${response.status}`);
    },
    async read(runId, from) {
      const response = await ask(runId, `/events?from=${from}`);
      return response.ok ? (response.body as ReadableStream<Uint8Array>) : null;
    },
    async stop(runId) {
      await ask(runId, "/stop", "POST");
    },
  };
};

/** `next dev` has no Worker entry, so the object bound in wrangler.toml does not exist there. */
async function rooms(): Promise<Rooms> {
  const { TURNS } = await getEnv();
  return TURNS && process.env.NODE_ENV === "production" ? durable(TURNS) : local;
}

interface RunRow {
  id: string;
  status: string;
  started_at: number;
  claimed_at: number | null;
}

/** Whether a run marked as running really is. One that died is closed. */
async function isAlive(runId: string): Promise<boolean> {
  const stream = await (await rooms()).read(runId, 0);
  await stream?.cancel();
  const db = await getDb();
  const run = await db.prepare("SELECT * FROM runs WHERE id = ?").bind(runId).first<RunRow>();
  if (run?.status !== "running") return false;
  if (stream || (!run.claimed_at && Date.now() - run.started_at < STARTING_MS)) return true;
  await closeLost(db, runId, []);
  return false;
}

/** Saves the message and starts the turn. It goes on until it is done or stopped. */
export async function beginTurn(user: SessionUser, request: TurnRequest) {
  const turn = await prepareTurn(user, request, isAlive);
  try {
    await (await rooms()).start(turn.runId);
  } catch (error) {
    await closeLost(await getDb(), turn.runId, []);
    throw error;
  }
  return turn;
}

/** Someone else's run reads as missing. */
async function requireRun(userId: string, runId: string): Promise<RunRow> {
  const run = await (await getDb())
    .prepare("SELECT * FROM runs WHERE id = ? AND user_id = ?")
    .bind(runId, userId)
    .first<RunRow>();
  if (!run) throw new HttpError(404, "That answer does not exist.", "not_found");
  return run;
}

export async function readTurn(userId: string, runId: string, from = 0): Promise<Response> {
  await requireRun(userId, runId);
  const stream = await (await rooms()).read(runId, from);
  if (stream) {
    return new Response(stream, {
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  // The answer, if there is one, is in the chat by now.
  if (await isAlive(runId)) throw new HttpError(503, "The answer is about to start.", "starting");
  throw new HttpError(410, "This answer has ended.", "ended");
}

export async function stopTurn(userId: string, runId: string): Promise<void> {
  const run = await requireRun(userId, runId);
  if (run.status !== "running") return;
  await (await rooms()).stop(runId);
  await isAlive(runId);
}

export async function runningIn(conversationId: string): Promise<string | null> {
  const run = await (await getDb())
    .prepare("SELECT id FROM runs WHERE conversation_id = ? AND status = 'running'")
    .bind(conversationId)
    .first<{ id: string }>();
  return run?.id ?? null;
}
