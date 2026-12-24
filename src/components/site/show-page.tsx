import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Lumi } from "@/components/ui/scene";
import { getShow, listShows, type Show, type ShowKind } from "@/lib/shows";
import { pageMetadata, SITE_URL } from "@/lib/site";
import { JsonLd } from "./parts";
import { ShowPlayer } from "./show-player";

const ABOUT = {
  podcast: {
    title: "Podcast",
    pose: "mic",
    heading: "One topic, properly explained.",
    text: "A new episode every day. Lumi the panda asks, Lix explains, and the pictures follow along.",
    past: "Earlier episodes",
    empty: "The first episode is on its way.",
    made: [
      ["A topic from the science pages", "Picked from what Quanta, MIT, NASA and others published."],
      ["Two hosts", "Lumi asks what you would ask. Lix answers in plain words."],
      ["Pictures that follow", "Two to five drawings change as the subject moves on."],
      ["The source is linked", "Read the original article next to the episode."],
    ],
    asks: [
      "Explain how mRNA vaccines work as if I were twelve",
      "Teach me one surprising fact about octopuses, with sources",
      "Why do we dream? Compare the main theories",
    ],
  },
  news: {
    title: "News",
    pose: "mail",
    heading: "The day's top story, in two minutes.",
    text: "One story a day, read aloud, with a link to the reporting it is based on.",
    past: "Earlier stories",
    empty: "The first story is on its way.",
    made: [
      ["One story", "The one that several outlets lead with that day."],
      ["Checked against the article", "A claim the article does not support is taken out before recording."],
      ["Illustrations, not photos", "The pictures are drawn for the script and are marked that way."],
      ["The source is linked", "Read the full report where it was published."],
    ],
    asks: [
      "What are today's top stories? Give a source for each",
      "Summarise this week in science in five points",
      "What changed in climate policy this month?",
    ],
  },
} as const;

const longDay = (day: string) =>
  new Intl.DateTimeFormat("en", { dateStyle: "long", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`));
const minutes = (seconds: number) =>
  seconds < 90 ? `${Math.round(seconds)} seconds` : `${Math.round(seconds / 60)} minutes`;

export async function showMetadata(kind: ShowKind, day?: string): Promise<Metadata> {
  const about = ABOUT[kind];
  if (!day) return pageMetadata(`/${kind}`, about.title, about.text);
  const show = await getShow(kind, day);
  if (!show) return { title: about.title };
  const metadata = pageMetadata(`/${kind}/${day}`, show.title, show.summary);
  return { ...metadata, openGraph: { ...metadata.openGraph, images: [{ url: show.images[0].url }] } };
}

const structured = (show: Show) => ({
  "@context": "https://schema.org",
  "@type": show.kind === "podcast" ? "PodcastEpisode" : "AudioObject",
  name: show.title,
  description: show.summary,
  url: `${SITE_URL}/${show.kind}/${show.day}`,
  [show.kind === "podcast" ? "datePublished" : "uploadDate"]: show.day,
  image: SITE_URL + show.images[0].url,
  isBasedOn: show.sourceUrl,
  ...(show.kind === "podcast"
    ? {
        associatedMedia: { "@type": "MediaObject", contentUrl: SITE_URL + show.audio },
        partOfSeries: { "@type": "PodcastSeries", name: "Elixpo Podcast", url: `${SITE_URL}/podcast` },
      }
    : { contentUrl: SITE_URL + show.audio }),
});

export async function ShowPage({ kind, day }: { kind: ShowKind; day?: string }) {
  const about = ABOUT[kind];
  const [show, all] = await Promise.all([getShow(kind, day), listShows(kind)]);
  if (day && !show) notFound();
  const past = all.filter((item) => item.id !== show?.id);
  return (
    <>
      {show && <JsonLd data={structured(show)} />}
      <header className="page-head">
        <Lumi pose={about.pose} />
        <h1>{about.heading}</h1>
        <p>{show ? `${longDay(show.day)}, ${minutes(show.duration)}. ${about.text}` : about.text}</p>
      </header>
      <div className="page-body">
        {show ? (
          <ShowPlayer key={show.id} show={show} />
        ) : (
          <div className="show-empty">
            <div>
              <h2>{about.empty}</h2>
              <p className="muted">Until then, ask for one yourself.</p>
            </div>
            <ul className="app-list">
              {about.asks.map((ask) => (
                <li key={ask}>
                  <Link href={`/chat/new?q=${encodeURIComponent(ask)}`}>{ask}</Link>
                </li>
              ))}
            </ul>
          </div>
        )}
        {past.length > 0 && (
          <section className="page-block">
            <h2>{about.past}</h2>
            <div className="show-list">
              {past.map((item) => (
                <Link key={item.id} href={`/${kind}/${item.day}`}>
                  {item.image && <img src={item.image} alt="" loading="lazy" />}
                  <small>{longDay(item.day)}</small>
                  <strong>{item.title}</strong>
                  <p className="clamp">{item.summary}</p>
                </Link>
              ))}
            </div>
          </section>
        )}
        <section className="page-block">
          <h2>How it is made</h2>
          <dl className="fact-grid">
            {about.made.map(([title, text]) => (
              <div key={title}>
                <dt>{title}</dt>
                <dd>{text}</dd>
              </div>
            ))}
          </dl>
          <p className="muted">
            Scripts, voices and pictures are made by models and can be wrong. Tell us at{" "}
            <a href="mailto:hello@elixpo.com">hello@elixpo.com</a> and we will correct or remove an episode.
          </p>
        </section>
      </div>
    </>
  );
}
