# crumb documentation

Start here if you are new: [Newcomer guide](NEWCOMERS.md).

## Product

- [AI-Native Cross-Platform Shell](product/master-plan.md): architecture, milestones, and acceptance criteria.
- [Crumb product direction](product/direction.md): the settled autonomous harness boundary.
- [Input namespaces and connector catalog](product/input-namespaces-and-connectors.md): `/` commands, `@` references, and connector rollout.

## Guides

- [Custom slash commands](guides/custom-commands.md): reusable prompt templates as `/` commands.
- [Output styles](guides/output-styles.md): `/style`, the built-in styles, and writing your own.
- [Use Crumb in your editor](guides/editors.md): `crumb acp` in Zed, JetBrains IDEs, Neovim and Emacs.
- [Crumb builds Crumb](guides/dogfooding.md): develop this repository with Crumb on your own machine.
- [Use your chat.elixpo plan in Crumb](guides/chat-elixpo.md): sign in, `chat/` models, credits, teleport and privacy.
- [Share Crumb memory with other agents](guides/memory-mcp.md): `crumb memory serve` for Claude Code, Codex and other MCP clients.
- [Limiting the network for agent commands](guides/agent-network.md): `permissions.network`, its host allowlist, and its limits.
- [Long-running commands and background jobs](guides/background-commands.md): moving a running command to the background, `background.auto_after_seconds`, and how stopped jobs report.
- [Crumb GitHub Action](guides/github-action.md): answer issue and pull request comments that mention `@crumb`.
- [Crumb on Discord](guides/discord.md): run Crumb as your own Discord bot, with drafts you approve, rules and digests.
- [Discord bot config reference](guides/discord-config.md): every key of `.crumb/discord.json`, rules and digests, and how to find Discord ids.

## Design proposals

- [Unified memory across projects, sessions and agents](design/unified-memory.md): draft proposal for #647; not implemented.

## Development

- [Development TODO](development/TODO.md): current work package and upcoming implementation order.
- [Agent foundation](development/agent-foundation.md): the agent foundation work package.
- [Account connector development](development/account-connector.md): the account connector and the Next.js site it runs on.
- [Local background jobs](development/background-jobs.md): opt-in background work, kept separate from the interactive shell PTY.
- [Conversation compaction](development/compaction.md): how `/compact` and automatic compaction summarise older turns.
- [Context breakdown](development/context-breakdown.md): what `/context` reports about the context window and how it is measured.
- [Coding-agent backends](development/coding-backends.md): installed coding-agent CLIs as optional, replaceable harnesses.
- [Debian packaging](development/debian-packaging.md): the two Debian distribution tracks and how they differ.
- [DeepSeek Harness adapter](development/deepseek-harness.md): the DeepSeek adapter and the output path it follows.
- [Marketplace and memory boundaries](development/marketplace-and-memory.md): the offline-first package catalog and where memory stops.
- [Crumb MCP boundary](development/mcp-boundary.md): Crumb's own tools served through a Rust-owned MCP server.
- [Initial model policy](development/model-policy.md): which models the connector requests and where that list is set.
- [Terminal-configurable providers](development/provider-configuration.md): providers configured from the terminal, with OpenRouter as a preset.
- [Parity matrix](development/parity.md): where Crumb stands against Claude Code, feature by feature, in the terminal and in VS Code.
- [Release process](development/release-process.md): release staging for the native CLI.
- [Release checklist](development/release-checklist.md): the gates for v2.0 and v2.5, with a [draft changelog](development/v2.5-changelog-draft.md).
- [Rewind](development/rewind.md): per-turn checkpoints behind `/rewind` and Esc Esc.
- [Teleport and sign-in contract](development/teleport-contract.md): the confirmed chat.elixpo API for sign-in, `chat/` models and `crumb --teleport <id>`.
- [Terminal input and accessibility](development/terminal-input.md): native programs stay in their PTY, with Reedline for the prompt.
- [Token optimization](development/token-optimization.md): trimming output sent to an agent while shell output stays exact.

## Reference

- [Command-line reference](reference/cli.md): every `crumb` command and its arguments.
- [Authentication](reference/authentication.md): connecting an Elixpo account to Pollinations.
- [Custom agents](reference/custom-agents.md): Markdown-defined helper types for `spawn_agents`.
- [Environment variables](reference/environment.md): every `CRUMB` environment variable Crumb reads.
- [Skill format](reference/skill-format.md): the `SKILL.md` contract shared by Crumb and chat.elixpo, version 1.
- [Pollinations chat completions](reference/pollinations.md): the OpenAI-compatible response shape.
- [Session files](reference/session-file.md): the JSON format of `crumb session export`, `import` and `crumb --teleport`.
- [Spawned processes](reference/spawned-processes.md): the child processes Crumb starts and the boundaries around them.

## Provider material

- [Pollinations models](pollinations_models.md): provider model catalogue, copied for reference.

Documentation should live in the narrowest applicable folder. User guides belong in `guides`, product decisions in `product`, active engineering notes in `development`, proposals awaiting a decision in `design`, and copied or integration-specific material in `reference`.
