import Image from "next/image";
import Link from "next/link";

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

export function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="footer-brand">
        <Image src="/logo.ico" width={42} height={42} alt="" unoptimized />
        <div>
          <strong>Elixpo Chat</strong>
          <p>Chat, search, media and artifacts in one workspace.</p>
        </div>
      </div>
      <nav aria-label="Footer">
        <Link href="/studio">Studio</Link>
        <Link href="/models">Models</Link>
        <Link href="/pricing">Pricing</Link>
        <Link href="/discover">Weather</Link>
        <Link href="/privacy">Privacy</Link>
        <a href="https://research.elixpo.com">Research</a>
        <a href="https://github.com/elixpo">GitHub</a>
      </nav>
    </footer>
  );
}
