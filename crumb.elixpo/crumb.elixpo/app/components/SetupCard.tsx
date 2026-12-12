import Link from 'next/link'
import type { Platform } from '@/lib/platform'
import { LATEST_VERSION } from '@/lib/release'
import { setupStage, type SetupState } from '@/lib/setup-state'
import { ConnectionPair } from './BrandMarks'
import { CommandLine } from './CopyButton'
import { InstallPanel } from './InstallPanel'

function relativeDay(seconds: number) {
  const days = Math.floor((Date.now() / 1000 - seconds) / 86400)
  if (days <= 0) return 'today'
  if (days === 1) return 'yesterday'
  return `${days} days ago`
}

/**
 * The hero's right-hand card, following the visitor's setup: install Crumb,
 * then connect Pollinations, then add skills.
 */
export function SetupCard({ state, platform }: { state: SetupState; platform: Platform }) {
  const stage = setupStage(state)

  if (stage === 'connect') {
    return <div className="setup-card">
      <p className="setup-step"><span className="step-dot done" />Crumb is installed · signed in from your terminal {relativeDay(state.terminalLastSeen ?? 0)}</p>
      <ConnectionPair connected={false} />
      <h2>Connect Pollinations</h2>
      <p>Crumb&apos;s agent uses Pollinations for its models. Approve access once in your browser; your Pollinations key never goes into the terminal.</p>
      <a className="button button-block" href="/api/integrations/pollinations/connect">Connect Pollinations</a>
      <p className="setup-footnote">Then run <code>/auth login</code> in Crumb again. <Link href="/connect">What gets shared →</Link></p>
    </div>
  }

  if (stage === 'ready') {
    return <div className="setup-card">
      <p className="setup-step"><span className="step-dot done" />Installed and connected to Pollinations</p>
      <ConnectionPair connected />
      <h2>Add skills to your terminal</h2>
      <p>Skills teach the agent a way of working, such as a careful code review. Install one in Crumb, then turn it on:</p>
      <CommandLine command="/marketplace install crumb/code-review" prompt="›" />
      <CommandLine command="/skills load code-review" prompt="›" />
      <div className="button-row">
        <Link className="button" href="/skills">Browse skills</Link>
        <Link className="button button-secondary" href="/connect">Connection details</Link>
      </div>
    </div>
  }

  return <div className="setup-card setup-card-install">
    <InstallPanel initialPlatform={platform} version={LATEST_VERSION} />
    {state.user
      ? <p className="setup-footnote">Already installed? Run <code>crumb auth login</code> once and this page moves on to the next step.</p>
      : <p className="setup-footnote">Then run <code>crumb</code>. Normal commands work without an account.</p>}
  </div>
}
