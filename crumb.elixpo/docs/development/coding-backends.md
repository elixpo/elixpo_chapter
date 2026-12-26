# Coding-agent backends

Crumb treats installed coding-agent CLIs as optional, replaceable Harness
backends. Discovery only checks the configured executable on the local `PATH`;
it never starts a process or contacts a provider during terminal startup.

Selection is intentionally strict. A coding CLI configuration must contain one
text route and matching capability metadata for that exact provider, model, and
effort. Multiple text routes are rejected instead of becoming a fallback chain.

```json
{
  "harness": {
    "kind": "coding_cli",
    "backend": "codex",
    "command": "codex",
    "capabilities": [
      {
        "provider": "openai",
        "model": "your-explicit-model",
        "reasoning_efforts": ["low", "medium", "high"]
      }
    ]
  },
  "models": {
    "text": [
      {
        "provider": "openai",
        "model": "your-explicit-model",
        "effort": "medium"
      }
    ]
  }
}
```

Use `"backend": "claude"` with an explicit Claude model and its supported
efforts for Claude Code. Use `"backend": "opencode"` for OpenCode: the route's
provider and model become OpenCode's `provider/model`, and an effort becomes
its `#variant` suffix, so declare only variants the model offers. Credentials remain owned by the selected CLI through
its environment or credential store; they are not fields in `agent.json`.

Each invocation receives Crumb's stdio MCP server (`crumb mcp serve`) as its
only MCP server. Who owns tool execution depends on the backend:

- **Claude Code and OpenCode** run with their own tools off (Claude:
  `--tools ""` with strict inline MCP config; OpenCode: every non-`crumb_*`
  tool denied). They work only through Crumb's tools, which run under Crumb's
  sandbox.
- **Codex** ignores ambient user configuration and gets the same server
  through per-invocation overrides, but **keeps its own shell tools**. Those
  run under Codex's sandbox (`read-only`, or `workspace-write` when
  `write_file` is granted in auto mode), not Crumb's.
- **Approvals:** `crumb mcp serve` cannot prompt, so a Crumb tool call that
  needs approval is denied unless `.crumb/agent.json` already grants it.
- **Post-edit checks and hooks** do not run; they are attached to the native
  harness only.

Crumb still owns cancellation and output filtering for every backend. See
[What Crumb protects when another agent does the work](../guides/dogfooding.md#what-crumb-protects-when-another-agent-does-the-work).

OpenCode runs through `opencode run --format json --standalone --archived`
with the request on stdin. Its configuration is passed per invocation through
`OPENCODE_CONFIG_CONTENT`: every OpenCode tool is denied and only Crumb's MCP
tools (`crumb_*`) are allowed, with Code Mode off. `OPENCODE_CONFIG_DIR`
points at an empty directory created for the run and removed afterwards, so
the user's global OpenCode configuration and plugins are not loaded; provider
logins stored in OpenCode's data directory still work. Project configuration,
Claude Code configuration and auto-update are disabled for the run. A private
`--standalone` server is required, because OpenCode's shared background
service would ignore the per-run configuration. Plan mode selects OpenCode's
`plan` agent, and Crumb's step limit becomes the `steps` limit of both agents.
A system-wide `/etc/opencode/opencode.json` still applies, as it is under the
machine administrator's control. Errors surface only OpenCode's error category, such as
`provider.free-limit`, never its message or the provider's response.

Codex runs through its documented non-interactive `exec` surface with JSONL
output, ephemeral session storage, an explicit sandbox, ignored ambient config
and rules, and per-invocation MCP overrides. See the
[official Codex command reference](https://developers.openai.com/codex/cli/reference).

`/doctor` reports the selected backend, local executable availability, exact
model and effort, and optimizer status without contacting a provider.

Capability values should follow the current provider documentation because
effort support varies by model:

- [OpenAI models](https://developers.openai.com/api/docs/models)
- [Claude Code CLI reference](https://code.claude.com/docs/en/cli-usage)
- [OpenCode CLI](https://opencode.ai/docs/cli/) (`opencode models` lists the
  exact identifiers)

## Isolated smoke test

The checked-in [Codex](../examples/agent-config-codex.json),
[Claude](../examples/agent-config-claude.json) and
[OpenCode](../examples/agent-config-opencode.json) examples use plan mode and do
not replace the repository configuration. Copy one into a temporary workspace:

```bash
mkdir -p /tmp/crumb-coding-smoke/.crumb
cp docs/examples/agent-config-codex.json /tmp/crumb-coding-smoke/.crumb/agent.json
cd /tmp/crumb-coding-smoke
/path/to/crumb
```

Run `/doctor`, then submit a plain-language request. Change the example model
and its declared effort metadata together when the provider account supports a
different exact model.
