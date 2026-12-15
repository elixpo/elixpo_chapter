import { NextResponse } from "next/server";
import {
    createCodeIpRateLimiter,
    createCodeTargetRateLimiter,
} from "./rate-limit";

/**
 * Rate-limits attempts to submit a short numeric code. Call before checking
 * the code. `target` identifies what is being guessed at (an account id or a
 * normalised email) so distributed guessing against one account is capped too.
 * Returns a 429 response to send, or null to continue.
 */
export async function guardCodeAttempt(
    db: D1Database,
    opts: { endpoint: string; target: string; ip: string },
): Promise<NextResponse | null> {
    const checks: Array<
        [ReturnType<typeof createCodeTargetRateLimiter>, string, string]
    > = [
        [createCodeTargetRateLimiter(), `target:${opts.target}`, opts.endpoint],
        [createCodeIpRateLimiter(), opts.ip, `${opts.endpoint}:ip`],
    ];
    for (const [limiter, identifier, endpoint] of checks) {
        const result = await limiter.check(db, identifier, endpoint);
        if (!result.allowed) {
            const retryAfter = result.retryAfter || 3600;
            return NextResponse.json(
                {
                    error: "Too many incorrect attempts. Please wait and request a new code.",
                    retryAfter,
                },
                {
                    status: 429,
                    headers: { "Retry-After": String(retryAfter) },
                },
            );
        }
    }
    return null;
}
