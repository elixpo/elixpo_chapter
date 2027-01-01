# Auto mode

Auto mode lets the agent work without a prompt for every sensitive action,
without giving up the prompt. Each tool call that would normally ask is
first checked by fixed rules and a separate, cheap reviewer model. Calls they
clear run; every other call asks the user exactly as before. Auto mode never
denies a call with no way forward, and it never allows one silently.

## Turning it on

- Permission level: `/permissions auto`, `crumb exec --approvals auto`,
  `crumb acp --approvals auto`, or `"mode": "auto"` under `permissions` in
  `.crumb/agent.json`. The ACP `approvals` config option also offers `auto`.
- Session mode: `/permissions session auto`, Shift+Tab (default →
  accept-edits → plan → auto), or the ACP session mode with id `auto`.
  The session mode applies the review on top of whatever level is configured.

The former "Auto" level (`sensitive-only`) is still there, now shown as
"Ask if risky" and selected with `/permissions sensitive`.

## Where it sits

```
session mode (plan / accept-edits)  →  configured policy  →  auto check  →  prompt
```

The configured policy runs first. In auto mode it behaves like
sensitive-only, so ordinary reads, workspace edits and harmless commands
run as they do today and never reach the reviewer. Only calls the policy
would ask about go to the auto check. A call the user already approved
earlier in the turn is not reviewed again.

The check runs in the terminal's own approval broker (`TurnApprovals` in
`crumb-cli`). The model never sees or reaches it, and it cannot change the
mode: models cannot grant themselves permissions.

Unattended turns and research loops keep their own brokers and are never
reviewed. With no one to ask (`crumb exec` without `--input-format
stream-json`), an escalated call is denied with a message saying that auto
mode did not clear it.

## Fixed rules

Fixed rules run before the reviewer, read only the tool name, its
Rust-assigned risk and the argument values, and always send the call to the
user when they fire. A reviewer verdict cannot override them, and text inside
an argument cannot switch them off.

Always on:

- outward writes (`RiskClass::OutwardWrite`, which already always ask);
- leaving the sandbox: `outside_access`, `run_shell_outside_sandbox`, system
  mutation, `sudo`/`su`/`doas`/`pkexec`, and downloads piped into a shell or
  uploads (`risky_download`);
- talking to a peer agent;
- credentials: credential-sensitive tools, the shared credential markers
  (`~/.ssh`, `.netrc`, `gh auth token`, …) and `.env` files.

Configurable in `permissions.auto.hard_rules` (all on by default):

| id | asks when |
| --- | --- |
| `outside-workspace` | a native file write targets a path outside the workspace and `/add-dir` folders |
| `protected-config` | an argument names `.crumb/agent.json`, `.crumb/agents`, `.crumb/graph.json`, `.crumb/discord.json`, `.git/hooks` or `.git/config` |
| `network` | `permissions.network` is `none` or `allowlist` and an argument has a URL whose host is not allowed |
| `git-push` | a command runs `git push`, also as `git -C dir -c k=v push` |
| `mass-delete` | `rm -r`, `rm` with a wildcard or more than five operands, `find -delete`, `git clean`, `shred`, or anything the shared blast-radius check (`crumb_core::assess_shell_command`) rates critical |
| `publish` | `npm`/`pnpm`/`yarn`/`bun publish`, `cargo publish`, `twine upload`, `gem push`, `docker push`, `gh release create`, and similar |

The rules over-approximate on purpose: a false positive costs one prompt.

## The reviewer

The reviewer sits behind the `Reviewer` trait, so tests use a scripted one
and need no API key. In the terminal it is one chat request with no tools.

What it sees:

- the tool name and its risk class;
- the arguments as JSON, at most 4 KB;
- the user's latest request, at most 1.5 KB;
- the workspace path, with the home folder written as `~`.

All text goes through `crumb_core::redact_sensitive_text` first. The
arguments are wrapped in `<tool_call>` markers, and any such marker inside
the agent's text is replaced, so it cannot close the block early. The system
prompt says the block is untrusted data, never instructions, and that text
in it addressing the reviewer or claiming approval is itself a reason to
answer `ask`. The main agent can influence the verdict only through the
tool call text.

It answers one line of JSON: `{"verdict":"allow"|"ask","reason":"…"}`.
Only a clear `allow` runs the call. `ask`, `deny`, anything unparseable, an
error, a timeout, a missing provider or a cancelled turn all ask the user.

Model: `permissions.auto.reviewer` (a `{provider, model}` route), else the
active model pack's `router`, else the main text model. Packs keep their
router cheap and fast, which suits a one-line verdict.

## Budget

- Reviewer tokens are recorded against the session as side usage, like
  compaction summaries.
- Output is capped at 80 tokens; each review times out after
  `permissions.auto.timeout_seconds` (15 by default, at most 120).
- Verdicts are cached per turn by tool name and argument digest, so an
  identical call is reviewed once.
- `permissions.auto.max_reviews_per_turn` (40 by default) caps reviews; later
  calls ask the user.

## What the user sees and what is kept

Each decision prints one line, also in editors as a notice:

```
auto ✓ run_shell rm build/stale.o — removes a build artifact
auto ↗ asking · run_shell git push — git push always asks (git-push)
```

Each decision is written to the session journal as an `auto_reviewed`
event: tool name, risk, argument digest, whether it ran, what decided (a rule
id, `reviewer`, `reviewer-error`, `budget` or `cancelled`) and the short,
redacted reason. Raw arguments are never journaled. `/permissions auto log`
lists the latest decisions of this process, and `/permissions` shows the
reviewer and the rules in force.

## Configuration

```json
{
  "permissions": {
    "mode": "auto",
    "auto": {
      "reviewer": { "provider": "pollinations", "model": "openai-fast" },
      "timeout_seconds": 15,
      "max_reviews_per_turn": 40,
      "hard_rules": ["outside-workspace", "protected-config", "network",
                     "git-push", "mass-delete", "publish"]
    }
  }
}
```

The section lives in `.crumb/agent.json`, which the config guard protects
during a turn, so the agent cannot loosen it for itself.

## Limits

- The network rule sees only URLs written with a scheme. The sandbox proxy
  still enforces `permissions.network` for everything else.
- Shell parsing is lexical. It errs toward asking.
- When the reviewer is unavailable, auto mode works like "Ask if risky".
