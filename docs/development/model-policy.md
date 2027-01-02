# Initial model policy

The CLI's packs and media routes are in
[`crates/crumb-cli/assets/model-policy.json`](../../crates/crumb-cli/assets/model-policy.json).
Other apps can fetch it by release tag:
`https://raw.githubusercontent.com/elixpo/crumb.elixpo/<tag>/crates/crumb-cli/assets/model-policy.json`.
A weekly check fails when a pack's model or a first-choice route leaves the
Pollinations catalogue. The notes below describe the website connector.

The connector requests only the models Crumb currently exposes. The source
snapshot is `docs/pollinations_models.md`; runtime identifiers are centralized
in `crumb.elixpo/lib/model-policy.ts`.

| Modality | Initial model |
| --- | --- |
| Harness text | `openai/gpt-6-luna`, `openai/gpt-6.1-terra`, `openai/gpt-6.2-sol`, `openai/gpt-6.3-astra` |
| Web search | `perplexity` |
| Image | `flux`, `klein` |
| Video | `wan-fast` |
| Audio | `elevenflash` |
| 3D | `trellis-2` |
| Transcription | `whisper` |
| Embeddings | `openai-3-small` |

The harness keeps these text models behind one replaceable policy. All of them
are free for Pollinations users without paid credit, so a new account can use
every pack before topping up; ids are canonical rather than aliases, because an
alias can be repointed to a paid model. `perplexity` is the dedicated
web-grounded route and must only run through an explicitly approved network
tool; it needs paid credit, as do the video, audio and 3D defaults. Every other
modality begins with one default except image, where both Flux and Klein are
intentional user-facing choices.

## Packs and routing

| Pack | `router` | `coder` | `vision` |
| --- | --- | --- | --- |
| `quick` | `openai/gpt-6-luna` | `openai/gpt-6.1-terra` | `openai/gpt-6-luna` |
| `balanced` (default) | `openai/gpt-6-luna` | `openai/gpt-6.2-sol` | `openai/gpt-6.1-terra` |
| `deep` | `openai/gpt-6.2-sol` | `openai/gpt-6.3-astra` | `openai/gpt-6.2-sol` |

Every agent turn can use tools, so with a pack active each turn goes to the
pack's `coder`, or to `vision` when a native turn refers to an image file.
`router` handles the work without tools: automatic and manual compaction
summaries, memory distillation and peer replies. Without a pack, turns use the
first `models.text` route, `openai/gpt-6-luna`, then `openai/gpt-6.2-sol`.

Packs are written into the configuration when Crumb first sets them up, so an
existing install keeps the packs it stored. Run `/pack reset` to get these
defaults.

A `.crumb/agent.json` from an older Crumb may list only models that are no
longer bundled, such as `nova-fast`. When its Pollinations provider still uses
the bundled endpoint, Crumb adds the current bundled models on load, so the
packs apply again. `retired` in the policy names the old defaults: a
`models.text` list that is exactly one of `retired.text_routes`, with no pack
active, becomes the current default, and a model in `retired.models` is
dropped once no route names it. Any other route was picked by someone and is
kept.

## Fallbacks

Crumb does not switch models on its own when one fails. These models are
bundled so a pack role can be pointed at them by hand:

| Model | Use | Price in pollen per 1M tokens (input / cached / output) |
| --- | --- | --- |
| `moonshotai/kimi-k3.1-pro` | `coder` or `vision` from another vendor; tools, reasoning, images, 1M context | 1.725 / 0.1725 / 8.625 |
| `z-ai/glm-5.3` | cheaper `coder`; tools, reasoning, text only, 1M context | 1.05 / 0.105 / 3.3 |
| `z-ai/glm-5.3-flash` | `router` and summaries; tools, reasoning, images, 1M context | 0.1125 / 0.0225 / 0.375 |
| `x-ai/grok-4.7` | `coder` for long tool loops; tools, reasoning, images, 500K context | 1.5 / 0.375 / 4.5 |
| `deepseek/deepseek-v4.1-flash-1017` | cheap `coder` or `router`; tools, reasoning, images, 1M context | 0.225 / 0.0045 / 0.9 |
| `mistralai/mistral-large-4` | `coder` or `vision`; tools, reasoning, images, 512K context | 0.525 / 0.0525 / 1.575 |
| `minimax/minimax-m3` | `coder` for large projects; tools, reasoning, images, 512K context | 0.3 / 0.06 / 1.2 |

```text
/pack set coder pollinations/moonshotai/kimi-k3.1-pro
/pack set vision pollinations/moonshotai/kimi-k3.1-pro
/pack set coder pollinations/z-ai/glm-5.3
/pack set router pollinations/z-ai/glm-5.3-flash
/pack reset
```

`/pack reset` returns every role to the built-in choice.
