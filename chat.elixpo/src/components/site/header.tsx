"use client";

import { Menu, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { api } from "@/lib/client";
import { Brand } from "./chrome";

const LINKS = [
  { href: "/studio", label: "Studio" },
  { href: "/models", label: "Models" },
  { href: "/news", label: "News" },
  { href: "/podcast", label: "Podcast" },
  { href: "/pricing", label: "Pricing" },
];

export function SiteHeader() {
  const [open, setOpen] = useState(false);
  const [signedIn, setSignedIn] = useState(false);

  useEffect(() => {
    api<{ user: unknown }>("/api/auth/me")
      .then(({ user }) => setSignedIn(Boolean(user)))
      .catch(() => {});
  }, []);
  useEffect(() => {
    const close = (event: KeyboardEvent) => event.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, []);

  return (
    <header className="site-header">
      <Brand />
      <nav id="site-nav" aria-label="Primary navigation" data-open={open}>
        {LINKS.map(({ href, label }) => (
          <Link key={href} href={href} onClick={() => setOpen(false)}>
            {label}
          </Link>
        ))}
        {!signedIn && (
          <a className="nav-sign-in" href="/api/auth/login?next=/chat/new">
            Sign in
          </a>
        )}
      </nav>
      <div className="site-actions">
        {!signedIn && (
          <a className="btn" href="/api/auth/login?next=/chat/new">
            Sign in
          </a>
        )}
        <Link className="btn btn-dark" href="/chat/new">
          {signedIn ? "Open chat" : "Start free"}
        </Link>
        <button
          type="button"
          className="icon-btn site-menu"
          aria-label={open ? "Close menu" : "Open menu"}
          aria-expanded={open}
          aria-controls="site-nav"
          onClick={() => setOpen(!open)}
        >
          {open ? <X size={20} /> : <Menu size={20} />}
        </button>
      </div>
    </header>
  );
}
