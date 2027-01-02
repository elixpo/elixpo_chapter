# Research loops

A research loop runs Crumb unattended on one measurable goal, the way
[karpathy/autoresearch](https://github.com/karpathy/autoresearch) does for model
training. Each experiment:

1. the agent makes one change to the files you allowed;
2. Crumb runs your experiment command with a time limit;
3. Crumb reads one number from its output;
4. if the number improved, the change is committed; otherwise the files are put
   back.

It repeats until a budget runs out. You can leave it running overnight without
switching approvals off: the loop has fixed rules that the model cannot change.

Loops suit anything with a number to push: training loss, benchmark time,
binary size, flaky-test counts, eval scores.

## Write a spec

A spec is a Markdown file, `research.md` by default. The front matter sets the
rules; the body is your instructions to the agent.

```markdown
---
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
The example checks the tokens against a stored copy before it times them and
exits with an error if they differ. Prefer removing work over adding caches.
```

The example prints a line such as `ns_per_token: 41.7` at the end. Build it once
by hand before you start, so `--offline` finds every dependency.

| Field | Meaning | Default |
|---|---|---|
| `editable` | Globs of the only files the agent may change, relative to the repository root. `src/*.rs` matches one folder, `src/**/*.rs` any depth, and a bare name such as `train.py` only the top-level file. | required |
| `run` | The experiment command. It runs in the repository root through the agent shell. | required |
| `metric` | A regex with exactly one capture group around the number. The last match in the command's output (stdout, then stderr) counts. | required |
| `goal` | `minimize` or `maximize`. | required |
| `timeout` | Wall time for one experiment: `300`, `300s`, `5m`, `1h30m`. A run that takes longer is stopped and discarded. | `10m` |
| `max_experiments` | Experiments to run, not counting the baseline. | `100` |
| `max_hours` | Total wall time, in hours (`7.5` is fine). | none |
| `stop_after_no_improvement` | Stop after this many experiments in a row without improvement. | none |
| `branch` | The branch the loop works on. It is created from the current commit if it does not exist. `main`, `master`, `trunk` and `develop` are refused. | `research/<date>` |
| `network` | Whether the experiment command may open network connections. | `false` |
| `require_network_off` | With `true`, the loop refuses to start when this machine cannot block the network for the experiment command, instead of running it with a warning. Needs `network: false`. | `false` |

### Front matter format

Crumb reads a small subset of YAML:

- the file starts with a `---` line and the front matter ends at the next `---`;
- each field is `key: value` at the start of a line;
- values are plain, `'single quoted'` (write `''` for a quote) or `"double
  quoted"` (only `\"` and `\\` escapes); a plain value ends at ` #`, which
  starts a comment;
- a list is `[a, b]` or the key alone followed by indented `- item` lines;
- lines starting with `#` are comments;
- an unknown or repeated field is an error, so a typo never loosens a rule.

Put the `metric` regex in single quotes so its backslashes stay as written.
`^` and `$` match at the start and end of each output line.

## Run it

Run these from the repository root. `run` needs the folder
[trusted](../reference/cli.md#folder-trust), so run `crumb trust` once:

```bash
crumb research run                         # research.md, in this terminal
crumb research run --spec bench.md --background
crumb research status                      # experiment, best metric, elapsed time
crumb research log                         # the results table
crumb research stop                        # finish after the current step
```

In the interactive terminal, `/research run [spec]` starts a loop in the
background, and `/research`, `/research status`, `/research stop` and
`/research log` do the same as above. A background loop is a job, so `/jobs`
lists it and `/jobs cancel <id>` also stops it after its current step. Its
output goes to `.crumb/research/loop.log`. In the foreground, Ctrl+C
interrupts the current step and ends the loop.

Only one loop runs per repository. `.crumb/research/lock` names the loop's
process (`pid <n>`), or `job <id>` while a background start waits for its
worker. A new start takes over a lock left behind: on Linux when the named
process has exited (checked through `/proc`), and on every system when a
background worker never took the lock within two minutes. On macOS and
Windows Crumb cannot tell whether a process is still running, so after a
crash there you delete the lock file yourself; the error message names it.

Loops need the native harness (`/config harness native`), because only it asks
Crumb before every tool call.

## What the loop does

1. **Checks the working tree.** It refuses to start when files outside
   `editable` have uncommitted changes (the spec file itself and `.crumb/` are
   ignored). Uncommitted changes to editable files are committed first, so a
   discarded experiment never loses your work.
2. **Switches to the research branch**, creating it if needed.
3. **Runs a baseline** of `run` on the current code. If the baseline prints no
   metric, the loop stops and tells you why: fix the command or the regex.
4. **Runs experiments**, one at a time. Each one is a fresh agent turn that
   gets the built-in `research-loop` skill, your instructions, the fixed rules,
   the current best and the last 15 results. The agent makes one change and
   ends its answer with a `DESCRIPTION:` line. Then:
   - no change to an editable file: discarded;
   - the command fails, times out or prints no metric: discarded, with the
     error noted;
   - the metric is strictly better than the best so far: the editable files are
     committed with the metric in the message, for example
     `research: val_bpb 0.9871 (was 0.9979), experiment 4: warmup 200 steps`;
   - otherwise: the editable files are restored from `HEAD`.
5. **Stops** at the first of: `max_experiments`, `max_hours`,
   `stop_after_no_improvement`, a stop request, Ctrl+C, three failed agent
   turns in a row, or a git error.
6. **Writes a summary**: the best metric, a table of kept changes and an ASCII
   sparkline of progress.

Commits on the research branch are unsigned, so an overnight loop never waits on
a passphrase prompt. Review the branch, then squash or re-sign what you keep.
The loop works in your checkout: it switches the branch there and leaves it on
the research branch at the end.

### Records

The loop keeps its records in `research/<branch>/` in the repository, which it
adds to `.git/info/exclude` so they are never committed:

- `results.tsv`: one row per run, with the columns `experiment`, `time`,
  `metric`, `status` (`baseline`, `kept` or `discarded`), `description` and
  `commit`. A missing metric or commit is `-`. A second loop on the same branch
  appends to it and continues the numbering.
- `summary.md`: written when the loop ends.

Live status is in `.crumb/research/status.json`.

## Safety

The loop does not turn approvals off. Nobody is there to answer a prompt, so each
request gets a fixed answer from the rules in the spec:

- **Reads** are allowed.
- **Writes** go through the usual write and edit tools, with their workspace
  path checks, and then a second check: a file that does not match `editable`
  is refused with a tool error that names the allowed files. `.git` and
  `.crumb` can never be editable, and neither can the spec or the loop's
  records.
- **The `run` command** is pre-approved for this loop only, as exactly that
  command. It runs in the agent sandbox, with the network off unless the spec
  says `network: true`. The loop runs it after each turn; the agent does not
  need to.
- **Everything else** that needs approval (other shell commands, background
  processes, network and MCP tools, helper agents, peer messages, GitHub
  writes) is denied. MCP servers are not started for loop turns.
- **The rules are fixed at start.** The spec is read once. If it changes during
  the run, the loop keeps the rules it started with and says so in its status
  and summary.

The experiment command runs with the same sandbox as other agent commands:
writes are limited to the repository, temporary folders and toolchain caches,
and credential stores are hidden. Network off blocks outgoing TCP on Linux 6.7
and later (Landlock) and all network use on macOS (Seatbelt). On older Linux
kernels and on Windows the network cannot be blocked, and where the sandbox is
not available the command runs unconfined.

The loop checks this when it starts and never claims more than the machine
enforces. The start message and `crumb research status` show one `network`
line: `off, enforced: …` when the sandbox blocks it, or
`off requested but NOT enforced: …` with the reason when it cannot. In the
second case the status notes and `summary.md` carry a warning, and the
experiment command can still reach the network. Set
`require_network_off: true` to make the loop refuse to start instead.
Localhost TCP counts as network on Linux, so a command that talks to a local
server needs `network: true`.

## Running karpathy/autoresearch with Crumb

[karpathy/autoresearch](https://github.com/karpathy/autoresearch) trains a small
language model for a fixed 5 minutes and reports `val_bpb` (validation bits per
byte, lower is better). The agent edits `train.py` only. Crumb's loop replaces
its `program.md` loop; you keep its setup.

1. Set it up once, with the network on, as its README describes:

   ```bash
   git clone https://github.com/karpathy/autoresearch
   cd autoresearch
   uv sync
   uv run prepare.py    # downloads the data and trains the tokenizer
   uv run train.py      # optional: check one run by hand
   ```

2. Add `research.md` in the repository root:

   ```markdown
   ---
   editable: [train.py]
   run: uv run train.py
   metric: '^val_bpb:\s+([0-9.]+)'
   goal: minimize
   timeout: 10m
   max_hours: 8
   stop_after_no_improvement: 25
   branch: research/val-bpb
   network: false
   ---

   Lower val_bpb on this training setup. Training always stops after 5
   minutes, so ideas compete on what they reach in that time. Anything in
   train.py is fair game: architecture, optimizer, hyperparameters, batch
   size, model size. Do not touch prepare.py or the evaluation.

   Prefer simple changes. A tiny gain that adds a lot of complicated code is
   not worth it; removing code for an equal result is a win. Keep memory use
   reasonable.
   ```

   `timeout: 10m` covers the 5 minutes of training plus startup and
   compilation. With the network off, `uv run` uses the environment that
   `uv sync` built; if it still tries to reach the network, use
   `run: uv run --offline train.py`.

3. Commit `research.md` (or leave it uncommitted; the loop ignores the spec
   file), then start the loop:

   ```bash
   crumb research run --background
   crumb research status
   ```

The upstream training code needs an NVIDIA GPU. Forks listed in its README run
it elsewhere; the same spec works with them, as long as `train.py` is the file
to change and it prints `val_bpb`:

- macOS: [miolini/autoresearch-macos](https://github.com/miolini/autoresearch-macos)
- macOS with MLX: [trevin-creator/autoresearch-mlx](https://github.com/trevin-creator/autoresearch-mlx)
- Windows: [jsegov/autoresearch-win-rtx](https://github.com/jsegov/autoresearch-win-rtx)
- AMD: [andyluo7/autoresearch](https://github.com/andyluo7/autoresearch)

Check each fork's README for its own setup and run commands, and adjust `run`
and `metric` if they differ. On Windows the network cannot be blocked, and the
agent sandbox is not available.

## The research-loop skill

Every loop turn includes the built-in `research-loop` skill: one small change
per experiment, read the results first, do not repeat discarded ideas, keep
changes reviewable, never touch files outside `editable`. It is off by default
for ordinary turns; turn it on with `crumb skill enable research-loop` if you
run experiments by hand.
