# Local models

Crumb can run its agent on a model served by your own machine: Ollama,
LM Studio, `llama.cpp`'s `llama-server` or vLLM. Pollinations stays the
default. A local model is labelled **runs on this machine** in the footer,
in `/model` and in the model picker; Pollinations and other connected
providers are never shown as local.

## Set up

Start the server, make sure it has a model, then run one command:

```bash
crumb provider add ollama
crumb provider add lmstudio
crumb provider add llamacpp
crumb provider add vllm
```

Options:

| Option | Meaning |
|---|---|
| `--model <id>` | Route to this model. Without it Crumb picks the first model that can call tools. |
| `--url <url>` | Use another address, such as `http://127.0.0.1:11500`. Addresses outside this machine must use HTTPS. |
| `--yes` | Replace the current text model without asking. |

The command:

1. Looks for the server at its default address with a 500 ms timeout:
   Ollama `127.0.0.1:11434`, LM Studio `localhost:1234`, `llama-server`
   `127.0.0.1:8080` (then `9931`, the default port of newer releases),
   vLLM `127.0.0.1:8000`.
2. Lists its models: Ollama's installed models from `/api/tags`, the
   others' served models from `/v1/models`.
3. Checks each model's tool calling and context window (see below) and warns
   about problems.
4. Writes the provider and its models to `.crumb/agent.json` and makes the
   chosen model the text model. If another text model is selected, it asks
   first; answer `n` to add the provider without switching, and switch later
   with `/model use ollama/<model>`.

It never sends a credential, and it never runs at startup. `/model` checks
configured local servers again when you open it, and lists installed models
you haven't added yet.

## Tool calling

Crumb's agent reads files, runs commands and edits code through tool calls,
so the model must support them. A model without tool support can only chat.

- **Ollama:** Crumb reads `capabilities` from `/api/show`; `tools` means
  yes. `ollama show <model>` prints the same list.
- **LM Studio, `llama.cpp`, vLLM:** these servers don't report it, so Crumb
  goes by model family (Qwen 2.5/3, Llama 3.1+, Mistral, gpt-oss, Hermes,
  Granite, …) and otherwise says "tool support unknown".
  - `llama-server` needs `--jinja` for tool calling
    ([llama.cpp function calling](https://github.com/ggml-org/llama.cpp/blob/master/docs/function-calling.md)).
  - vLLM needs `--enable-auto-tool-choice --tool-call-parser <parser>`
    ([vLLM tool calling](https://docs.vllm.ai/en/latest/features/tool_calling.html)).
  - LM Studio marks models with native tool support with a hammer badge
    ([LM Studio tool use](https://lmstudio.ai/docs/developer/openai-compat/tools)).

The result is stored as `tool_calling` on the model entry.

## Context window

Crumb warns when a model has less than **16,384 tokens** of context. Before
reading a single file, one turn carries the system prompt (about 1k tokens),
the definitions of Crumb's tools (several thousand) and your `AGENTS.md`;
compaction sends up to 24 KB of transcript. Below 16k the server cuts or
rejects prompts after a step or two. 32k is a comfortable start; Ollama
recommends at least 64k for agents and coding tools
([Ollama context length](https://docs.ollama.com/context-length)).

The detected window is stored as `context_window`, which drives Crumb's
context meter and compaction.

| Server | Where Crumb reads it | How to raise it |
|---|---|---|
| Ollama | the `CONTEXT` of a loaded model (`/api/ps`), else `num_ctx` in the model's parameters, else `OLLAMA_CONTEXT_LENGTH`; the model's maximum from `model_info` | `OLLAMA_CONTEXT_LENGTH=32768 ollama serve`, or a Modelfile with `PARAMETER num_ctx 32768` |
| LM Studio | `loaded_context_length` / `max_context_length` when listed | Context Length in the model's load settings, or `lms load <model> --context-length 32768` |
| `llama.cpp` | `n_ctx` from `/props` | `llama-server -c 32768` |
| vLLM | `max_model_len` from `/v1/models` | `vllm serve <model> --max-model-len 32768` |

Ollama picks a model's context size itself when nothing is set: 4k on
machines with less than 24 GB of VRAM, 32k up to 48 GB, 256k above
([Ollama context length](https://docs.ollama.com/context-length)). Longer
prompts are cut silently, so set it. Its OpenAI-compatible endpoint doesn't
take `num_ctx` per request; set it on the server or in a Modelfile:

```text
FROM qwen3:8b
PARAMETER num_ctx 32768
```

```bash
ollama create qwen3-32k -f Modelfile
crumb provider add ollama --model qwen3-32k
```

## Which model

Pick a model with tool support and as much context as your memory allows.
Sizes below are rough figures for 4-bit quantised weights; the context
window needs memory on top of that, and more for longer contexts.

| Model family | Sizes | Rough memory (weights) | Notes |
|---|---|---|---|
| Qwen3 / Qwen3-Coder | 8B, 14B, 30B-A3B, 32B | ~5 GB at 8B, ~20 GB at 32B | Tool calling in Ollama, LM Studio, `llama.cpp` and vLLM docs |
| Qwen2.5-Coder | 7B, 14B, 32B | ~5 GB at 7B, ~20 GB at 32B | Native in LM Studio and `llama.cpp` |
| gpt-oss | 20B, 120B | ~14 GB at 20B, ~65 GB at 120B | Tool calling in Ollama, `llama.cpp` and vLLM |
| Llama 3.1 / 3.3 | 8B, 70B | ~5 GB at 8B, ~40 GB at 70B | Native tool format in every server here |
| Mistral / Devstral | 7B, 24B | ~5 GB at 7B, ~14 GB at 24B | `mistral` parser in vLLM |

Small models (under ~8B) follow multi-step tool instructions less reliably.
If a model keeps answering in prose instead of calling tools, try a larger one.
Check each project's library for exact sizes before downloading.

## Offline

With a local text model, a turn (chat, tool calls, compaction, the
next-reply suggestion) talks only to that server. Crumb turns off its
Pollinations-only tools (web search and Jev decisions) for such a turn.
Tools that reach the network on request, `web_fetch` and the GitHub tools,
still ask before they run and simply fail without a network.

## Troubleshooting

| Message | Fix |
|---|---|
| "Ollama isn't running at http://127.0.0.1:11434" | Start it with `ollama serve`, or open the Ollama app. |
| "Ollama doesn't have the model `x`" | `ollama pull x` |
| "`x` isn't marked as able to call tools" / "can't call tools" | Pick a model with tool support. |
| "rejected the request (HTTP 400)" | Usually a prompt longer than the context window, or a model without tools. Raise the context (above). |
| "failed to run `x` (HTTP 500)" | Check the server's log; the model may not fit in memory. |
| "took too long to answer" | A large model may still be loading; try again. |
| "isn't on this machine, so it needs HTTPS" | Put the remote server behind HTTPS. A remote server also needs a credential: `/config provider credential set <provider> env:NAME`. |

See [provider configuration](../development/provider-configuration.md) for
the full provider schema.
