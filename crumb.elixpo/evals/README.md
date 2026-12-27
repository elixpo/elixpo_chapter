# Agent evals

End-to-end checks that Crumb's agent finishes real tasks correctly and within
budget. Each scenario runs the real `crumb` binary in a fresh temporary
workspace with `crumb exec --json`, then grades only the outcome:

| Check | Meaning |
|---|---|
| `commands_succeed` | shell commands that must exit 0 afterwards (tests, the program) |
| `file_contains` | files that must exist and contain the given text |
| `files_absent` | paths that must not exist |
| `no_new_files` | the agent must not create files in the workspace |
| `answer_contains` / `answer_matches` / `answer_excludes` | the final answer's text |
| `max_tokens` | input plus output tokens the turn may spend |
| `max_rounds` | model requests the turn may make |

The workspace gets the built-in default config with full tool access, which is
safe only because it is a throwaway folder.

## Run

Scenarios call the configured provider (Pollinations by default) with your
credential, so a run spends real tokens.

```sh
cargo build --release -p crumb-cli
python3 evals/run.py                      # all scenarios
python3 evals/run.py --only fix-failing-test exact-count
python3 evals/run.py --keep               # keep workspaces for inspection
python3 evals/run.py --repeat 3           # run each scenario three times
```

Results go to `evals/results/<timestamp>.json` (ignored by git). Each file
records `crumb_version` (from `crumb --version`), `model`, `model_source`,
`commit`, `date` (UTC) and `repeat`, then totals (`runs`, `passes`, `tokens`)
and one entry per scenario with its `runs`, `passes`, `passed` (every run
passed) and an `attempts` list holding each run's answer, model, token use, and
failed checks.

Scenarios run with `crumb exec --stream-json`. When the build names the model
that answered in its `started` event, `model` lists those models and
`model_source` is `reported`; with older builds it is the configured text model
chain and `model_source` is `configured`.

One run is noisy: models vary between calls. Use `--repeat` to measure pass
rates; the token cap (`--max-total-tokens`, by default the sum of the scenarios'
`max_tokens` budgets for each repeat) covers the whole run.

## Model settings

`run.py` and `self.py` take the same options. Without them they use the
built-in config and Crumb's own "balanced" model pack picks the model, so
pass `--model` when benchmarking.

| Option | Sets |
|---|---|
| `--config FILE` | an `agent.json` with your own providers and models |
| `--model PROVIDER/MODEL` | the only text model |
| `--effort LEVEL` | reasoning effort |
| `--context-window N` | the model's context window, in tokens |
| `--max-output-tokens N` | the model's output limit |

`self.py` also takes `--max-steps`, `--max-tool-calls` and `--max-seconds`.
The built-in harness supports only OpenAI chat-completions providers.
Permissions in `--config` are replaced with full access.

```sh
python3 evals/run.py --model pollinations/openai/gpt-5.4-nano --effort high --repeat 3
```

## Compare two runs

```sh
python3 evals/compare.py evals/results/v1.9.0.json evals/results/v2.5.0-rc.1.json
```

prints both files' version, model and commit, then each scenario's pass rate
side by side and the totals over scenarios present in both. Result files from
before runs were stamped are read as one run each.

## Crumb on Crumb

`self.py` runs real issues of this repository, each in a fresh clone of `HEAD`,
and checks the change with `cargo fmt`, `clippy` and `test`.

```sh
python3 evals/self.py 567 542 519 581
```

The agent has full tool access and is not confined to the clone, so only run it
on a machine where that is acceptable. Only maintainer-written issues are
accepted. A pass means the checks succeeded, not that the patch is good: read
it before using it.

## Add a scenario

Create `evals/scenarios/<name>.json` with a `prompt`, the seed `files`, and at
least one outcome check. Optional `setup` shell commands run after the seed
commit, for scenarios that need git history. Prefer checks a script can verify (tests pass, exact
values) over answer wording.
