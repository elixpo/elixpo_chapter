import Link from 'next/link'
import { ChapterHero } from '@/app/components/ChapterHero'
import { SiteFooter } from '@/app/components/SiteFooter'
import { SiteHeader } from '@/app/components/SiteHeader'
import { currentUser } from '@/lib/auth'
import { discordLink } from '@/lib/discord'
import { pageMetadata } from '@/lib/seo'

export const metadata = pageMetadata({
  title: 'Discord',
  description: 'Link your Discord account to use any Crumb bot with your own Crumb.',
  path: '/connect/discord',
  noIndex: true,
})

/** Results the Discord link, callback and unlink routes send back here. */
const NOTICES: Record<string, { tone: 'success' | 'error'; text: string }> = {
  linked: { tone: 'success', text: 'Your Discord account is linked.' },
  unlinked: { tone: 'success', text: 'Your Discord account is unlinked.' },
  taken: { tone: 'error', text: 'That Discord account is already linked to a different Crumb account. Unlink it there first, then try again.' },
  denied: { tone: 'error', text: 'The Discord request was cancelled, so nothing was linked. You can try again.' },
  invalid_state: { tone: 'error', text: 'That Discord sign-in link expired or was already used. Start again.' },
  invalid_session: { tone: 'error', text: 'Your sign-in changed while linking. Sign in again and retry.' },
  unavailable: { tone: 'error', text: 'Discord linking is not available yet. Please try again later.' },
  failed: { tone: 'error', text: 'Discord could not be linked. Please try again in a moment.' },
  unlink_failed: { tone: 'error', text: 'Discord could not be unlinked. Refresh the page and try again.' },
}

function date(seconds: number) {
  return new Date(seconds * 1000).toLocaleDateString('en-US', { dateStyle: 'medium' })
}

export default async function DiscordPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams
  const user = await currentUser()
  const link = user ? await discordLink(user.id) : null
  const notice = NOTICES[typeof params.discord === 'string' ? params.discord : '']
  const reference = typeof params.error_ref === 'string' ? params.error_ref.replace(/[^a-z0-9-]/gi, '').slice(0, 16) : ''

  return <><SiteHeader /><main className="story-page">
    <ChapterHero href="/connect/discord" eyebrow="Account" title="Discord" art="people" lead="Link your Discord account to use Crumb through any server's Crumb bot. Your mentions run on your own Crumb, with your own connectors and Pollinations balance, and you approve every reply before it is posted." />
    <div className="container narrow story-body">
      {notice && <div className={`notice notice-${notice.tone}`} role="status">{notice.text}{reference && <> Reference: <code>{reference}</code></>}</div>}
      <section className="panel" id="discord">
        <div className="panel-head"><h2>Discord account</h2><Link href="/docs/discord">Docs →</Link></div>
        <ul className="session-list">
          <li className="session-row">
            {link
              ? <div>
                <strong>{link.discordUsername}<span className="status-chip ok">Linked</span></strong>
                <span>Linked {date(link.linkedAt)}</span>
              </div>
              : <div>
                <strong>Not linked</strong>
                <span>{user ? 'Linking only asks Discord who you are. Crumb keeps no Discord token.' : 'Sign in to Crumb first, then link Discord.'}</span>
              </div>}
            {link
              ? <form method="post" action="/api/integrations/discord/unlink"><button className="button button-danger button-small" type="submit">Unlink</button></form>
              : <a className="button button-small" href={user ? '/api/integrations/discord/connect' : '/login?return_to=%2Fconnect%2Fdiscord'}>{user ? 'Link Discord' : 'Sign in to link'}</a>}
          </li>
        </ul>
      </section>
      <section className="panel" id="how">
        <div className="panel-head"><h2>How it works</h2></div>
        <ul className="session-list">
          <li className="session-row"><div>
            <strong>Runs on your own Crumb</strong>
            <span>When you mention a Crumb bot in any server, the Crumb relay sends the message to your own Crumb. It runs there with your connectors and your Pollinations balance, and you approve the reply before the bot posts it.</span>
          </div></li>
          <li className="session-row"><div>
            <strong>Keep Crumb running</strong>
            <span>Your Crumb must be running (in the terminal, in VS Code, or as the background job) for your mentions to be answered. Otherwise the bot tells you your Crumb is offline.</span>
          </div></li>
          <li className="session-row"><div>
            <strong>What is stored</strong>
            <span>Only your Discord user ID and username. No messages and no Discord tokens. The relay passes messages through without storing them.</span>
          </div></li>
          <li className="session-row"><div>
            <strong>A bot in your own server</strong>
            <span>Run <code>crumb discord setup</code>, then <code>crumb discord init</code>, then <code>crumb discord serve</code>. See the <Link href="/docs/discord#own-bot">Discord docs</Link> and the <Link href="/docs/reference/cli">CLI reference</Link>.</span>
          </div></li>
        </ul>
      </section>
    </div>
  </main><SiteFooter /></>
}
