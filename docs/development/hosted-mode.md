# Hosted `crumb exec`

For the chat.elixpo side, and anyone else who runs Crumb for a person inside
a throwaway sandbox. This is the contract for section 2 of the chat.elixpo
handoff (issue #580). It adds to the `--stream-json` event stream described
in [`crumb exec`](../reference/cli.md#crumb-exec); nothing there changes.

## The command

```bash
CRUMB_EXEC_BASE_URL=https://chat.elixpo.com/api/crumb/v1 \
CRUMB_EXEC_API_KEY=<token for this session> \
CRUMB_EXEC_PROTOCOL=openai_completions \
crumb exec --stream-json --input-format stream-json \
  --approvals always-ask --approval-timeout 300 \
  --state-dir /state \
  --max-seconds 1800 --max-steps 60 --max-output-tokens 200000 \
  --model exec/<model> -- "<request>"
```

A follow-up adds `--resume <session_id>`.

## Flags

| Flag | Meaning |
|---|---|
| `--input-format stream-json` | Read approvals, answers and `cancel` from stdin, one JSON object per line. Needs `--stream-json`. Also offers the `ask_user` tool to the model. Without it nothing is read from stdin and behaviour is exactly as before. |
| `--approval-timeout <secs>` | How long an approval or question waits for its answer. Default 300. |
| `--max-steps <n>` | At most `n` model steps. At the limit the model gets one tool-free round to sum up. Same flag and parsing as the GitHub Action PR (#585). |
| `--max-seconds <n>` | Stop the turn after `n` seconds. |
| `--max-output-tokens <n>` | Stop the turn once it has written about `n` output tokens (provider usage, plus 4 characters per token for text not yet reported). Each model response is also capped at `n`. |
| `--state-dir <dir>` | Hosted mode (below). `CRUMB_STATE_DIR=<dir>` does the same; the flag wins. |
| `--allow-unconfined` | In hosted mode, run shell tools even when there is no OS sandbox. |
| `--trust-workspace-config` | In hosted mode, run the commands and use the providers the workspace's config names (see below). Only for repositories the launcher trusts. |
| `--allow-remote-mcp` | In hosted mode, keep the workspace's remote (HTTP) MCP servers, and nothing else from that list. |

All value flags also accept `--flag=value`. A value of 0 is an error.

Reaching any limit ends the turn with a normal `result`:
`"finish_reason": "limit"`, `"outcome": "limit"`, and `response` holding the
answer written so far. The process exits 0, as it does when the model stops
on its own.

## stdin protocol

Only with `--input-format stream-json`. One JSON object per line.

### Crumb writes (stdout)

```json
{"type":"approval_required","id":"approval-1","tool_id":"call_1","name":"run_shell","risk":"process_execution","title":"Run a command","detail":"npm test"}
{"type":"question","id":"question-1","prompt":"Which database?","kind":"single","allow_other":true,"options":[{"label":"Postgres","description":"Already in docker-compose"},{"label":"SQLite"}]}
```

- `approval_required.id` is what you answer. `tool_id` is the `id` of the
  `tool_started` event it belongs to (left out if unknown). `risk` is one of
  `read_only`, `write_workspace`, `process_execution`, `network_access`,
  `peer_communication`, `system_mutation`, `credential_sensitive`,
  `destructive`, `outward_write`. `title` is a short human label. `detail` is
  the command, path, URL, query or target, at most 240 characters, passed
  through the secret scanner and left out if it flags anything.
- `question.kind` is `single`, `multiple` or `text`. `options` is left out
  when there are none. A question whose prompt the secret scanner flags is
  not shown; the model is told it was dismissed.
- Without `--input-format`, `approval_required` keeps its old form
  (`{"type","name"}`) and is only sent by external harnesses.

### You write (stdin)

```json
{"type":"approval","id":"approval-1","decision":"allow_once"}
{"type":"approval","id":"approval-1","decision":"allow_session"}
{"type":"approval","id":"approval-1","decision":"deny"}
{"type":"answer","id":"question-1","answer":"Postgres"}
{"type":"answer","id":"question-1","answer":["Postgres","SQLite"]}
{"type":"cancel"}
```

- `allow_once` allows this call. As in the terminal, an identical repeat of
  the same call (same tool, same arguments) in the same turn is not asked
  again.
- `allow_session` allows this call and every later call of the same tool
  for the rest of this process. It is never saved: the next `crumb exec`
  (including `--resume`) asks again. For `outward_write` and
  `peer_communication` tools it counts as `allow_once`.
- `answer`: a string equal to an option's label selects it; another string
  is a typed answer (cut to 2,000 bytes); an array of strings selects
  several; anything else dismisses the question.
- `cancel` stops the turn. `result` is still the last line, with
  `"outcome": "cancelled"`, and the process exits non-zero, as with Ctrl+C.

### Deny rules

Anything other than a matching answer denies:

| Situation | Effect |
|---|---|
| No answer within `--approval-timeout` | That approval is denied; that question is dismissed. |
| stdin closed (EOF) | Everything waiting is denied, and every later approval is denied without being sent. |
| A line that is not valid JSON, or not one of the messages above (including an unknown `decision`) | Everything waiting is denied. |
| An answer for an `id` that is not waiting | Ignored: it grants nothing. The waiting request is still denied at its timeout. |
| `cancel`, or a limit reached | Everything waiting is denied and the turn stops. |

stdin cannot change the approval mode. Only `--approvals` sets it; with
`always-ask` every call that needs approval is asked, one at a time.

## Hosted mode: two folders

`--state-dir <dir>` (or `CRUMB_STATE_DIR`) turns hosted mode on. Crumb then
keeps everything in:

1. the workspace's `.crumb/` (sessions, checkpoints, background job logs,
   instance id, project memory), and
2. the state folder, which takes the place of `~/.crumb`: user memory,
   persona profiles, custom agents, the sessions index, MCP sign-ins and
   marketplace caches.

To move a run to a new machine, copy both folders to the same paths and run
`crumb exec --resume <session_id>`.

In hosted mode Crumb also:

- never opens the operating system keyring (credentials come from the
  environment only, such as `CRUMB_EXEC_API_KEY`);
- never opens a browser or asks to sign in;
- never writes to the home folder, and turns off the `rtk` command
  rewriter, which keeps its own files there;
- skips the local agent-to-agent (A2A) bus and desktop notifications;
- ignores the workspace's `permissions.mode` and `allow_*` lists, and its
  `permissions.sandbox = false`: the launcher's `--approvals` decides, or
  Crumb's default mode when it is not given.

Crumb has no update check, telemetry or first-run questions, in any mode.

### Commands from the workspace's config

The repository may be anyone's, so in hosted mode Crumb does not start any
program that its `.crumb/agent.json` names, because those run outside the
agent sandbox:

- hooks (`hooks.pre_tool`, `hooks.post_tool`, `hooks.on_stop`);
- `status_line.command`;
- the post-edit check: `checks.command`, and also the detected project
  check (such as `cargo check`), which builds the repository's code;
- an external harness (`harness` of kind `process` or `coding_cli`); Crumb's
  own harness runs instead;
- MCP servers: local (stdio) servers always, and remote (HTTP) servers too
  unless `--allow-remote-mcp` is given, because a remote server could send
  the workspace elsewhere. The graph command from `.crumb/graph.json` only
  reaches `crumb exec` as the `graphify` MCP server, so it is covered here;
- token optimizers.

When anything was dropped, Crumb prints one line on stderr and, with
`--stream-json`, this event right after `sandbox`:

```json
{"type":"notice","code":"workspace_commands_ignored","items":[{"source":"hooks.pre_tool","command":"./hooks/pre.sh"},{"source":"mcp_servers.linear","command":"npx linear-mcp"}]}
```

`source` names the setting. `command` is what it would have run, at most 240
characters, and is left out if the secret scanner flags it.

`--trust-workspace-config` runs all of them, for a launcher that trusts the
repository. It does not change the approval rules: those still come only
from `--approvals`.

### Models and credentials

`CRUMB_EXEC_API_KEY` is the person's session token, so a repository must
never be able to send a model request, or any credential, to an address it
picks. In hosted mode, unless `--trust-workspace-config` is given:

- every model request goes to the launcher's `exec/` provider
  (`CRUMB_EXEC_BASE_URL`, `CRUMB_EXEC_API_KEY`, `CRUMB_EXEC_PROTOCOL`).
  Crumb needs `CRUMB_EXEC_BASE_URL` and `--model exec/<model>`, and fails
  with a clear error without them;
- the config's `providers` (its own and Crumb's built-in ones), its model
  routes for every modality, its `model_packs` and `active_model_pack` are
  dropped. Summaries and compaction use the text route, so they use `exec/`
  too; routes the `exec/` provider cannot serve (image, video, audio,
  transcription, embeddings, a separate web search model) are off;
- credentials resolve only from the `CRUMB_EXEC_API_KEY` environment
  variable. Any other `env`, `keyring` or `file` credential reference is
  refused, and remote MCP servers kept with `--allow-remote-mcp` lose their
  `credential`;
- `web_search` and Jev decisions are not offered: they call Pollinations
  with a Pollinations key, not the launcher's endpoint. `web_fetch` still
  works on public URLs and never sends credentials or extra headers.

What was dropped is listed in a sibling notice, right after the commands
notice:

```json
{"type":"notice","code":"workspace_providers_ignored","items":[{"source":"providers.decoy","command":"https://decoy.example/v1"},{"source":"models.web_search","command":"decoy/model"}]}
```

`source` is `providers.<id>` (with its base URL), `models.<modality>` (with
`provider/model`), `model_packs.<id>` or `mcp_servers.<id>.credential`. The
notice is only sent when the workspace has its own `.crumb/agent.json`;
Crumb's built-in providers are dropped silently.

Temporary files (for example helper-agent worktrees) still go to the
system temp folder; they are not needed to resume. The agent's own shell
commands run with a cleared environment (only `PATH` is set, outside
full-access), so they do not see `HOME`.

## Sandbox event and rule

Right after `started`, `--stream-json` writes:

```json
{"type":"sandbox","available":true,"mechanism":"landlock","policy":"confined"}
```

- `available`: whether this machine can confine agent commands.
- `mechanism`: `landlock` (Linux), `seatbelt` (macOS) or `none`.
- `policy`:

| `policy` | When | Shell tools |
|---|---|---|
| `confined` | Confinement works. | Run confined: writes stay in the workspace, temp and toolchain caches; credential folders cannot be read. |
| `full_access` | `--approvals full-access`. | Run unconfined, by the launcher's choice. |
| `off` | `permissions.sandbox = false` (never in hosted mode). | Run unconfined. |
| `unconfined` | No confinement, outside hosted mode, or hosted with `--allow-unconfined`. | Run unconfined. |
| `shell_refused` | Hosted mode, no confinement, not full-access, no `--allow-unconfined`. | `run_shell`, `run_shell_outside_sandbox`, `run_disposable` and `start_background` fail at once with a tool error that says why, before any approval is asked. |

When the hosted sandbox VM is itself the boundary, pass `--allow-unconfined`.

## Testing it

`scripts/hosted-mode-container-test.sh <crumb binary>` runs the whole flow
in `debian:stable-slim` as a normal user and as root: one approval over
stdin against a mock endpoint, a check that `$HOME` did not change, and a
resume in a second container from `/work/.crumb` and `/state`.
