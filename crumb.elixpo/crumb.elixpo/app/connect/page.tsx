import Link from 'next/link'
import { ConnectionPair, PollinationsGlyph, PollinationsLockup } from '@/app/components/BrandMarks'
import { CommandLine } from '@/app/components/CopyButton'
import { SiteFooter } from '@/app/components/SiteFooter'
import { ShaderBackdrop } from '@/app/components/ShaderBackdrop'
import { SiteHeader } from '@/app/components/SiteHeader'
import { ChapterBar, NextChapter } from '@/app/components/Story'
import { MODEL_POLICY } from '@/lib/model-policy'
import { pageMetadata } from '@/lib/seo'
import { setupState } from '@/lib/setup-state'

export const metadata = pageMetadata({
  title: 'Connect',
  description: 'Connect Crumb to Pollinations and sign in from your terminal, without putting a provider key in your shell.',
  path: '/connect',
  noIndex: true,
})

const NOTICES: Record<string, { tone: 'success' | 'error'; text: string }> = {
  connected: { tone: 'success', text: 'Pollinations is connected. Run /auth login in Crumb to start using the agent.' },
  disconnected: { tone: 'success', text: 'Pollinations is disconnected. Terminals that signed in earlier keep their token until it expires; revoke it at Pollinations to stop it everywhere.' },
  denied: { tone: 'error', text: 'The Pollinations request was cancelled, so nothing was connected. You can try again.' },
  failed: { tone: 'error', text: 'Pollinations could not be connected. Please try again in a moment.' },
  invalid_session: { tone: 'error', text: 'Your sign-in changed while connecting. Sign in again and retry.' },
  disconnect_failed: { tone: 'error', text: 'Pollinations could not be disconnected. Refresh the page and try again.' },
}

function date(seconds: number) {
  return new Date(seconds * 1000).toLocaleDateString('en-US', { dateStyle: 'medium' })
}

function since(seconds: number) {
  const days = Math.floor((Date.now() / 1000 - seconds) / 86400)
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`
}

export default async function ConnectPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams
  const state = await setupState()
  const { user, pollinations, terminalLastSeen } = state
  const result = typeof params.pollinations === 'string' ? params.pollinations : ''
  const notice = NOTICES[result]
  const reference = typeof params.error_ref === 'string' ? params.error_ref.replace(/[^a-z0-9-]/gi, '').slice(0, 16) : ''

  return <><SiteHeader /><ChapterBar href="/connect" /><main className="page page-with-shader">
    <div className="page-shader" aria-hidden="true"><ShaderBackdrop /></div>
    <div className="container narrow">
      <header className="page-head page-head-center">
        <ConnectionPair connected={Boolean(pollinations)} size={64} />
        <p className="eyebrow">Connect</p>
        <h1>Connect Crumb to Pollinations</h1>
        <p className="lead">Crumb&apos;s agent uses Pollinations for its models. Connect your Pollinations account here once, then sign in from your terminal. Your Pollinations key never goes into your shell, history or config files.</p>
        <span className={`status-chip ${pollinations ? 'ok' : ''}`}>{pollinations ? `Connected · access until ${date(pollinations.expiresAt)}` : 'Not connected'}</span>
      </header>

      {notice && <div className={`notice notice-${notice.tone}`} role="status">{notice.text}{reference && <> Reference: <code>{reference}</code></>}</div>}

      <ol className="connect-steps">
        <li className={`connect-step ${user ? 'done' : 'current'}`}>
          <span className="connect-step-marker">{user ? '✓' : '1'}</span>
          <div className="connect-step-body">
            <h2>Sign in to Crumb</h2>
            {user
              ? <p>Signed in as <strong>{user.displayName}</strong> ({user.email}) with your Elixpo account.</p>
              : <><p>Use your Elixpo account. This only signs you in to the website; it doesn&apos;t touch your terminal.</p>
                <Link className="button" href="/login?return_to=%2Fconnect">Sign in with Elixpo</Link></>}
          </div>
        </li>

        <li className={`connect-step ${pollinations ? 'done' : user ? 'current' : ''}`}>
          <span className="connect-step-marker">{pollinations ? '✓' : '2'}</span>
          <div className="connect-step-body">
            <h2>Connect Pollinations</h2>
            <div className="provider-row"><PollinationsLockup height={22} /><span className={`status-chip ${pollinations ? 'ok' : ''}`}>{pollinations ? 'Connected' : 'Not connected'}</span></div>
            {pollinations
              ? <>
                <dl className="detail-list">
                  <div><dt>Access until</dt><dd>{date(pollinations.expiresAt)}</dd></div>
                  <div><dt>Permissions</dt><dd><code>{pollinations.scope || 'profile usage'}</code></dd></div>
                </dl>
                <div className="button-row">
                  <a className="button button-secondary" href="/api/integrations/pollinations/connect">Reconnect</a>
                  <form method="post" action="/api/integrations/pollinations/disconnect"><button className="button button-danger" type="submit">Disconnect</button></form>
                </div>
              </>
              : <><p>You&apos;ll go to Pollinations to approve access, then come back here. Crumb asks only to read your profile and usage, and to use the models listed below.</p>
                {user
                  ? <a className="button button-pollinations" href="/api/integrations/pollinations/connect"><PollinationsGlyph size={18} inverse />Continue to pollinations.ai</a>
                  : <span className="button button-disabled" aria-disabled="true">Sign in first</span>}</>}
          </div>
        </li>

        <li className={`connect-step ${terminalLastSeen && pollinations ? 'done' : pollinations ? 'current' : ''}`}>
          <span className="connect-step-marker">{terminalLastSeen && pollinations ? '✓' : '3'}</span>
          <div className="connect-step-body">
            <h2>Sign in from your terminal</h2>
            <p>In Crumb, run the command below. It opens your browser to approve this device, then hands your terminal a token for Pollinations.</p>
            <CommandLine command="/auth login" prompt="›" />
            <p className="muted">Outside Crumb, use <code>crumb auth login</code>. {terminalLastSeen
              ? <>Your terminal last signed in {since(terminalLastSeen)}.</>
              : <>No terminal has signed in to this account yet.</>} Don&apos;t have Crumb yet? <Link href="/">Install it</Link>.</p>
          </div>
        </li>
      </ol>

      <section className="info-grid" aria-label="What is shared">
        <article className="card">
          <h3>What Crumb can access</h3>
          <ul className="check-list">
            <li>Your Pollinations profile and usage (<code>profile usage</code>).</li>
            <li>The models listed here, nothing else on your account.</li>
            <li>For 30 days; reconnect to renew.</li>
          </ul>
        </article>
        <article className="card">
          <h3>Where the token lives</h3>
          <ul className="check-list">
            <li>On the website: encrypted at rest, tied to your account.</li>
            <li>In your terminal: your operating system&apos;s keychain, never your shell history.</li>
            <li>Never in prompts, logs or project files.</li>
          </ul>
        </article>
        <article className="card">
          <h3>Models the agent can use</h3>
          <p className="powered-by">Served by <PollinationsLockup height={14} /></p>
          <dl className="model-list">
            <div><dt>Text</dt><dd>{MODEL_POLICY.text.join(', ')}</dd></div>
            <div><dt>Web search</dt><dd>{MODEL_POLICY.webSearch.join(', ')}</dd></div>
            <div><dt>Images</dt><dd>{MODEL_POLICY.image.join(', ')}</dd></div>
            <div><dt>Speech and audio</dt><dd>{[...MODEL_POLICY.transcription, ...MODEL_POLICY.audio].join(', ')}</dd></div>
          </dl>
        </article>
      </section>

      <p className="page-foot">To cut off access everywhere, disconnect here and revoke Crumb in your <a href="https://enter.pollinations.ai" target="_blank" rel="noreferrer">Pollinations account ↗</a>. Browser sign-ins are listed under <Link href="/profile/sessions">website sessions</Link>. Details in the <Link href="/docs/pollinations">Pollinations guide</Link>.</p>
      <NextChapter href="/connect" />
    </div>
  </main><SiteFooter /></>
}
