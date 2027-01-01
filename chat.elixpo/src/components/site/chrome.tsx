import Image from "next/image";
import Link from "next/link";
import { DISCORD_URL, ELIXPO_APPS, EXPLORE_LINKS, PRODUCT_LINKS, REPO_URL, TERMS_URL } from "@/lib/site";

export function Brand({ href = "/" }: { href?: string }) {
  return (
    <Link className="brand" href={href}>
      <Image src="/logo.ico" width={34} height={34} alt="" unoptimized />
      <span>
        <b>Elixpo</b>
        <small>Chat</small>
      </span>
    </Link>
  );
}

const COLUMNS: { title: string; links: { href: string; label: string }[] }[] = [
  { title: "Product", links: [...PRODUCT_LINKS, { href: "/pricing", label: "Pricing" }] },
  { title: "Explore", links: [...EXPLORE_LINKS, { href: "/help", label: "Help" }] },
  { title: "Elixpo", links: [...ELIXPO_APPS.slice(0, 5), { href: "/apps", label: "All apps" }] },
  {
    title: "Community",
    links: [
      { href: REPO_URL, label: "GitHub" },
      { href: DISCORD_URL, label: "Discord" },
      { href: "https://github.com/orgs/elixpo/discussions", label: "Discussions" },
      { href: `${REPO_URL}/issues/new`, label: "Report a problem" },
      { href: "mailto:hello@elixpo.com", label: "hello@elixpo.com" },
    ],
  },
];

export function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="footer-top">
        <div className="footer-brand">
          <Image src="/logo.ico" width={56} height={56} alt="" unoptimized />
          <p>Ask, search, make and build in one conversation.</p>
          <Link className="btn btn-dark" href="/chat/new">
            Start a chat
          </Link>
        </div>
        {COLUMNS.map(({ title, links }) => (
          <nav key={title} aria-label={title}>
            <h2>{title}</h2>
            {links.map(({ href, label }) => (
              <Link key={label} href={href}>
                {label}
              </Link>
            ))}
          </nav>
        ))}
      </div>
      <div className="footer-end">
        <span>© {new Date().getFullYear()} Elixpo. The code is open source.</span>
        <nav aria-label="Legal">
          <Link href="/privacy">Privacy</Link>
          <a href={TERMS_URL}>Terms</a>
          <a href="https://status.elixpo.com">Status</a>
          <a href={`${REPO_URL}/blob/main/LICENSE`}>Licence</a>
        </nav>
      </div>
    </footer>
  );
}
