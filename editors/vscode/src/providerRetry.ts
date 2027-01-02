// Crumb retrying an unreachable model, as `crumb acp` reports it
// (crates/crumb-cli/src/acp/retry.rs).

/** Set in `clientCapabilities._meta` to hear about retries. */
export const RETRY_CAPABILITY = "com.elixpo.crumb/retry";
/** Sent before each wait between attempts. */
export const RETRY_NOTICE = "_crumb/retry";
/** Ends the current wait at once. */
export const RETRY_NOW = "_crumb/retry_now";

export type RetryKind = "offline" | "server" | "rate_limited" | "timeout";

/** One retry, as the chat shows it. */
export interface RetryNotice {
  kind: RetryKind;
  /** The attempt about to be made, counted from 1. */
  attempt: number;
  maxAttempts: number;
  retryInMs: number;
  /** The failed attempt's error, for the output channel only. */
  message: string;
}

const KINDS: RetryKind[] = ["offline", "server", "rate_limited", "timeout"];

function count(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** A `_crumb/retry` for `sessionId`, or `undefined` for anything else. */
export function retryNotice(method: string, params: unknown, sessionId: string | undefined): RetryNotice | undefined {
  if (method !== RETRY_NOTICE || !params || typeof params !== "object") {
    return undefined;
  }
  const raw = params as Record<string, unknown>;
  if (!sessionId || raw.sessionId !== sessionId) {
    return undefined;
  }
  const kind = KINDS.find((known) => known === raw.kind) ?? "server";
  return {
    kind,
    attempt: count(raw.attempt, 2),
    maxAttempts: count(raw.maxAttempts, 0),
    retryInMs: count(raw.retryInMs, 0),
    message: typeof raw.message === "string" ? raw.message : "",
  };
}
