import { PlainWords } from '@/app/components/Story'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Hooks', description: 'Run your own commands before and after the agent uses a tool, when a turn ends, and check edits automatically.', path: '/docs/hooks', keywords: ['hooks', 'pre_tool', 'post_tool', 'on_stop', 'post edit check'] })

export default function HooksPage() {
  return <article>
    <p className="docs-eyebrow">Extending Crumb</p>
    <h1>Hooks</h1>
    <p className="docs-lede">Hooks run your own commands at fixed moments: before the agent uses a tool, after it, and when a turn ends. They can block or annotate a tool call, but they can never approve one.</p>
    <PlainWords><p>A hook is a house rule written as a small script, such as &ldquo;never touch the production config&rdquo; or &ldquo;run the formatter after every edit&rdquo;.</p></PlainWords>

    <h2 id="configure">Configure hooks</h2>
    <Code title=".crumb/agent.json">{`{
  "hooks": {
    "pre_tool": [
      { "command": "./scripts/guard.sh", "tools": ["write_file"], "timeout_secs": 30 }
    ],
    "post_tool": [
      { "command": "cargo fmt --all", "tools": ["write_file"] }
    ],
    "on_stop": [
      { "command": "notify-send 'Crumb is done'" }
    ]
  }
}`}</Code>
    <OptionTable head={['Event', 'Runs', 'Exit status 2 means']} rows={[
      [<code key="1">pre_tool</code>, 'Before a matching tool call.', 'Block the call. Your stderr is shown to the agent.'],
      [<code key="2">post_tool</code>, 'After a matching tool call.', 'Add a note to the result. Your stderr is the note.'],
      [<code key="3">on_stop</code>, 'When a turn ends.', 'Nothing extra.'],
    ]} />
    <p>Leave <code>tools</code> empty, or use <code>&quot;*&quot;</code>, to match every tool. Commands run in the project folder through <code>sh -c</code> (<code>cmd /C</code> on Windows).</p>

    <h2 id="input">What a hook receives</h2>
    <p>JSON on standard input, and two environment variables:</p>
    <Code title="stdin">{'{ "event": "pre_tool", "tool": "write_file", "arguments": { … }, "workspace": "/path/to/project" }'}</Code>
    <OptionTable rows={[
      [<code key="1">CRUMB_HOOK_EVENT</code>, <><code>pre_tool</code>, <code>post_tool</code> or <code>on_stop</code>.</>],
      [<code key="2">CRUMB_WORKSPACE</code>, 'The project folder.'],
    ]} />
    <Callout type="important">Any exit status other than 2, a timeout, or a hook that fails to start lets the call go ahead. Hooks restrict or annotate; they cannot grant anything.</Callout>

    <h2 id="checks">Automatic checks after edits</h2>
    <p>When a turn that edited files is about to finish, Crumb runs a quick check and sends any errors back to the agent to fix. With no <code>checks.command</code> set, it picks one from your project:</p>
    <OptionTable head={['Project has', 'Check']} rows={[
      [<code key="1">Cargo.toml</code>, <code key="c">cargo check --quiet --message-format short</code>],
      [<code key="2">tsconfig.json</code>, <code key="c">node_modules/.bin/tsc --noEmit</code>],
      [<code key="3">go.mod</code>, <code key="c">go vet ./...</code>],
      [<span key="4"><code>ruff.toml</code> or <code>pyproject.toml</code></span>, <code key="c">ruff check</code>],
    ]} />
    <Code title=".crumb/agent.json">{'{\n  "checks": { "after_edit": true, "command": "npm test", "timeout_secs": 120 }\n}'}</Code>
    <p>A missing tool, a timeout or cancellation is ignored, so a check never blocks you.</p>
  </article>
}
