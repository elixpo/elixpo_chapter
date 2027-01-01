import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Sessions', description: 'Crumb saves each conversation so you can resume it later from the terminal, the session picker or crumb exec.', path: '/docs/sessions', keywords: ['resume', 'session', 'crumb --resume', '/sessions'] })

export default function SessionsPage() {
  return <article>
    <p className="docs-eyebrow">Using Crumb</p>
    <h1>Sessions</h1>
    <p className="docs-lede">Each conversation with the agent is saved as a session in the project folder, so you can close Crumb and carry on later where you left off.</p>
    <div className="page-intro"><p>A session is the agent&apos;s memory of one conversation. Resume it and the agent remembers what you were working on together.</p></div>

    <h2 id="resume">Resume a session</h2>
    <OptionTable head={['Where', 'How']} rows={[
      ['Inside Crumb', <><code key="1">/sessions</code> opens a picker for this folder. Press <kbd>Enter</kbd> to resume, <kbd>r</kbd> to rename, <kbd>a</kbd> to archive.</>],
      ['From your shell', <code key="2">crumb --resume &lt;session-id&gt;</code>],
      ['In a script', <code key="3">crumb exec --resume &lt;session-id&gt; &quot;…&quot;</code>],
    ]} />
    <Callout type="note"><code>/resume</code> is different: it continues a turn you paused with <code>/pause</code>, not a saved session.</Callout>

    <h2 id="manage">Manage sessions</h2>
    <Code>{'/session list\n/session search <text>\n/session rename <id> <label>\n/session export <id>\n/session archive <id>\n/session delete <id>\n/sessions all            # sessions from every folder'}</Code>

    <h2 id="storage">Where sessions are stored</h2>
    <p>Sessions live in <code>.crumb/sessions/crumb</code> inside the project, in files only your user can read. Secrets are redacted before anything is saved. An index in <code>~/.crumb/sessions/workspaces.json</code> lets <code>/sessions all</code> find sessions in other folders.</p>
    <p>To stop saving conversations for a project, set this in <code>.crumb/agent.json</code>:</p>
    <Code title=".crumb/agent.json">{'{\n  "sessions": { "save_conversation": false }\n}'}</Code>
    <p>Each saved turn also keeps its steps (tool, command or file, outcome, changed lines and a short redacted output preview) in <code>steps.jsonl</code>, so a resumed session shows them again in the terminal and in VS Code. They are never sent to the model. Set <code>"save_steps": false</code> to keep none, or <code>"save_step_output": false</code> to keep steps without their output.</p>
  </article>
}
