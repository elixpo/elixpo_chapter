"use client";

import { MessageSquare, SkipForward } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { News, TimelineEntry } from "@/lib/types";

export const safeUrl = (url?: string) => (url && /^https?:\/\//.test(url) ? url : undefined);

/** The transcript line being spoken at this second. */
export const captionAt = (timeline: TimelineEntry[] | undefined, seconds: number) =>
  timeline?.findLast((entry) => entry.start <= seconds)?.content ?? "";

export function NewsPlayer() {
  const [news, setNews] = useState<News | null | "none">(null);
  const [index, setIndex] = useState(0);
  const [time, setTime] = useState(0);
  const autoplay = useRef(false);

  useEffect(() => {
    fetch("/api/news")
      .then((r) => (r.ok ? (r.json() as Promise<News>) : null))
      .then((data) => setNews(data?.items?.length ? data : "none"))
      .catch(() => setNews("none"));
  }, []);

  if (!news) return <p className="empty">Loading today's stories</p>;
  if (news === "none") return <p className="empty">Today's stories are not ready yet. Check back later.</p>;
  const item = news.items[index];
  const select = (next: number) => {
    autoplay.current = true;
    setTime(0);
    setIndex(next);
  };

  return (
    <>
      <section className="player" aria-label={item.topic}>
        <div
          className="player-art"
          style={{
            backgroundColor: item.gradient_color,
            backgroundImage: safeUrl(item.image_url) ? `url("${encodeURI(item.image_url)}")` : undefined,
          }}
        />
        <div className="player-body">
          <p className="meta">{item.category}</p>
          <h2>{item.topic}</h2>
          <p className="player-caption">{captionAt(item.timeline, time)}</p>
          {/* biome-ignore lint/a11y/useMediaCaption: the transcript is shown above */}
          <audio
            key={item.audio_url}
            controls
            autoPlay={autoplay.current}
            src={safeUrl(item.audio_url)}
            onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
            onEnded={() => index < news.items.length - 1 && select(index + 1)}
          />
          <p style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", margin: "1.2rem 0 0" }}>
            <Link
              className="btn btn-small"
              href={`/chat/new?q=${encodeURIComponent(`Tell me more about this story: ${item.topic}`)}`}
            >
              <MessageSquare size={14} /> Ask about this
            </Link>
            {safeUrl(item.source_link) && (
              <a className="btn btn-small" href={item.source_link} target="_blank" rel="noreferrer noopener">
                Source
              </a>
            )}
            {index < news.items.length - 1 && (
              <button type="button" className="btn btn-small" onClick={() => select(index + 1)}>
                <SkipForward size={14} /> Next
              </button>
            )}
          </p>
        </div>
      </section>
      <ol className="track-list">
        {news.items.map((story, i) => (
          <li key={story.topic}>
            <button type="button" aria-current={i === index} onClick={() => select(i)}>
              <span className="meta">{story.category}</span>
              {story.topic}
            </button>
          </li>
        ))}
      </ol>
    </>
  );
}
