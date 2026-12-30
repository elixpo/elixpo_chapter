import Link from 'next/link'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Local models', description: 'Run the Crumb agent on Ollama, LM Studio, llama.cpp or vLLM on your own machine: setup, tool calling, context size and troubleshooting.', path: '/docs/local-models', keywords: ['Crumb Ollama', 'Crumb LM Studio', 'llama-server', 'vLLM', 'local coding agent', 'num_ctx', 'OLLAMA_CONTEXT_LENGTH'] })

const OLLAMA_CONTEXT = 'https://docs.ollama.com/context-length'
const LLAMA_TOOLS = 'https://github.com/ggml-org/llama.cpp/blob/master/docs/function-calling.md'
const VLLM_TOOLS = 'https://docs.vllm.ai/en/latest/features/tool_calling.html'
const LMSTUDIO_TOOLS = 'https://lmstudio.ai/docs/developer/openai-compat/tools'

export default function LocalModelsPage() {
  return <article>
    <p className="docs-eyebrow">Accounts</p>
    <h1>Local models</h1>
    <p className="docs-lede">Run Crumb&apos;s agent on a model served by your own machine: Ollama, LM Studio, llama.cpp&apos;s <code>llama-server</code> or vLLM. Pollinations stays the default.</p>
    <div className="page-intro"><p>A local model is labelled <strong>runs on this machine</strong> in the footer, in <code>/model</code> and in the model picker. Pollinations and other connected providers are never shown as local.</p></div>

    <h2 id="setup">Set up</h2>
    <p>Start the server, make sure it has a model, then run:</p>
    <Code title="shell">{`crumb provider add ollama
crumb provider add lmstudio
crumb provider add llamacpp
crumb provider add vllm`}</Code>
    <OptionTable head={['Option', 'Meaning']} rows={[
      [<code key="1">--model &lt;id&gt;</code>, 'Route to this model. Without it Crumb picks the first model that can call tools.'],
      [<code key="2">--url &lt;url&gt;</code>, <>Use another address, such as <code>http://127.0.0.1:11500</code>. Addresses outside this machine must use HTTPS.</>],
      [<code key="3">--yes</code>, 'Replace the current text model without asking.'],
    ]} />
    <p>Crumb looks for the server at its default address with a 500 ms timeout, lists its models, checks each model&apos;s tool calling and context window, and writes the provider to <code>.crumb/agent.json</code>. If another text model is selected it asks first; answer <code>n</code> to add the provider without switching, and switch later with <code>/model use ollama/&lt;model&gt;</code>.</p>
    <OptionTable head={['Server', 'Default address', 'Start it with']} rows={[
      ['Ollama', <code key="a">127.0.0.1:11434</code>, <code key="s">ollama serve</code>],
      ['LM Studio', <code key="a">localhost:1234</code>, <>the Developer tab, or <code>lms server start</code></>],
      ['llama.cpp', <><code>127.0.0.1:8080</code>, then <code>9931</code></>, <code key="s">llama-server -m model.gguf --jinja -c 32768</code>],
      ['vLLM', <code key="a">127.0.0.1:8000</code>, <code key="s">vllm serve &lt;model&gt; --enable-auto-tool-choice --tool-call-parser &lt;parser&gt;</code>],
    ]} />
    <Callout type="note">Detection never runs at startup and never sends a credential. <code>/model</code> checks configured local servers again when you open it and lists installed models you haven&apos;t added yet.</Callout>

    <h2 id="tools">Tool calling</h2>
    <p>The agent reads files, runs commands and edits code through tool calls, so the model must support them. A model without tool support can only chat.</p>
    <ul>
      <li><strong>Ollama:</strong> Crumb reads <code>capabilities</code> from <code>/api/show</code>; <code>tools</code> means yes. <code>ollama show &lt;model&gt;</code> prints the same list.</li>
      <li><strong>LM Studio, llama.cpp, vLLM:</strong> these servers don&apos;t report it, so Crumb goes by model family and otherwise says &ldquo;tool support unknown&rdquo;. <code>llama-server</code> needs <code>--jinja</code> (<a href={LLAMA_TOOLS}>llama.cpp docs</a>); vLLM needs <code>--enable-auto-tool-choice</code> and a <code>--tool-call-parser</code> (<a href={VLLM_TOOLS}>vLLM docs</a>); LM Studio marks native tool support with a hammer badge (<a href={LMSTUDIO_TOOLS}>LM Studio docs</a>).</li>
    </ul>

    <h2 id="context">Context window</h2>
    <p>Crumb warns below <strong>16,384 tokens</strong>. Before it reads a single file, one turn carries the system prompt, the definitions of Crumb&apos;s tools and your <code>AGENTS.md</code>, several thousand tokens together. Below 16k the server cuts or rejects prompts after a step or two. 32k is a comfortable start; Ollama recommends at least 64k for agents and coding tools (<a href={OLLAMA_CONTEXT}>Ollama docs</a>). The detected size drives Crumb&apos;s context meter and compaction.</p>
    <OptionTable head={['Server', 'How to raise it']} rows={[
      ['Ollama', <><code key="a">OLLAMA_CONTEXT_LENGTH=32768 ollama serve</code>, or <code>PARAMETER num_ctx 32768</code> in a Modelfile</>],
      ['LM Studio', <>Context Length in the load settings, or <code>lms load &lt;model&gt; --context-length 32768</code></>],
      ['llama.cpp', <code key="a">llama-server -c 32768</code>],
      ['vLLM', <code key="a">vllm serve &lt;model&gt; --max-model-len 32768</code>],
    ]} />
    <Callout type="warning">When nothing is set, Ollama sizes the context by VRAM: 4k below 24 GB, 32k up to 48 GB, 256k above (<a href={OLLAMA_CONTEXT}>Ollama docs</a>). Longer prompts are cut silently, so set it.</Callout>
    <Code title="Modelfile">{`FROM qwen3:8b
PARAMETER num_ctx 32768`}</Code>
    <Code title="shell">{`ollama create qwen3-32k -f Modelfile
crumb provider add ollama --model qwen3-32k`}</Code>

    <h2 id="models">Which model</h2>
    <p>Pick a model with tool support and as much context as your memory allows. Sizes are rough figures for 4-bit weights; the context needs memory on top.</p>
    <OptionTable head={['Model family', 'Rough memory (weights)', 'Notes']} rows={[
      ['Qwen3 / Qwen3-Coder', '~5 GB at 8B, ~20 GB at 32B', 'Tool calling in every server here'],
      ['Qwen2.5-Coder', '~5 GB at 7B, ~20 GB at 32B', 'Native in LM Studio and llama.cpp'],
      ['gpt-oss', '~14 GB at 20B, ~65 GB at 120B', 'Ollama, llama.cpp and vLLM'],
      ['Llama 3.1 / 3.3', '~5 GB at 8B, ~40 GB at 70B', 'Native tool format everywhere'],
      ['Mistral / Devstral', '~5 GB at 7B, ~14 GB at 24B', 'mistral parser in vLLM'],
    ]} />
    <p>Small models (under about 8B) follow multi-step tool instructions less reliably. If a model keeps answering in prose instead of calling tools, try a larger one.</p>

    <h2 id="offline">Offline</h2>
    <p>With a local text model, a turn (chat, tool calls, compaction) talks only to that server. Crumb turns off its Pollinations-only tools, web search and Jev decisions, for such a turn. <code>web_fetch</code> and the GitHub tools still ask before they run, and fail without a network.</p>

    <h2 id="troubleshooting">Troubleshooting</h2>
    <OptionTable head={['Message', 'Fix']} rows={[
      ['Ollama isn\u2019t running at http://127.0.0.1:11434', <>Start it with <code>ollama serve</code>, or open the Ollama app.</>],
      ['Ollama doesn\u2019t have the model', <code key="f">ollama pull &lt;model&gt;</code>],
      ['can\u2019t call tools', 'Pick a model with tool support.'],
      ['rejected the request (HTTP 400)', 'Usually a prompt longer than the context window, or a model without tools. Raise the context.'],
      ['failed to run the model (HTTP 500)', 'Check the server log; the model may not fit in memory.'],
      ['isn\u2019t on this machine, so it needs HTTPS', <>Put the server behind HTTPS and give it a credential with <code>/config provider credential set</code>.</>],
    ]} />
    <p>For the full provider schema, see <Link href="/docs/configuration">Configuration</Link>.</p>
  </article>
}
