import Link from 'next/link'
import { PlainWords } from '@/app/components/Story'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Sandbox', description: 'On Linux, Crumb runs agent commands in a Landlock sandbox that can only write to your project, temporary folders and toolchain caches.', path: '/docs/sandbox', keywords: ['Landlock', 'sandbox', 'run_shell_outside_sandbox', 'write paths'] })

export default function SandboxPage() {
  return <article>
    <p className="docs-eyebrow">Security</p>
    <h1>Sandbox</h1>
    <p className="docs-lede">On Linux, every command the agent runs is confined by <a href="https://landlock.io" target="_blank" rel="noreferrer">Landlock</a>, a security feature built into the kernel. The command can read your files but can only write inside your project and a few working folders.</p>
    <PlainWords><p>Even if the agent misunderstands a request, the commands it runs can&apos;t change files like <code>~/.ssh</code> or your shell settings. Your own commands are never sandboxed; this applies only to what the agent runs.</p></PlainWords>

    <h2 id="writable">Where agent commands may write</h2>
    <OptionTable head={['Location', 'Why']} rows={[
      ['Your project folder', 'Where the work happens.'],
      [<span key="1">The system temp folder, <code>/tmp</code>, <code>/var/tmp</code></span>, 'Scratch space for builds and tools.'],
      [<code key="2">/dev</code>, 'Devices such as /dev/null.'],
      [<span key="3"><code>~/.cargo</code>, <code>~/.rustup</code>, <code>~/.cache</code>, <code>~/.npm</code>, <code>~/go</code></span>, 'Toolchain caches, when they exist.'],
      [<span key="4"><code>$CARGO_HOME</code>, <code>$RUSTUP_HOME</code>, <code>$GOPATH</code>, <code>$GOCACHE</code>, <code>$XDG_CACHE_HOME</code></span>, 'The same caches, when you have moved them.'],
    ]} />
    <p>Everything else stays readable but can&apos;t be changed.</p>

    <h2 id="blocked">When a command needs to write elsewhere</h2>
    <p>If a command fails because the sandbox blocked a write, the agent can ask to run that one command outside the sandbox with the <code>run_shell_outside_sandbox</code> tool. You must approve every such call; the agent can&apos;t approve it itself, and it isn&apos;t retried silently inside the sandbox.</p>

    <h2 id="when">When the sandbox applies</h2>
    <ul>
      <li>Linux only, on kernels with Landlock (5.13 and later; most current distributions).</li>
      <li>On by default. Off in <code>full-access</code> mode.</li>
      <li>On kernels without Landlock, and on macOS and Windows, agent commands run without it. Approvals still apply.</li>
    </ul>

    <h2 id="disable">Turn it off</h2>
    <Code title=".crumb/agent.json">{'{\n  "permissions": { "sandbox": false }\n}'}</Code>
    <Callout type="warning">With the sandbox off, the only safeguard is your approval mode. Keep <Link href="/docs/permissions">approvals</Link> at <code>sensitive-only</code> or stricter.</Callout>
  </article>
}
