import Link from 'next/link'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Headless mode', description: 'Run one Crumb agent request from scripts and CI with crumb exec, read its JSON output, resume sessions and set approvals.', path: '/docs/exec', keywords: ['crumb exec', 'stream-json', 'CI agent', 'headless'] })

export default function ExecPage() {
  return <article>
    <p className="docs-eyebrow">Automation and editors</p>
    <h1>Headless mode</h1>
    <p className="docs-lede"><code>crumb exec</code> runs one agent request without the interactive terminal and exits when it&apos;s done. Use it from scripts, cron jobs and CI pipelines.</p>
    <div className="page-intro"><p>This is Crumb with no screen: you hand it one job on the command line, it does the job, prints the answer, and quits.</p></div>

    <h2 id="basic">Run a request</h2>
    <Code>{'crumb exec "fix the failing test in crates/api"'}</Code>
    <p>The answer is printed to stdout. Errors go to stderr and the command exits with a non-zero status, so scripts can check <code>$?</code> as usual. Stopping the process cancels the request.</p>

    <h2 id="json">Machine-readable output</h2>
    <p><code>--json</code> prints one result object at the end. <code>--stream-json</code> prints one JSON event per line as the work happens, and flushes after each line:</p>
    <Code>{'crumb exec --stream-json -- "fix the failing test in crates/api"'}</Code>
    <p>Every event has a <code>type</code>. <code>started</code> is always the first line and <code>result</code> is always the last, also when the turn fails or is stopped. New fields and events may be added; existing ones are not renamed or removed.</p>
    <OptionTable head={['Event', 'Fields', 'Meaning']} rows={[
      [<code key="1">started</code>, <><code>session_id</code>, <code>model</code>, <code>protocol</code></>, <>The turn started. <code>session_id</code> is the session to resume, <code>model</code> is <code>provider/model</code>, and <code>protocol</code> is <code>1</code>.</>],
      [<code key="2">text</code>, <code>text</code>, 'Part of the answer, as it streams.'],
      [<code key="3">reasoning</code>, <code>text</code>, 'Part of the model\'s reasoning, when the model shares it.'],
      [<code key="4">text_revised</code>, '', 'The draft answer is being revised against tool results.'],
      [<code key="5">text_corrected</code>, <code>text</code>, 'A corrected version of the answer that already streamed.'],
      [<code key="6">tool_started</code>, <><code>id</code>, <code>name</code>, <code>detail</code></>, <>The agent started using a tool. <code>id</code> tells parallel calls apart; <code>detail</code> is a short label such as the path or command, or <code>null</code>.</>],
      [<code key="7">progress</code>, <><code>label</code>, <code>id</code></>, <>A progress update. <code>id</code> is present when it belongs to a tool call.</>],
      [<code key="7b">sandbox</code>, <><code>available</code>, <code>mechanism</code>, <code>policy</code></>, <>Sent right after <code>started</code>. Whether agent commands can be confined here, how (<code>landlock</code>, <code>seatbelt</code> or <code>none</code>), and the rule that applies. See <a href="#sandbox">Sandbox</a>.</>],
      [<code key="8">approval_required</code>, <><code>name</code>, and with <code>--input-format</code>: <code>id</code>, <code>tool_id</code>, <code>risk</code>, <code>title</code>, <code>detail</code></>, <>An action needs approval. With <code>--input-format stream-json</code>, answer it on stdin by <code>id</code>; see <a href="#stdin">Answer on stdin</a>.</>],
      [<code key="7c">notice</code>, <><code>code</code>, <code>items</code></>, <>In hosted mode, <code>code: workspace_commands_ignored</code> lists the commands from the workspace&apos;s config that were not started, and <code>code: workspace_providers_ignored</code> the providers, model routes and credentials it did not use, as <code>{'[{ source, command }]'}</code>. See <a href="#hosted">Hosted mode</a>.</>],
      [<code key="8b">question</code>, <><code>id</code>, <code>prompt</code>, <code>kind</code>, <code>allow_other</code>, <code>options</code></>, <>The agent asks the person something (<code>ask_user</code>). Only with <code>--input-format stream-json</code>.</>],
      [<code key="9">sources</code>, <><code>id</code>, <code>sources</code></>, <>The pages a <code>web_search</code> or <code>web_fetch</code> call used, as <code>{'[{ title, url }]'}</code>. Sent before that call&apos;s <code>tool_finished</code>.</>],
      [<code key="10">tool_finished</code>, <><code>id</code>, <code>name</code>, <code>success</code>, <code>detail</code></>, <>A tool finished. <code>detail</code> is an optional summary of at most 240 characters, such as <code>exit 1</code>, <code>12 lines</code> or <code>+3 -1</code>. It never contains tool output.</>],
      [<code key="11">tool_output</code>, <><code>id</code>, <code>name</code>, <code>bytes</code></>, 'A tool produced output. Only the size is included, never the contents.'],
      [<code key="12">file_changed</code>, <><code>path</code>, <code>additions</code>, <code>deletions</code></>, 'The agent edited a file.'],
      [<code key="13">artifact</code>, <><code>path</code>, <code>title</code>, <code>kind</code>, <code>version</code></>, <>The agent wrote a page or drawing a client can show: an <code>.html</code> file (<code>kind: html</code>) or an <code>.svg</code> file (<code>kind: svg</code>). <code>version</code> counts the writes to that path in the turn, from 1.</>],
      [<code key="14">asset</code>, <><code>path</code>, <code>mime</code>, <code>kind</code></>, <>The agent wrote a media file: <code>kind</code> is <code>image</code>, <code>video</code>, <code>audio</code> or <code>file</code>.</>],
      [<code key="15">usage</code>, <><code>input_tokens</code>, <code>output_tokens</code></>, 'Token usage so far.'],
      [<code key="16">status</code>, <code>state</code>, 'A status update.'],
      [<span key="17"><code>completed</code>, <code>failed</code>, <code>cancelled</code></span>, <><code>reason</code> (not on <code>cancelled</code>)</>, 'How the turn ended, as the harness reports it.'],
      [<code key="18">result</code>, <><code>session_id</code>, <code>response</code>, <code>finish_reason</code>, <code>outcome</code>, <code>usage</code>, <code>error</code></>, <>Always the last line. <code>outcome</code> is <code>completed</code>, <code>cancelled</code>, <code>limit</code> or <code>failed</code>; <code>finish_reason</code> keeps its older <code>stop</code> or <code>limit</code> value, and is <code>null</code> when the turn did not finish. <code>usage</code> has input, cached input, output and context tokens. <code>error</code> is a short message, present only on a failure and left out when it could hold a secret. A successful <code>result</code> has the same fields <code>--json</code> prints.</>],
    ]} />
    <p>Paths in <code>file_changed</code>, <code>artifact</code> and <code>asset</code> are relative to the workspace. Events with an <code>id</code> carry it when the harness reports one; Crumb&apos;s own harness always does. A tool&apos;s <code>tool_output</code> comes after its <code>tool_finished</code>.</p>
    <p>Pressing Ctrl+C stops the turn and still prints <code>result</code>, with <code>outcome: cancelled</code>. A failure prints <code>result</code> with <code>outcome: failed</code>, writes the error to stderr and exits with a non-zero status.</p>

    <h2 id="resume">Continue a session</h2>
    <p>Pass the <code>session_id</code> from a previous <code>result</code> to keep the conversation going:</p>
    <Code>{'crumb exec --resume <session_id> "now add a test for it"'}</Code>

    <h2 id="approvals">Approvals in automation</h2>
    <p>There is nobody to click &ldquo;approve&rdquo; in CI, so choose the approval mode up front. The model can&apos;t change it.</p>
    <Code>{'crumb exec --approvals sensitive-only "update the changelog for this release"'}</Code>
    <Callout type="warning"><code>--approvals full-access</code> lets the agent act without asking. Use it only in a disposable environment, such as a CI container.</Callout>
    <p><code>--max-steps &lt;n&gt;</code> lowers the step limit for one run, so a CI job can&apos;t spend more than you planned.</p>

    <h2 id="limits">Limits</h2>
    <p>Cap a turn with <code>--max-steps &lt;n&gt;</code> (model steps), <code>--max-seconds &lt;n&gt;</code> (wall time) or <code>--max-output-tokens &lt;n&gt;</code>. Reaching one ends the turn with <code>outcome: limit</code>, <code>finish_reason: limit</code> and the answer written so far, and the command still succeeds.</p>
    <Code>{'crumb exec --stream-json --max-seconds 600 --max-steps 30 -- "find the flaky test"'}</Code>

    <h2 id="stdin">Answer on stdin</h2>
    <p>A program that launches Crumb for a person, such as a website, can pass <code>--input-format stream-json</code> with <code>--stream-json</code>. Crumb then sends each approval and question as an event and reads the answer from stdin, one JSON object per line. Without the flag nothing is read from stdin.</p>
    <Code title="Crumb writes">{`{"type":"approval_required","id":"approval-1","tool_id":"call_1","name":"run_shell","risk":"process_execution","title":"Run a command","detail":"npm test"}
{"type":"question","id":"question-1","prompt":"Which database?","kind":"single","allow_other":true,"options":[{"label":"Postgres"},{"label":"SQLite"}]}`}</Code>
    <Code title="The launcher writes">{`{"type":"approval","id":"approval-1","decision":"allow_once"}
{"type":"approval","id":"approval-1","decision":"allow_session"}
{"type":"approval","id":"approval-1","decision":"deny"}
{"type":"answer","id":"question-1","answer":"Postgres"}
{"type":"cancel"}`}</Code>
    <OptionTable head={['Situation', 'Effect']} rows={[
      [<code key="1">allow_once</code>, 'Allows this call. An identical repeat in the same turn is not asked again.'],
      [<code key="2">allow_session</code>, 'Allows this call and later calls of the same tool until this process exits. Never saved. Posting as the person and messaging other agents are still asked every time.'],
      [<code key="3">answer</code>, 'A string matching an option selects it, another string is a typed answer, an array selects several, anything else dismisses the question.'],
      [<code key="4">cancel</code>, <>Stops the turn. <code>result</code> is still the last line, with <code>outcome: cancelled</code>.</>],
      ['No answer in time', <>Denied (the question is dismissed) after <code>--approval-timeout</code> seconds, 300 by default.</>],
      ['stdin closed', 'Everything waiting, and everything after, is denied.'],
      ['A malformed line', 'Everything waiting is denied.'],
      ['An id that is not waiting', 'Ignored. It grants nothing.'],
    ]} />
    <p>stdin can only answer what Crumb asked. It cannot change the approval mode: with <code>--approvals always-ask</code> every call is asked, one at a time.</p>

    <h2 id="hosted">Hosted mode</h2>
    <p><code>--state-dir &lt;dir&gt;</code> (or <code>CRUMB_STATE_DIR</code>) is for running Crumb in a throwaway sandbox. Crumb then keeps all its state in two folders: the workspace&apos;s <code>.crumb/</code> and the state folder, which replaces <code>~/.crumb</code>. Copy both to the same paths on a new machine and <code>--resume</code> continues the session.</p>
    <p>In hosted mode Crumb never opens the keyring (credentials come from the environment), never opens a browser or asks to sign in, never writes to the home folder, and ignores the workspace&apos;s own approval settings, so only <code>--approvals</code> decides.</p>
    <p>The repository may be anyone&apos;s, so hosted mode also does not start the programs its <code>.crumb/agent.json</code> names, which would run outside the sandbox: hooks, the status line command, the post-edit check, an external harness, MCP servers and token optimizers. They are listed in a <code>notice</code> event. Pass <code>--trust-workspace-config</code> to run them for a repository you trust, or <code>--allow-remote-mcp</code> to keep only its remote MCP servers.</p>
    <p>For the same reason every model request in hosted mode goes to the launcher&apos;s <code>exec/</code> provider, and the only credential Crumb reads is <code>CRUMB_EXEC_API_KEY</code>. The workspace&apos;s providers, model routes and packs are ignored, and <code>web_search</code> is not offered because it calls Pollinations directly. <code>web_fetch</code> still fetches public pages, without credentials.</p>

    <h2 id="sandbox">Sandbox</h2>
    <p>Crumb confines agent commands with Landlock on Linux and Seatbelt on macOS. Inside a container this may not be available, so <code>--stream-json</code> reports it in the <code>sandbox</code> event. Its <code>policy</code> is <code>confined</code>, <code>full_access</code>, <code>off</code>, <code>unconfined</code> or <code>shell_refused</code>.</p>
    <Callout type="warning">In hosted mode with no OS sandbox, shell tools fail with a clear error (<code>shell_refused</code>) unless the approval mode is <code>full-access</code> or the launcher passes <code>--allow-unconfined</code> because the machine itself is the sandbox.</Callout>

    <h2 id="models">Choose a model</h2>
    <p><code>--model &lt;provider&gt;/&lt;model&gt;</code> picks a configured model for one run without changing <code>.crumb/agent.json</code>. To use any OpenAI-compatible endpoint, see the <Link href="/docs/reference/environment#exec-endpoint">exec endpoint variables</Link>.</p>

    <h2 id="ci-example">Example: GitHub Actions</h2>
    <p>To have Crumb answer issue and pull request comments, use the <Link href="/docs/github-action">Crumb GitHub Action</Link>. For your own steps:</p>
    <Code title=".github/workflows/crumb.yml">{`- name: Install Crumb
  run: curl --proto '=https' --tlsv1.2 -LsSf https://raw.githubusercontent.com/elixpo/crumb.elixpo/main/install.sh | sh
- name: Ask Crumb to triage the failure
  run: ~/.local/bin/crumb exec --json --approvals always-ask "explain why the last test run failed" > crumb-result.json`}</Code>
  </article>
}
