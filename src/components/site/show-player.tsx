"use client";

import { MessageSquare } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { Show } from "@/lib/shows";

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

/** Plays an episode. The picture and the marked line follow the recording. */
export function ShowPlayer({ show }: { show: Show }) {
  const audio = useRef<HTMLAudioElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const [time, setTime] = useState(0);
  const at = (items: { start: number }[]) =>
    Math.max(
      0,
      items.findLastIndex((item) => item.start <= time + 0.05),
    );
  const picture = at(show.images);
  const line = at(show.lines);

  useEffect(() => {
    // Only the script scrolls. The page stays where the reader left it.
    const box = list.current;
    const row = box?.children[line] as HTMLElement | undefined;
    if (box && row && !audio.current?.paused) {
      box.scrollTo({ top: row.offsetTop - box.clientHeight / 3, behavior: "smooth" });
    }
  }, [line]);

  const seek = (seconds: number) => {
    if (!audio.current) return;
    audio.current.currentTime = seconds;
    setTime(seconds);
    audio.current.play().catch(() => {}); // The browser may ask for a click on the player first.
  };

  return (
    <section className="show" aria-label={show.title}>
      <div className="show-main">
        <figure className="show-pictures">
          {show.images.map((image, index) => (
            <img
              key={image.url}
              src={image.url}
              alt={index === picture ? image.alt : ""}
              aria-hidden={index !== picture}
              data-on={index === picture}
              loading={index ? "lazy" : "eager"}
            />
          ))}
          <figcaption>
            {show.kind === "news" ? "Illustration, not a photograph" : "Illustration"}
            <span>
              {show.images.map((image, index) => (
                <button
                  type="button"
                  key={image.url}
                  aria-label={`Go to part ${index + 1} at ${clock(image.start)}`}
                  aria-current={index === picture}
                  onClick={() => seek(image.start)}
                />
              ))}
            </span>
          </figcaption>
        </figure>
        <div className="show-text">
          <h2>{show.title}</h2>
          <p>{show.summary}</p>
          {/* biome-ignore lint/a11y/useMediaCaption: the full script is beside the player */}
          <audio
            ref={audio}
            controls
            preload="metadata"
            src={show.audio}
            onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)}
          />
          <div className="closing-actions">
            <a className="btn btn-small" href={show.sourceUrl} target="_blank" rel="noreferrer noopener">
              Read the source at {show.sourceName}
            </a>
            <Link
              className="btn btn-small"
              href={`/chat/new?q=${encodeURIComponent(`Tell me more about this: ${show.title} (${show.sourceUrl})`)}`}
            >
              <MessageSquare size={14} /> Ask about this
            </Link>
          </div>
        </div>
      </div>
      <div className="show-script">
        <h3>Script</h3>
        <ol ref={list}>
          {show.lines.map((item, index) => (
            <li key={item.start}>
              <button type="button" aria-current={index === line && time > 0} onClick={() => seek(item.start)}>
                <small>
                  {item.speaker} <span>{clock(item.start)}</span>
                </small>
                {item.text}
              </button>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
