import Link from "next/link";
import { ArrowRight, ArrowUpRight, BookOpen, Github, GraduationCap, MessageCircle, MessagesSquare, UserRound } from "lucide-react";
import { ELIXPO_LINKS } from "@/lib/elixpo-links";
import { createPageMetadata, serializeJsonLd } from "@/lib/seo";
import { Sparks } from "@/components/Sparks";
import organization from "../../../content/organization.json";

export const metadata = createPageMetadata({
  title: "Connect with the Elixpo community",
  description: "Join the Elixpo Discord, follow GitHub Discussions, find a first issue, and meet the people who build Elixpo's open-source projects in public.",
  path: "/connect",
});

const DISCORD_URL = organization.urls.discord.url;

const channels = [
  ["general", "say hello"],
  ["dev-talk", "every Elixpo project"],
  ["help", "stuck? ask here"],
  ["review-requests", "your PR, ready for review"],
  ["gsoc-2027", "Google Summer of Code"],
] as const;

function DiscordLogo() {
  return <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="currentColor"><path d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z"/></svg>;
}

const routes = [
  {
    icon: MessageCircle,
    label: "Chat",
    title: "Join the Elixpo Discord",
    text: "Ask a quick question, get help with a first pull request, and talk to maintainers and mentors. Crumb, LixBlogs, LixSketch and Falera have their own channels; every other project lives in dev-talk.",
    href: DISCORD_URL,
    action: "Join the Discord",
  },
  {
    icon: MessagesSquare,
    label: "Discuss in public",
    title: "GitHub Discussions",
    text: "Propose ideas, ask organization-wide questions, and record decisions where anyone can find them later.",
    href: ELIXPO_LINKS.discussions,
    action: "Open Discussions",
  },
  {
    icon: Github,
    label: "Contribute",
    title: "Find a first issue",
    text: "Pick an open, unassigned issue in Crumb, LixBlogs, LixSketch or Falera. Post your pull request in Discord's review-requests channel when it is ready.",
    href: ELIXPO_LINKS.github,
    action: "Browse repositories",
  },
  {
    icon: GraduationCap,
    label: "Google Summer of Code",
    title: "GSoC 2027 at Elixpo",
    text: "Elixpo is applying to be a mentoring organisation for Google Summer of Code 2027. If selected, we plan to support two contributors, each with a primary and a backup mentor. Explore the ideas and our mentoring record.",
    href: organization.urls.gsoc.url,
    action: "Explore the programme",
  },
  {
    icon: UserRound,
    label: "Show your work",
    title: "A portfolio on me.elixpo.com",
    text: "Bring your work across projects together on one public portfolio page.",
    href: ELIXPO_LINKS.portfolio,
    action: "Open me.elixpo.com",
  },
  {
    icon: BookOpen,
    label: "Read",
    title: "LixBlogs",
    text: "Release notes, write-ups and stories from the people building Elixpo.",
    href: ELIXPO_LINKS.blog,
    action: "Read the blog",
  },
] as const;

export default function ConnectPage() {
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: "Connect with the Elixpo community",
    url: "https://elixpo.com/connect",
    description: metadata.description,
    about: {
      "@type": "Organization",
      "@id": "https://elixpo.com/#organization",
      name: "Elixpo",
      url: "https://elixpo.com",
      sameAs: [organization.urls.github.url, DISCORD_URL, organization.urls.discussions.url],
    },
    mainEntity: {
      "@type": "ItemList",
      itemListElement: routes.map((route, index) => ({ "@type": "ListItem", position: index + 1, name: route.title, url: route.href })),
    },
  };

  return <main className="contact-page">
    <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }} />
    <header className="contact-hero connect-hero"><Sparks chips={["say hi 👋", "first PR? ↗", "build together"]} />
      <div className="contact-hero-geometry" aria-hidden="true"><span/><span/><span/><span/></div>
      <div><p className="eyebrow">Connect / the Elixpo community</p><h1>Build in public, <em>together.</em></h1><p className="lede">Elixpo is made by people who ship open-source software, research and services in the open. Come and say hello, ask for help with your first pull request, or find people to build with.</p></div>
      <aside className="discord-card" aria-labelledby="discord-card-title">
        <div className="discord-card-top"><span className="discord-card-logo"><DiscordLogo /></span><span>Start here</span></div>
        <h2 id="discord-card-title">Elixpo on Discord</h2>
        <p>Say hello, get help with your first pull request, and talk to the maintainers and mentors.</p>
        <ul>{channels.map(([name, text]) => <li key={name}><b>#{name}</b><span>{text}</span></li>)}</ul>
        <a className="discord-card-join" href={DISCORD_URL} target="_blank" rel="noreferrer">Join the Discord <ArrowUpRight size={16}/></a>
        <small>{DISCORD_URL.replace(/^https?:\/\//, "")}</small>
      </aside>
    </header>

    <section className="contact-channels section-wrap">
      <div className="section-heading split"><Sparks stars={4} /><div><p className="eyebrow">Ways to connect</p><h2>Pick the place that fits.</h2></div><p>Quick questions go to Discord, decisions go to Discussions, and code review happens on GitHub. Private or security matters have their own routes on the <Link className="text-link" href="/contact">contact page</Link>.</p></div>
      <div className="contact-channel-grid">{routes.map((route, index) => { const Icon = route.icon; return <a key={route.title} href={route.href} target="_blank" rel="noreferrer"><span>{String(index + 1).padStart(2,"0")} / {route.label}</span><Icon size={28}/><h3>{route.title}</h3><p>{route.text}</p><b>{route.action} <ArrowUpRight size={14}/></b></a>; })}</div>
    </section>

    <section className="contact-partnership section-wrap"><div><p className="eyebrow">Be kind</p><h2>One code of conduct, everywhere.</h2></div><div><p>The same code of conduct covers Discord, Discussions and every repository. Be patient with people who are new, and give credit for the work.</p><Link className="text-link" href="/code-of-conduct">Read the code of conduct <ArrowRight size={15}/></Link></div></section>
  </main>;
}
