/**
 * Dashboard session — a signed cookie (`pay_session`) issued after the user
 * authenticates through Elixpo Accounts SSO. Independent of the Accounts access
 * token lifetime so the merchant stays logged in for the session window.
 *
 * Format: base64url(JSON(payload)) + "." + HMAC_SHA256_hex(SESSION_SECRET, body)
 */

import type { NextRequest } from "next/server";
import {
    base64url,
    base64urlDecode,
    hmacSha256Hex,
    timingSafeEqual,
} from "./crypto";
import { getDatabase } from "./d1-client";
import { getEnv, requireEnv } from "./env";
import { isSessionRevoked } from "./session-revocation";

export const SESSION_COOKIE = "pay_session";

export interface SessionData {
    uid: string; // Elixpo Accounts subject
    email: string;
    name?: string;
    avatar?: string | null;
    merchantId: string;
    iat: number;
    exp: number;
}

export async function signSession(
    data: Omit<SessionData, "iat" | "exp">,
    ttlSeconds = 15 * 86400,
): Promise<string> {
    const secret = await requireEnv("ELIXPO_PAY_SESSION_SECRET");
    const now = Math.floor(Date.now() / 1000);
    const full: SessionData = { ...data, iat: now, exp: now + ttlSeconds };
    const body = base64url(JSON.stringify(full));
    const sig = await hmacSha256Hex(secret, body);
    return `${body}.${sig}`;
}

export async function verifySession(
    token: string | undefined,
): Promise<SessionData | null> {
    if (!token) return null;
    const secret = await getEnv("ELIXPO_PAY_SESSION_SECRET");
    if (!secret) return null;

    const dot = token.lastIndexOf(".");
    if (dot < 1) return null;
    const body = token.slice(0, dot);
    const sig = token.slice(dot + 1);

    const expected = await hmacSha256Hex(secret, body);
    if (!timingSafeEqual(expected, sig)) return null;

    let data: SessionData;
    try {
        data = JSON.parse(base64urlDecode(body)) as SessionData;
    } catch {
        return null;
    }
    if (data.exp < Math.floor(Date.now() / 1000)) return null;
    if (!(await sessionStillValid(data))) return null;
    return data;
}

/**
 * A signed cookie alone is not enough: the session's merchant must still
 * exist, be active and belong to the same Accounts user, and the user's
 * sessions must not have been revoked. Deleting or suspending a merchant (or
 * revokeSessions) therefore logs it out at once. Fails closed on DB errors.
 */
async function sessionStillValid(data: SessionData): Promise<boolean> {
    if (!data.uid || !data.merchantId) return false;
    if (await isSessionRevoked(data)) return false;
    try {
        const db = await getDatabase();
        const merchant = (await db
            .prepare("SELECT owner_uid, status FROM merchants WHERE id = ?")
            .bind(data.merchantId)
            .first()) as { owner_uid: string | null; status: string } | null;
        return (
            !!merchant &&
            merchant.owner_uid === data.uid &&
            merchant.status === "active"
        );
    } catch (error) {
        console.error("[session] merchant check failed:", error);
        return false;
    }
}

export async function getSession(
    request: NextRequest,
): Promise<SessionData | null> {
    return verifySession(request.cookies.get(SESSION_COOKIE)?.value);
}
