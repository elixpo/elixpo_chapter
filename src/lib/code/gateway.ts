import { getCloudflareContext } from "@opennextjs/cloudflare";
import { ProviderError, pollinations, withFallback } from "@/lib/agent/pollinations";
import { creditsFor, POLLEN_PER_CREDIT } from "@/lib/billing/plans";
import { getBalance, getPlan, recordUsage, requireCredits } from "@/lib/billing/usage";
import type { CatalogModel } from "@/lib/models/catalog";
import type { PackId } from "@/lib/models/packs";
import { modelsForPack } from "@/lib/models/registry";
import { randomToken, sha256Hex } from "@/lib/server/crypto";
import { getDb } from "@/lib/server/env";
import { HttpError, rateLimit } from "@/lib/server/http";

/**
 * The model gateway: an OpenAI-style endpoint for Crumb. The caller holds a key
 * of its own, good for one model, until a time and up to a number of credits.
 * The Pollinations key stays here. A key belongs to a user and need not belong
 * to a session, so a signed-in Crumb elsewhere could be given one later.
 */

export const GATEWAY_PATH = "/api/crumb/v1";
const MAX_BODY = 4 * 1024 * 1024;
/** What a reply is assumed to be before it is known. */
const EXPECTED_OUTPUT = 1500;
const MAX_OUTPUT = 32_000;

export interface GatewayToken {
  token_hash: string;
  user_id: string;
  session_id: string | null;
  run_id: string | null;
  model: string;
  pack: PackId;
  max_credits: number;
  used: number;
  expires_at: number;
  revoked_at: number | null;
}

/** Makes a key and returns it. This is the only time it can be read. */
export async function issueToken(input: {
  userId: string;
  sessionId?: string;
  runId?: string;
  model: string;
  pack: PackId;
  maxCredits: number;
  expiresAt: number;
}): Promise<string> {
  const token = `crumb_${randomToken()}`;
  await (await getDb())
    .prepare(
      `INSERT INTO gateway_tokens (token_hash, user_id, session_id, run_id, model, pack, max_credits, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      await sha256Hex(token),
      input.userId,
      input.sessionId ?? null,
      input.runId ?? null,
      input.model,
      input.pack,
      input.maxCredits,
      input.expiresAt,
      Date.now(),
    )
    .run();
  return token;
}

/** Ends the keys of a run. Says whether one of them had met its credit limit. */
export async function revokeTokens(runId: string): Promise<{ spent: boolean }> {
  const { results } = await (await getDb())
    .prepare(
      "UPDATE gateway_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE run_id = ? RETURNING used, max_credits",
    )
    .bind(Date.now(), runId)
    .all<{ used: number; max_credits: number }>();
  return { spent: results.some((row) => row.used >= row.max_credits) };
}

export async function checkToken(request: Request): Promise<GatewayToken> {
  const given = /^Bearer (crumb_[\w-]{20,100})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  const row = given
    ? await (await getDb())
        .prepare("SELECT * FROM gateway_tokens WHERE token_hash = ?")
        .bind(await sha256Hex(given))
        .first<GatewayToken>()
    : null;
  if (!row || row.revoked_at !== null || row.expires_at <= Date.now()) {
    throw new HttpError(401, "This key is not valid any more.", "invalid_api_key");
  }
  return row;
}

const FIELDS = [
  "messages",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "temperature",
  "top_p",
  "stop",
  "reasoning_effort",
  "response_format",
] as const;

async function readBody(request: Request): Promise<{ raw: Record<string, unknown>; size: number }> {
  const tooLarge = new HttpError(413, "The request is too large.", "too_large");
  if (Number(request.headers.get("content-length")) > MAX_BODY) throw tooLarge;
  const reader = request.body?.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let body = "";
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel().catch(() => {});
      throw tooLarge;
    }
    body += decoder.decode(value, { stream: true });
  }
  try {
    const raw = JSON.parse(body);
    if (raw && Array.isArray(raw.messages) && raw.messages.length) return { raw, size };
  } catch {
    // Said below.
  }
  throw new HttpError(400, "The request is not a chat completion.", "bad_request");
}

const bare = (model: unknown) => String(model ?? "").replace(/^exec\//, "");

interface Counted {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}
const countOf = (usage: any): Counted | null =>
  usage && typeof usage === "object"
    ? {
        inputTokens: Number(usage.prompt_tokens) || 0,
        cachedTokens: Number(usage.prompt_tokens_details?.cached_tokens) || 0,
        outputTokens: Number(usage.completion_tokens) || 0,
      }
    : null;

/** Answers POST /chat/completions for the holder of a key. */
export async function completions(request: Request): Promise<Response> {
  const token = await checkToken(request);
  await rateLimit(`gateway:${token.token_hash.slice(0, 24)}`, 120, 60);
  const { raw, size } = await readBody(request);
  if (bare(raw.model) !== token.model) {
    throw new HttpError(403, "This key is for another model.", "model_not_allowed");
  }
  const models = await modelsForPack(token.pack, token.model);
  if (!models.length) throw new HttpError(503, "No model is available right now.", "unavailable");

  const estimate = { inputTokens: Math.ceil(size / 4), outputTokens: EXPECTED_OUTPUT };
  const held = creditsFor(models[0], estimate);
  const plan = await getPlan(token.user_id);
  await requireCredits(token.user_id, plan, held);
  const { daily, extra } = await getBalance(token.user_id, plan);
  const db = await getDb();
  // Held before the call, so requests sent together cannot pass the limit together.
  const hold = await db
    .prepare("UPDATE gateway_tokens SET used = used + ?1 WHERE token_hash = ?2 AND used + ?1 <= max_credits")
    .bind(held, token.token_hash)
    .run();
  if (!hold.meta.changes) {
    // Marks it as spent, so the reason for stopping can be told.
    await db
      .prepare("UPDATE gateway_tokens SET used = MAX(used, max_credits) WHERE token_hash = ?")
      .bind(token.token_hash)
      .run();
    throw new HttpError(402, "This request has used all the credits it was given.", "credit_limit");
  }

  let settled = false;
  const settle = async (model: CatalogModel | null, usage: Counted) => {
    if (settled) return;
    settled = true;
    const credits = model
      ? await recordUsage({ userId: token.user_id, kind: "text", model, usage, runId: token.run_id ?? undefined })
      : 0;
    await db
      .prepare("UPDATE gateway_tokens SET used = MAX(0, used + ?) WHERE token_hash = ?")
      .bind(credits - held, token.token_hash)
      .run();
  };

  // One long reply must not cost far more than what is left.
  const left = Math.min(token.max_credits - token.used, daily + extra);
  const spare = left - creditsFor(models[0], { inputTokens: estimate.inputTokens });
  const price = models[0].pricing.completionTextTokens || Number.POSITIVE_INFINITY;
  const asked = Number(raw.max_completion_tokens ?? raw.max_tokens) || MAX_OUTPUT;
  const affordable = Math.max(EXPECTED_OUTPUT, Math.floor((spare * POLLEN_PER_CREDIT) / price));

  const stream = raw.stream === true;
  const body = {
    max_tokens: Math.min(asked, affordable, MAX_OUTPUT),
    ...Object.fromEntries(FIELDS.flatMap((key) => (raw[key] === undefined ? [] : [[key, raw[key]]]))),
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  };
  const upstream = new AbortController();
  let answered: { model: CatalogModel; value: Response };
  try {
    answered = await withFallback(models, (model) =>
      pollinations("/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: model.id, ...body }),
        signal: upstream.signal,
      }),
    );
  } catch (error) {
    await settle(null, { inputTokens: 0, cachedTokens: 0, outputTokens: 0 });
    throw error;
  }
  const { model, value: response } = answered;

  if (!stream) {
    const answer = (await response.json()) as any;
    await settle(
      model,
      countOf(answer?.usage) ?? {
        ...estimate,
        cachedTokens: 0,
        outputTokens: Math.ceil(JSON.stringify(answer).length / 4),
      },
    );
    return Response.json(answer);
  }

  let counted: Counted | null = null;
  let sent = 0;
  let rest = "";
  const decoder = new TextDecoder();
  const read = (chunk: Uint8Array) => {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = (lines.pop() ?? "").slice(-1_000_000);
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      sent += line.length;
      if (!line.includes('"usage"')) continue;
      try {
        counted = countOf(JSON.parse(line.slice(5)).usage) ?? counted;
      } catch {
        // Not a whole event. The estimate is used if no other comes.
      }
    }
  };
  // The events are mostly wrapping, so a letter of them is far less than a token.
  const finish = () =>
    settle(model, counted ?? { ...estimate, cachedTokens: 0, outputTokens: Math.ceil(sent / 40) }).catch((error) =>
      console.error("Could not charge a gateway call", error),
    );
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const { ctx } = await getCloudflareContext({ async: true });
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(sink) {
        try {
          const { done, value } = await reader.read();
          if (value) {
            read(value);
            sink.enqueue(value);
          }
          if (done) {
            read(new TextEncoder().encode("\n"));
            await finish();
            sink.close();
          }
        } catch (error) {
          console.error("Gateway stream failed", error);
          await finish();
          sink.error(error);
        }
      },
      cancel() {
        upstream.abort();
        ctx.waitUntil(finish());
      },
    }),
    { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

/** Errors in the shape OpenAI clients read. */
export function gatewayError(error: unknown): Response {
  const known = error instanceof HttpError || error instanceof ProviderError;
  if (!known) console.error("Gateway failed", error);
  const status = known ? error.status : 500;
  const code = error instanceof HttpError ? error.code : "upstream_error";
  const text = known ? error.message : "Something went wrong. Try again.";
  return Response.json({ error: { message: text, type: "elixpo_error", code } }, { status });
}
