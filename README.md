<h1 align="center">
  <img src="crumb.elixpo/public/favicon.png" width="42" height="42" alt="Crumb panda" />
  <br />
  Crumb CLI
</h1>

<p align="center">
  <strong>Your terminal, with an agent that actually gets the work done.</strong>
</p>

<p align="center">
  Ask naturally. Keep using the commands you know. Stay in control.
</p>

<p align="center">
  <a href="https://crumb.elixpo.com">Website</a> ·
  <a href="https://crumb.elixpo.com/docs">Docs</a> ·
  <a href="https://github.com/elixpo/crumb.elixpo/issues">Ideas & feedback</a>
</p>

<p align="center">
  <a href="https://pollinations.ai/?ref=badge"><img src="https://raw.githubusercontent.com/pollinations/pollinations/main/packages/ui/src/brand/badge-made-with.svg" alt="Made with pollinations.ai" /></a>
</p>

<p align="center">
  <img src="docs/assets/crumb-demo.gif" alt="Crumb in a terminal: git log runs as usual, then Crumb answers plain-English questions about the project and its AGENTS.md, then cargo --version and /version run" width="100%" />
</p>

## Install

Linux and macOS:

```bash
curl --proto '=https' --tlsv1.2 -LsSf \
  https://raw.githubusercontent.com/elixpo/crumb.elixpo/main/install.sh | sh
```

Windows PowerShell:

```powershell
irm https://raw.githubusercontent.com/elixpo/crumb.elixpo/main/install.ps1 | iex
```

WinGet (Windows):

```powershell
winget install Elixpo.Crumb
```

WinGet updates go through Microsoft's review queue, so its version can trail
the latest release. Package pages:
[winget.ragerworks.com](https://winget.ragerworks.com/package/Elixpo.Crumb)
and [winstall.app](https://winstall.app/apps/Elixpo.Crumb).

Scoop (Windows):

```powershell
scoop bucket add elixpo https://github.com/elixpo/crumb.elixpo
scoop install elixpo/crumb
```

Homebrew (macOS and Linux):

```bash
brew tap elixpo/crumb https://github.com/elixpo/crumb.elixpo
brew install elixpo/crumb/crumb
```

Debian unstable:

```bash
sudo apt install crumb
```

The Debian package is built by Debian from source against Debian's own Rust
crates, so it can trail the latest release.

The installer downloads the matching GitHub Release asset, verifies its
SHA-256 checksum, and installs `crumb` into a user-owned directory. See the
[release process](docs/development/release-process.md) for version pinning,
signature verification, supported platforms, and uninstall instructions.

## The goal

Crumb turns the terminal into a capable teammate. Tell it what you want done, let it use the tools you approve, and get a clear report when the work is finished.

It is made for people who want the speed of an AI agent without giving up the control, familiarity, or power of their own terminal.

## What you can do

- Ask Crumb to investigate, build, fix, search, or explain.
- Use normal Bash, Zsh, and PowerShell commands as usual.
- Watch commands, file edits, progress, and results while Crumb works.
- Steer, pause, cancel, or continue a task at any time.
- Keep useful context across sessions without losing sight of what is stored.
- Add skills and connect services when you need them.
- Choose how much access Crumb has—and change it whenever you want.

Try requests like:

> Find out why the tests are failing, fix the problem, and tell me what changed.

> Check whether I am signed in to GitHub and show me the current branch.

> Research this error, compare the likely fixes, and apply the safest one.

## Clear while it works

Crumb keeps the important parts visible: what it is doing, which tools it is using, how long commands take, what files changed, and how much context has been used. Detailed tool output stays out of the way until you choose to open it.

When a task runs for more than a few seconds, Crumb asks your terminal for a desktop notification once it finishes or needs your approval, so you can switch away while it works. Kitty, iTerm2, WezTerm, Ghostty and foot show a notification; other terminals get the bell. Set `CRUMB_NOTIFICATIONS=off` to turn this off.

When the input box is empty, Crumb shows a likely next reply as grey text: after a failed command it offers to ask why, after the agent edits files it offers the project's test command, when the agent asks whether to go ahead it offers `yes, go ahead`, and after a command it offers what you usually run next. Press Tab to fill it in and Enter to send it. By default the suggestion comes from local rules and your history, never from a model, so it costs no tokens. Set `CRUMB_SUGGESTIONS=model` to also ask the active model for one when the rules have nothing after an agent turn: one small background request (the last exchange, truncated and with secrets redacted, about 24 output tokens) that `/cost` reports separately. Set `CRUMB_SUGGESTIONS=off` to turn suggestions off.

## You stay in charge

Crumb asks before sensitive actions, keeps permissions in your hands, and shows the exact command it wants to run. You can work in planning mode, approve one action at a time, or allow broader access for a trusted workspace.

On Linux, commands Crumb runs for you are also confined by the kernel (Landlock): they can read your system, except credential stores such as `~/.ssh`, `~/.gnupg` and `~/.config/gh`, and can only write inside the project, temporary folders and toolchain caches. Toolchain `bin` folders such as `~/.cargo/bin` and anything on your `PATH` stay read-only, so run `cargo install`, `npm install -g` and the like in your own shell. Unpacked dependency sources (`~/.cargo/registry`, `~/.cargo/git`, Go's module cache) are read-only too, because your own builds later run them: when the agent needs a new dependency, run `cargo fetch` or `go mod download` in your own terminal. Sandboxed commands on Linux cannot open Unix sockets either, so Docker, `systemctl` and `ssh-agent` need approval to run outside. Token variables such as `GH_TOKEN` are never passed to agent commands, in any mode. When a command you asked for really needs to write elsewhere, Crumb asks you to approve running just that command outside the sandbox. Your own shell commands are never sandboxed. Full-access mode, or `"permissions": {"sandbox": false}`, turns this off.

If an AI service is unavailable, your terminal still works.

## Make it yours

Use model packs for different kinds of work, add focused [skills](https://crumb.elixpo.com/skills), install [plugins](https://crumb.elixpo.com/plugins), and connect outside services through [connectors](https://crumb.elixpo.com/connect).

Crumb follows your project's `AGENTS.md`, the instruction file other coding agents read too, and falls back to `CLAUDE.md`. It reads them from the repository root down to the folder you are working in, so a nested file can refine the project-wide one. These files guide how Crumb works; they never grant it permissions.

## Use it from other agents

Claude Code, Codex, and other agents can hand Crumb a whole task. In Claude Code:

```text
/plugin marketplace add elixpo/crumb.elixpo
/plugin install crumb@elixpo
```

Other agents can use the [Crumb skill and MCP server](integrations/claude-code/README.md) directly.

Programs that run Crumb as a harness can follow a turn live:

```bash
crumb exec --stream-json -- "fix the failing test in crates/api"
```

Each line on stdout is one JSON event. `started` comes first, with the
`session_id`, the `model` and `protocol: 1`. Then come `text`, `reasoning`,
`tool_started`, `progress`, `sources` (the pages a web tool used),
`tool_finished` (with a short `detail` such as `exit 1`), `tool_output`
(size only, never the contents), `file_changed`, `artifact` (an HTML or SVG
file written), `asset` (a media file written), `approval_required`, `usage`
and `status`. Tool events carry the call's `id`. `result` is always last,
also after a failure or Ctrl+C: it carries `session_id`, `response`,
`finish_reason`, `outcome` (`completed`, `cancelled`, `limit` or `failed`)
and `usage`, the same fields `crumb exec --json` prints. Errors also go to
stderr with a non-zero exit status. The [headless mode
docs](https://crumb.elixpo.com/docs/exec#json) list every field.

Continue a session with `--resume <session_id>` (the id from the `started`
or `result` event, or `--json` output), and pick a configured model for one turn with
`--model <provider>/<model>`; neither changes `.crumb/agent.json`.

### In your editor (Agent Client Protocol)

`crumb acp` runs Crumb as an [Agent Client Protocol](https://agentclientprotocol.com)
agent, so editors such as Zed can use it as their coding agent. In Zed, add it
to `settings.json`:

```json
{
  "agent_servers": {
    "Crumb": {
      "type": "custom",
      "command": "crumb",
      "args": ["acp"],
      "env": {}
    }
  }
}
```

Crumb's text, reasoning and tool calls (with their output) stream into the
editor, approvals appear there as permission prompts, and sessions can be
listed, resumed and loaded. Loading a session replays its saved conversation
(your requests and Crumb's replies, already redacted) into the editor; tool
calls are not replayed. The same session continues in the terminal with
`crumb --resume <session-id>`. The editor can switch the session's permission
mode (default, accept edits, plan: the modes Shift+Tab cycles in the
terminal), the text model or model pack, and the reasoning effort; model and
effort belong to that session, as with `/model use` and
`/effort use`. The agent's task list shows as the editor's plan, and your
[custom commands](docs/guides/custom-commands.md) are offered as `/` commands.
Add `--approvals always-ask|sensitive-only|auto|full-access`
to `args` to override the workspace's approval policy. Crumb speaks ACP v1;
image and audio prompts, and MCP servers offered by the editor, are not
supported yet.

To run a turn against any OpenAI-compatible endpoint, such as a harness
runner's local relay, set `CRUMB_EXEC_BASE_URL` (and `CRUMB_EXEC_API_KEY` if
it needs a key; `CRUMB_EXEC_PROTOCOL=openai_responses` for the Responses API)
and pass `--model exec/<model-id>`. The key is read from the environment when
the request is sent and is never written to config, sessions or logs.
Whoever launches Crumb can set the turn's approval policy with
`--approvals always-ask|sensitive-only|auto|full-access`; the model cannot change it.

To have Crumb answer issue and pull request comments that mention `@crumb`,
add the [Crumb GitHub Action](docs/guides/github-action.md)
(`integrations/github-action`). It runs read-only by default, answers only
trusted commenters, and opens a draft pull request when edits are allowed.

## Build from source and warm-up (no keys)

<!-- Commands match .github/workflows/ci.yml (jobs "quality" and "test"). -->

You need stable Rust 1.95 or newer with clippy and rustfmt (see
[`rust-toolchain.toml`](rust-toolchain.toml)). CI runs the tests
on Linux, macOS and Windows; `scripts/test-install.sh` needs a POSIX shell
(use WSL or Git Bash on Windows). No Elixpo keys or AI provider account are
needed. On Linux, also install the libseccomp headers (`libseccomp-dev`, or
`libseccomp-devel` on Fedora).

```bash
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
scripts/test-install.sh
cargo test --workspace --all-targets
```

**What works:** formatting, lints, the installer test and the full workspace
test suite. Tests use the built-in mock LLM provider, so they never call a
model. **What is skipped:** `evals/` needs a provider key and is not part of
the warm-up; the website in `crumb.elixpo/` is not needed. **Expected
result:** every command exits with status 0. If something asks you for a
secret, open an issue instead of working around it.

## Development notes

- [docs/reference/cli.md](docs/reference/cli.md)
- [docs/reference/environment.md](docs/reference/environment.md)
- [docs/development/mcp-boundary.md](docs/development/mcp-boundary.md)
- [docs/development/account-connector.md](docs/development/account-connector.md)
- [docs/development/provider-configuration.md](docs/development/provider-configuration.md)
- [docs/development/agent-foundation.md](docs/development/agent-foundation.md)
- [docs/development/release-process.md](docs/development/release-process.md)

## Configuration and access

This repository keeps configuration encrypted with SOPS. Applicants do not need
any keys: setup, tests and warm-up tasks run locally without decrypting
configuration. Once accepted, contributors receive SOPS access scoped to their
work (for example integration tests or staging), revoked when the programme
ends. Do not try to decrypt or commit configuration; if setup asks for a
secret, open an issue.

## License

Crumb's code is licensed under the [MIT License](LICENSE). Visual assets under
`crumb.elixpo/public/` are licensed under [CC-BY-4.0](LICENSES/preferred/CC-BY-4.0).
The Elixpo and Lumi names and marks are covered by [`TRADEMARKS.md`](TRADEMARKS.md).
## Google Summer of Code 2027

Elixpo is applying to be a mentoring organisation for Google Summer of Code
2027 (organisation applications run 18 January – 2 February 2027). Crumb hosts
one project idea, final since 21 December 2026:

| Idea | Size | Difficulty | Mentors (primary / backup) | Idea issue |
| --- | --- | --- | --- | --- |
| [Crumb Sandbox: one policy for everything an agent runs](https://gsoc.elixpo.com/ideas/crumb-sandbox/) | 175 h (350 h extended) | Hard | [Ayushman Bhattacharya](https://github.com/Circuit-Overtime) / [Vivek Yadav](https://github.com/ez-vivek) | [#326](https://github.com/elixpo/crumb.elixpo/issues/326) |

Each idea is split into milestone issues labelled
[`gsoc-2027-locked`](https://github.com/elixpo/crumb.elixpo/issues?q=label%3Agsoc-2027-locked).
They are reserved for the contributor selected for that idea, so please don't
open implementation pull requests for them before the programme. Design
questions and proposal drafts are welcome on the idea issue. To get to know the
codebase now, take an [open, unassigned `warm-up` issue](https://github.com/elixpo/crumb.elixpo/issues?q=is%3Aissue+is%3Aopen+label%3Awarm-up+no%3Aassignee).

**How to start**

1. Read the idea page and the programme site at [gsoc.elixpo.com](https://gsoc.elixpo.com).
2. Build Crumb from source and run the checks in [Build from source and warm-up](#build-from-source-and-warm-up-no-keys).
3. Read [Input namespaces and connectors](docs/product/input-namespaces-and-connectors.md) and the [MCP boundary](docs/development/mcp-boundary.md), plus the connector planning issues [#29](https://github.com/elixpo/crumb.elixpo/issues/29), [#30](https://github.com/elixpo/crumb.elixpo/issues/30) and [#31](https://github.com/elixpo/crumb.elixpo/issues/31).
4. Pick a small issue from the [issue tracker](https://github.com/elixpo/crumb.elixpo/issues) to learn the codebase and review process.

**Configuration and access:** no keys are needed to apply; see [Configuration and access](#configuration-and-access) above.

Questions about an idea go to its Discussions thread ([Crumb Sandbox](https://github.com/orgs/elixpo/discussions/94));
programme questions to **gsoc@elixpo.com**. For quick help, join the
[Elixpo Discord](https://discord.gg/j22vEqEy4b).

_Google Summer of Code is a programme of Google LLC; Elixpo is applying as a mentoring organisation and is not affiliated with or endorsed by Google._

<p align="center">
  <img src="crumb.elixpo/public/icon-192.png" width="96" height="96" alt="Crumb app icon" />
</p>

<p align="center">
  <img src="crumb.elixpo/public/pollinations-favicon.png" width="18" height="18" alt="" />
  Powered by <a href="https://pollinations.ai">Pollinations</a> · Built by <a href="https://elixpo.com">Elixpo</a> for people who live in the terminal.
</p>
