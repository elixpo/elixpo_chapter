import Link from 'next/link'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Approvals and permissions', description: 'Choose what Crumb\'s agent may do without asking: always-ask, sensitive-only or full-access, plus per-tool grants and agent modes.', path: '/docs/permissions', keywords: ['always-ask', 'sensitive-only', 'full-access', 'permissions', 'approval mode'] })

export default function PermissionsPage() {
  return <article>
    <p className="docs-eyebrow">Using Crumb</p>
    <h1>Approvals and permissions</h1>
    <p className="docs-lede">The agent can ask to do something. Only you, or rules you set, can say yes. The approval mode decides which actions need your answer.</p>
    <div className="page-intro"><p>Think of it as how much you trust the assistant right now. Ask about everything, ask only about the risky things, or let it get on with it. The model can never raise its own trust level.</p></div>

    <h2 id="modes">Approval modes</h2>
    <OptionTable head={['Mode', 'What happens', 'Use it when']} rows={[
      [<code key="1">always-ask</code>, 'Asks before every network, write, process, MCP or privileged action.', 'You want to see every step.'],
      [<code key="2">sensitive-only</code>, 'Ordinary actions run on their own; sensitive ones still ask.', 'Everyday work. This is the default.'],
      [<code key="3">full-access</code>, 'Runs every registered tool without asking, and turns off the Linux sandbox.', 'A disposable environment, such as a CI container.'],
    ]} />
    <Callout type="important">The model cannot choose <code>full-access</code>, and it cannot add or widen grants. Only you can, through the commands and settings below.</Callout>

    <h2 id="change">Change the mode</h2>
    <p>Inside Crumb:</p>
    <Code>{'/permissions                 # show the mode and grants\n/permissions always-ask\n/permissions sensitive\n/permissions full-access'}</Code>
    <p>Choosing a mode clears earlier per-tool grants. In an approval prompt you can also press <kbd>s</kbd> for sensitive-only or <kbd>f</kbd> for full access. For one <code>crumb exec</code> or <code>crumb acp</code> run, pass <code>--approvals &lt;mode&gt;</code>.</p>
    <p>To make it the project default, set it in <Link href="/docs/configuration">.crumb/agent.json</Link>:</p>
    <Code title=".crumb/agent.json">{'{\n  "permissions": { "mode": "always-ask" }\n}'}</Code>

    <h2 id="file-edits">File edits</h2>
    <p>When the agent asks to create or edit a file, the approval prompt names the file and shows the change as a diff, worked out by Crumb from the request and the file on disk. Long diffs are cut to half the screen with a count of the rest. Binary, very large and credential files show the path only. After an edit runs, its <code>Edited</code> line in the conversation expands to the diff: click it or press <kbd>Ctrl</kbd>+<kbd>O</kbd>.</p>

    <h2 id="add-dir">Extra directories</h2>
    <p>The agent works inside the folder you started Crumb in. To let it use another folder too, such as a library checked out next to your app, add it:</p>
    <Code>{`/add-dir ../library          # for this session
/add-dir                     # list added folders
/add-dir remove ../library`}</Code>
    <p>An added folder gets the same rights as the project and nothing more: the agent can read, search and edit files there (naming them by full path), and with the <Link href="/docs/sandbox">sandbox</Link> on, its commands can write there. Approval prompts show the full path of a file in an added folder. Edits there are checkpointed in that folder&apos;s own <code>.crumb</code> folder; <code>/review</code> and <code>/rewind</code> cover the project only. <code>/permissions</code> lists the added folders.</p>
    <p>To add folders for every session, list them in <Link href="/docs/configuration">.crumb/agent.json</Link>; relative paths are relative to the folder holding <code>.crumb</code>:</p>
    <Code title=".crumb/agent.json">{`{
  "additional_directories": ["../library"]
}`}</Code>
    <p>Crumb refuses a folder, and says why, when it doesn&apos;t exist, is the filesystem root, is your home folder or lies outside it, sits inside a <code>.git</code>, <code>.crumb</code> or <code>.ssh</code> folder, or is, holds or sits inside a credential store such as <code>~/.ssh</code>, <code>~/.gnupg</code>, <code>~/.aws</code> or <code>~/.config/gh</code>. Folders are checked again before every turn. Only you can add folders; the agent has no tool for it.</p>

    <h2 id="grants">Per-tool grants</h2>
    <p>Allow or deny single tools without changing the mode:</p>
    <OptionTable head={['Command', 'Tools']} rows={[
      [<code key="1">/permissions allow-network &lt;tool&gt;</code>, <><code>web_fetch</code>, <code>web_search</code>, <code>github_issue</code>, <code>github</code>, <code>spawn_agents</code></>],
      [<code key="2">/permissions allow-workspace write_file</code>, 'Editing files in the project.'],
      [<code key="3">/permissions allow-execution &lt;tool&gt;</code>, <><code>run_shell</code>, <code>run_disposable</code></>],
      [<code key="4">/plugins allow &lt;tool&gt;</code>, <>Tools from MCP servers. See <Link key="l" href="/docs/mcp">MCP servers</Link>.</>],
    ]} />
    <p>Each <code>allow-…</code> has a matching <code>deny-…</code>. Grants are stored in <code>permissions</code> as <code>allow_network_tools</code>, <code>allow_workspace_tools</code>, <code>allow_execution_tools</code> and <code>allow_mcp_tools</code>.</p>

    <h2 id="always-ask">Actions that always ask</h2>
    <p>Some actions post as you where other people see them, so no mode or grant can allow them in advance. Crumb asks every time, even in <code>full-access</code>, and the prompt offers only <kbd>y</kbd> once or <kbd>n</kbd> deny.</p>
    <OptionTable head={['Tool', 'What it does']} rows={[
      [<code key="1">github_write</code>, 'Opens a pull request, comments on an issue or pull request, replies to a review comment, or adds labels, using your existing GitHub sign-in (GH_TOKEN, GITHUB_TOKEN or gh auth login). The prompt shows the repository, the target and the exact text to be posted.'],
    ]} />
    <p>Without someone to answer, as in <code>crumb exec</code>, these actions are denied.</p>

    <h2 id="agent-modes">Agent modes</h2>
    <p>Separate from approvals, <code>/mode</code> sets how the agent works:</p>
    <OptionTable head={['Mode', 'Behaviour']} rows={[
      [<code key="1">auto</code>, 'Works on its own within your approvals. The default.'],
      [<code key="2">negotiate</code>, 'Presents tool choices and agrees each action with you.'],
      [<code key="3">plan</code>, 'Plans only: every tool call is refused, so nothing is read or changed.'],
    ]} />

    <h2 id="related">Related</h2>
    <ul>
      <li><Link href="/docs/sandbox">Sandbox</Link>: where agent commands may write on Linux.</li>
      <li><Link href="/docs/hooks">Hooks</Link>: block or annotate tool calls with your own scripts.</li>
    </ul>
  </article>
}
