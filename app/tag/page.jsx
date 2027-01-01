export const runtime = "edge";
export const dynamic = "force-dynamic";

import Link from "next/link";
import { getDB } from "../../lib/cloudflare";

export const metadata = {
    title: "Topics",
    description:
        "Explore popular topics on LixBlogs and follow the subjects you want in your feed.",
    alternates: { canonical: "https://blogs.elixpo.com/tag" },
};

export default async function TopicsPage() {
    let topics = [];
    try {
        const db = getDB();
        const result = await db
            .prepare(`
      SELECT LOWER(bt.tag) AS tag, COUNT(*) AS stories
      FROM blog_tags bt
      JOIN blogs b ON b.id = bt.blog_id
      LEFT JOIN orgs o ON ('org:' || o.id) = b.published_as
      WHERE b.status = 'published' AND b.deleted_at IS NULL AND b.secret = 0
        AND (o.id IS NULL OR LOWER(COALESCE(o.visibility, 'public')) != 'private')
      GROUP BY LOWER(bt.tag)
      ORDER BY stories DESC, tag ASC
      LIMIT 100
    `)
            .all();
        topics = result?.results || [];
    } catch {
        topics = [];
    }

    return (
        <main
            className="min-h-screen px-5 py-10"
            style={{
                backgroundColor: "var(--bg-app)",
                color: "var(--text-primary)",
            }}
        >
            <div className="mx-auto max-w-4xl">
                <nav
                    className="mb-10 flex items-center gap-3 text-sm"
                    aria-label="Breadcrumb"
                >
                    <Link
                        href="/"
                        className="font-semibold hover:text-[#9b7bf7]"
                    >
                        LixBlogs
                    </Link>
                    <span style={{ color: "var(--text-faint)" }}>/</span>
                    <span style={{ color: "var(--text-muted)" }}>Topics</span>
                </nav>
                <header
                    className="mb-10 border-b pb-8"
                    style={{ borderColor: "var(--divider)" }}
                >
                    <p className="text-xs font-bold uppercase tracking-[0.18em] text-[#9b7bf7]">
                        Discover
                    </p>
                    <h1 className="mt-2 text-4xl font-extrabold">Topics</h1>
                    <p
                        className="mt-3 max-w-2xl text-sm leading-6"
                        style={{ color: "var(--text-muted)" }}
                    >
                        Follow topics to shape your LixBlogs feed. Each topic
                        page collects public stories and has an RSS feed for
                        readers and aggregators.
                    </p>
                </header>
                {topics.length === 0 ? (
                    <p
                        className="text-sm"
                        style={{ color: "var(--text-muted)" }}
                    >
                        No public topics yet.
                    </p>
                ) : (
                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        {topics.map((topic) => {
                            const label = String(topic.tag || "").replace(
                                /(^|[-_])\w/g,
                                (part) =>
                                    part.replace(/[-_]/, " ").toUpperCase(),
                            );
                            return (
                                <Link
                                    key={topic.tag}
                                    href={`/tag/${encodeURIComponent(topic.tag)}`}
                                    className="group rounded-2xl border px-4 py-4 transition-colors hover:border-[#9b7bf7]/50"
                                    style={{
                                        borderColor: "var(--divider)",
                                        backgroundColor: "var(--bg-surface)",
                                    }}
                                >
                                    <div className="flex items-start justify-between gap-3">
                                        <div>
                                            <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#9b7bf7]">
                                                Topic
                                            </p>
                                            <h2 className="mt-1 text-lg font-bold text-[var(--text-primary)] group-hover:text-[#9b7bf7]">
                                                {label}
                                            </h2>
                                        </div>
                                        <span className="rounded-full bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-muted)]">
                                            {Number(topic.stories || 0)}
                                        </span>
                                    </div>
                                    <p className="mt-3 text-[12px] text-[var(--text-muted)]">
                                        {Number(topic.stories || 0)} public{" "}
                                        {Number(topic.stories || 0) === 1
                                            ? "story"
                                            : "stories"}
                                    </p>
                                </Link>
                            );
                        })}
                    </div>
                )}
            </div>
        </main>
    );
}
