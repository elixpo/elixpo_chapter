"use client";

import { useEffect, useState } from "react";

export default function TopicFollowButton({ tag }) {
    const [state, setState] = useState({
        loading: true,
        following: false,
        followers: 0,
        authenticated: false,
    });
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        let active = true;
        fetch(`/api/tags/${encodeURIComponent(tag)}/follow`, {
            cache: "no-store",
        })
            .then((r) => r.json())
            .then((d) => {
                if (active)
                    setState({
                        loading: false,
                        following: !!d.following,
                        followers: Number(d.followers || 0),
                        authenticated: !!d.authenticated,
                    });
            })
            .catch(() => {
                if (active) setState((s) => ({ ...s, loading: false }));
            });
        return () => {
            active = false;
        };
    }, [tag]);

    const toggle = async () => {
        if (busy) return;
        if (!state.authenticated) {
            const next =
                typeof window !== "undefined"
                    ? window.location.pathname
                    : `/tag/${encodeURIComponent(tag)}`;
            window.location.href = `/sign-in?next=${encodeURIComponent(next)}`;
            return;
        }
        const wasFollowing = state.following;
        setBusy(true);
        setState((s) => ({
            ...s,
            following: !wasFollowing,
            followers: Math.max(0, s.followers + (wasFollowing ? -1 : 1)),
        }));
        try {
            const res = await fetch(
                `/api/tags/${encodeURIComponent(tag)}/follow`,
                { method: wasFollowing ? "DELETE" : "POST" },
            );
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data?.error || "Failed");
            setState((s) => ({
                ...s,
                following: !!data.following,
                followers: Number(data.followers ?? s.followers),
                authenticated: true,
            }));
        } catch {
            setState((s) => ({
                ...s,
                following: wasFollowing,
                followers: Math.max(0, s.followers + (wasFollowing ? 1 : -1)),
            }));
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="mt-5 flex flex-wrap items-center gap-3">
            <button
                type="button"
                onClick={toggle}
                disabled={state.loading || busy}
                className={`inline-flex items-center gap-2 rounded-full px-4 py-2 text-[13px] font-semibold transition-colors disabled:opacity-60 ${
                    state.following
                        ? "border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:border-[#9b7bf7]/50 hover:text-[var(--text-primary)]"
                        : "bg-[#9b7bf7] text-white hover:bg-[#8b6ae6]"
                }`}
            >
                <ion-icon
                    name={state.following ? "checkmark-outline" : "add-outline"}
                    style={{ fontSize: "15px" }}
                />
                {state.following ? "Following topic" : "Follow topic"}
            </button>
            <span className="text-[12px] text-[var(--text-muted)]">
                {state.followers}{" "}
                {state.followers === 1 ? "follower" : "followers"}
            </span>
            <a
                href={`/feed.xml?tag=${encodeURIComponent(tag)}`}
                className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-muted)] hover:text-[#9b7bf7]"
            >
                <ion-icon name="logo-rss" style={{ fontSize: "13px" }} />
                RSS
            </a>
        </div>
    );
}
