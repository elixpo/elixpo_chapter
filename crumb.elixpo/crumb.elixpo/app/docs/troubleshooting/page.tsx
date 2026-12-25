import Link from 'next/link'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Troubleshooting', description: 'Fixes for common Crumb problems: command not found, Pollinations not connected, sandbox blocks, keyring errors, Shift+Enter and display issues.', path: '/docs/troubleshooting', keywords: ['error', 'doctor', 'not connected', 'keyring', 'command not found'] })

export default function TroubleshootingPage() {
  return <article>
    <p className="docs-eyebrow">Reference</p>
    <h1>Troubleshooting</h1>
    <p className="docs-lede">Start with <code>/doctor</code> inside Crumb. It checks the agent setup, the model providers and the token optimizers, and says what is wrong. The most common problems are below.</p>

    <h2 id="not-found">&ldquo;crumb: command not found&rdquo;</h2>
    <p>The install folder isn&apos;t on your <code>PATH</code> yet. Open a new terminal, or add the folder yourself:</p>
    <Code title="bash or zsh">{'export PATH="$HOME/.local/bin:$PATH"'}</Code>
    <p>On Windows the installer updates your user <code>PATH</code>; open a new PowerShell window.</p>

    <h2 id="pollinations">&ldquo;Pollinations is not connected&rdquo;</h2>
    <p><code>crumb auth login</code> worked, but your account has no Pollinations connection yet. Open <Link href="/connect">Connect</Link>, connect Pollinations, then run <code>/auth login</code> again.</p>

    <h2 id="sandbox">&ldquo;agent commands run in a sandbox…&rdquo;</h2>
    <p>On Linux the agent tried to write outside your project. That&apos;s the <Link href="/docs/sandbox">sandbox</Link> doing its job. If the write is really wanted, the agent can ask to run that one command outside the sandbox, and you approve it.</p>

    <h2 id="keyring">Sign-in can&apos;t save its token (Linux)</h2>
    <p>Crumb stores the terminal token in your system keychain through the Secret Service. Minimal desktops and servers may have none. Install one, for example:</p>
    <Code>{'sudo apt install gnome-keyring'}</Code>
    <p>For a single process, such as a CI job, set <code>POLLINATIONS_API_KEY</code> in the environment instead.</p>

    <h2 id="shift-enter">Shift+Enter sends the request instead of a new line</h2>
    <p>Some terminals, including VS Code&apos;s, send Shift+Enter as a plain Enter. Run <code>/terminal-setup</code> once in VS Code, or use <kbd>Ctrl</kbd> + <kbd>J</kbd> or <kbd>Alt</kbd> + <kbd>Enter</kbd>.</p>

    <h2 id="display">The screen looks wrong or cut off</h2>
    <ul>
      <li>Resize or maximize the window before starting Crumb.</li>
      <li>Run inline instead of full screen: <code>CRUMB_INLINE=1 crumb</code>.</li>
      <li>Plain output with no colours or effects: <code>CRUMB_PLAIN=1 crumb</code>.</li>
      <li>Using a screen reader: <code>CRUMB_SCREEN_READER=1 crumb</code>.</li>
    </ul>

    <h2 id="limits">The agent stopped part way</h2>
    <p>Long requests stop at a limit (60 steps, 120 tool calls or 15 minutes by default). The agent summarizes what it finished and the next step; ask it to continue, or raise the limit in <Link href="/docs/configuration#limits">configuration</Link>.</p>

    <h2 id="notifications">No notification when a task finishes</h2>
    <p>Notifications only fire for tasks that take 10 seconds or more, and only when your terminal supports them. On Linux desktops, Crumb also uses <code>notify-send</code>. Turn them off with <code>CRUMB_NOTIFICATIONS=off</code>.</p>

    <Callout type="tip" title="Still stuck?">Run <code>/doctor</code>, copy its output and <a href="https://github.com/elixpo/crumb.elixpo/issues/new?template=bug.yml" target="_blank" rel="noreferrer">open an issue</a>. Leave out any keys or tokens.</Callout>
  </article>
}
