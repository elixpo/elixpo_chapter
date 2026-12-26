import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Hooks', description: 'Run your own commands around tool calls, turn ends, compaction, notifications and helper agents, and check edits automatically.', path: '/docs/hooks', keywords: ['hooks', 'pre_tool', 'post_tool', 'on_stop', 'pre_compact', 'notification', 'sub_agent_stop', 'post edit check'] })

export default function HooksPage() {
  return <article>
    <p className="docs-eyebrow">Extending Crumb</p>
    <h1>Hooks</h1>
    <p className="docs-lede">Hooks run your own commands at fixed moments: before the agent uses a tool, after it, when a turn ends, before the conversation is compacted, when Crumb raises a notification, and when a helper agent finishes. They can block or annotate, but they can never approve anything.</p>
    <div className="page-intro"><p>A hook is a house rule written as a small script, such as &ldquo;never touch the production config&rdquo; or &ldquo;run the formatter after every edit&rdquo;.</p></div>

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
    ],
    "pre_compact": [
      { "command": "./scripts/save-notes.sh" }
    ],
    "notification": [
      { "command": "./scripts/push-to-phone.sh", "timeout_secs": 10 }
    ],
    "sub_agent_stop": [
      { "command": "./scripts/log-helper.sh" }
    ]
  }
}`}</Code>
    <OptionTable head={['Event', 'Runs', 'Exit status 2 means']} rows={[
      [<code key="1">pre_tool</code>, 'Before a matching tool call.', 'Block the call. Your stderr is shown to the agent.'],
      [<code key="2">post_tool</code>, 'After a matching tool call.', 'Add a note to the result. Your stderr is the note.'],
      [<code key="3">on_stop</code>, 'When a turn ends.', 'Nothing extra.'],
      [<code key="4">pre_compact</code>, <>Before <code>/compact</code> or automatic compaction.</>, <>Cancel a manual <code>/compact</code>. Your stderr is shown to you. Automatic compaction is never blocked.</>],
      [<code key="5">notification</code>, 'When Crumb raises a desktop notification: a long task finished or stopped, or an approval is waiting.', 'Nothing extra. The hook runs in the background and never holds up the turn.'],
      [<code key="6">sub_agent_stop</code>, <>When a <code>spawn_agents</code> helper finishes.</>, 'Nothing extra.'],
    ]} />
    <p><code>tools</code> only applies to <code>pre_tool</code> and <code>post_tool</code>; leave it empty, or use <code>&quot;*&quot;</code>, to match every tool. Commands run in the project folder through <code>sh -c</code> (<code>cmd /C</code> on Windows).</p>

    <h2 id="input">What a hook receives</h2>
    <p>JSON on standard input, and two environment variables:</p>
    <Code title="stdin">{'{ "event": "pre_tool", "tool": "write_file", "arguments": { … }, "workspace": "/path/to/project" }'}</Code>
    <OptionTable rows={[
      [<code key="1">CRUMB_HOOK_EVENT</code>, <>The event name, such as <code>pre_tool</code> or <code>pre_compact</code>.</>],
      [<code key="2">CRUMB_WORKSPACE</code>, 'The project folder.'],
    ]} />
    <p>Each event adds its own fields. None of them carries secrets or the conversation&rsquo;s text.</p>
    <OptionTable head={['Event', 'Fields']} rows={[
      [<code key="1">pre_tool</code>, <><code>tool</code>, <code>arguments</code></>],
      [<code key="2">post_tool</code>, <><code>tool</code>, <code>arguments</code></>],
      [<code key="3">on_stop</code>, <><code>status</code></>],
      [<code key="4">pre_compact</code>, <><code>trigger</code> (<code>manual</code> or <code>auto</code>), <code>focus</code> (the text after <code>/compact</code>, or null), <code>session_id</code>, <code>turns</code>, <code>context_tokens</code></>],
      [<code key="5">notification</code>, <><code>kind</code> (<code>turn_finished</code>, <code>turn_stopped</code> or <code>approval_required</code>), <code>title</code>, <code>body</code></>],
      [<code key="6">sub_agent_stop</code>, <><code>name</code>, <code>role</code> (the custom agent type, or null), <code>status</code> (<code>done</code>, <code>failed</code> or <code>cancelled</code>), <code>write</code>, <code>tokens</code>, <code>duration_ms</code></>],
    ]} />
    <Code title="pre_compact">{'{ "event": "pre_compact", "trigger": "manual", "focus": "the parser work", "session_id": "…", "turns": 7, "context_tokens": 91000, "workspace": "/path/to/project" }'}</Code>
    <Code title="notification">{'{ "event": "notification", "kind": "approval_required", "title": "Crumb", "body": "Crumb needs your approval", "workspace": "/path/to/project" }'}</Code>
    <Code title="sub_agent_stop">{'{ "event": "sub_agent_stop", "name": "Koi", "role": "reviewer", "status": "done", "write": false, "tokens": 4200, "duration_ms": 18250, "workspace": "/path/to/project" }'}</Code>
    <p>Notification hooks run even when the terminal cannot show the notification or <code>CRUMB_NOTIFICATIONS=off</code> silences it, so you can send it somewhere else. Like the notification itself, they only fire for turns that ran longer than about ten seconds.</p>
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
