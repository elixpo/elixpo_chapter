import { getSessionUser, type SessionUser } from "@/lib/auth/session";
import { getDb } from "./env";

/** An error whose message is safe to show to the caller. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string = "error",
  ) {
    super(message);
  }
}

export const json = (data: unknown, init?: ResponseInit) => Response.json(data, init);

export function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) {
    return json({ error: { code: error.code, message: error.message } }, { status: error.status });
  }
  console.error(error);
  return json({ error: { code: "internal", message: "Something went wrong. Try again." } }, { status: 500 });
}

type Params = Record<string, string>;
type Context<P extends Params> = { params: Promise<P> };

/** Route wrapper: requires a signed-in user and never leaks internal errors. */
export function withUser<P extends Params = Params>(
  handler: (request: Request, user: SessionUser, params: P) => Promise<Response>,
) {
  return async (request: Request, context: Context<P>): Promise<Response> => {
    try {
      const user = await getSessionUser(request.headers.get("cookie"));
      if (!user) throw new HttpError(401, "Sign in to continue.", "unauthorized");
      if (request.method !== "GET") assertSameOrigin(request);
      return await handler(request, user, await context.params);
    } catch (error) {
      return errorResponse(error);
    }
  };
}

/** Browsers send Origin on every non-GET request; another site's is refused. */
export function assertSameOrigin(request: Request) {
  const origin = request.headers.get("origin");
  if (!origin) return;
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (new URL(origin).host !== host) {
    throw new HttpError(403, "Cross-site request refused.", "forbidden");
  }
}

export async function readJson<T = Record<string, unknown>>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    throw new HttpError(400, "The request body is not valid JSON.", "bad_request");
  }
}

export function text(value: unknown, field: string, max: number, required = true): string {
  const out = typeof value === "string" ? value.trim() : "";
  if (required && !out) throw new HttpError(400, `${field} is required.`, "bad_request");
  if (out.length > max) {
    throw new HttpError(400, `${field} is longer than ${max} characters.`, "bad_request");
  }
  return out;
}

/** Fixed-window limiter. Throws 429 once `limit` is passed inside the window. */
export async function rateLimit(bucket: string, limit: number, windowSeconds: number) {
  const db = await getDb();
  const windowStart = Math.floor(Date.now() / 1000 / windowSeconds) * windowSeconds;
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (bucket, window_start, hits) VALUES (?, ?, 1)
       ON CONFLICT (bucket, window_start) DO UPDATE SET hits = hits + 1 RETURNING hits`,
    )
    .bind(bucket, windowStart)
    .first<{ hits: number }>();
  if ((row?.hits ?? 0) > limit) {
    throw new HttpError(429, "Too many requests. Wait a moment and try again.", "rate_limited");
  }
}
