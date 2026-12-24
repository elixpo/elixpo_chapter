# Command-line reference

Every `crumb` command that runs from your shell. `crumb --help` (also `-h` or
`crumb help`) prints the short form. Commands that start with `/`, such as
`/jobs`, are typed inside the interactive terminal instead.

Commands act on the current folder: project settings live in `.crumb/agent.json`,
and Crumb creates `.crumb/` when it needs it. A command that fails prints the
reason to standard error and exits with a non-zero status.

| Command | What it does |
|---|---|
| [`crumb`](#crumb) | Start the interactive terminal |
| [`crumb exec`](#crumb-exec) | Run one agent request and exit |
| [`crumb skill`](#crumb-skill) | List, search, install and run skills |
| [`crumb auth`](#crumb-auth) | Sign in, check or sign out |
| [`crumb acp`](#crumb-acp) | Serve editors over the Agent Client Protocol |
| [`crumb mcp serve`](#crumb-mcp-serve) | Serve Crumb's tools over MCP |
| [`crumb mcp add`, `login`, …](#crumb-mcp-add-login-logout-list-enable-disable-remove) | Add remote MCP servers, sign in, and turn them on or off |
| [`crumb review export`](#crumb-review-export) | Export edit checkpoints as JSON |
| [`crumb completions`](#crumb-completions) | Print a shell completion script |
| [`crumb jobs`](#crumb-jobs) | List and start background jobs |
| [`crumb --version`](#crumb---version) | Print the version |

## `crumb`

Starts the interactive terminal. To continue a saved session:

```bash
crumb --resume <session-id>
```

`--resume=<session-id>` works too.

## `crumb exec`

Runs one request without the interactive terminal and prints the answer. It
calls a model, so it needs a provider.

```bash
crumb exec [--json | --stream-json] [--resume <session-id>] \
  [--model <provider>/<model>] \
  [--approvals always-ask|sensitive-only|full-access] [--] <request>
```

```bash
crumb exec -- "fix the failing test in crates/api"
```

`--json` prints one JSON object and `--stream-json` prints one JSON event per
line. `crumb exec --help` prints the usage line. See
[Use it from other agents](../../README.md#use-it-from-other-agents) for the
event types and for pointing a turn at another endpoint, and
[Environment variables](environment.md) for `CRUMB_EXEC_BASE_URL` and related
settings.

## `crumb skill`

With no operation, lists loaded and bundled skills:

```bash
crumb skill
```

| Operation | Arguments |
|---|---|
| `search` | `[query]` |
| `inspect` | `<publisher/name>[@version]` |
| `install` | `<publisher/name>[@version] [--scope project\|user]` |
| `enable`, `disable` | `<id>` |
| `run` | `<publisher/name>[@version] -- <task>` |
| `update` | `<publisher/name> [--scope project\|user]` |
| `rollback` | `<publisher/name> [--to <version>] [--scope project\|user]` |
| `remove` | `<publisher/name> [--scope project\|user]` |
| `doctor` | `[--scope project\|user]` |

There is no `list` or `help` operation; either one prints the usage text as an
error.

```bash
crumb skill search test
crumb skill inspect crumb/code-review
crumb skill enable performance-profile
crumb skill doctor --scope project
```

`search` prints matching skills without installing them, and `inspect` shows a
release's version, publisher, data flow and capabilities. `enable` and `disable`
take a bare skill id, as listed by `crumb skill`. `doctor` checks the recorded
installs. `run` needs an installed skill and calls a model:

```bash
crumb skill run crumb/code-review -- "review the last commit"
```

## `crumb auth`

```bash
crumb auth login
crumb auth status
crumb auth logout
```

`login` signs in to your crumb.elixpo account through the browser. `status`
reports what is connected, for example `Not signed in.` `logout` removes the
sign-in and the Pollinations connection from this computer. See
[Authentication](authentication.md).

## `crumb acp`

Runs Crumb as an [Agent Client Protocol](https://agentclientprotocol.com) agent
on standard input and output, for editors to start.

```bash
crumb acp [--approvals always-ask|sensitive-only|full-access]
```

See [In your editor](../../README.md#in-your-editor-agent-client-protocol).

## `crumb mcp serve`

Runs an MCP server on standard input and output, so another MCP client can use
Crumb's tools, including `crumb_agent`, which hands a whole task to Crumb. Tool
calls follow the approval settings of the current project.

```bash
crumb mcp serve
```

A client normally starts this itself. See
[Crumb MCP boundary](../development/mcp-boundary.md).

## `crumb mcp add`, `login`, `logout`, `list`, `enable`, `disable`, `remove`

Manage the project's remote MCP servers and their sign-ins. The same actions
are in the `/mcp` panel inside the terminal.

```bash
crumb mcp add <id> [<url>] [--scope <scope>]...
crumb mcp login <id>
crumb mcp logout <id>
crumb mcp list
crumb mcp enable <id>
crumb mcp disable <id>
crumb mcp remove <id>
```

`add` records the server in `.crumb/agent.json`. These ids need no URL:
`atlassian`, `cloudflare`, `context7`, `github`, `gitlab`, `huggingface`,
`linear`, `neon`, `notion`, `sentry`, `supabase` and `vercel`. Any other
server needs its Streamable HTTP URL. `--scope` replaces the scopes requested
at sign-in.

```bash
crumb mcp add notion
crumb mcp add github --scope repo --scope read:org --scope workflow
crumb mcp add internal https://mcp.example.com/mcp
```

`login` signs in. Most servers open the browser and return to Crumb. GitHub
prints a code and opens `github.com/login/device`; enter the code there and
approve Crumb. It asks for `repo` and `read:org` unless the server was added
with `--scope`. Tokens go to the system keyring, or to owner-only files under
`~/.crumb/mcp-oauth` where there is none, never to `.crumb/agent.json`.

```bash
crumb mcp login notion
crumb mcp login github
```

`logout` deletes the local token, and `list` shows each server, whether it is
enabled and whether it is signed in. `disable` keeps a server and its sign-in
but stops the agent from using it, and `enable` turns it back on; both apply
from the next request. `remove` deletes the server and its token.

```bash
crumb mcp list
crumb mcp disable sentry
crumb mcp remove internal
```

See [MCP connectors](../development/mcp-connectors.md).

## `crumb review export`

Prints the current project's edit checkpoints as JSON, for automation.

```bash
crumb review export all
crumb review export <id>
```

With no checkpoints, `all` prints `[]`. An unknown id fails with
`checkpoint <id> does not exist`.

## `crumb completions`

Prints a completion script for `bash`, `zsh`, `fish` or `powershell` (`pwsh`
works too).

```bash
crumb completions bash > ~/.local/share/bash-completion/completions/crumb
```

```powershell
crumb completions powershell | Out-String | Invoke-Expression
```

See [Terminal input and accessibility](../development/terminal-input.md) for the
other shells.

## `crumb jobs`

Works with the current folder's [background jobs](../development/background-jobs.md).
Jobs are created from the interactive terminal with `/jobs create` or
`/jobs schedule`.

```bash
crumb jobs list
crumb jobs tick
crumb jobs run <id>
```

`list` prints JSON without the request text (`[]` when there are no jobs). `tick`
starts the scheduled jobs that are due and prints how many it launched, for
example `launched 0 due jobs`. `run` claims and runs one due job, which calls a
model.

## `crumb --version`

```bash
crumb --version
```

Prints the version, for example `crumb 1.6.0`. `-V` does the same.
