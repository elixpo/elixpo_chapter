# Environment variables

This page lists every `CRUMB_*` environment variable that Crumb's non-test
code reads or sets. Each entry gives what it does, the values it accepts, the
default, and the file that reads it.

Variables in the "Set by Crumb" section are written by Crumb for child
processes. You do not set them yourself.

## Variables you can set

### Display and terminal

| Variable | What it does | Accepted values | Default | Read in |
| --- | --- | --- | --- | --- |
| `CRUMB_FULLSCREEN` | Turns the alternate-screen (full-screen) view off when set to an off value. | `0`, `off`, `false`, `no` (case-insensitive, surrounding whitespace ignored) run inline. Any other value, blank or unset, uses the full-screen view. | On. Screen-reader mode always runs inline. | `crates/crumb-cli/src/main.rs` (`fullscreen_requested`) |
| `CRUMB_INLINE` | Forces the inline view, in the terminal's scrollback. When it is set to anything, including an empty value, it wins over `CRUMB_FULLSCREEN`. | Any value. Only whether it is set matters. | Unset. | `crates/crumb-cli/src/main.rs` (`fullscreen_requested`) |
| `CRUMB_DISCORD` | Keeps the Discord background job from starting in this terminal session. | `0`, `off`, `false` or `no` (case-insensitive, surrounding whitespace ignored) keeps it off. | The job starts when a bot token is stored and `discord.autostart` is on. | `crates/crumb-cli/src/discord/shell.rs` (`disabled_by_environment`) |
| `CRUMB_DISCORD_RELAY_URL` | Overrides the Discord relay URL (`discord.relay_url`) for per-user routing. | An `https` URL, or `http` to `localhost` for local development. | Unset: `discord.relay_url`, else the built-in placeholder. | `crates/crumb-cli/src/discord_relay/mod.rs` (`RelaySettings::socket_url`) |
| `CRUMB_NOTIFICATIONS` | Turns the end-of-task terminal notification off. | `0`, `off`, `false` or `no` (case-insensitive, surrounding whitespace ignored) disables it. Any other non-empty value, blank, or unset leaves it on. | On. | `crates/crumb-cli/src/notify.rs` (`sequence`) |
| `CRUMB_PLAIN` | Plain output: no color and no rich rendering. Crumb also goes plain on its own when it is not attached to a terminal. | Any non-empty value except `0`, `off`, `false` or `no` (case-insensitive, surrounding whitespace ignored). Blank or unset leaves it off. | Off. | `crates/crumb-ui/src/lib.rs` (`UiSettings::from_environment`) |
| `CRUMB_SCREEN_READER` | Screen-reader output: plain text, reduced motion and no startup branding. | Any non-empty value except `0`, `off`, `false` or `no` (case-insensitive, surrounding whitespace ignored). Blank or unset leaves it off. | Off. | `crates/crumb-ui/src/lib.rs` (`UiSettings::from_environment`) |
| `CRUMB_REDUCED_MOTION` | Reduces animation. | Any non-empty value except `0`, `off`, `false` or `no` (case-insensitive, surrounding whitespace ignored). Blank or unset leaves it off. | Off. | `crates/crumb-ui/src/lib.rs` (`UiSettings::from_environment`) |
| `CRUMB_BRANDING` | Chooses the startup banner. | `compact` for a one-line banner. `off`, `none` or `disabled` hides it. Any other value gives the full banner. | Full banner. The banner is always hidden outside a terminal and in screen-reader mode. | `crates/crumb-ui/src/lib.rs` (`UiSettings::from_environment`) |
| `CRUMB_THEME` | Chooses the colour palette, over the one saved by `/theme`. | `default`, `dim`, `high-contrast` or `colour-blind`. Any other value is ignored. | The saved theme, else `default`. | `crates/crumb-cli/src/theme_command.rs` (`load`) |
| `CRUMB_MOOD` | Chooses the panda shown in the banner. | `awake` or `cool`. | `cool` when an agent is configured, otherwise `awake`. | `crates/crumb-ui/src/lib.rs` (`panda_mood`) |

All on/off `CRUMB_*` flags (`CRUMB_FULLSCREEN`, `CRUMB_NOTIFICATIONS`,
`CRUMB_PLAIN`, `CRUMB_SCREEN_READER`, `CRUMB_REDUCED_MOTION`,
`CRUMB_SUGGESTIONS`, `CRUMB_DISCORD` and `CRUMB_MEMORY_DISTILL`) share the same parser (`crumb_ui::env_flag_enabled`): `0`,
`off`, `false` or `no` (case-insensitive, surrounding whitespace ignored) means
off; blank or unset falls back to the variable's default; any other value means
on.

### Suggestions

| Variable | What it does | Accepted values | Default | Read in |
| --- | --- | --- | --- | --- |
| `CRUMB_SUGGESTIONS` | Controls next-prompt suggestions: ghost text in the terminal's empty composer and `_meta["com.elixpo.crumb/nextPrompt"]` for `crumb acp` editors. | `0`, `off`, `false` or `no` (case-insensitive, surrounding whitespace ignored) disables suggestions. Any other value, blank, or unset leaves them on: local rules first, then one small router-model call (at most 40 output tokens, 4 s) when no rule fits, unless the agent config sets `suggestions.next_prompt = false`. | On. | `crates/crumb-cli/src/next_prompt.rs` (`enabled`), `crates/crumb-cli/src/next_reply.rs` (`enabled`) |

### Account

| Variable | What it does | Accepted values | Default | Read in |
| --- | --- | --- | --- | --- |
| `CRUMB_ACCOUNT_URL` | Base URL of the Crumb account site used by `crumb auth login`. Use it to test against a local web app. | An `https://` URL, or `http://` only for `localhost` or `127.0.0.1`. Anything else is rejected. | `https://crumb.elixpo.com` | `crates/crumb-cli/src/device_auth.rs` (`connect`, `trusted_origin`) |
| `CRUMB_GITHUB_CLIENT_ID` | Client ID of the GitHub OAuth app used by `crumb mcp login github`, for forks and builds with their own app. It is public; no client secret is used. | A GitHub OAuth app client ID with device flow enabled. Blank counts as unset. | The client ID built into Crumb. | `crates/crumb-cli/src/mcp_command.rs` (`github_client_id`) |

### `crumb exec` custom endpoint

These three work together. `--model exec/<model>` needs `CRUMB_EXEC_BASE_URL`,
and `CRUMB_EXEC_BASE_URL` needs `--model exec/<model>`. Setting only one of the
two is an error.

| Variable | What it does | Accepted values | Default | Read in |
| --- | --- | --- | --- | --- |
| `CRUMB_EXEC_BASE_URL` | Base URL of an OpenAI-compatible endpoint for `crumb exec`. Blank values count as unset. | A URL. | Unset. | `crates/crumb-cli/src/main.rs` (`EXEC_BASE_URL_ENV`) |
| `CRUMB_EXEC_API_KEY` | API key sent to that endpoint. It is passed to the harness as an environment credential reference, not written to config. | Any string. | Unset, so no credential is sent. | `crates/crumb-cli/src/main.rs` (`EXEC_API_KEY_ENV`) |
| `CRUMB_EXEC_PROTOCOL` | Wire protocol of that endpoint. | `openai_completions` or `openai_responses`. Empty counts as the default. Any other value is an error. | `openai_completions` | `crates/crumb-cli/src/main.rs` (`EXEC_PROTOCOL_ENV`) |

### Harness

| Variable | What it does | Accepted values | Default | Read in |
| --- | --- | --- | --- | --- |
| `CRUMB_CORDIS_CONFIG` | Path to the harness composition file. A relative path is resolved against the workspace. A path passed in code takes priority over this variable. | A file path. | `config/harness/crumb.cordis.yml` | `crates/crumb-cli/src/agent_runtime.rs` (`resolve_composition`) |
| `CRUMB_STATE_DIR` | Turns hosted mode on, like `--state-dir`. The flag wins over the variable. | A folder. Empty counts as unset. | Unset. | `crates/crumb-cli/src/hosted.rs` (`requested_state_dir`) |
| `CRUMB_ACP_PARENT_PID` | The editor's process id for `crumb acp`, like `--parent-pid`: `crumb acp` stops when that process ends. The flag wins over the variable. See [Lifetime and session locks](../guides/editors.md#lifetime-and-session-locks). | A positive process id. Anything else is ignored with a warning. Blank counts as unset. | Unset: only the end of standard input stops `crumb acp`. | `crates/crumb-cli/src/acp/lifecycle.rs` (`PARENT_PID_ENV`) |

### Folder trust

| Variable | What it does | Accepted values | Default | Read in |
| --- | --- | --- | --- | --- |
| `CRUMB_TRUSTED_WORKSPACE` | Trusts one folder for this process without `crumb trust`, for an editor, CI job or other launcher that has already asked. Set it only for a folder whose `.crumb` settings you trust. See [Folder trust](cli.md#folder-trust). | A folder path. | Unset. | `crates/crumb-cli/src/workspace_trust.rs` (`TRUSTED_ENV`) |

### Memory

| Variable | What it does | Accepted values | Default | Read in |
| --- | --- | --- | --- | --- |
| `CRUMB_MEMORY_DISTILL` | Skips the session-end request that turns a session into memory proposals, and the memory candidates asked for during compaction. `/memory distill off` does the same and is saved. | `0`, `off`, `false` or `no` (case-insensitive) skips it. Any other value, or unset, leaves it on. | On. | `crates/crumb-cli/src/memory_proposals.rs` (`distill_disabled_by_env`) |
| `CLAUDE_CONFIG_DIR` | Where `crumb memory import` looks for Claude Code's auto memory, in place of `~/.claude`. Read, never written. | A folder. | `~/.claude`. | `crates/crumb-cli/src/memory_import.rs` (`claude_config_dir`) |
| `CLAUDE_CODE_PROJECT_DIR_NAME` | With `CLAUDE_CONFIG_DIR` set, the Claude Code project folder `crumb memory import` reads auto memory from, as Claude Code does. | 1-64 letters, digits, `-` or `_`; anything else is ignored. | Derived from the repository path. | `crates/crumb-cli/src/memory_import.rs` (`ImportPlaces::discover`) |

### Research evaluations

These are for controlled experiments (see `evals/README.md`), not everyday use. Crumb reads them once at startup. The model and its tools cannot set them, and agent commands never inherit any `CRUMB_EVAL_` variable.

| Variable | What it does | Accepted values | Default | Read in |
| --- | --- | --- | --- | --- |
| `CRUMB_EVAL_COMPRESSION` | How `run_shell` output is compressed before the model sees it. | `none`, `truncate`, `rtk`, `summary`, `diagnostic` or `default`, in any case. Anything else stops shell tool registration with an error. | `default`: today's behaviour. | `crates/crumb-agent/src/observation.rs` (`COMPRESSION_VARIABLE`) |
| `CRUMB_EVAL_RECOVERABLE` | Whether the agent can get the raw output back. `false` turns off RTK's saved copy, refuses `rtk bypass`, `rtk proxy` and `rtk recall`, and limits `diagnose_last_failure` to what the model was shown. | `1`, `true`, `yes`, `on`, or `0`, `false`, `no`, `off`. | `true`. | `crates/crumb-agent/src/observation.rs` (`RECOVERABLE_VARIABLE`) |
| `CRUMB_EVAL_TRUNCATE_BYTES` | The byte budget for the `truncate` condition, and the fallback of `summary`. | A positive whole number. | `10240`. | `crates/crumb-agent/src/observation.rs` (`TRUNCATE_BYTES_VARIABLE`) |
| `CRUMB_EVAL_OBSERVATION_LOG` | Appends one JSON line per tool call, with sizes and the exact redacted text the model saw. Keep the file outside the workspace. | A file path. | Unset: nothing is logged. | `crates/crumb-agent/src/observation.rs` (`OBSERVATION_LOG_VARIABLE`) |

## Set by Crumb

Crumb sets these for the processes it starts. They are not settings.

| Variable | Set for | Value | Written in |
| --- | --- | --- | --- |
| `CRUMB_HOOK_EVENT` | Hook commands. | The event name that fired the hook. | `crates/crumb-cli/src/hooks.rs` |
| `CRUMB_WORKSPACE` | Hook commands. | The workspace directory. | `crates/crumb-cli/src/hooks.rs` |
| `CRUMB_MCP_COMMAND` | The external harness. The composition file uses it as the command that starts Crumb's MCP server. | The path of the running `crumb` executable. | `crates/crumb-cli/src/agent_runtime.rs` |
| `CRUMB_HARNESS_PROVIDERS` | The external harness. | JSON describing the selected provider profile. Header values that reference an environment variable are resolved by the composition file. | `crates/crumb-cli/src/agent_runtime.rs` |
| `CRUMB_PROVIDER_API_KEY` | The external harness, when the selected provider's credential is in the OS keyring. | The keyring secret. It is only placed in the child's environment. | `crates/crumb-cli/src/provider_projection.rs` |

## How this list was made

Search used:

```bash
grep -rnE "CRUMB_[A-Z0-9_]+" crates --include=*.rs
```

Every hit outside `#[cfg(test)]` modules and `tests/` directories was read at
its call site. Three kinds of hit are not environment variables:
`CRUMB_BADGE` in `crates/crumb-ui/src/lib.rs` is a Rust constant for the banner
text, `DEFAULT_CRUMB_ORIGIN` in `crates/crumb-cli/src/device_auth.rs` is the
default for `CRUMB_ACCOUNT_URL`, and `__CRUMB_FRAME__` and `__CRUMB_END__` in
`crates/crumb-native/src/protocol.rs` are terminal frame markers.
`CRUMB_MCP_ENVIRONMENT_TEST_CHILD` and `CRUMB_MCP_TEST_SECRET` in
`crates/crumb-mcp/src/client.rs` only appear in that file's test module.
