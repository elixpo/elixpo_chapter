"use client";

import { MessageSquare } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import type { Podcast, TimelineEntry } from "@/lib/types";
import { captionAt, safeUrl } from "./news-player";

interface Details {
  timeline?: TimelineEntry[];
  timelineUrl?: string;
  carouselImages?: { url: string; time: number }[];
}

export function PodcastPlayer() {
  const [podcast, setPodcast] = useState<Podcast | null | "none">(null);
  const [details, setDetails] = useState<Details>({});
  const [timeline, setTimeline] = useState<TimelineEntry[]>([]);
  const [time, setTime] = useState(0);

  useEffect(() => {
    fetch("/api/podcast")
      .then((r) => (r.ok ? (r.json() as Promise<Podcast>) : null))
      .then((data) => setPodcast(data?.podcast_audio_url ? data : "none"))
      .catch(() => setPodcast("none"));
    fetch("/api/podcast-details")
      .then((r) => (r.ok ? (r.json() as Promise<Details>) : {}))
      .then(async (data: Details) => {
        setDetails(data);
        if (data.timeline?.length) setTimeline(data.timeline);
        else if (safeUrl(data.timelineUrl)) setTimeline(await (await fetch(data.timelineUrl as string)).json());
      })
      .catch(() => {}); // The episode still plays without its transcript.
  }, []);

  if (!podcast) return <p className="empty">Loading the latest episode</p>;
  if (podcast === "none") return <p className="empty">There is no episode yet. Check back later.</p>;
  const image =
    details.carouselImages?.findLast((slide) => slide.time <= time)?.url ??
    podcast.podcast_banner_url ??
    podcast.podcast_thumbnail_url;

  return (
    <section className="player" aria-label={podcast.podcast_name}>
      <div
        className="player-art"
        style={{ backgroundImage: safeUrl(image) ? `url("${encodeURI(image)}")` : undefined }}
      />
      <div className="player-body">
        <h2>{podcast.podcast_name}</h2>
        <p className="player-caption">{captionAt(timeline, time)}</p>
        {/* biome-ignore lint/a11y/useMediaCaption: the transcript is shown above */}
        <audio
          controls
          src={safeUrl(podcast.podcast_audio_url)}
          onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        />
        <p style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", margin: "1.2rem 0 0" }}>
          <Link
            className="btn btn-small"
            href={`/chat/new?q=${encodeURIComponent(`Explain the main points of this topic: ${podcast.podcast_name}`)}`}
          >
            <MessageSquare size={14} /> Ask about this
          </Link>
          {safeUrl(podcast.topic_source) && (
            <a className="btn btn-small" href={podcast.topic_source} target="_blank" rel="noreferrer noopener">
              Source
            </a>
          )}
        </p>
      </div>
    </section>
  );
}
