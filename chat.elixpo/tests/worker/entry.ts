// The Worker that turn-room.test.ts runs in workerd: the real object around a small app.
import { controllers } from "../../src/lib/chat/live";
import { turnRoom } from "../../worker/turn-room";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Streams numbered words, like POST /api/runs/<id>/start does. */
async function app(request: Request, env: CloudflareEnv): Promise<Response> {
  if (request.url.endsWith("/round")) return round(request, env);
  const run = new URL(request.url).pathname.split("/")[3];
  const stop = new AbortController();
  controllers().set(run, stop);
  const line = (event: object) => new TextEncoder().encode(`${JSON.stringify(event)}\n`);
  return new Response(
    new ReadableStream({
      async start(sink) {
        for (let n = 0; n < 40 && !stop.signal.aborted; n++) {
          sink.enqueue(line({ type: "text", text: `${n} ` }));
          // The work dies here without a last event.
          if (run === "dies" && n === 5) return sink.close();
          await wait(run === "long" ? 400 : 25);
        }
        const status = stop.signal.aborted ? "cancelled" : "completed";
        await env.DB.prepare("UPDATE runs SET status = ? WHERE id = ?").bind(status, run).run();
        sink.enqueue(line({ type: "result", message_id: "a", finish_reason: status }));
        sink.close();
      },
    }),
  );
}

/** Ten words of thirty in each round, like POST /api/code/turns/<id>/round. What was said is kept outside. */
async function round(request: Request, env: CloudflareEnv): Promise<Response> {
  if (request.headers.get("authorization") !== "Bearer cron") return new Response(null, { status: 401 });
  const id = new URL(request.url).pathname.split("/")[4];
  const row = await env.DB.prepare("SELECT n FROM rounds WHERE id = ?").bind(id).first<{ n: number }>();
  if (!row) return new Response("");
  const line = (event: object) => new TextEncoder().encode(`${JSON.stringify(event)}\n`);
  const words = Array.from({ length: row.n }, (_, n) => `${n} `).join("");
  return new Response(
    new ReadableStream({
      async start(sink) {
        sink.enqueue(line({ type: "started", run_id: id }));
        sink.enqueue(line({ type: "resumed", parts: words ? [{ type: "text", text: words }] : [] }));
        for (let n = row.n; n < Math.min(30, row.n + 10); n++) {
          await env.DB.prepare("UPDATE rounds SET n = ? WHERE id = ?")
            .bind(n + 1, id)
            .run();
          sink.enqueue(line({ type: "text", text: `${n} ` }));
          await wait(60);
        }
        if (row.n >= 20) sink.enqueue(line({ type: "result", message_id: id, finish_reason: "completed" }));
        sink.close();
      },
    }),
  );
}

export class TurnRoom extends turnRoom(app) {}

export default {
  async fetch(request: Request, env: CloudflareEnv) {
    const url = new URL(request.url);
    const [, run] = url.pathname.split("/");
    const room = env.TURNS!.get(env.TURNS!.idFromName(run));
    return room.fetch(`https://turn${url.pathname.slice(run.length + 1)}${url.search}`, { method: request.method });
  },
};
