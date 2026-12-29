import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable } from '../../DocsKit'

export const metadata = pageMetadata({ title: 'Environment variables', description: 'Every CRUMB_* environment variable: display, accessibility, account, crumb exec endpoints, and the variables Crumb sets for hooks.', path: '/docs/reference/environment', keywords: ['CRUMB_INLINE', 'CRUMB_PLAIN', 'CRUMB_SCREEN_READER', 'CRUMB_EXEC_BASE_URL'] })

const OFF = <>Set to <code>0</code>, <code>off</code>, <code>false</code> or <code>no</code> to turn off.</>
const ON = <>Any value except empty, <code>0</code>, <code>false</code> or <code>no</code> turns it on.</>

export default function EnvironmentPage() {
  return <article>
    <p className="docs-eyebrow">Reference</p>
    <h1>Environment variables</h1>
    <p className="docs-lede">Set these in your shell profile, or for a single run, to change how Crumb looks and behaves. Standard variables such as <code>NO_COLOR</code>, <code>VISUAL</code> and <code>EDITOR</code> are respected too.</p>
    <Code title="For one run">{'CRUMB_INLINE=1 crumb'}</Code>

    <h2 id="display">Display</h2>
    <OptionTable head={['Variable', 'Effect', 'Default']} rows={[
      [<code key="1">CRUMB_FULLSCREEN</code>, <>Full-screen view. {OFF}</>, 'On'],
      [<code key="2">CRUMB_INLINE</code>, 'Run inline in your terminal\'s scrollback instead of full screen. Any value, even empty, wins over CRUMB_FULLSCREEN.', 'Unset'],
      [<code key="3">CRUMB_BRANDING</code>, <><code>compact</code> for a one-line banner; <code>off</code>, <code>none</code> or <code>disabled</code> to hide it.</>, 'Full banner'],
      [<code key="4">CRUMB_MOOD</code>, <>Panda in the banner: <code>awake</code> or <code>cool</code>.</>, <><code>cool</code> once an agent is set up</>],
      [<code key="5">CRUMB_NOTIFICATIONS</code>, <>Desktop notification when a long task finishes. {OFF}</>, 'On'],
    ]} />

    <h2 id="accessibility">Accessibility</h2>
    <OptionTable head={['Variable', 'Effect', 'Default']} rows={[
      [<code key="1">CRUMB_SCREEN_READER</code>, <>Plain text, reduced motion, no startup art, always inline. {ON}</>, 'Off'],
      [<code key="2">CRUMB_PLAIN</code>, <>No color and no rich rendering. {ON}</>, 'Off; automatic when not in a terminal'],
      [<code key="3">CRUMB_REDUCED_MOTION</code>, <>Fewer animations. {ON}</>, 'Off'],
      [<code key="4">NO_COLOR</code>, 'Turns color off, as in most terminal programs.', 'Unset'],
    ]} />
    <Callout type="note">These three compare the value exactly as written, so <code>OFF</code> or <code>False</code> counts as on. <code>CRUMB_FULLSCREEN</code> and <code>CRUMB_NOTIFICATIONS</code> ignore case.</Callout>

    <h2 id="account">Account</h2>
    <OptionTable head={['Variable', 'Effect', 'Default']} rows={[
      [<code key="1">CRUMB_ACCOUNT_URL</code>, <>Account site used by <code>crumb auth login</code>, for testing a local copy. Must be <code>https://</code>, or <code>http://</code> on localhost.</>, <code key="d">https://crumb.elixpo.com</code>],
    ]} />

    <h2 id="exec-endpoint">Custom endpoint for crumb exec</h2>
    <p>Run <code>crumb exec</code> against any OpenAI-compatible endpoint. All three work together with <code>--model exec/&lt;model&gt;</code>.</p>
    <OptionTable head={['Variable', 'Effect', 'Default']} rows={[
      [<code key="1">CRUMB_EXEC_BASE_URL</code>, 'Base URL of the endpoint. Required with --model exec/<model>.', 'Unset'],
      [<code key="2">CRUMB_EXEC_API_KEY</code>, 'Key sent to that endpoint. Read when the request is sent; never written to config, sessions or logs.', 'Unset'],
      [<code key="3">CRUMB_EXEC_PROTOCOL</code>, <><code>openai_completions</code> or <code>openai_responses</code>.</>, <code key="d">openai_completions</code>],
    ]} />
    <Code title="Example">{'export CRUMB_EXEC_BASE_URL=http://localhost:8080/v1\ncrumb exec --model exec/my-model "summarize the open TODOs"'}</Code>

    <h2 id="set-by-crumb">Set by Crumb</h2>
    <p>Crumb sets these for the programs it starts. You don&apos;t set them yourself.</p>
    <OptionTable head={['Variable', 'Set for']} rows={[
      [<code key="1">CRUMB_HOOK_EVENT</code>, 'Hook commands: the event that triggered the hook.'],
      [<code key="2">CRUMB_WORKSPACE</code>, 'Hook commands: the project folder.'],
    ]} />
  </article>
}
