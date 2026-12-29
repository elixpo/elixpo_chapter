//! First-class local model servers: Ollama, LM Studio, `llama.cpp`'s
//! `llama-server` and `vLLM`.
//!
//! `crumb provider add <server>` finds a running server at its default local
//! address, lists the models it serves, checks whether the chosen model can
//! call tools and how much context it has, and writes the provider and the
//! text route through the normal config update path.
//!
//! Detection only runs from that command or from `/model`, never at startup,
//! and it never sends a credential. Every probe has a short timeout and reads a
//! bounded body.

use std::collections::BTreeSet;
use std::io::{BufRead, Read, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use crumb_agent::{AgentConfig, Modality, ProviderConfig, ProviderModel, ProviderProtocol};
use crumb_llm::{
    ChatRequest, ChatStream, EmbeddingRequest, EmbeddingResponse, LlmProvider, ModelInfo,
    ProviderError, ProviderErrorKind, ProviderFuture,
};
use serde_json::{Value, json};
use url::Url;

pub(crate) const USAGE: &str = "usage: crumb provider add <ollama|lmstudio|llamacpp|vllm> [--url <url>] [--model <model>] [--yes]";

/// How a local model is labelled wherever it is shown.
pub(crate) const LOCAL_LABEL: &str = "runs on this machine";

/// Below this many tokens of context, Crumb warns. One agent turn carries the
/// system prompt (about 1k tokens), the tool schemas (several thousand), the
/// project's `AGENTS.md`, and then file reads and command output; compaction
/// alone sends up to 24 KB of transcript. Under 16k the model's server cuts
/// or rejects prompts after a step or two.
pub(crate) const MIN_CONTEXT_TOKENS: u64 = 16_384;

/// What the docs recommend setting, with room for a few file reads.
const RECOMMENDED_CONTEXT_TOKENS: u64 = 32_768;

/// How long one detection request may take. Local servers answer at once.
const PROBE_TIMEOUT: Duration = Duration::from_millis(500);

/// `/api/show` reads model metadata from disk, which can take longer.
const INSPECT_TIMEOUT: Duration = Duration::from_secs(3);

/// Largest detection response read.
const MAX_PROBE_BYTES: u64 = 4 * 1024 * 1024;

/// Most models inspected by one `crumb provider add`.
const MAX_INSPECTED_MODELS: usize = 32;

/// A local model server Crumb knows how to set up.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum LocalServer {
    Ollama,
    LmStudio,
    LlamaCpp,
    Vllm,
}

impl LocalServer {
    pub(crate) const ALL: [Self; 4] = [Self::Ollama, Self::LmStudio, Self::LlamaCpp, Self::Vllm];

    pub(crate) fn parse(name: &str) -> Option<Self> {
        match name.to_ascii_lowercase().as_str() {
            "ollama" => Some(Self::Ollama),
            "lmstudio" | "lm-studio" | "lm_studio" => Some(Self::LmStudio),
            "llamacpp" | "llama.cpp" | "llama-cpp" | "llama-server" => Some(Self::LlamaCpp),
            "vllm" => Some(Self::Vllm),
            _ => None,
        }
    }

    /// The provider id written to the config.
    pub(crate) const fn id(self) -> &'static str {
        match self {
            Self::Ollama => "ollama",
            Self::LmStudio => "lmstudio",
            Self::LlamaCpp => "llamacpp",
            Self::Vllm => "vllm",
        }
    }

    pub(crate) const fn display_name(self) -> &'static str {
        match self {
            Self::Ollama => "Ollama",
            Self::LmStudio => "LM Studio",
            Self::LlamaCpp => "llama.cpp",
            Self::Vllm => "vLLM",
        }
    }

    /// Default local addresses, tried in order. Recent `llama-server`
    /// releases moved from port 8080 to 9931, so both are tried.
    const fn default_base_urls(self) -> &'static [&'static str] {
        match self {
            Self::Ollama => &["http://127.0.0.1:11434/v1"],
            Self::LmStudio => &["http://localhost:1234/v1"],
            Self::LlamaCpp => &["http://127.0.0.1:8080/v1", "http://127.0.0.1:9931/v1"],
            Self::Vllm => &["http://127.0.0.1:8000/v1"],
        }
    }

    /// How to start the server.
    pub(crate) const fn start_hint(self) -> &'static str {
        match self {
            Self::Ollama => "Start Ollama with `ollama serve` (or open the Ollama app).",
            Self::LmStudio => {
                "Start the LM Studio server from its Developer tab, or run `lms server start`."
            }
            Self::LlamaCpp => {
                "Start it with `llama-server -m <model.gguf> --jinja -c 32768`; `--jinja` turns on tool calling."
            }
            Self::Vllm => {
                "Start it with `vllm serve <model> --enable-auto-tool-choice --tool-call-parser <parser>`."
            }
        }
    }

    /// How to make `model` available.
    pub(crate) fn missing_model_hint(self, model: &str) -> String {
        match self {
            Self::Ollama => format!("Run `ollama pull {model}`."),
            Self::LmStudio => format!("Download and load it in LM Studio, or run `lms get {model}`."),
            Self::LlamaCpp => {
                "llama-server serves the one model it was started with; restart it with `-m <model.gguf>`.".to_owned()
            }
            Self::Vllm => format!("vLLM serves the model it was started with; run `vllm serve {model}`."),
        }
    }

    /// How to give the model more context.
    const fn context_hint(self) -> &'static str {
        match self {
            Self::Ollama => {
                "Start Ollama with `OLLAMA_CONTEXT_LENGTH=32768 ollama serve`, or create a variant with `PARAMETER num_ctx 32768` in a Modelfile."
            }
            Self::LmStudio => {
                "Raise Context Length in the model's load settings, or run `lms load <model> --context-length 32768`."
            }
            Self::LlamaCpp => "Restart `llama-server` with `-c 32768`.",
            Self::Vllm => "Restart vLLM with `--max-model-len 32768` (or more).",
        }
    }

    /// How to turn on tool calling when the server reports nothing.
    const fn tool_hint(self) -> &'static str {
        match self {
            Self::Ollama => "Pick a model whose `ollama show` lists `tools`.",
            Self::LmStudio => "Models with a hammer badge in LM Studio have native tool support.",
            Self::LlamaCpp => {
                "Start `llama-server` with `--jinja` and a model with a tool-aware chat template."
            }
            Self::Vllm => {
                "Start vLLM with `--enable-auto-tool-choice --tool-call-parser <parser>`."
            }
        }
    }

    /// The server behind a configured provider: by provider id, or by the
    /// default port of a loopback address.
    pub(crate) fn for_provider(id: &str, provider: &ProviderConfig) -> Option<Self> {
        if let Some(server) = Self::parse(id) {
            return Some(server);
        }
        if !is_local_provider(id, provider) {
            return None;
        }
        let port = Url::parse(&provider.base_url).ok()?.port()?;
        Self::ALL.into_iter().find(|server| {
            server
                .default_base_urls()
                .iter()
                .any(|url| Url::parse(url).ok().and_then(|url| url.port()) == Some(port))
        })
    }
}

/// Whether `provider` runs on this machine. Pollinations and every other
/// connected provider stay remote, whatever their address.
pub(crate) fn is_local_provider(id: &str, provider: &ProviderConfig) -> bool {
    id != "pollinations" && crate::agent_runtime::is_loopback_endpoint(&provider.base_url)
}

/// Whether the selected text route runs on this machine.
pub(crate) fn text_route_is_local(config: &AgentConfig) -> bool {
    crate::selected_text_route(config).is_some_and(|route| {
        config
            .providers
            .get(&route.provider)
            .is_some_and(|provider| is_local_provider(&route.provider, provider))
    })
}

/// What a server says about a model's tool calling.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ToolSupport {
    Yes,
    No,
    Unknown,
}

/// A model's context window as far as the server tells.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct ContextInfo {
    /// The context the server actually runs the model with.
    pub(crate) effective: Option<u64>,
    /// The longest context the model was trained for.
    pub(crate) maximum: Option<u64>,
}

impl ContextInfo {
    /// The value stored as the model's `context_window`.
    pub(crate) fn window(self) -> Option<u64> {
        self.effective.or(self.maximum)
    }
}

/// One model a local server offers.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct LocalModel {
    pub(crate) id: String,
    pub(crate) tools: ToolSupport,
    pub(crate) vision: bool,
    pub(crate) context: ContextInfo,
}

impl LocalModel {
    fn new(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            tools: ToolSupport::Unknown,
            vision: false,
            context: ContextInfo::default(),
        }
    }
}

/// Why a probe failed.
#[derive(Debug, Eq, PartialEq)]
enum ProbeFailure {
    /// Nothing answered: connection refused, or a timeout.
    Unreachable,
    Status(u16),
    Invalid,
}

/// Talks to one local server. No credential is ever attached.
pub(crate) struct Probe {
    server: LocalServer,
    /// The OpenAI-compatible base, ending in `/v1`.
    base: String,
    /// The server origin, for native endpoints such as `/api/tags`.
    origin: String,
    client: reqwest::blocking::Client,
}

impl Probe {
    pub(crate) fn new(server: LocalServer, base_url: &str, timeout: Duration) -> Result<Self> {
        let base = base_url.trim_end_matches('/').to_owned();
        let origin = base.strip_suffix("/v1").unwrap_or(&base).to_owned();
        let client = reqwest::blocking::Client::builder()
            .timeout(timeout)
            .connect_timeout(timeout)
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .context("failed to build the local model client")?;
        Ok(Self {
            server,
            base,
            origin,
            client,
        })
    }

    fn read(response: reqwest::blocking::Response) -> Result<Value, ProbeFailure> {
        let status = response.status();
        if !status.is_success() {
            return Err(ProbeFailure::Status(status.as_u16()));
        }
        let mut body = Vec::new();
        response
            .take(MAX_PROBE_BYTES)
            .read_to_end(&mut body)
            .map_err(|_| ProbeFailure::Invalid)?;
        serde_json::from_slice(&body).map_err(|_| ProbeFailure::Invalid)
    }

    fn get(&self, url: &str) -> Result<Value, ProbeFailure> {
        let response = self
            .client
            .get(url)
            .send()
            .map_err(|_| ProbeFailure::Unreachable)?;
        Self::read(response)
    }

    fn post(&self, url: &str, body: &Value) -> Result<Value, ProbeFailure> {
        let response = self
            .client
            .post(url)
            .json(body)
            .send()
            .map_err(|_| ProbeFailure::Unreachable)?;
        Self::read(response)
    }

    /// The models the server offers, sorted. Ollama lists installed models
    /// from `/api/tags`; the others list served models from `/v1/models`.
    pub(crate) fn list_models(&self) -> Result<Vec<LocalModel>> {
        let ollama = self.server == LocalServer::Ollama;
        let url = if ollama {
            format!("{}/api/tags", self.origin)
        } else {
            format!("{}/models", self.base)
        };
        let name = self.server.display_name();
        let mut models = match self.get(&url) {
            Ok(payload) if ollama => parse_ollama_tags(&payload),
            Ok(payload) => parse_openai_models(&payload),
            Err(ProbeFailure::Unreachable) => bail!(
                "{name} isn't running at {}. {}",
                self.origin,
                self.server.start_hint()
            ),
            Err(ProbeFailure::Status(status)) => bail!(
                "{} answered HTTP {status} at {url}; is {name} the server on that port?",
                self.origin
            ),
            Err(ProbeFailure::Invalid) => bail!(
                "{} sent a response {name} doesn't send at {url}; is {name} the server on that port?",
                self.origin
            ),
        };
        models.sort_by(|left, right| left.id.cmp(&right.id));
        models.dedup_by(|left, right| left.id == right.id);
        Ok(models)
    }

    /// Fills in tool support and context for `model`. Missing metadata leaves
    /// the fields unknown; it is never an error.
    pub(crate) fn inspect(&self, model: &mut LocalModel) {
        match self.server {
            LocalServer::Ollama => {
                let show = format!("{}/api/show", self.origin);
                if let Ok(payload) = self.post(&show, &json!({ "model": model.id })) {
                    let (tools, vision, context) = parse_ollama_show(&payload);
                    model.tools = tools;
                    model.vision = vision;
                    model.context.maximum = context.maximum.or(model.context.maximum);
                    model.context.effective = context.effective;
                }
                if let Ok(payload) = self.get(&format!("{}/api/ps", self.origin))
                    && let Some(loaded) = parse_ollama_ps(&payload, &model.id)
                {
                    model.context.effective = Some(loaded);
                }
                if model.context.effective.is_none() {
                    model.context.effective = environment_context_length();
                }
            }
            LocalServer::LlamaCpp => {
                model.tools = family_tool_support(&model.id);
                if let Ok(payload) = self.get(&format!("{}/props", self.origin))
                    && let Some(loaded) = parse_llamacpp_props(&payload)
                {
                    model.context.effective = Some(loaded);
                }
            }
            LocalServer::LmStudio | LocalServer::Vllm => {
                model.tools = family_tool_support(&model.id);
            }
        }
    }
}

/// `OLLAMA_CONTEXT_LENGTH` as seen by Crumb. It only describes the server
/// when the server was started from the same environment.
fn environment_context_length() -> Option<u64> {
    std::env::var("OLLAMA_CONTEXT_LENGTH")
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .filter(|value| *value > 0)
}

fn valid_model_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256 && !id.chars().any(char::is_control)
}

/// Parses Ollama's `/api/tags`.
pub(crate) fn parse_ollama_tags(payload: &Value) -> Vec<LocalModel> {
    payload
        .get("models")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            entry
                .get("name")
                .or_else(|| entry.get("model"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|id| valid_model_id(id))
        .map(LocalModel::new)
        .collect()
}

/// Parses an `OpenAI`-style `/v1/models`, with the context fields `vLLM`
/// (`max_model_len`), `llama.cpp` (`meta.n_ctx_train`) and LM Studio
/// (`loaded_context_length`, `max_context_length`) add.
pub(crate) fn parse_openai_models(payload: &Value) -> Vec<LocalModel> {
    let unsigned = |entry: &Value, pointer: &str| {
        entry
            .pointer(pointer)
            .and_then(Value::as_u64)
            .filter(|value| *value > 0)
    };
    payload
        .get("data")
        .or_else(|| payload.get("models"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let id = entry
                .get("id")
                .or_else(|| entry.get("name"))
                .and_then(Value::as_str)?
                .trim();
            if !valid_model_id(id) {
                return None;
            }
            let mut model = LocalModel::new(id);
            model.context.effective = unsigned(entry, "/max_model_len")
                .or_else(|| unsigned(entry, "/loaded_context_length"));
            model.context.maximum = unsigned(entry, "/meta/n_ctx_train")
                .or_else(|| unsigned(entry, "/max_context_length"))
                .or_else(|| unsigned(entry, "/context_length"));
            Some(model)
        })
        .collect()
}

/// Parses Ollama's `/api/show`: tool support from `capabilities`, the
/// trained context from `model_info` (`<architecture>.context_length`) and
/// the configured one from a `num_ctx` line in `parameters`. Older Ollama
/// releases send no `capabilities`, which leaves tool support unknown.
pub(crate) fn parse_ollama_show(payload: &Value) -> (ToolSupport, bool, ContextInfo) {
    let capabilities = payload.get("capabilities").and_then(Value::as_array);
    let has = |name: &str| {
        capabilities.is_some_and(|list| list.iter().filter_map(Value::as_str).any(|c| c == name))
    };
    let tools = match capabilities {
        None => ToolSupport::Unknown,
        Some(_) if has("tools") => ToolSupport::Yes,
        Some(_) => ToolSupport::No,
    };
    let maximum = payload
        .get("model_info")
        .and_then(Value::as_object)
        .and_then(|info| {
            info.iter()
                .find(|(key, _)| key.ends_with(".context_length"))
                .and_then(|(_, value)| value.as_u64())
        })
        .filter(|value| *value > 0);
    let effective = payload
        .get("parameters")
        .and_then(Value::as_str)
        .and_then(|parameters| {
            parameters.lines().find_map(|line| {
                let mut words = line.split_whitespace();
                (words.next() == Some("num_ctx"))
                    .then(|| words.next()?.parse::<u64>().ok())
                    .flatten()
            })
        })
        .filter(|value| *value > 0);
    (tools, has("vision"), ContextInfo { effective, maximum })
}

/// The context of a loaded model from Ollama's `/api/ps`, which newer
/// releases report as `context_length` (the `CONTEXT` column of `ollama ps`).
pub(crate) fn parse_ollama_ps(payload: &Value, model: &str) -> Option<u64> {
    payload
        .get("models")?
        .as_array()?
        .iter()
        .find(|entry| {
            ["name", "model"]
                .iter()
                .any(|field| entry.get(*field).and_then(Value::as_str) == Some(model))
        })?
        .get("context_length")?
        .as_u64()
        .filter(|value| *value > 0)
}

/// The running context of `llama-server`, from `/props`.
pub(crate) fn parse_llamacpp_props(payload: &Value) -> Option<u64> {
    payload
        .pointer("/default_generation_settings/n_ctx")
        .or_else(|| payload.get("n_ctx"))
        .and_then(Value::as_u64)
        .filter(|value| *value > 0)
}

/// Tool support by model family, for servers that don't report it. The lists
/// follow the families the `llama.cpp`, `vLLM`, LM Studio and Ollama docs name
/// as tool-capable; anything else is unknown.
pub(crate) fn family_tool_support(model: &str) -> ToolSupport {
    const WITHOUT: &[&str] = &[
        "codellama",
        "code-llama",
        "llama2",
        "llama-2",
        "deepseek-coder",
        "starcoder",
        "phi3",
        "phi-3",
        "tinyllama",
        "gemma2",
        "gemma-2",
    ];
    const WITH: &[&str] = &[
        "qwen2.5",
        "qwen-2.5",
        "qwen3",
        "qwen-3",
        "qwq",
        "llama3.1",
        "llama-3.1",
        "llama3.2",
        "llama-3.2",
        "llama3.3",
        "llama-3.3",
        "llama4",
        "llama-4",
        "mistral",
        "ministral",
        "mixtral",
        "devstral",
        "magistral",
        "gpt-oss",
        "deepseek-v3",
        "hermes",
        "functionary",
        "firefunction",
        "command-r",
        "granite",
        "glm-4",
        "kimi-k2",
    ];
    let model = model.to_ascii_lowercase();
    if WITHOUT.iter().any(|family| model.contains(family)) {
        ToolSupport::No
    } else if WITH.iter().any(|family| model.contains(family)) {
        ToolSupport::Yes
    } else {
        ToolSupport::Unknown
    }
}

/// A warning about `model`'s tool calling, if any.
pub(crate) fn tool_warning(server: LocalServer, model: &LocalModel) -> Option<String> {
    match model.tools {
        ToolSupport::Yes => None,
        ToolSupport::No => Some(format!(
            "{} can't call tools. Crumb's agent reads files, runs commands and edits code through tool calls, so with this model it can only chat. Pick a model with tool support, such as qwen3, llama3.1, mistral or gpt-oss.",
            model.id
        )),
        ToolSupport::Unknown => Some(format!(
            "tool support unknown for {}: {} doesn't report it. Crumb's agent needs tool calls. {}",
            model.id,
            server.display_name(),
            server.tool_hint()
        )),
    }
}

/// A warning about `model`'s context window, if any.
pub(crate) fn context_warning(server: LocalServer, model: &LocalModel) -> Option<String> {
    let id = &model.id;
    let hint = server.context_hint();
    match (model.context.effective, model.context.maximum) {
        (Some(tokens), _) if tokens < MIN_CONTEXT_TOKENS => Some(format!(
            "{id} runs with a {tokens}-token context. Crumb needs at least {MIN_CONTEXT_TOKENS}: one turn carries the system prompt, the tool definitions and your project instructions before any file is read, and a longer prompt is cut or rejected. {hint}"
        )),
        (None, Some(tokens)) if tokens < MIN_CONTEXT_TOKENS => Some(format!(
            "{id} supports at most {tokens} tokens of context. Crumb needs at least {MIN_CONTEXT_TOKENS}; pick a model with a longer context."
        )),
        (None, _) if server == LocalServer::Ollama => Some(format!(
            "Ollama picks {id}'s context size itself, and on machines with less than 24 GB of VRAM that is 4096 tokens: too small for Crumb, and longer prompts are cut silently. Set at least {RECOMMENDED_CONTEXT_TOKENS}. {hint}"
        )),
        _ => None,
    }
}

/// `crumb provider add <server> [--url <url>] [--model <model>] [--yes]`.
#[derive(Debug, Eq, PartialEq)]
pub(crate) struct AddCommand {
    pub(crate) server: LocalServer,
    pub(crate) url: Option<String>,
    pub(crate) model: Option<String>,
    pub(crate) yes: bool,
}

/// Parses `crumb provider …`; `None` when the command is something else.
pub(crate) fn parse(arguments: &[std::ffi::OsString]) -> Result<Option<AddCommand>> {
    let Some((group, rest)) = arguments.split_first() else {
        return Ok(None);
    };
    if group != "provider" {
        return Ok(None);
    }
    let words = rest
        .iter()
        .map(|word| word.to_str().context("provider arguments must be UTF-8"))
        .collect::<Result<Vec<_>>>()?;
    let [action, server, options @ ..] = words.as_slice() else {
        bail!("{USAGE}");
    };
    if *action != "add" {
        bail!("{USAGE}");
    }
    let server = LocalServer::parse(server)
        .with_context(|| format!("unknown local server `{server}`; {USAGE}"))?;
    let mut command = AddCommand {
        server,
        url: None,
        model: None,
        yes: false,
    };
    let mut options = options.iter();
    while let Some(option) = options.next() {
        match *option {
            "--yes" | "-y" => command.yes = true,
            "--url" => command.url = Some((*options.next().context(USAGE)?).to_owned()),
            "--model" => command.model = Some((*options.next().context(USAGE)?).to_owned()),
            other => bail!("unknown option `{other}`; {USAGE}"),
        }
    }
    Ok(Some(command))
}

/// The `/v1` base for `url`. Loopback addresses may use HTTP; anything else
/// needs HTTPS, like every remote provider. No credential is ever sent.
pub(crate) fn resolve_base_url(url: &str) -> Result<String> {
    let mut endpoint = Url::parse(url.trim())
        .context("--url must be a full URL, such as http://127.0.0.1:11434")?;
    if !matches!(endpoint.scheme(), "http" | "https")
        || endpoint.host_str().is_none()
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
    {
        bail!("--url must be an http(s) address without a user name or password");
    }
    let local = crate::agent_runtime::is_loopback_endpoint(endpoint.as_str());
    if !local && endpoint.scheme() != "https" {
        bail!(
            "{} isn't on this machine, so it needs HTTPS; prompts and code would otherwise cross the network unencrypted",
            endpoint.host_str().unwrap_or_default()
        );
    }
    endpoint.set_query(None);
    endpoint.set_fragment(None);
    let path = endpoint.path().trim_end_matches('/').to_owned();
    if !path.ends_with("/v1") {
        endpoint.set_path(&format!("{path}/v1"));
    }
    Ok(endpoint.as_str().trim_end_matches('/').to_owned())
}

/// Finds the server: the given `--url`, or its default local addresses.
fn find_server(server: LocalServer, url: Option<&str>) -> Result<(String, Vec<LocalModel>)> {
    if let Some(url) = url {
        let base = resolve_base_url(url)?;
        let models = Probe::new(server, &base, PROBE_TIMEOUT)?.list_models()?;
        return Ok((base, models));
    }
    let mut first_error = None;
    for base in server.default_base_urls() {
        match Probe::new(server, base, PROBE_TIMEOUT)?.list_models() {
            Ok(models) => return Ok(((*base).to_owned(), models)),
            Err(error) => {
                first_error.get_or_insert(error);
            }
        }
    }
    Err(first_error.unwrap_or_else(|| anyhow!("{} was not found", server.display_name())))
}

/// The model to route to: the requested one, else the first with tool
/// support, else the first.
pub(crate) fn choose_model(
    server: LocalServer,
    models: &[LocalModel],
    requested: Option<&str>,
) -> Result<String> {
    if let Some(requested) = requested {
        return models
            .iter()
            .find(|model| model.id == requested)
            .map(|model| model.id.clone())
            .with_context(|| {
                format!(
                    "{} doesn't have `{requested}`. {}",
                    server.display_name(),
                    server.missing_model_hint(requested)
                )
            });
    }
    models
        .iter()
        .find(|model| model.tools == ToolSupport::Yes)
        .or_else(|| models.first())
        .map(|model| model.id.clone())
        .with_context(|| {
            format!(
                "{} has no models yet. {}",
                server.display_name(),
                server.missing_model_hint("qwen3:8b")
            )
        })
}

/// The current text route, when switching to `provider/model` would replace it.
pub(crate) fn replaced_route(config: &AgentConfig, provider: &str, model: &str) -> Option<String> {
    crate::selected_text_route(config)
        .filter(|route| route.provider != provider || route.model != model)
        .map(|route| format!("{}/{}", route.provider, route.model))
}

/// Asks before replacing the current text route. End of input means no.
pub(crate) fn confirm_switch(
    current: &str,
    next: &str,
    input: &mut dyn BufRead,
    out: &mut dyn Write,
) -> Result<bool> {
    write!(
        out,
        "Crumb's text model is {current}. Switch it to {next}? [y/N] "
    )?;
    out.flush()?;
    let mut answer = String::new();
    input.read_line(&mut answer)?;
    writeln!(out)?;
    Ok(matches!(
        answer.trim().to_ascii_lowercase().as_str(),
        "y" | "yes"
    ))
}

/// Writes the provider and its models into `config`, keeping anything the
/// user set that detection doesn't know about.
pub(crate) fn upsert_provider(
    config: &mut AgentConfig,
    server: LocalServer,
    base_url: &str,
    models: &[LocalModel],
) {
    let provider = config
        .providers
        .entry(server.id().to_owned())
        .or_insert_with(|| {
            ProviderConfig::new(
                server.display_name(),
                ProviderProtocol::OpenAiCompletions,
                base_url,
            )
        });
    base_url.clone_into(&mut provider.base_url);
    provider.protocol = ProviderProtocol::OpenAiCompletions;
    for detected in models {
        let index = provider
            .models
            .iter()
            .position(|model| model.id == detected.id)
            .unwrap_or_else(|| {
                provider
                    .models
                    .push(ProviderModel::new(detected.id.clone()));
                provider.models.len() - 1
            });
        let entry = &mut provider.models[index];
        entry.tool_calling = detected.tools == ToolSupport::Yes;
        let mut input = BTreeSet::from([Modality::Text]);
        if detected.vision {
            input.insert(Modality::Image);
        }
        entry.input = input;
        if let Some(window) = detected.context.window() {
            entry.context_window = Some(window);
        }
    }
}

fn tool_mark(tools: ToolSupport) -> &'static str {
    match tools {
        ToolSupport::Yes => "tools",
        ToolSupport::No => "no tools",
        ToolSupport::Unknown => "tools unknown",
    }
}

fn context_mark(context: ContextInfo) -> String {
    match (context.effective, context.maximum) {
        (Some(tokens), _) => format!(" · context {tokens}"),
        (None, Some(tokens)) => format!(" · up to {tokens} context"),
        (None, None) => String::new(),
    }
}

fn write_models(
    out: &mut dyn Write,
    server: LocalServer,
    base: &str,
    models: &[LocalModel],
    chosen: &str,
) -> Result<()> {
    writeln!(out, "◆ {} at {base} · {LOCAL_LABEL}", server.display_name())?;
    for model in models {
        let marker = if model.id == chosen { "●" } else { "○" };
        writeln!(
            out,
            "  {marker} {} · {}{}",
            model.id,
            tool_mark(model.tools),
            context_mark(model.context)
        )?;
    }
    Ok(())
}

/// Runs `crumb provider add`.
pub(crate) fn run(
    command: &AddCommand,
    cwd: &Path,
    input: &mut dyn BufRead,
    out: &mut dyn Write,
) -> Result<()> {
    let server = command.server;
    let (base, mut models) = find_server(server, command.url.as_deref())?;
    let chosen = choose_model(server, &models, command.model.as_deref())?;
    let inspector = Probe::new(server, &base, INSPECT_TIMEOUT)?;
    for model in models.iter_mut().take(MAX_INSPECTED_MODELS) {
        inspector.inspect(model);
    }
    // The first pick looked only at listed metadata; prefer a model the
    // inspection found able to call tools.
    let chosen = if command.model.is_none() {
        choose_model(server, &models, None).unwrap_or(chosen)
    } else {
        chosen
    };
    write_models(out, server, &base, &models, &chosen)?;
    let selected = models
        .iter()
        .find(|model| model.id == chosen)
        .context("the chosen model disappeared")?;
    for warning in [
        tool_warning(server, selected),
        context_warning(server, selected),
    ]
    .into_iter()
    .flatten()
    {
        writeln!(out, "  ⚠ {warning}")?;
    }
    let provider = server.id();
    let current = crate::load_raw_agent_config(cwd)?;
    let switch = match replaced_route(&current, provider, &chosen) {
        Some(current) if !command.yes => {
            confirm_switch(&current, &format!("{provider}/{chosen}"), input, out)?
        }
        _ => true,
    };
    crate::update_agent_config(cwd, |config| {
        upsert_provider(config, server, &base, &models);
        if switch {
            crate::select_text_model(config, provider, &chosen)?;
        }
        Ok(())
    })?;
    if switch {
        writeln!(out, "◆ Text model · {provider}/{chosen} · {LOCAL_LABEL}")?;
    } else {
        writeln!(
            out,
            "◆ Added {} with {} models; switch with `/model use {provider}/{chosen}`",
            server.display_name(),
            models.len()
        )?;
    }
    Ok(())
}

/// For `/model`: what each configured local server offers now. Runs only
/// when the user asks, with the short probe timeout.
pub(crate) fn write_local_servers(config: &AgentConfig, out: &mut dyn Write) -> Result<()> {
    let local = config
        .providers
        .iter()
        .filter_map(|(id, provider)| {
            LocalServer::for_provider(id, provider)
                .filter(|_| is_local_provider(id, provider))
                .map(|server| (id, provider, server))
        })
        .collect::<Vec<_>>();
    if local.is_empty() {
        return Ok(());
    }
    writeln!(out, "◆ Local servers · {LOCAL_LABEL}")?;
    for (id, provider, server) in local {
        let probe = Probe::new(server, &provider.base_url, PROBE_TIMEOUT)?;
        match probe.list_models() {
            Ok(models) => {
                let added = models
                    .iter()
                    .filter(|model| provider.models.iter().any(|known| known.id == model.id))
                    .count();
                writeln!(
                    out,
                    "  {id:<18} running · {} models, {added} added",
                    models.len()
                )?;
                for model in models
                    .iter()
                    .filter(|model| provider.models.iter().all(|known| known.id != model.id))
                {
                    writeln!(
                        out,
                        "    ○ {} · not added; run `crumb provider add {} --model {}`",
                        model.id,
                        server.id(),
                        model.id
                    )?;
                }
            }
            Err(error) => writeln!(out, "  {id:<18} {error}")?,
        }
    }
    Ok(())
}

/// Shared by a wrapped provider and its streams.
struct ErrorContext {
    display: String,
    origin: String,
    server: Option<LocalServer>,
    /// Models the config marks as unable to call tools.
    without_tools: BTreeSet<String>,
}

/// Rewrites the generic errors of a local server into what to do about them:
/// start the server, pull the model, pick a model with tools, or give it
/// more context.
pub(crate) struct LocalErrors {
    inner: Arc<dyn LlmProvider>,
    context: Arc<ErrorContext>,
}

impl LocalErrors {
    pub(crate) fn wrap(
        inner: Arc<dyn LlmProvider>,
        id: &str,
        provider: &ProviderConfig,
    ) -> Arc<dyn LlmProvider> {
        let base = provider.base_url.trim_end_matches('/');
        let context = ErrorContext {
            display: provider.display_name.clone(),
            origin: base.strip_suffix("/v1").unwrap_or(base).to_owned(),
            server: LocalServer::for_provider(id, provider),
            without_tools: provider
                .models
                .iter()
                .filter(|model| !model.tool_calling)
                .map(|model| model.id.clone())
                .collect(),
        };
        Arc::new(Self {
            inner,
            context: Arc::new(context),
        })
    }
}

/// The HTTP status in a provider error message such as "… with HTTP 404 Not Found".
fn http_status(message: &str) -> Option<u16> {
    let (_, rest) = message.split_once("HTTP ")?;
    rest.get(..3)?.parse().ok()
}

/// Explains `error` from the local server for a request to `model`.
fn explain(context: &ErrorContext, model: &str, error: &ProviderError) -> ProviderError {
    let name = &context.display;
    let origin = &context.origin;
    let message = match (error.kind, http_status(&error.message)) {
        (ProviderErrorKind::Unavailable, None) => format!(
            "{name} isn't running at {origin}. {}",
            context.server.map_or(
                "Start your local model server and try again.",
                LocalServer::start_hint
            )
        ),
        (_, Some(404)) => format!(
            "{name} doesn't have the model `{model}`. {}",
            context.server.map_or_else(
                || "Load or download it in your server first.".to_owned(),
                |server| server.missing_model_hint(model)
            )
        ),
        (_, Some(400 | 422)) if context.without_tools.contains(model) => format!(
            "{name} rejected the request: `{model}` isn't marked as able to call tools, and Crumb's agent needs them. Pick a model with tool support, for example with `crumb provider add {} --model <model>`.",
            context.server.map_or("ollama", LocalServer::id)
        ),
        (_, Some(status @ (400 | 413 | 422))) => format!(
            "{name} rejected the request (HTTP {status}). The usual causes are a model that can't call tools or a prompt longer than its context window. {}",
            context.server.map_or(
                "Give the model a longer context.",
                LocalServer::context_hint
            )
        ),
        (_, Some(status @ 500..=599)) => format!(
            "{name} failed to run `{model}` (HTTP {status}). Check the server's log; the model may not fit in memory."
        ),
        (ProviderErrorKind::Timeout, _) => format!(
            "{name} took too long to answer. A large model may still be loading; try again in a moment."
        ),
        _ => error.message.replace("Pollinations", name),
    };
    ProviderError::new(error.kind, message, error.retryable)
}

impl LlmProvider for LocalErrors {
    fn name(&self) -> &'static str {
        self.inner.name()
    }

    fn list_models(&self) -> ProviderFuture<'_, Vec<ModelInfo>> {
        Box::pin(async move {
            self.inner
                .list_models()
                .await
                .map_err(|error| explain(&self.context, "", &error))
        })
    }

    fn chat_stream(&self, request: ChatRequest) -> ProviderFuture<'_, Box<dyn ChatStream>> {
        Box::pin(async move {
            let model = request.model.clone();
            match self.inner.chat_stream(request).await {
                Ok(stream) => Ok(Box::new(LocalStream {
                    inner: stream,
                    context: Arc::clone(&self.context),
                    model,
                }) as Box<dyn ChatStream>),
                Err(error) => Err(explain(&self.context, &model, &error)),
            }
        })
    }

    fn embeddings(&self, request: EmbeddingRequest) -> ProviderFuture<'_, EmbeddingResponse> {
        Box::pin(async move {
            let model = request.model.clone();
            self.inner
                .embeddings(request)
                .await
                .map_err(|error| explain(&self.context, &model, &error))
        })
    }
}

struct LocalStream {
    inner: Box<dyn ChatStream>,
    context: Arc<ErrorContext>,
    model: String,
}

impl ChatStream for LocalStream {
    fn next(&mut self) -> ProviderFuture<'_, Option<crumb_llm::ChatEvent>> {
        Box::pin(async move {
            self.inner
                .next()
                .await
                .map_err(|error| explain(&self.context, &self.model, &error))
        })
    }
}

#[cfg(test)]
#[path = "local_models_tests.rs"]
mod tests;
