import { ArrowRight, AudioLines, Check, FileSearch, FolderClosed, ImageIcon, PanelRight, Video } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { HeroPrompt } from "@/components/site/hero-prompt";
import { JsonLd, Questions } from "@/components/site/parts";
import { Lumi } from "@/components/ui/scene";
import { PLANS } from "@/lib/billing/plans";
import { PACKS } from "@/lib/models/packs";
import { ELIXPO_APPS, FIRST_QUESTIONS, faqJsonLd, pageMetadata, REPO_URL, SITE_URL } from "@/lib/site";

const TITLE = "Elixpo Chat: ask, search, make and build in one place";
const DESCRIPTION =
  "One conversation that searches the web with sources, reads your files, makes images and video, and builds documents and small apps. Free to start.";
export const metadata: Metadata = {
  ...pageMetadata("/", "Elixpo Chat", DESCRIPTION),
  title: { absolute: TITLE },
};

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
    icon: ImageIcon,
    label: "Studio",
    title: "Images and video",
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

const STEPS = [
  { title: "Searched the web", detail: "3 searches, 5 pages opened" },
  { title: "Made a cover image", detail: "Saved to your library" },
  { title: "Wrote “Reef report”", detail: "Version 1, open beside the chat" },
];

const MORE = [
  ["Projects", "Keep the files and instructions for one piece of work together."],
  ["Memory", "It keeps the facts you choose, and you can delete any of them."],
  ["Personalities", "Lumi is warm and cheeky. Straight, Teacher and Editor are not."],
  ["Long pastes", "A long paste becomes a file, so the message box stays readable."],
  ["Voice calls", "Talk with Lumi and interrupt freely. Or just dictate a message."],
  ["Sharing", "Send a link to one chat, and turn it off when you like."],
  ["Your storage", "Connect your own Cloudinary account and keep your media there."],
  ["Open source", "Read the code, report a problem or send a change."],
];

export default function Home() {
  return (
    <>
      <JsonLd
        data={{
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "Organization",
              "@id": "https://elixpo.com/#organization",
              name: "Elixpo",
              url: "https://elixpo.com",
              logo: `${SITE_URL}/chat.elixpo.png`,
              sameAs: ["https://github.com/elixpo"],
            },
            {
              "@type": "WebApplication",
              name: "Elixpo Chat",
              url: SITE_URL,
              description: DESCRIPTION,
              applicationCategory: "ProductivityApplication",
              operatingSystem: "Any",
              publisher: { "@id": "https://elixpo.com/#organization" },
              offers: Object.values(PLANS).map((plan) => ({
                "@type": "Offer",
                name: plan.name,
                price: plan.price.usd.month,
                priceCurrency: "USD",
              })),
            },
          ],
        }}
      />
      <JsonLd data={faqJsonLd(FIRST_QUESTIONS)} />
      <header className="hero">
        <div className="hero-copy">
          <h1>
            Ask it, find it, <em>make it.</em>
          </h1>
          <p>One conversation that can search the web, read your files, draw, film, speak and build a working page.</p>
          <HeroPrompt />
        </div>
        <nav className="hero-objects" aria-label="Start with">
          <span className="orbit orbit-one" />
          <Lumi pose="hello" />
          <Link className="object object-image" href="/studio?mode=image">
            <ImageIcon size={24} />
            Make an image
          </Link>
          <Link className="object object-video" href="/studio?mode=video">
            <Video size={24} />
            Make a video
          </Link>
          <Link className="object object-audio" href="/podcast">
            <AudioLines size={24} />
            Hear the podcast
          </Link>
        </nav>
      </header>

      <section className="section">
        <header>
          <h2>One request can use every tool.</h2>
          <p>
            Ask for a researched report with a cover image. The agent plans the steps, shows each one and saves the
            results to your library.
          </p>
        </header>
        <div
          className="turn-demo"
          role="img"
          aria-label="An example chat: a report on coral reefs, made in three steps"
        >
          <div className="turn-chat">
            <p className="turn-ask">Research how coral reefs recover, and make a one-page report with a cover.</p>
            {STEPS.map(({ title, detail }) => (
              <div className="turn-step" key={title}>
                <Check size={16} />
                <strong>{title}</strong>
                <small>{detail}</small>
              </div>
            ))}
            <p>The report is ready. Reefs with more grazing fish recovered sooner. Shall I make a shorter version?</p>
          </div>
          <div className="turn-page">
            <span className="turn-cover" />
            <h3>How coral reefs recover</h3>
            <i />
            <i />
            <i />
            <small>
              <PanelRight size={14} /> Edit it here, or ask for a change
            </small>
          </div>
        </div>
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
        <dl className="fact-grid">
          {MORE.map(([title, text]) => (
            <div key={title}>
              <dt>{title}</dt>
              <dd>{text}</dd>
            </div>
          ))}
        </dl>
        <Link className="btn" href="/features">
          See every feature <ArrowRight size={16} />
        </Link>
      </section>

      <section className="section standard">
        <header>
          <h2>Pick the effort, or pick the model.</h2>
          <p>
            A pack chooses the model for you and has another one ready when it is down. If you know what you want,
            choose by name and set how long it thinks.
          </p>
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

      <section className="section">
        <header>
          <h2>Start free. Upgrade when you need more.</h2>
          <p>Credits refill every day at midnight UTC. No card is needed for the Free plan.</p>
        </header>
        <div className="plan-strip">
          {Object.values(PLANS).map((plan) => (
            <Link href="/pricing" key={plan.id}>
              <strong>{plan.name}</strong>
              <span>
                ${plan.price.usd.month}
                <small> a month</small>
              </span>
              <p>{plan.summary}</p>
              <small>{plan.dailyCredits.toLocaleString("en")} credits a day</small>
            </Link>
          ))}
        </div>
        <div className="closing-actions">
          <Link className="btn btn-dark" href="/chat/new">
            Start free
          </Link>
          <Link className="btn" href="/pricing">
            Compare plans
          </Link>
        </div>
      </section>

      <section className="section split">
        <div>
          <h2>Questions people ask first</h2>
          <p className="muted">
            More answers are on the <Link href="/help">help page</Link>.
          </p>
        </div>
        <Questions items={FIRST_QUESTIONS} />
      </section>

      <section className="section split">
        <div>
          <h2>Part of Elixpo</h2>
          <p className="muted">The other apps from the same team. Chat is built in the open, like the rest.</p>
          <a className="btn" href={REPO_URL}>
            See the code
          </a>
        </div>
        <ul className="app-list">
          {ELIXPO_APPS.slice(0, 5).map((app) => (
            <li key={app.label}>
              <a href={app.href}>
                <strong>{app.label}</strong>
                <span>{app.text}</span>
                <ArrowRight size={16} />
              </a>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
