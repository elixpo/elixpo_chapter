import { type CallSetup, type Exchange, relay, type ToBrowser } from "../src/lib/voice/relay";

type App = (request: Request) => Promise<Response>;

export const isVoiceCall = (request: Request) =>
  request.headers.get("Upgrade")?.toLowerCase() === "websocket" && new URL(request.url).pathname === "/api/voice";

/** Opens the call to the model and joins it to the browser's socket. */
export function handleVoice(request: Request, env: CloudflareEnv, ctx: ExecutionContext, app: App): Response {
  const url = new URL(request.url);
  // Browsers send cookies with a socket opened by any site, so the page's own address is checked.
  const origin = request.headers.get("Origin");
  if (!origin || new URL(origin).host !== url.host) return new Response("Forbidden", { status: 403 });

  const { 0: browser, 1: server } = new WebSocketPair();
  server.accept();
  let chat = url.searchParams.get("chat") ?? "";
  const project = url.searchParams.get("project") ?? "";

  const ask = async <T>(body: object): Promise<T> => {
    const response = await app(
      new Request(`${url.origin}/api/voice`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: request.headers.get("Cookie") ?? "",
          Authorization: `Bearer ${env.CRON_SECRET ?? ""}`,
        },
        body: JSON.stringify({ chat, project, ...body }),
      }),
    );
    const answer = (await response.json()) as T & { error?: { message: string } };
    if (!response.ok) throw new Refused(answer.error?.message ?? "Something went wrong.");
    return answer;
  };

  const run = async () => {
    try {
      const setup = await ask<CallSetup>({ action: "start" });
      const base = env.POLLINATIONS_BASE_URL || "https://gen.pollinations.ai";
      const upstream = await fetch(`${base}/v1/realtime?model=${encodeURIComponent(setup.model)}`, {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${env.POLLINATIONS_API_KEY}` },
      });
      if (!upstream.webSocket) {
        console.error(`Realtime handshake: HTTP ${upstream.status} ${(await upstream.text()).slice(0, 300)}`);
        throw new Refused("Voice calls are not available right now. Try again later.");
      }
      upstream.webSocket.accept();
      await relay(server, upstream.webSocket, setup, {
        async save(exchange: Exchange) {
          const saved = await ask<{ conversationId: string; left: number }>({ action: "save", exchange });
          chat = saved.conversationId || chat;
          return saved;
        },
        search: (query) => ask({ action: "search", query }),
      });
    } catch (error) {
      if (!(error instanceof Refused)) console.error("Voice call", error);
      const ended: ToBrowser = {
        type: "ended",
        reason: "error",
        message: error instanceof Refused ? error.message : "The call could not start. Try again.",
      };
      try {
        server.send(JSON.stringify(ended));
        server.close(1000, "done");
      } catch {
        // The browser has already gone.
      }
    }
  };
  ctx.waitUntil(run());
  return new Response(null, { status: 101, webSocket: browser });
}

/** A failure whose message is meant for the person. */
class Refused extends Error {}
