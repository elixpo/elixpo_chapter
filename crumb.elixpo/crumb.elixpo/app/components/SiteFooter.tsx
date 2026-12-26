import Link from 'next/link'
import { LATEST_VERSION } from '@/lib/release'
import { FooterActions } from './FooterActions'

const REPO = 'https://github.com/elixpo/crumb.elixpo'

const COLUMNS = [
  { title: 'Product', links: [
    { href: '/features', label: 'Features' },
    { href: '/skills', label: 'Skills' },
    { href: '/plugins', label: 'Plugins' },
    { href: '/connect', label: 'Connect' },
    { href: `${REPO}/releases`, label: 'Releases', external: true },
  ] },
  { title: 'Docs', links: [
    { href: '/docs/getting-started', label: 'Getting started' },
    { href: '/docs/cli', label: 'Using the terminal' },
    { href: '/docs/authentication', label: 'Sign-in and devices' },
    { href: '/docs/security', label: 'Security model' },
  ] },
  { title: 'Project', links: [
    { href: '/about', label: 'About' },
    { href: '/contribute', label: 'Contribute' },
    { href: REPO, label: 'Source code', external: true },
    { href: `${REPO}/issues`, label: 'Issues', external: true },
    { href: 'https://status.elixpo.com', label: 'Status', external: true },
  ] },
  { title: 'Legal', links: [
    { href: '/privacy', label: 'Privacy' },
    { href: '/terms', label: 'Terms' },
    { href: `${REPO}/blob/main/LICENSE`, label: 'MIT License', external: true },
  ] },
]

export function SiteFooter() {
  return <footer className="site-footer">
    <div className="container footer-inner">
      <div className="footer-brand">
        <Link className="brand" href="/"><img className="brand-logo" src="/icon-192.png" alt="" width="28" height="28" /><span>Crumb</span></Link>
        <p>Your shell, with an agent that asks before it acts. Open source, written in Rust.</p>
        <FooterActions />
      </div>
      {COLUMNS.map(column => <div className="footer-column" key={column.title}>
        <h2>{column.title}</h2>
        <ul>{column.links.map(link => <li key={link.href}>{'external' in link && link.external
          ? <a href={link.href} target="_blank" rel="noreferrer">{link.label}</a>
          : <Link href={link.href}>{link.label}</Link>}</li>)}</ul>
      </div>)}
    </div>
    <div className="container footer-bottom">
      <span>© {new Date().getFullYear()} Elixpo. Crumb is MIT licensed.</span>
      <span>Latest release v{LATEST_VERSION}</span>
    </div>
  </footer>
}
