import Link from 'next/link'
import { pageMetadata } from '@/lib/seo'
import { Callout, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Slash commands', description: 'Every / command available inside Crumb: shell, agent, context, capabilities, account and system.', path: '/docs/slash-commands', keywords: ['/help', '/mode', '/model', '/style', '/skills', '/marketplace', '/permissions', '/session'] })

export default function SlashCommandsPage() {
  return <article>
    <p className="docs-eyebrow">Using Crumb</p>
    <h1>Slash commands</h1>
    <p className="docs-lede">Lines that start with <code>/</code> are Crumb&apos;s own commands. They never go to your shell, and only <code>/init</code> and <code>/pr-comments --fix</code> send a prompt to the model. Type <code>/</code> and press <kbd>Tab</kbd> to browse them, or run <code>/help</code>.</p>
    <div className="page-intro"><p>Slash commands are Crumb&apos;s settings menu, typed instead of clicked: <code>/model</code> to see which AI model is in use, <code>/permissions</code> to see what the agent may do, <code>/exit</code> to leave.</p></div>

    <h2 id="shell">Shell</h2>
    <OptionTable rows={[
      [<code key="1">/help</code>, <>Show the commands, grouped. <code>?</code> does the same.</>],
      [<code key="2">/history</code>, <>Show recent history; <code>/history search &lt;text&gt;</code> searches it.</>],
      [<code key="3">/platform</code>, 'Show the native platform Crumb is running on.'],
      [<code key="4">/version</code>, 'Show the Crumb version.'],
      [<code key="5">/exit</code>, <>Leave Crumb. <code>exit</code> works too.</>],
    ]} />

    <h2 id="agent">Agent</h2>
    <OptionTable rows={[
      [<code key="1">/init</code>, <>Have the agent inspect the project and write a starter <code>AGENTS.md</code> at the workspace root, or improve the one that is there. Add text to set a focus: <code>/init focus on the Rust crates</code>. Writes go through the normal approvals. See <Link key="l" href="/docs/configuration#instructions">Project instructions</Link>.</>],
      [<code key="2">/mode</code>, <>Show or set how the agent works: <code>/mode use auto</code>, <code>negotiate</code> or <code>plan</code>. <code>plan</code> lets the agent think and plan but not use tools.</>],
      [<code key="3">/model</code>, <>Show the model; <code>/model use &lt;provider&gt;/&lt;model&gt;</code> switches it.</>],
      [<code key="4">/pack</code>, <>Switch the router, vision, image and coding models together: <code>/pack use &lt;id&gt;</code>.</>],
      [<code key="5">/effort</code>, <>How hard the model thinks: <code>/effort use light</code>, <code>medium</code>, <code>high</code>, <code>extra high</code> or <code>default</code>.</>],
      [<code key="6">/style</code>, <>List output styles and show the current one; <code>/style &lt;name&gt;</code> switches. Built in: <code>default</code>, <code>concise</code> (short answers, no recaps) and <code>explanatory</code> (explains its choices as it works). Add your own as Markdown files in <code>.crumb/styles/</code> or <code>~/.crumb/styles/</code>: the body is the instructions, and only <code>name</code> and <code>description</code> are read from the front matter. A style changes how the agent writes, never its tools, permissions or model. The choice is saved in <code>~/.crumb/settings.json</code>.</>],
      [<code key="7">/session</code>, <><code>list</code>, <code>search</code>, <code>resume</code>, <code>inspect</code>, <code>rename</code>, <code>archive</code>, <code>restore</code>, <code>export</code>, <code>delete</code>. See <Link key="l" href="/docs/sessions">Sessions</Link>.</>],
      [<code key="8">/sessions</code>, 'Open the session picker.'],
      [<code key="9">/agents</code>, 'Open the map of helper agents and background jobs.'],
      [<code key="10">/add-dir</code>, <>Let the agent work in another folder for this session, such as a library checked out next to your project: <code>/add-dir ../library</code>. With no argument it lists the added folders; <code>/add-dir remove &lt;path&gt;</code> drops one. See <Link key="l" href="/docs/permissions#add-dir">Extra directories</Link>.</>],
      [<code key="11">/mcp</code>, <>Open the MCP servers panel: status, sign in, sign out, enable, disable, remove. Also <code>/mcp add</code>, <code>login</code>, <code>logout</code>, <code>enable</code>, <code>disable</code>, <code>remove</code> and <code>list</code>. See <Link key="l" href="/docs/mcp#panel">MCP servers</Link>.</>],
      [<code key="12">/review</code>, <>Review the agent&apos;s edits: <code>list</code>, <code>diff</code>, <code>approve</code>, <code>reject</code>, <code>comment</code>, <code>export</code>. <code>rewind</code> is the same as <code>reject</code>.</>],
      [<code key="13">/pr-comments</code>, <>Gather the open review threads on a GitHub pull request and put each one on the agent&apos;s task list. With no argument it finds the pull request for the current branch; give a number, <code>owner/repo#123</code> or a pull request URL to pick one. It shows the threads grouped by file with line, reviewer and a short quote, lists outdated threads separately and counts resolved ones; <code>--outdated</code> turns outdated threads into tasks too, <code>--resolved</code> lists resolved ones and <code>--all</code> does both. It does not change any code: ask Crumb to work through the tasks, or add <code>--fix</code> to start right away. Review text is treated as untrusted. Replies go through <code>github_write</code>, which always asks first. It signs in like the <code>github</code> tool: <code>GH_TOKEN</code>, <code>GITHUB_TOKEN</code> or <code>gh auth login</code>.</>],
      [<code key="14">/background</code>, 'Move the running turn into a background job.'],
      [<code key="15">/pause</code>, <>Pause the running turn; <code>/resume</code> continues it.</>],
      [<code key="16">/cancel</code>, 'Cancel the running or paused turn.'],
      [<code key="17">/jobs</code>, <>Inspect, create, schedule and cancel background jobs.</>],
      [<code key="18">/cost</code>, <>Show token usage for this session, including how much input came from the prompt cache. With the provider&apos;s rates per million tokens set (<code>/config provider pricing set &lt;id&gt; input|cached_input|output &lt;rate&gt;</code>), it also splits the cost into uncached input, cached input and output, and shows what the cache saved. Cache writes count as uncached input.</>],
      [<code key="19">/export</code>, <>Save the session as Markdown: the date, model and workspace, then each message and answer with the tools used, and the files changed. <code>/export notes.md</code> picks the file, <code>/export &lt;session-id&gt;</code> exports another session from <code>/sessions</code>, and <code>--force</code> replaces an existing file; without it Crumb never overwrites one. It is built from the redacted session, so secrets that redaction removes never appear, and the file is readable only by you.</>],
      [<code key="20">/copy</code>, <>Copy the last answer to the clipboard as Markdown. <code>/copy code</code> copies its last code block and <code>/copy code 2</code> the second. Over SSH, or without a system clipboard, the text is sent through the terminal (OSC 52), which most terminals pass to your local clipboard; Crumb says which way it used.</>],
      [<code key="21">/compact</code>, <>Replace all but the latest turn with a short summary written by the model, to free context. Add a focus to steer it: <code>/compact the failing tests</code>. Crumb also does this on its own when the context is nearly full and says so after the answer; files changed and commands run are always kept, and if the summary fails the older turns are dropped without one.</>],
      [<code key="22">/clear</code>, <>Start a fresh conversation without leaving the terminal. The agent forgets the conversation, the transcript gets a <em>New conversation</em> divider and the context meter goes back to zero; the next request opens a new session in the same folder. The previous session stays saved and <code>/sessions</code> can resume it. The shell (folder, environment, history), the mode, model, permissions and memory are kept. While a turn is running, press Esc (or <code>/cancel</code>) first.</>],
      [<code key="23">/cache</code>, <>Show how long each active model keeps the prompt cache, and how long this session&apos;s cache stays warm: the time left, the last refresh, the input read from the cache on the last turn, and whether the lifetime is Crumb&apos;s five-minute estimate or was set. The footer counts the same time down (<code>cache 4:12</code>, then <code>cache expired</code>). Set a provider&apos;s lifetime with <code>/provider set &lt;id&gt; cache-ttl-seconds &lt;n&gt;</code>. <code>/cache long</code> asks for up to an hour on models that allow it (Claude), <code>/cache short</code> keeps the provider&apos;s default time, <code>/cache off</code> stops marking prompts for caching, and <code>/cache default</code> removes the setting. It is saved per provider in <code>.crumb/agent.json</code>, the same as <code>/provider set &lt;id&gt; cache-retention</code>.</>],
      [<code key="24">/instance</code>, <>Show this workspace&apos;s Crumb identity, or rename it. <code>/peers</code> and <code>/peer</code> work with other instances.</>],
    ]} />

    <h2 id="context">Context and capabilities</h2>
    <OptionTable rows={[
      [<code key="1">/context</code>, <>List the <code>@</code> references you can attach. See <Link key="l" href="/docs/cli#context">context with @</Link>.</>],
      [<code key="2">/attach</code>, <>Attach a file or folder to the next request: <code>/attach @file:path</code>. <code>/detach</code> removes it.</>],
      [<code key="3">/skill</code>, <>Marketplace skills: <code>search</code>, <code>inspect</code>, <code>install</code>, <code>enable</code>, <code>disable</code>, <code>run</code>, <code>update</code>, <code>rollback</code>, <code>remove</code>, <code>doctor</code>. See <Link key="l" href="/docs/skills">Skills</Link>.</>],
      [<code key="4">/skills</code>, <>Local skills: <code>load</code>, <code>unload</code>, <code>add</code>, <code>remove</code>.</>],
      [<code key="5">/marketplace</code>, 'Browse, install, update and remove skill and MCP packages.'],
      [<code key="6">/plugins</code>, <>Turn MCP servers on and off and grant their tools: <code>enable</code>, <code>disable</code>, <code>allow</code>, <code>deny</code>. See <Link key="l" href="/docs/mcp">MCP servers</Link>.</>],
      [<code key="7">/tools</code>, 'List the tools the agent can use right now.'],
      [<code key="8">/permissions</code>, <>Show or change approvals. See <Link key="l" href="/docs/permissions">Approvals and permissions</Link>.</>],
      [<code key="9">/memory</code>, <><code>show</code>, <code>remember</code>, <code>forget</code>, <code>compact</code> the agent&apos;s long-term notes.</>],
      [<code key="10">/graph</code>, 'Build and query a map of the code: dependencies, impact, owners.'],
      [<code key="11">/profile</code>, 'Create, select, export and import persona profiles.'],
    ]} />

    <h2 id="account">Account and system</h2>
    <OptionTable rows={[
      [<code key="1">/auth</code>, <><code>login</code>, <code>status</code>, <code>logout</code>. See <Link key="l" href="/docs/authentication">Signing in</Link>.</>],
      [<code key="2">/connectors</code>, <>Show connected services. <code>on</code> and <code>off</code> switch Crumb&apos;s connectors (Gmail, Slack, Notion and more) for this project. See <Link key="l" href="/connect">Connect</Link>.</>],
      [<code key="d">/discord</code>, <>Show your Discord bot, its servers, the background connection and <code>.crumb/discord.json</code>. <code>on</code> keeps the bot online while the shell runs, <code>off</code> stops it, <code>recent</code> lists recent mentions and DMs, and <code>drafts</code>, <code>draft</code>, <code>approve</code> and <code>reject</code> review the replies waiting for you. Set it up with <code>crumb discord setup</code>.</>],
      [<code key="3">/config</code>, 'Show and change provider and harness settings.'],
      [<code key="4">/doctor</code>, <>Check the agent setup and report problems. See <Link key="l" href="/docs/troubleshooting">Troubleshooting</Link>.</>],
      [<code key="5">/terminal-setup</code>, 'Set up Shift+Enter for a new line in VS Code\'s terminal.'],
    ]} />

    <Callout type="tip">Not sure whether a line goes to your shell or to the agent? Start it with <code>:</code> to send it to the agent no matter what.</Callout>
  </article>
}
