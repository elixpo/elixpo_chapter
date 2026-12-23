import { AudioLines, FileSearch, FolderClosed, ImageIcon, Mic, Video } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { HeroPrompt } from "@/components/site/hero-prompt";
import { PACKS } from "@/lib/models/packs";

export const metadata: Metadata = { title: { absolute: "Elixpo Chat: ask, search, make and build in one place" } };

const LEADING = [
  {
    icon: FileSearch,
    label: "Search",
    title: "Answers with their sources",
    text: "The agent searches the web, opens the pages it needs and links each one next to the step that used it.",
    action: "Search the web",
    href: "/chat/new?q=Find%20this%20week%27s%20biggest%20space%20news%20and%20list%20your%20sources",
  },
  {
    icon: AudioLines,
    label: "Media",
    title: "Images, video, speech and music",
    text: "Ask in the chat or work directly in Studio, with guided recipes, style presets and your own reference pictures.",
    action: "Open Studio",
    href: "/studio",
  },
  {
    icon: FolderClosed,
    label: "Artifacts",
    title: "Documents and small apps",
    text: "Pages, diagrams and code open beside the conversation. Edit them yourself, or ask for a change and compare versions.",
    action: "Build an app",
    href: "/chat/new?q=Build%20a%20small%20app%20that%20splits%20a%20bill%20between%20friends",
  },
];

export default function Home() {
  return (
    <>
      <header className="hero">
        <div className="hero-copy">
          <h1>
            Ask it, find it, <em>make it.</em>
          </h1>
          <p>One conversation that can search the web, read your files, draw, film, speak and build a working page.</p>
          <HeroPrompt />
        </div>
        <nav className="hero-objects" aria-label="Create in Studio">
          <span className="orbit orbit-one" />
          <Link className="object object-image" href="/studio?mode=image">
            <ImageIcon size={24} />
            Make an image
          </Link>
          <Link className="object object-video" href="/studio?mode=video">
            <Video size={24} />
            Make a video
          </Link>
          <Link className="object object-audio" href="/studio?mode=speech">
            <Mic size={24} />
            Make speech
          </Link>
        </nav>
      </header>

      <section className="section">
        <header>
          <h2>One request can use every tool.</h2>
          <p>
            Ask for a researched report with a cover image and a narrated summary. The agent plans the steps, shows each
            one and saves the results to your library.
          </p>
        </header>
        <div className="grid-3">
          {LEADING.map(({ icon: Icon, label, title, text, action, href }) => (
            <article className="feature" key={label}>
              <div className="feature-art" aria-hidden="true">
                <i />
                <i />
                <Icon />
              </div>
              <div className="feature-copy">
                <small className="meta">{label}</small>
                <h3>{title}</h3>
                <p>{text}</p>
                <Link className="btn" href={href}>
                  {action}
                </Link>
              </div>
            </article>
          ))}
        </div>
      </section>

      <section className="section standard">
        <header>
          <h2>Pick the effort, not the model.</h2>
          <p>Each pack uses the routes our Crumb coding agent uses, with a fallback when a model is down.</p>
        </header>
        <div>
          {Object.values(PACKS).map((pack) => (
            <article key={pack.id}>
              <h3>{pack.name}</h3>
              <p>{pack.description}</p>
            </article>
          ))}
        </div>
        <Link className="btn" href="/models">
          See every model
        </Link>
      </section>

      <section className="section closing">
        <header>
          <h2>Start free. Upgrade when you need more.</h2>
          <div className="closing-actions">
            <Link className="btn btn-dark" href="/chat/new">
              Start free
            </Link>
            <Link className="btn" href="/pricing">
              Compare plans
            </Link>
          </div>
        </header>
      </section>
    </>
  );
}
