"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";

const REPO = "https://github.com/elixpo/me.elixpo";

const MENUS = [
  {
    label: "Contribute",
    items: [
      { href: `${REPO}/blob/main/SETUP.md`, title: "Setup guide", text: "Windows, macOS, Linux or in the browser" },
      { href: `${REPO}/blob/main/CONTRIBUTING.md`, title: "Contributing", text: "How changes are proposed and reviewed" },
      { href: `${REPO}/blob/main/MEMBERS.md`, title: "Everyone listed", text: "Every portfolio, updated on each merge" },
      { href: `${REPO}/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22`, title: "Good first issues", text: "Small tasks to start with" },
      { href: REPO, title: "Repository", text: "elixpo/me.elixpo on GitHub" },
    ],
  },
  {
    label: "About",
    items: [
      { href: "https://elixpo.com", title: "Elixpo", text: "Open-source software, research and services" },
      { href: "https://elixpo.com/people", title: "People", text: "The organization directory" },
      { href: "https://elixpo.com/code-of-conduct", title: "Code of Conduct", text: "Applies to every page and pull request" },
      { href: "https://elixpo.com/privacy", title: "Privacy", text: "How Elixpo handles data" },
      { href: "https://elixpo.com/terms", title: "Terms", text: "Terms of use" },
      { href: "https://discord.gg/j22vEqEy4b", title: "Discord", text: "Ask questions, get your PR reviewed" },
    ],
  },
];

export default function RegistryNav({ ctaHref = "/build", ctaLabel = "Add your portfolio" }) {
  const [open, setOpen] = useState(null); // menu label, "mobile", or null
  const navRef = useRef(null);

  useEffect(() => {
    const onKey = (event) => { if (event.key === "Escape") setOpen(null); };
    const onClick = (event) => { if (navRef.current && !navRef.current.contains(event.target)) setOpen(null); };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onClick);
    return () => { document.removeEventListener("keydown", onKey); document.removeEventListener("mousedown", onClick); };
  }, []);

  const external = (href) => href.startsWith("http");

  return (
    <header className={`registry-nav${open === "mobile" ? " is-open" : ""}`} ref={navRef}>
      <Link className="registry-brand" href="/">
        <img src="/icon.png" alt="" width="34" height="34" />
        <span><strong>Elixpo</strong><small>Portfolios</small></span>
      </Link>

      <nav className="registry-links" aria-label="Main">
        <Link href="/#portfolio-directory">Directory</Link>
        <Link href="/build">Build yours</Link>
        {MENUS.map((menu) => (
          <div className="registry-menu" key={menu.label}>
            <button
              type="button"
              aria-expanded={open === menu.label}
              aria-controls={`menu-${menu.label}`}
              onClick={() => setOpen(open === menu.label ? null : menu.label)}
            >
              {menu.label} <span aria-hidden="true">▾</span>
            </button>
            <ul id={`menu-${menu.label}`} className="registry-dropdown" hidden={open !== menu.label}>
              {menu.items.map((item) => (
                <li key={item.title}>
                  <a href={item.href} {...(external(item.href) ? { target: "_blank", rel: "noreferrer" } : {})} onClick={() => setOpen(null)}>
                    <strong>{item.title}{external(item.href) && <span aria-hidden="true"> ↗</span>}</strong>
                    <small>{item.text}</small>
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>

      <div className="registry-nav-end">
        <Link className="portfolio-button portfolio-button-dark" href={ctaHref}>
          {ctaLabel} <span aria-hidden="true">→</span>
        </Link>
        <button
          type="button"
          className="registry-burger"
          aria-label="Menu"
          aria-expanded={open === "mobile"}
          aria-controls="registry-mobile"
          onClick={() => setOpen(open === "mobile" ? null : "mobile")}
        >
          <i /><i /><i />
        </button>
      </div>

      <div id="registry-mobile" className="registry-mobile" hidden={open !== "mobile"}>
        <Link href="/#portfolio-directory" onClick={() => setOpen(null)}>Directory</Link>
        <Link href="/build" onClick={() => setOpen(null)}>Build yours</Link>
        {MENUS.map((menu) => (
          <div key={menu.label}>
            <p>{menu.label}</p>
            {menu.items.map((item) => (
              <a key={item.title} href={item.href} {...(external(item.href) ? { target: "_blank", rel: "noreferrer" } : {})}>{item.title}</a>
            ))}
          </div>
        ))}
      </div>
    </header>
  );
}
