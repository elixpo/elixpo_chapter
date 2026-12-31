export const runtime = "edge";

import { NextResponse } from "next/server";
import { getSession } from "../../../../../lib/auth";

function cleanTag(value) {
    try {
        return decodeURIComponent(String(value || ""))
            .trim()
            .toLowerCase()
            .slice(0, 64);
    } catch {
        return "";
    }
}

export async function GET(_request, { params }) {
    const { tag: rawTag } = await params;
    const tag = cleanTag(rawTag);
    if (!tag)
        return NextResponse.json({ error: "Invalid topic" }, { status: 400 });
    try {
        const session = await getSession().catch(() => null);
        const { getDB } = await import("../../../../../lib/cloudflare");
        const db = getDB();
        const [countRow, followRow] = await Promise.all([
            db
                .prepare(
                    "SELECT COUNT(*) c FROM user_interests WHERE LOWER(tag) = ?",
                )
                .bind(tag)
                .first(),
            session?.userId
                ? db
                      .prepare(
                          "SELECT 1 FROM user_interests WHERE user_id = ? AND LOWER(tag) = ?",
                      )
                      .bind(session.userId, tag)
                      .first()
                : Promise.resolve(null),
        ]);
        return NextResponse.json({
            tag,
            following: !!followRow,
            followers: Number(countRow?.c || 0),
            authenticated: !!session?.userId,
        });
    } catch {
        return NextResponse.json({
            tag,
            following: false,
            followers: 0,
            authenticated: false,
        });
    }
}

export async function POST(_request, { params }) {
    const { tag: rawTag } = await params;
    const tag = cleanTag(rawTag);
    if (!tag)
        return NextResponse.json({ error: "Invalid topic" }, { status: 400 });
    const session = await getSession();
    if (!session?.userId)
        return NextResponse.json(
            { error: "Not authenticated" },
            { status: 401 },
        );
    try {
        const { getDB } = await import("../../../../../lib/cloudflare");
        const db = getDB();
        const existing = await db
            .prepare("SELECT tag FROM user_interests WHERE user_id = ?")
            .bind(session.userId)
            .all();
        const tags = new Set(
            (existing?.results || []).map((r) => String(r.tag).toLowerCase()),
        );
        if (!tags.has(tag) && tags.size >= 20) {
            return NextResponse.json(
                { error: "You can follow up to 20 topics" },
                { status: 409 },
            );
        }
        await db.batch([
            db
                .prepare(
                    "INSERT OR IGNORE INTO user_interests (user_id, tag) VALUES (?, ?)",
                )
                .bind(session.userId, tag),
            db
                .prepare(
                    "DELETE FROM mutes WHERE user_id = ? AND target_type = 'tag' AND LOWER(target_id) = ?",
                )
                .bind(session.userId, tag),
        ]);
        const countRow = await db
            .prepare(
                "SELECT COUNT(*) c FROM user_interests WHERE LOWER(tag) = ?",
            )
            .bind(tag)
            .first();
        return NextResponse.json({
            ok: true,
            tag,
            following: true,
            followers: Number(countRow?.c || 0),
        });
    } catch (e) {
        console.error("Follow topic error:", e);
        return NextResponse.json(
            { error: "Failed to follow topic" },
            { status: 500 },
        );
    }
}

export async function DELETE(_request, { params }) {
    const { tag: rawTag } = await params;
    const tag = cleanTag(rawTag);
    if (!tag)
        return NextResponse.json({ error: "Invalid topic" }, { status: 400 });
    const session = await getSession();
    if (!session?.userId)
        return NextResponse.json(
            { error: "Not authenticated" },
            { status: 401 },
        );
    try {
        const { getDB } = await import("../../../../../lib/cloudflare");
        const db = getDB();
        await db
            .prepare(
                "DELETE FROM user_interests WHERE user_id = ? AND LOWER(tag) = ?",
            )
            .bind(session.userId, tag)
            .run();
        const countRow = await db
            .prepare(
                "SELECT COUNT(*) c FROM user_interests WHERE LOWER(tag) = ?",
            )
            .bind(tag)
            .first();
        return NextResponse.json({
            ok: true,
            tag,
            following: false,
            followers: Number(countRow?.c || 0),
        });
    } catch (e) {
        console.error("Unfollow topic error:", e);
        return NextResponse.json(
            { error: "Failed to unfollow topic" },
            { status: 500 },
        );
    }
}
