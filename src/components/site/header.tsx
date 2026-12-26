"use client";

import { ArrowUpRight, ChevronDown, Menu as MenuIcon, Star } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Menu, MenuItem, MenuLabel, MenuLine } from "@/components/ui/menu";
import { api } from "@/lib/client";
import { ELIXPO_APPS, EXPLORE_LINKS, PRODUCT_LINKS, REPO_URL, type SiteLink } from "@/lib/site";
import { Brand } from "./chrome";

const GROUPS: { title: string; links: SiteLink[] }[] = [
  { title: "Product", links: PRODUCT_LINKS },
  { title: "Explore", links: EXPLORE_LINKS },
  {
    title: "Elixpo",
    links: [...ELIXPO_APPS.slice(0, 5), { href: "/apps", label: "All apps", note: "How they work together" }],
  },
];
const PAGES = [
  { href: "/pricing", label: "Pricing" },
  { href: "/help", label: "Help" },
];
const LOGIN = "/api/auth/login?next=/chat/new";

const Items = ({ links }: { links: SiteLink[] }) =>
  links.map(({ href, label, note }) => (
    <MenuItem key={href} href={href} note={note} icon={href.startsWith("http") && <ArrowUpRight size={15} />}>
      {label}
    </MenuItem>
  ));

function GitHubStars() {
  const [stars, setStars] = useState<number | null>(null);
  useEffect(() => {
    api<{ stars: number | null }>("/api/github")
      .then((data) => setStars(data.stars))
      .catch(() => {}); // The link works without a count.
  }, []);
  return (
    <a
      className="btn github-star"
      href={REPO_URL}
      target="_blank"
      rel="noreferrer"
      aria-label={
        stars === null
          ? "Star Elixpo Chat on GitHub"
          : `${stars.toLocaleString("en")} stars. Star Elixpo Chat on GitHub`
      }
    >
      <svg viewBox="0 0 16 16" width="17" height="17" fill="currentColor" aria-hidden="true">
        <path d="M8 0a8 8 0 0 0-2.53 15.59c.4.07.55-.17.55-.38v-1.34c-2.23.48-2.7-1.07-2.7-1.07-.36-.93-.89-1.17-.89-1.17-.73-.5.05-.49.05-.49.8.06 1.23.83 1.23.83.72 1.22 1.88.87 2.34.66.07-.52.28-.87.5-1.07-1.77-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48v2.2c0 .21.15.46.55.38A8 8 0 0 0 8 0Z" />
      </svg>
      <Star size={14} />
      {stars === null ? "Star" : stars.toLocaleString("en")}
    </a>
  );
}

export function SiteHeader() {
  const [signedIn, setSignedIn] = useState(false);
  useEffect(() => {
    api<{ user: unknown }>("/api/auth/me")
      .then(({ user }) => setSignedIn(Boolean(user)))
      .catch(() => {});
  }, []);

  return (
    <header className="site-header">
      <Brand />
      <nav aria-label="Primary navigation">
        {GROUPS.map(({ title, links }) => (
          <Menu
            key={title}
            label={title}
            className="nav-link"
            wide
            trigger={
              <>
                {title} <ChevronDown size={14} />
              </>
            }
          >
            <Items links={links} />
          </Menu>
        ))}
        {PAGES.map(({ href, label }) => (
          <Link className="nav-link" key={href} href={href}>
            {label}
          </Link>
        ))}
      </nav>
      <div className="site-actions">
        <GitHubStars />
        {!signedIn && (
          <a className="btn sign-in" href={LOGIN}>
            Sign in
          </a>
        )}
        <Link className="btn btn-dark" href="/chat/new">
          {signedIn ? "Open chat" : "Start free"}
        </Link>
        <div className="site-menu">
          <Menu label="Menu" className="icon-btn" align="end" trigger={<MenuIcon size={20} />}>
            {!signedIn && <MenuItem href={LOGIN}>Sign in</MenuItem>}
            {PAGES.map(({ href, label }) => (
              <MenuItem key={href} href={href}>
                {label}
              </MenuItem>
            ))}
            {GROUPS.map(({ title, links }) => (
              <div key={title} role="group" aria-label={title}>
                <MenuLine />
                <MenuLabel>{title}</MenuLabel>
                <Items links={links} />
              </div>
            ))}
            <MenuLine />
            <MenuItem href={REPO_URL} icon={<Star size={15} />}>
              Star on GitHub
            </MenuItem>
          </Menu>
        </div>
      </div>
    </header>
  );
}
