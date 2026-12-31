import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { AgentEvent } from "@/lib/agent/events";
import { LiveTurn } from "@/lib/chat/live";
import { getEnv } from "@/lib/server/env";
import { codeTurn } from "./turn";

/**
 * Where running code turns live: in the same kind of room as chat turns
 * (src/lib/chat/rooms.ts), so they go on when the page is closed. Unlike a chat
 * turn, one that is cut off can go on, because Crumb runs in the sandbox by
 * itself. A new round opens with everything so far and reads on from there.
 */
interface Rooms {
  /** Does nothing when the turn is already being followed. */
  start(turnId: string): Promise<void>;
  read(turnId: string): Promise<ReadableStream<Uint8Array> | null>;
}

const KEEP_MS = 60_000;
/** A round ends after this long, so that the next one gets new limits from Cloudflare. */
const ROUND_MS = 8 * 60_000;
const MAX_FAILURES = 20;

const KEY = Symbol.for("elixpo.code-turns");
function localTurns(): Map<string, LiveTurn> {
  const store = globalThis as unknown as Record<symbol, Map<string, LiveTurn> | undefined>;
  store[KEY] ??= new Map();
  return store[KEY];
}

const local: Rooms = {
  async start(id) {
    if (localTurns().has(id)) return;
    const turn = new LiveTurn();
    localTurns().set(id, turn);
    const work = (async () => {
      for (let failures = 0; !turn.complete && failures < MAX_FAILURES; ) {
        const before = turn.lines.length;
        try {
          await codeTurn(id, (event) => turn.add(JSON.stringify(event)), { until: Date.now() + ROUND_MS });
          // Nothing at all means the session was deleted.
          if (turn.lines.length === before) break;
        } catch (error) {
          console.error("Following a code turn failed", error);
          failures++;
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
      turn.end();
      const timer = setTimeout(() => localTurns().delete(id), KEEP_MS) as unknown as { unref?: () => void };
      timer.unref?.();
    })();
    (await getCloudflareContext({ async: true })).ctx.waitUntil(work);
  },
  async read(id) {
    const turn = localTurns().get(id);
    return turn?.read(turn.snapshot) ?? null;
  },
};

const durable = (rooms: DurableObjectNamespace): Rooms => {
  const ask = (id: string, path: string, method: string) =>
    rooms.get(rooms.idFromName(`code:${id}`)).fetch(`https://turn${path}`, { method });
  return {
    async start(id) {
      const response = await ask(id, `/start?code=1&run=${encodeURIComponent(id)}`, "POST");
      if (!response.ok) throw new Error(`Turn room: HTTP ${response.status}`);
    },
    async read(id) {
      const response = await ask(id, "/events?from=snapshot", "GET");
      return response.ok ? (response.body as ReadableStream<Uint8Array>) : null;
    },
  };
};

export async function codeRooms(): Promise<Rooms> {
  const { TURNS } = await getEnv();
  return TURNS && process.env.NODE_ENV === "production" ? durable(TURNS) : local;
}

/** Starts a new turn. When that fails, the page that follows it or the next sweep does it. */
export const startSoon = async (turnId: string): Promise<void> =>
  (await codeRooms()).start(turnId).catch((error) => console.error("Could not start a code turn", error));

/** One round of a turn as a stream, for the room to read. */
export async function roundOf(turnId: string): Promise<Response> {
  const encoder = new TextEncoder();
  let open = true;
  const { ctx } = await getCloudflareContext({ async: true });
  const stream = new ReadableStream<Uint8Array>({
    start(sink) {
      const emit = (event: AgentEvent) => {
        if (open) sink.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };
      ctx.waitUntil(
        codeTurn(turnId, emit, { until: Date.now() + ROUND_MS })
          .then(() => open && sink.close())
          .catch((error) => {
            console.error("Following a code turn failed", error);
            if (open) sink.error(error);
          }),
      );
    },
    cancel() {
      open = false;
    },
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8" } });
}
