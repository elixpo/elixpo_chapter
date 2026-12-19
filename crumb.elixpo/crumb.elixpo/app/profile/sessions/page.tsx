import { cookies } from 'next/headers'
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { ChapterHero } from '@/app/components/ChapterHero'
import { SiteFooter } from '@/app/components/SiteFooter'
import { SiteHeader } from '@/app/components/SiteHeader'
import { currentUser } from '@/lib/auth'
import { bindings } from '@/lib/cloudflare'
import { pageMetadata } from '@/lib/seo'

export const metadata = pageMetadata({
  title: 'Website Sessions',
  description: 'Review and revoke browsers signed in to the Crumb website.',
  path: '/profile/sessions',
  noIndex: true,
})

interface SessionRow {
  public_id: string
  created_at: number
  expires_at: number
  user_agent: string | null
  current: number
}

function deviceLabel(userAgent: string | null) {
  if (!userAgent) return 'Unknown browser'
  const os = /Windows/i.test(userAgent) ? 'Windows' : /Macintosh|Mac OS/i.test(userAgent) ? 'macOS' : /Android/i.test(userAgent) ? 'Android' : /iPhone|iPad/i.test(userAgent) ? 'iOS' : /Linux/i.test(userAgent) ? 'Linux' : 'Unknown OS'
  const browser = /Edg\//i.test(userAgent) ? 'Edge' : /Firefox\//i.test(userAgent) ? 'Firefox' : /Chrome\//i.test(userAgent) ? 'Chrome' : /Safari\//i.test(userAgent) ? 'Safari' : 'Browser'
  return `${browser} on ${os}`
}

const RESULTS: Record<string, { tone: 'success' | 'error'; text: string }> = {
  revoked: { tone: 'success', text: 'That session was signed out.' },
  missing: { tone: 'error', text: 'That session had already ended.' },
  invalid: { tone: 'error', text: 'The request was invalid. Refresh the page and try again.' },
}

export default async function SessionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await currentUser()
  if (!user) redirect('/login?return_to=%2Fprofile%2Fsessions')
  const currentToken = (await cookies()).get('crumb_session')?.value || ''
  const sessions = await (await bindings()).DB.prepare(`
    SELECT public_id, created_at, expires_at, user_agent,
      CASE WHEN id = ? THEN 1 ELSE 0 END AS current
    FROM sessions
    WHERE user_id = ? AND expires_at > unixepoch() AND public_id IS NOT NULL
    ORDER BY current DESC, created_at DESC
  `).bind(currentToken, user.id).all<SessionRow>()
  const activeSessions = sessions.results as SessionRow[]
  const result = (await searchParams).result
  const notice = typeof result === 'string' ? RESULTS[result] : undefined

  return <><SiteHeader /><main className="story-page">
    <ChapterHero href="/profile/sessions" eyebrow="Account" title="Website sessions" art="key" lead="Browsers signed in to crumb.elixpo.com. Signing one out here doesn't affect your terminal or your Pollinations connection." />
    <div className="container narrow story-body">
      {notice && <div className={`notice notice-${notice.tone}`} role="status">{notice.text}</div>}
      <section className="panel">
        <div className="panel-head"><h2>{activeSessions.length} active {activeSessions.length === 1 ? 'session' : 'sessions'}</h2><Link href="/connect">Connection settings →</Link></div>
        {activeSessions.length
          ? <ul className="session-list">{activeSessions.map(session => <li className="session-row" key={session.public_id}>
            <div>
              <strong>{deviceLabel(session.user_agent)}{session.current ? <span className="status-chip ok">This browser</span> : null}</strong>
              <span>Signed in {new Date(session.created_at * 1000).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })} · expires {new Date(session.expires_at * 1000).toLocaleDateString('en-US', { dateStyle: 'medium' })}</span>
            </div>
            <form method="post" action="/api/profile/sessions/revoke"><input type="hidden" name="session" value={session.public_id} /><button className="button button-secondary button-small" type="submit">{session.current ? 'Sign out' : 'Revoke'}</button></form>
          </li>)}</ul>
          : <p className="empty-state">No active website sessions.</p>}
      </section>
      <p className="page-foot">Passkeys, MFA and terminal device approvals are managed in <a href="https://accounts.elixpo.com/dashboard/security" target="_blank" rel="noreferrer">Elixpo Accounts ↗</a>.</p>
    </div>
  </main><SiteFooter /></>
}
