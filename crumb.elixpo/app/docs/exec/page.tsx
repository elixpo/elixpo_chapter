import Link from 'next/link'
import { PlainWords } from '@/app/components/Story'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Headless mode', description: 'Run one Crumb agent request from scripts and CI with crumb exec, read its JSON output, resume sessions and set approvals.', path: '/docs/exec', keywords: ['crumb exec', 'stream-json', 'CI agent', 'headless'] })

export default function ExecPage() {
  return <article>
    <p className="docs-eyebrow">Automation and editors</p>
    <h1>Headless mode</h1>
    <p className="docs-lede"><code>crumb exec</code> runs one agent request without the interactive terminal and exits when it&apos;s done. Use it from scripts, cron jobs and CI pipelines.</p>
    <PlainWords><p>This is Crumb with no screen: you hand it one job on the command line, it does the job, prints the answer, and quits.</p></PlainWords>

    <h2 id="basic">Run a request</h2>
    <Code>{'crumb exec "fix the failing test in crates/api"'}</Code>
    <p>The answer is printed to stdout. Errors go to stderr and the command exits with a non-zero status, so scripts can check <code>$?</code> as usual. Stopping the process cancels the request.</p>

    <h2 id="json">Machine-readable output</h2>
    <p><code>--json</code> prints one result object at the end. <code>--stream-json</code> prints one JSON event per line as the work happens:</p>
    <Code>{'crumb exec --stream-json -- "fix the failing test in crates/api"'}</Code>
    <OptionTable head={['Event', 'Meaning']} rows={[
      [<code key="1">started</code>, 'The request was accepted.'],
      [<code key="2">text</code>, 'Part of the answer, as it streams.'],
      [<code key="3">reasoning</code>, 'Part of the model\'s reasoning, when the model shares it.'],
      [<code key="4">text_revised</code> , 'The draft answer is being revised against tool results.'],
      [<code key="5">text_corrected</code>, 'A corrected version of the answer that already streamed.'],
      [<code key="6">tool_started</code>, 'The agent started using a tool.'],
      [<code key="7">approval_required</code>, 'An action needs approval under the current approval mode.'],
      [<code key="8">tool_output</code>, 'A tool produced output. Only the size is included, never the contents.'],
      [<code key="9">tool_finished</code>, 'A tool finished.'],
      [<code key="10">file_changed</code>, 'The agent edited a file.'],
      [<code key="11">usage</code>, 'Token usage so far.'],
      [<code key="12">status</code>, 'A status update.'],
      [<code key="13">progress</code>, 'A progress update.'],
      [<span key="14"><code>completed</code>, <code>failed</code>, <code>cancelled</code></span>, 'How the turn ended.'],
      [<code key="15">result</code>, <>Final event, with <code>session_id</code>, <code>response</code>, <code>finish_reason</code> and <code>usage</code> (input, cached input, output and context tokens), the same fields <code>--json</code> prints.</>],
    ]} />

    <h2 id="resume">Continue a session</h2>
    <p>Pass the <code>session_id</code> from a previous <code>result</code> to keep the conversation going:</p>
    <Code>{'crumb exec --resume <session_id> "now add a test for it"'}</Code>

    <h2 id="approvals">Approvals in automation</h2>
    <p>There is nobody to click &ldquo;approve&rdquo; in CI, so choose the approval mode up front. The model can&apos;t change it.</p>
    <Code>{'crumb exec --approvals sensitive-only "update the changelog for this release"'}</Code>
    <Callout type="warning"><code>--approvals full-access</code> lets the agent act without asking. Use it only in a disposable environment, such as a CI container.</Callout>

    <h2 id="models">Choose a model</h2>
    <p><code>--model &lt;provider&gt;/&lt;model&gt;</code> picks a configured model for one run without changing <code>.crumb/agent.json</code>. To use any OpenAI-compatible endpoint, see the <Link href="/docs/reference/environment#exec-endpoint">exec endpoint variables</Link>.</p>

    <h2 id="ci-example">Example: GitHub Actions</h2>
    <Code title=".github/workflows/crumb.yml">{`- name: Install Crumb
  run: curl --proto '=https' --tlsv1.2 -LsSf https://raw.githubusercontent.com/elixpo/crumb.elixpo/main/install.sh | sh
- name: Ask Crumb to triage the failure
  run: ~/.local/bin/crumb exec --json --approvals always-ask "explain why the last test run failed" > crumb-result.json`}</Code>
  </article>
}
