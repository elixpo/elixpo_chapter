import Link from 'next/link'
import { config } from '@/lib/cloudflare'
import { setupState } from '@/lib/setup-state'
import { AccountMenu } from './AccountMenu'
import { PollinationsGlyph } from './BrandMarks'
import { GitHubStarPill } from './GitHubStarPill'
import { MobileNav } from './MobileNav'
import { MoreMenu } from './MoreMenu'

export const NAV_LINKS = [
  { href: '/features', label: 'Features' },
  { href: '/skills', label: 'Skills' },
  { href: '/plugins', label: 'Plugins' },
  { href: '/connect', label: 'Connect' },
  { href: '/docs', label: 'Docs' },
] as const

const REPO = 'https://github.com/elixpo/crumb.elixpo'

export const MORE_LINKS = [
  { href: '/contribute', label: 'Contribute', description: 'Ways to help, with or without code' },
  { href: '/about', label: 'About', description: 'Why Crumb exists and who makes it' },
  { href: `${REPO}/releases`, label: 'Releases', description: 'Downloads and what changed', external: true },
  { href: `${REPO}/blob/main/CHANGELOG.md`, label: 'Changelog', description: 'Every change, release by release', external: true },
  { href: 'https://status.elixpo.com', label: 'Status', description: 'Is the website up?', external: true },
  { href: '/privacy', label: 'Privacy', description: 'What the website stores' },
  { href: '/terms', label: 'Terms', description: 'Using Crumb, in plain terms' },
]

/** The highlighted Connect button: an invitation until Pollinations is connected, then a live status. */
function ConnectButton({ connected }: { connected: boolean }) {
  return connected
    ? <Link className="nav-connect is-connected" href="/connect" aria-label="Pollinations is connected. Manage the connection">
      <span className="live-dot" aria-hidden="true" /><PollinationsGlyph size={16} /><span>Pollinations<span className="nav-connect-state"> · connected</span></span>
    </Link>
    : <Link className="nav-connect" href="/connect" aria-label="Connect Pollinations">
      <span className="nav-connect-mark" aria-hidden="true"><PollinationsGlyph size={13} inverse /></span>
      <span>Connect</span>
      <span className="nav-connect-ping" aria-hidden="true" />
    </Link>
}

export async function SiteHeader() {
  const { user, pollinations } = await setupState()
  const accountsOrigin = (await config()).accountsOrigin
  return <header className="site-header">
    <div className="container header-inner">
      <Link className="brand" href="/" aria-label="Crumb home">
        <img className="brand-logo" src="/icon-192.png" alt="" width="28" height="28" />
        <span>Crumb</span>
      </Link>
      <nav className="primary-nav" aria-label="Main">
        {NAV_LINKS.map(link => <Link key={link.href} href={link.href}>{link.label}</Link>)}
        <MoreMenu links={MORE_LINKS} />
      </nav>
      <div className="header-actions">
        <GitHubStarPill />
        <ConnectButton connected={Boolean(pollinations)} />
        {user
          ? <AccountMenu name={user.displayName} email={user.email} avatarUrl={`${accountsOrigin}/api/avatar/${encodeURIComponent(user.id)}`} accountsOrigin={accountsOrigin} />
          : <Link className="button button-small button-secondary" href="/login">Sign in</Link>}
        <MobileNav links={[...NAV_LINKS.filter(link => link.href !== '/connect'), { href: '/connect', label: pollinations ? 'Connect · Pollinations connected' : 'Connect' }, ...MORE_LINKS.filter(link => !('external' in link))]} signedIn={Boolean(user)} />
      </div>
    </div>
  </header>
}
