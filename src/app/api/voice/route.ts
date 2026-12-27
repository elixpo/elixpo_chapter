import { constantTimeEqual } from "@/lib/server/crypto";
import { getEnv } from "@/lib/server/env";
import { HttpError, json, readJson, withUser } from "@/lib/server/http";
import type { Exchange } from "@/lib/voice/relay";
import { saveExchange, searchForCall, startCall } from "@/lib/voice/session";

type Body = { chat?: string; project?: string } & (
  | { action: "start" }
  | { action: "save"; exchange: Exchange }
  | { action: "search"; query: string }
);

/**
 * The database side of a voice call. Only the Worker's relay (worker/voice.ts)
 * calls it: it knows the secret, and passes on the person's own cookie.
 */
export const POST = withUser(async (request, user) => {
  const { CRON_SECRET } = await getEnv();
  if (!CRON_SECRET || !constantTimeEqual(request.headers.get("authorization") ?? "", `Bearer ${CRON_SECRET}`)) {
    throw new HttpError(403, "Voice calls are not set up here.", "not_configured");
  }
  const body = await readJson<Body>(request);
  const chatId = body.chat || undefined;
  const projectId = body.project || undefined;
  if (body.action === "start") return json(await startCall(user, chatId, projectId));
  if (body.action === "save") return json(await saveExchange(user, { ...body.exchange, chatId, projectId }));
  if (body.action === "search") return json(await searchForCall(user, String(body.query ?? "")));
  throw new HttpError(400, "Unknown action.", "bad_request");
});

/** Reached only when the page is served without the Worker, as `npm run dev` does. */
export const GET = () =>
  json(
    { error: { code: "no_relay", message: "Voice calls need the Worker. Use npm run dev:voice." } },
    { status: 426 },
  );
