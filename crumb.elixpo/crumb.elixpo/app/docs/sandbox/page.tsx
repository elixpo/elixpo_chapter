import Link from 'next/link'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Sandbox', description: 'On Linux, Crumb runs agent commands in a Landlock sandbox that can only write to your project, temporary folders and toolchain caches, and cannot read your credentials.', path: '/docs/sandbox', keywords: ['Landlock', 'sandbox', 'run_shell_outside_sandbox', 'write paths', 'credentials'] })

export default function SandboxPage() {
  return <article>
    <p className="docs-eyebrow">Security</p>
    <h1>Sandbox</h1>
    <p className="docs-lede">On Linux, every command the agent runs is confined by <a href="https://landlock.io" target="_blank" rel="noreferrer">Landlock</a>, a security feature built into the kernel. The command can read most of your files, can&apos;t read your credentials, and can only write inside your project and a few working folders.</p>
    <div className="page-intro"><p>Even if the agent misunderstands a request, the commands it runs can&apos;t change files like <code>~/.ssh</code> or your shell settings. Your own commands are never sandboxed; this applies only to what the agent runs.</p></div>

    <h2 id="writable">Where agent commands may write</h2>
    <OptionTable head={['Location', 'Why']} rows={[
      ['Your project folder', 'Where the work happens.'],
      [<span key="0">Folders you added with <code>/add-dir</code></span>, <>The same rights as the project. See <Link key="l" href="/docs/permissions#add-dir">Extra directories</Link>.</>],
      [<span key="1">The system temp folder, <code>/tmp</code>, <code>/var/tmp</code></span>, 'Scratch space for builds and tools.'],
      [<code key="2">/dev</code>, 'Devices such as /dev/null.'],
      [<span key="3"><code>~/.cargo</code>, <code>~/.rustup</code>, <code>~/.cache</code>, <code>~/.npm</code>, <code>~/go</code></span>, 'Toolchain caches, when they exist.'],
      [<span key="4"><code>$CARGO_HOME</code>, <code>$RUSTUP_HOME</code>, <code>$GOPATH</code>, <code>$GOCACHE</code>, <code>$XDG_CACHE_HOME</code></span>, 'The same caches, when you have moved them.'],
    ]} />
    <p>Everything else stays readable but can&apos;t be changed, except the credential stores below.</p>

    <h2 id="hidden">What agent commands can&apos;t read</h2>
    <OptionTable head={['Location', 'What it holds']} rows={[
      [<span key="1"><code>~/.ssh</code>, <code>~/.gnupg</code> (or <code>$GNUPGHOME</code>)</span>, 'SSH and GPG keys.'],
      [<span key="2"><code>~/.aws</code>, <code>~/.azure</code>, <code>~/.config/gcloud</code>, <code>~/.kube</code>, <code>~/.docker/config.json</code></span>, 'Cloud and cluster sign-ins.'],
      [<span key="3"><code>~/.config/gh</code>, <code>~/.config/glab-cli</code>, <code>~/.config/hub</code>, <code>~/.git-credentials</code>, <code>~/.netrc</code></span>, 'GitHub and GitLab tokens and saved passwords.'],
      [<span key="4"><code>~/.local/share/keyrings</code>, <code>~/.password-store</code>, <code>~/.pgpass</code>, <code>~/.pypirc</code></span>, 'Keyrings and other saved secrets.'],
      [<span key="5"><code>~/.crumb/mcp-oauth</code>, <code>~/.crumb/pollinations.key</code></span>, 'Crumb\'s own sign-ins.'],
    ]} />
    <p>Their names can still be listed, but not opened, and links to them are blocked too. Because of this, <code>git push</code> over SSH and the <code>gh</code> CLI fail inside the sandbox; the agent&apos;s built-in GitHub tools still work, and the agent can ask you to approve one command outside the sandbox. Credentials kept inside a writable cache, such as <code>~/.cargo/credentials.toml</code>, stay readable, and Crumb asks before any command that names a credential file.</p>
    <p>In every mode, including full access, agent commands never get token variables such as <code>GH_TOKEN</code>, <code>GITLAB_TOKEN</code>, or any <code>*_TOKEN</code>, <code>*_API_KEY</code>, <code>*_SECRET</code> or <code>*PASSWORD</code> variable. <code>/permissions</code> shows whether the sandbox is enforced on this machine.</p>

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
