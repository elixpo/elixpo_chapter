/**
 * Client IP for rate limiting and audit logs.
 *
 * On Cloudflare, `CF-Connecting-IP` is set by the edge and cannot be forged
 * by the client. `X-Forwarded-For` is client-controlled (Cloudflare appends
 * to whatever the client sent), so reading its first entry lets a script
 * rotate the header to bypass per-IP limits and forge audit IPs. It is only
 * used as a fallback for local development, where no Cloudflare header exists.
 */
export function getClientIp(headers: Headers, fallback = "unknown"): string {
    const cf = headers.get("cf-connecting-ip")?.trim();
    if (cf) return cf;
    if (process.env.NODE_ENV !== "production") {
        const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
        if (forwarded) return forwarded;
    }
    return fallback;
}
