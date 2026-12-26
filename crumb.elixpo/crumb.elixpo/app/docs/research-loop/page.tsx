import Link from 'next/link'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable, Step, Steps } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Research loops', description: 'Run Crumb unattended on one metric: it makes one change per experiment, runs your command, and keeps the change only when the number improves. Works with karpathy/autoresearch.', path: '/docs/research-loop', keywords: ['autoresearch', 'karpathy', 'experiment loop', 'benchmark tuning', 'unattended agent'] })

const BENCH_SPEC = `---
editable:
  - crates/parser/src/lexer.rs
  - crates/parser/src/token.rs
run: cargo run --quiet --release --offline -p parser --example lex_bench
metric: '^ns_per_token: ([0-9.]+)'
goal: minimize
timeout: 5m
max_experiments: 60
max_hours: 8
stop_after_no_improvement: 15
branch: research/faster-lexer
network: false
---

Make the lexer faster on the large input without changing its output.
The example checks the tokens against a stored copy before it times them.
Prefer removing work over adding caches.`

const AUTORESEARCH_SPEC = `---
editable: [train.py]
run: uv run train.py
metric: '^val_bpb:\\s+([0-9.]+)'
goal: minimize
timeout: 10m
max_hours: 8
stop_after_no_improvement: 25
branch: research/val-bpb
network: false
---

Lower val_bpb on this training setup. Training always stops after 5
minutes, so ideas compete on what they reach in that time. Anything in
train.py is fair game. Do not touch prepare.py or the evaluation.
Prefer simple changes; removing code for an equal result is a win.`

export default function ResearchLoopPage() {
  return <article>
    <p className="docs-eyebrow">Automation and editors</p>
    <h1>Research loops</h1>
    <p className="docs-lede">A research loop leaves Crumb running on one measurable goal. Each experiment, the agent makes one change, Crumb runs your command, reads one number, and keeps the change only if the number improved.</p>
    <div className="page-intro"><p>It is the loop from <a href="https://github.com/karpathy/autoresearch">karpathy/autoresearch</a>, made safe to leave overnight without switching approvals off.</p></div>

    <h2 id="spec">Write a spec</h2>
    <p>A spec is a Markdown file, <code>research.md</code> by default. The front matter sets the rules and the body is your instructions to the agent.</p>
    <Code title="research.md">{BENCH_SPEC}</Code>
    <OptionTable head={['Field', 'Meaning', 'Default']} rows={[
      [<code key="1">editable</code>, <>Globs of the only files the agent may change. <code>train.py</code> matches the top-level file only; <code>src/**/*.rs</code> matches any depth.</>, 'required'],
      [<code key="2">run</code>, 'The experiment command, run from the repository root.', 'required'],
      [<code key="3">metric</code>, <>A regex with one capture group around the number. The last match in the output counts; <code>^</code> and <code>$</code> match per line.</>, 'required'],
      [<code key="4">goal</code>, <><code>minimize</code> or <code>maximize</code>.</>, 'required'],
      [<code key="5">timeout</code>, <>Wall time per experiment: <code>300</code>, <code>5m</code>, <code>1h30m</code>.</>, '10m'],
      [<code key="6">max_experiments</code>, 'Experiments to run, not counting the baseline.', '100'],
      [<code key="7">max_hours</code>, 'Total wall time in hours.', 'none'],
      [<code key="8">stop_after_no_improvement</code>, 'Stop after this many experiments in a row without improvement.', 'none'],
      [<code key="9">branch</code>, <>The branch the loop works on. <code>main</code> and <code>master</code> are refused.</>, <code key="d">research/&lt;date&gt;</code>],
      [<code key="10">network</code>, 'Whether the experiment command may use the network.', 'false'],
      [<code key="11">require_network_off</code>, <>With <code>true</code>, refuse to start when this machine cannot block the network, instead of running with a warning. Needs <code>network: false</code>.</>, 'false'],
    ]} />
    <p>The front matter is a small subset of YAML: <code>key: value</code> lines, quoted or plain values, lists as <code>[a, b]</code> or indented <code>- item</code> lines, and <code>#</code> comments. An unknown or repeated field is an error. Put the metric regex in single quotes.</p>

    <h2 id="run">Run it</h2>
    <Code>{`crumb research run                         # research.md, in this terminal
crumb research run --spec bench.md --background
crumb research status                      # experiment, best metric, elapsed time
crumb research log                         # the results table
crumb research stop                        # finish after the current step`}</Code>
    <p>In the interactive terminal, <code>/research run [spec]</code> starts a loop in the background. A background loop is a job, so <code>/jobs</code> lists it. Loops need the native harness.</p>

    <h2 id="loop">What happens</h2>
    <Steps>
      <Step title="Check and branch">Crumb refuses to start if files outside <code>editable</code> have uncommitted changes, then switches to the research branch.</Step>
      <Step title="Baseline">It runs the command once on the current code. No metric means the loop stops and says why.</Step>
      <Step title="Experiments">Each experiment is a fresh agent turn with your instructions and the last 15 results. A better metric is committed, with the metric in the message. A worse result, a failure or a timeout is discarded and the files are restored.</Step>
      <Step title="Summary">At the end Crumb writes <code>research/&lt;branch&gt;/summary.md</code>: the best metric, the kept changes and a sparkline. Every run is a row in <code>results.tsv</code> next to it.</Step>
    </Steps>

    <h2 id="safety">Safety</h2>
    <p>Approvals stay on. Nobody is there to answer, so every request gets a fixed answer from your spec:</p>
    <ul>
      <li>Writes to files outside <code>editable</code> are refused with a clear error.</li>
      <li>Your <code>run</code> command is pre-approved for this loop only, and runs in the <Link href="/docs/sandbox">sandbox</Link> with the network off unless the spec allows it.</li>
      <li>Every other shell command, network or MCP tool, helper agent and outward write is denied.</li>
      <li>The spec is read once. Edits to it during a run are ignored and noted.</li>
    </ul>
    <Callout type="note">Network off blocks outgoing TCP on Linux 6.7 and later and all network use on macOS. On older kernels and on Windows it cannot be blocked: the start message, <code>crumb research status</code> and <code>summary.md</code> say it is not enforced, and <code>require_network_off: true</code> makes the loop refuse to start instead.</Callout>

    <h2 id="autoresearch">Running karpathy/autoresearch with Crumb</h2>
    <p>Set it up once with the network on, as its README describes:</p>
    <Code>{`git clone https://github.com/karpathy/autoresearch
cd autoresearch
uv sync
uv run prepare.py`}</Code>
    <p>Then add this spec and start the loop with <code>crumb research run --background</code>:</p>
    <Code title="research.md">{AUTORESEARCH_SPEC}</Code>
    <p>The 10-minute timeout covers the 5 minutes of training plus startup. If <code>uv run</code> tries to reach the network, use <code>uv run --offline train.py</code>.</p>
    <p>The upstream code needs an NVIDIA GPU. These forks from its README run it elsewhere with the same spec, as long as they print <code>val_bpb</code>: <a href="https://github.com/miolini/autoresearch-macos">macOS</a>, <a href="https://github.com/trevin-creator/autoresearch-mlx">macOS with MLX</a>, <a href="https://github.com/jsegov/autoresearch-win-rtx">Windows</a> and <a href="https://github.com/andyluo7/autoresearch">AMD</a>.</p>
  </article>
}
