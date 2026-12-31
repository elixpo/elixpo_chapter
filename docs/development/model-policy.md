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
| Harness text | `openai/gpt-5.4-nano`, `openai/gpt-5.3-codex`, `openai/gpt-6-luna`, `openai/gpt-6.1-sol` |
| Web search | `perplexity` |
| Image | `flux`, `klein` |
| Video | `wan-fast` |
| Audio | `elevenflash` |
| 3D | `trellis-2` |
| Transcription | `whisper` |
| Embeddings | `openai-3-small` |

The harness keeps these text models behind one replaceable policy. All four
are free for Pollinations users without paid credit, so a new account can use
every pack before topping up; ids are canonical rather than aliases, because an
alias can be repointed to a paid model. Quick uses `openai/gpt-5.4-nano`;
Balanced uses `openai/gpt-6-luna`; Deep and vision use `openai/gpt-6.1-sol`;
coding requests route to `openai/gpt-5.3-codex`. `perplexity` is the dedicated
web-grounded route and must only run through an explicitly approved network
tool; it needs paid credit, as do the video, audio and 3D defaults. Every other
modality begins with one default except image, where both Flux and Klein are
intentional user-facing choices.
