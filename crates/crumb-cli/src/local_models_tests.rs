use std::io::{BufRead, BufReader, Cursor, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::num::NonZeroUsize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crumb_agent::{
    AgentConfig, AgentMode, AgentSession, ApprovalBroker, ApprovalDecision, ApprovalRequest,
    CancellationToken, Modality, ProviderConfig, ProviderProtocol, RiskClass, SessionId,
    SessionJournal,
};
use crumb_harness::{HarnessEvent, HarnessLimits, HarnessTurn, NativeHarness};
use crumb_llm::{ChatMessage, ChatRequest, ChatRole, ProviderError, ProviderErrorKind, ToolChoice};
use serde_json::json;

use super::{
    AddCommand, ContextInfo, ErrorContext, LOCAL_LABEL, LocalModel, LocalServer,
    MIN_CONTEXT_TOKENS, Probe, ToolSupport, choose_model, confirm_switch, context_warning, explain,
    family_tool_support, parse, parse_llamacpp_props, parse_ollama_ps, parse_ollama_show,
    parse_ollama_tags, parse_openai_models, replaced_route, resolve_base_url, tool_warning,
    upsert_provider,
};

/// One recorded request: its request line and body.
type Recorded = Arc<Mutex<Vec<(String, String)>>>;

/// Answers a request line and its index among requests to the same path
/// with a status, a content type and a body.
type Responder = Box<dyn Fn(&str, usize) -> (u16, &'static str, String) + Send>;

/// A fake model server on 127.0.0.1. It records every request and stops
/// when dropped.
struct FakeServer {
    base: String,
    requests: Recorded,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl FakeServer {
    fn start(responder: Responder) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        listener.set_nonblocking(true).expect("nonblocking");
        let base = format!("http://{}/v1", listener.local_addr().expect("address"));
        let requests: Recorded = Arc::default();
        let stop = Arc::new(AtomicBool::new(false));
        let (seen, stopping) = (Arc::clone(&requests), Arc::clone(&stop));
        let thread = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(30);
            while !stopping.load(Ordering::Relaxed) && Instant::now() < deadline {
                match listener.accept() {
                    Ok((stream, _)) => serve(stream, &responder, &seen),
                    Err(_) => std::thread::sleep(Duration::from_millis(5)),
                }
            }
        });
        Self {
            base,
            requests,
            stop,
            thread: Some(thread),
        }
    }

    /// A server answering fixed JSON per path, 404 elsewhere.
    fn routes(routes: Vec<(&'static str, serde_json::Value)>) -> Self {
        Self::start(Box::new(move |line: &str, _: usize| {
            routes
                .iter()
                .find(|(path, _)| line.split_whitespace().nth(1) == Some(*path))
                .map_or((404, "application/json", "{}".to_owned()), |(_, body)| {
                    (200, "application/json", body.to_string())
                })
        }))
    }

    fn requests(&self) -> Vec<(String, String)> {
        self.requests.lock().expect("requests").clone()
    }
}

impl Drop for FakeServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn serve(stream: TcpStream, responder: &Responder, seen: &Recorded) {
    stream.set_nonblocking(false).expect("blocking stream");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .expect("timeout");
    let mut reader = BufReader::new(stream.try_clone().expect("clone"));
    let mut line = String::new();
    if reader.read_line(&mut line).unwrap_or(0) == 0 {
        return;
    }
    let line = line.trim_end().to_owned();
    let mut length = 0_usize;
    let mut headers = String::new();
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
            break;
        }
        if let Some(value) = header.to_ascii_lowercase().strip_prefix("content-length:") {
            length = value.trim().parse().unwrap_or(0);
        }
        headers.push_str(&header);
    }
    let mut body = vec![0_u8; length];
    let _ = reader.read_exact(&mut body);
    let path = line
        .split_whitespace()
        .nth(1)
        .unwrap_or_default()
        .to_owned();
    let index = {
        let mut seen = seen.lock().expect("requests");
        let index = seen
            .iter()
            .filter(|(seen_line, _)| seen_line.split_whitespace().nth(1) == Some(path.as_str()))
            .count();
        seen.push((
            format!("{line}\n{headers}"),
            String::from_utf8_lossy(&body).into_owned(),
        ));
        index
    };
    let (status, content_type, body) = responder(&line, index);
    let mut stream = stream;
    let _ = write!(
        stream,
        "HTTP/1.1 {status} X\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.flush();
}

/// A loopback port nothing listens on.
fn closed_port_base() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let address = listener.local_addr().expect("address");
    drop(listener);
    format!("http://{address}/v1")
}

fn local_provider(base: &str) -> ProviderConfig {
    ProviderConfig::new("Ollama", ProviderProtocol::OpenAiCompletions, base)
}

#[test]
fn servers_parse_by_name_and_alias() {
    for (name, server) in [
        ("ollama", LocalServer::Ollama),
        ("lmstudio", LocalServer::LmStudio),
        ("lm-studio", LocalServer::LmStudio),
        ("llamacpp", LocalServer::LlamaCpp),
        ("llama.cpp", LocalServer::LlamaCpp),
        ("llama-server", LocalServer::LlamaCpp),
        ("vllm", LocalServer::Vllm),
    ] {
        assert_eq!(LocalServer::parse(name), Some(server), "{name}");
    }
    assert_eq!(LocalServer::parse("pollinations"), None);
    let by_port = local_provider("http://127.0.0.1:8000/v1");
    assert_eq!(
        LocalServer::for_provider("my-box", &by_port),
        Some(LocalServer::Vllm)
    );
}

#[test]
fn command_parses_flags_and_rejects_unknown_ones() {
    let words = |words: &[&str]| {
        words
            .iter()
            .map(std::ffi::OsString::from)
            .collect::<Vec<_>>()
    };
    assert_eq!(parse(&words(&["mcp", "list"])).expect("other group"), None);
    assert_eq!(
        parse(&words(&[
            "provider",
            "add",
            "ollama",
            "--model",
            "qwen3:8b",
            "--url",
            "http://localhost:11500",
            "--yes"
        ]))
        .expect("parses"),
        Some(AddCommand {
            server: LocalServer::Ollama,
            url: Some("http://localhost:11500".to_owned()),
            model: Some("qwen3:8b".to_owned()),
            yes: true,
        })
    );
    assert!(parse(&words(&["provider", "add", "nope"])).is_err());
    assert!(parse(&words(&["provider", "add", "vllm", "--key", "x"])).is_err());
    assert!(parse(&words(&["provider"])).is_err());
}

#[test]
fn urls_stay_local_or_use_https() {
    assert_eq!(
        resolve_base_url("http://127.0.0.1:11434").expect("loopback"),
        "http://127.0.0.1:11434/v1"
    );
    assert_eq!(
        resolve_base_url("http://localhost:1234/v1/").expect("loopback"),
        "http://localhost:1234/v1"
    );
    assert_eq!(
        resolve_base_url("https://gpu.example.com/ollama").expect("https"),
        "https://gpu.example.com/ollama/v1"
    );
    let error = resolve_base_url("http://192.168.1.20:11434").expect_err("plain http remote");
    assert!(error.to_string().contains("needs HTTPS"));
    assert!(resolve_base_url("http://user:pass@localhost:11434").is_err());
}

#[test]
fn detection_lists_ollama_models_from_api_tags() {
    let server = FakeServer::routes(vec![(
        "/api/tags",
        json!({"models": [
            {"name": "qwen3:8b", "model": "qwen3:8b", "details": {"family": "qwen3"}},
            {"name": "gemma3:4b", "model": "gemma3:4b"},
            {"name": "\u{7}bad"}
        ]}),
    )]);
    let probe = Probe::new(LocalServer::Ollama, &server.base, super::PROBE_TIMEOUT).expect("probe");
    let models = probe.list_models().expect("models");
    let ids = models
        .iter()
        .map(|model| model.id.as_str())
        .collect::<Vec<_>>();
    assert_eq!(ids, ["gemma3:4b", "qwen3:8b"]);
    let requests = server.requests();
    assert!(requests[0].0.starts_with("GET /api/tags "));
    assert!(
        !requests[0]
            .0
            .to_ascii_lowercase()
            .contains("authorization:")
    );
}

#[test]
fn detection_lists_served_models_for_openai_compatible_servers() {
    for server_kind in [
        LocalServer::LmStudio,
        LocalServer::LlamaCpp,
        LocalServer::Vllm,
    ] {
        let server = FakeServer::routes(vec![(
            "/v1/models",
            json!({"object": "list", "data": [
                {"id": "Qwen/Qwen2.5-Coder-7B-Instruct", "max_model_len": 32_768},
                {"id": "llama-3.1-8b", "meta": {"n_ctx_train": 131_072}}
            ]}),
        )]);
        let probe = Probe::new(server_kind, &server.base, super::PROBE_TIMEOUT).expect("probe");
        let models = probe.list_models().expect("models");
        assert_eq!(models.len(), 2, "{server_kind:?}");
        assert_eq!(models[0].id, "Qwen/Qwen2.5-Coder-7B-Instruct");
        assert_eq!(models[0].context.effective, Some(32_768));
        assert_eq!(models[1].context.maximum, Some(131_072));
    }
}

#[test]
fn a_stopped_server_says_how_to_start_it() {
    let base = closed_port_base();
    for server in LocalServer::ALL {
        let error = Probe::new(server, &base, super::PROBE_TIMEOUT)
            .expect("probe")
            .list_models()
            .expect_err("nothing listens");
        let message = error.to_string();
        assert!(message.contains("isn't running"), "{message}");
        assert!(message.contains(server.start_hint()), "{message}");
    }
    let wrong = FakeServer::routes(Vec::new());
    let error = Probe::new(LocalServer::Ollama, &wrong.base, super::PROBE_TIMEOUT)
        .expect("probe")
        .list_models()
        .expect_err("404");
    assert!(error.to_string().contains("HTTP 404"));
}

#[test]
fn ollama_show_reports_tools_vision_and_context() {
    let payload = json!({
        "parameters": "num_keep                       24\nnum_ctx                        8192\nstop                           \"<|im_end|>\"",
        "model_info": {"general.architecture": "qwen3", "qwen3.context_length": 40_960},
        "capabilities": ["completion", "tools", "thinking"]
    });
    let (tools, vision, context) = parse_ollama_show(&payload);
    assert_eq!(tools, ToolSupport::Yes);
    assert!(!vision);
    assert_eq!(
        context,
        ContextInfo {
            effective: Some(8192),
            maximum: Some(40_960)
        }
    );

    let without = json!({"model_info": {"gemma3.context_length": 131_072}, "capabilities": ["completion", "vision"]});
    let (tools, vision, context) = parse_ollama_show(&without);
    assert_eq!(tools, ToolSupport::No);
    assert!(vision);
    assert_eq!(context.effective, None);

    let old = json!({"model_info": {"llama.context_length": 8192}});
    assert_eq!(parse_ollama_show(&old).0, ToolSupport::Unknown);
}

#[test]
fn loaded_context_comes_from_ps_and_props() {
    let ps = json!({"models": [{"name": "qwen3:8b", "model": "qwen3:8b", "context_length": 4096}]});
    assert_eq!(parse_ollama_ps(&ps, "qwen3:8b"), Some(4096));
    assert_eq!(parse_ollama_ps(&ps, "llama3.1:8b"), None);
    let props = json!({"default_generation_settings": {"n_ctx": 16_384}});
    assert_eq!(parse_llamacpp_props(&props), Some(16_384));
    assert_eq!(parse_openai_models(&json!({"data": []})), Vec::new());
    assert_eq!(parse_ollama_tags(&json!({})), Vec::new());
}

#[test]
fn ollama_inspection_reads_show_and_ps() {
    let server = FakeServer::routes(vec![
        (
            "/api/show",
            json!({"model_info": {"qwen3.context_length": 40_960}, "capabilities": ["completion", "tools"]}),
        ),
        (
            "/api/ps",
            json!({"models": [{"name": "qwen3:8b", "context_length": 4096}]}),
        ),
    ]);
    let probe = Probe::new(LocalServer::Ollama, &server.base, super::PROBE_TIMEOUT).expect("probe");
    let mut model = LocalModel::new("qwen3:8b");
    probe.inspect(&mut model);
    assert_eq!(model.tools, ToolSupport::Yes);
    assert_eq!(model.context.effective, Some(4096));
    assert_eq!(model.context.maximum, Some(40_960));
    let show = server
        .requests()
        .into_iter()
        .find(|(line, _)| line.starts_with("POST /api/show "))
        .expect("show request");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&show.1).expect("json")["model"],
        "qwen3:8b"
    );
}

#[test]
fn families_decide_tool_support_when_the_server_cannot() {
    assert_eq!(family_tool_support("Qwen/Qwen3-8B"), ToolSupport::Yes);
    assert_eq!(
        family_tool_support("meta-llama/Llama-3.1-8B-Instruct"),
        ToolSupport::Yes
    );
    assert_eq!(family_tool_support("openai/gpt-oss-20b"), ToolSupport::Yes);
    assert_eq!(family_tool_support("codellama-13b"), ToolSupport::No);
    assert_eq!(family_tool_support("deepseek-coder-6.7b"), ToolSupport::No);
    assert_eq!(family_tool_support("my-finetune"), ToolSupport::Unknown);
}

#[test]
fn warnings_cover_missing_tools_and_small_contexts() {
    let mut model = LocalModel::new("gemma3:4b");
    model.tools = ToolSupport::No;
    let tools = tool_warning(LocalServer::Ollama, &model).expect("no tools");
    assert!(tools.contains("can't call tools"));
    model.tools = ToolSupport::Unknown;
    let unknown = tool_warning(LocalServer::LlamaCpp, &model).expect("unknown");
    assert!(unknown.contains("tool support unknown") && unknown.contains("--jinja"));
    model.tools = ToolSupport::Yes;
    assert_eq!(tool_warning(LocalServer::Vllm, &model), None);

    model.context = ContextInfo {
        effective: Some(4096),
        maximum: Some(131_072),
    };
    let small = context_warning(LocalServer::Ollama, &model).expect("small");
    assert!(small.contains("4096-token") && small.contains("OLLAMA_CONTEXT_LENGTH"));
    assert!(small.contains("num_ctx"));
    model.context.effective = Some(MIN_CONTEXT_TOKENS);
    assert_eq!(context_warning(LocalServer::Ollama, &model), None);
    model.context.effective = None;
    let unknown = context_warning(LocalServer::Ollama, &model).expect("ollama default");
    assert!(unknown.contains("4096 tokens"));
    assert_eq!(context_warning(LocalServer::Vllm, &model), None);
    model.context.maximum = Some(8192);
    assert!(
        context_warning(LocalServer::Vllm, &model)
            .expect("short model")
            .contains("at most 8192")
    );
}

fn detected() -> Vec<LocalModel> {
    let mut coder = LocalModel::new("qwen3:8b");
    coder.tools = ToolSupport::Yes;
    coder.context = ContextInfo {
        effective: Some(32_768),
        maximum: Some(40_960),
    };
    let mut chat = LocalModel::new("gemma3:4b");
    chat.tools = ToolSupport::No;
    chat.vision = true;
    vec![chat, coder]
}

#[test]
fn the_chosen_model_prefers_tools_and_names_missing_ones() {
    let models = detected();
    assert_eq!(
        choose_model(LocalServer::Ollama, &models, None).expect("pick"),
        "qwen3:8b"
    );
    let error =
        choose_model(LocalServer::Ollama, &models, Some("llama3.1:8b")).expect_err("not pulled");
    assert!(error.to_string().contains("ollama pull llama3.1:8b"));
    let error = choose_model(LocalServer::Ollama, &[], None).expect_err("empty");
    assert!(error.to_string().contains("ollama pull"));
}

#[test]
fn config_gets_the_provider_models_and_route() {
    let mut config = crate::builtin_agent_config();
    upsert_provider(
        &mut config,
        LocalServer::Ollama,
        "http://127.0.0.1:11434/v1",
        &detected(),
    );
    crate::select_text_model(&mut config, "ollama", "qwen3:8b").expect("select");
    config.validate().expect("valid config");
    let provider = &config.providers["ollama"];
    assert_eq!(provider.base_url, "http://127.0.0.1:11434/v1");
    assert_eq!(provider.protocol, ProviderProtocol::OpenAiCompletions);
    assert_eq!(provider.credential, None);
    let coder = provider
        .models
        .iter()
        .find(|m| m.id == "qwen3:8b")
        .expect("coder");
    assert!(coder.tool_calling);
    assert_eq!(coder.context_window, Some(32_768));
    let chat = provider
        .models
        .iter()
        .find(|m| m.id == "gemma3:4b")
        .expect("chat");
    assert!(!chat.tool_calling);
    assert!(chat.input.contains(&Modality::Image));
    let route = crate::selected_text_route(&config).expect("route");
    assert_eq!(
        (route.provider.as_str(), route.model.as_str()),
        ("ollama", "qwen3:8b")
    );
    assert!(super::text_route_is_local(&config));
    assert!(config.providers.contains_key("pollinations"));

    // Running it again updates in place instead of duplicating.
    upsert_provider(
        &mut config,
        LocalServer::Ollama,
        "http://127.0.0.1:11434/v1",
        &detected(),
    );
    assert_eq!(config.providers["ollama"].models.len(), 2);
}

#[test]
fn replacing_a_route_asks_first() {
    let config = crate::builtin_agent_config();
    let current = replaced_route(&config, "ollama", "qwen3:8b").expect("pollinations route");
    assert!(current.starts_with("pollinations/"));
    let mut out = Vec::new();
    assert!(
        confirm_switch(
            &current,
            "ollama/qwen3:8b",
            &mut Cursor::new("y\n"),
            &mut out
        )
        .expect("yes")
    );
    assert!(String::from_utf8_lossy(&out).contains("Switch it to ollama/qwen3:8b? [y/N]"));
    assert!(
        !confirm_switch(
            &current,
            "ollama/qwen3:8b",
            &mut Cursor::new("\n"),
            &mut Vec::new()
        )
        .expect("no")
    );
    assert!(
        !confirm_switch(
            &current,
            "ollama/qwen3:8b",
            &mut Cursor::new(""),
            &mut Vec::new()
        )
        .expect("eof")
    );

    let mut local = config;
    upsert_provider(
        &mut local,
        LocalServer::Ollama,
        "http://127.0.0.1:11434/v1",
        &detected(),
    );
    crate::select_text_model(&mut local, "ollama", "qwen3:8b").expect("select");
    assert_eq!(replaced_route(&local, "ollama", "qwen3:8b"), None);
}

fn ollama_fixture() -> FakeServer {
    FakeServer::routes(vec![
        (
            "/api/tags",
            json!({"models": [{"name": "qwen3:8b"}, {"name": "gemma3:4b"}]}),
        ),
        (
            "/api/show",
            json!({"model_info": {"qwen3.context_length": 40_960}, "parameters": "num_ctx 32768", "capabilities": ["completion", "tools"]}),
        ),
        ("/api/ps", json!({"models": []})),
    ])
}

#[test]
fn provider_add_writes_config_and_respects_a_declined_switch() {
    let server = ollama_fixture();
    let origin = server.base.trim_end_matches("/v1").to_owned();
    let declined = tempfile::TempDir::new().expect("workspace");
    let mut out = Vec::new();
    let command = AddCommand {
        server: LocalServer::Ollama,
        url: Some(origin.clone()),
        model: None,
        yes: false,
    };
    super::run(&command, declined.path(), &mut Cursor::new("n\n"), &mut out).expect("add");
    let text = String::from_utf8_lossy(&out);
    assert!(
        text.contains("Switch it to ollama/gemma3:4b?")
            || text.contains("Switch it to ollama/qwen3:8b?"),
        "{text}"
    );
    assert!(text.contains(LOCAL_LABEL));
    let config = crate::load_raw_agent_config(declined.path()).expect("config");
    assert!(config.providers.contains_key("ollama"));
    assert!(!super::text_route_is_local(&config));

    let accepted = tempfile::TempDir::new().expect("workspace");
    let command = AddCommand {
        model: Some("qwen3:8b".to_owned()),
        yes: true,
        ..command
    };
    let mut out = Vec::new();
    super::run(&command, accepted.path(), &mut Cursor::new(""), &mut out).expect("add");
    let config = crate::load_raw_agent_config(accepted.path()).expect("config");
    let route = crate::selected_text_route(&config).expect("route");
    assert_eq!(route.model, "qwen3:8b");
    let model = config.providers["ollama"]
        .models
        .iter()
        .find(|m| m.id == "qwen3:8b")
        .expect("model");
    assert!(model.tool_calling);
    assert_eq!(model.context_window, Some(32_768));
    assert!(super::text_route_is_local(&config));
}

fn error_context() -> ErrorContext {
    ErrorContext {
        display: "Ollama".to_owned(),
        origin: "http://127.0.0.1:11434".to_owned(),
        server: Some(LocalServer::Ollama),
        without_tools: ["gemma3:4b".to_owned()].into(),
    }
}

#[test]
fn server_errors_become_instructions() {
    let context = error_context();
    let error = |kind, message: &str| ProviderError::new(kind, message, false);
    let refused = explain(
        &context,
        "qwen3:8b",
        &error(
            ProviderErrorKind::Unavailable,
            "Pollinations is unavailable",
        ),
    );
    assert!(refused.message.contains("isn't running") && refused.message.contains("ollama serve"));
    let missing = explain(
        &context,
        "qwen3:8b",
        &error(
            ProviderErrorKind::InvalidRequest,
            "Pollinations request failed with HTTP 404 Not Found",
        ),
    );
    assert!(missing.message.contains("ollama pull qwen3:8b"));
    let toolless = explain(
        &context,
        "gemma3:4b",
        &error(
            ProviderErrorKind::InvalidRequest,
            "Pollinations request failed with HTTP 400 Bad Request",
        ),
    );
    assert!(toolless.message.contains("call tools"));
    let long = explain(
        &context,
        "qwen3:8b",
        &error(
            ProviderErrorKind::InvalidRequest,
            "Pollinations request failed with HTTP 400 Bad Request",
        ),
    );
    assert!(long.message.contains("context window") && long.message.contains("num_ctx"));
    let crashed = explain(
        &context,
        "qwen3:8b",
        &error(
            ProviderErrorKind::Unavailable,
            "Pollinations request failed with HTTP 500 Internal Server Error",
        ),
    );
    assert!(crashed.message.contains("HTTP 500") && !crashed.message.contains("isn't running"));
    let other = explain(
        &context,
        "qwen3:8b",
        &error(
            ProviderErrorKind::Protocol,
            "Pollinations returned an invalid response",
        ),
    );
    assert_eq!(other.message, "Ollama returned an invalid response");
}

#[test]
fn a_turn_against_a_stopped_server_says_how_to_start_it() {
    let provider = local_provider(&closed_port_base());
    let provider =
        crate::agent_runtime::native_chat_provider("ollama", &provider).expect("provider");
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    let request = ChatRequest {
        model: "qwen3:8b".to_owned(),
        messages: vec![ChatMessage::text(ChatRole::User, "hi")],
        tools: Vec::new(),
        tool_choice: ToolChoice::Auto,
        max_output_tokens: None,
    };
    let error = runtime
        .block_on(provider.chat_stream(request))
        .err()
        .expect("nothing listens");
    assert!(error.message.contains("ollama serve"), "{}", error.message);
}

#[test]
fn local_models_are_labelled_and_connected_ones_are_not() {
    let mut config = crate::builtin_agent_config();
    assert!(!super::text_route_is_local(&config));
    let pollinations_route = crate::selected_text_route(&config).expect("route").clone();
    assert!(!crate::footer_model_label(&config, &pollinations_route).contains(LOCAL_LABEL));
    // Pollinations stays remote even if pointed at a loopback address.
    let pollinations = local_provider("http://127.0.0.1:9/v1");
    assert!(!super::is_local_provider("pollinations", &pollinations));

    upsert_provider(
        &mut config,
        LocalServer::Ollama,
        "http://127.0.0.1:11434/v1",
        &detected(),
    );
    crate::select_text_model(&mut config, "ollama", "qwen3:8b").expect("select");
    let route = crate::selected_text_route(&config).expect("route").clone();
    assert_eq!(
        crate::footer_model_label(&config, &route),
        format!("qwen3:8b · {LOCAL_LABEL}")
    );
}

#[test]
fn the_model_picker_labels_local_models() {
    use reedline::Completer;

    let workspace = tempfile::TempDir::new().expect("workspace");
    std::fs::create_dir_all(workspace.path().join(".crumb")).expect("config directory");
    let mut config = AgentConfig::default();
    upsert_provider(
        &mut config,
        LocalServer::Ollama,
        "http://127.0.0.1:11434/v1",
        &detected(),
    );
    std::fs::write(
        workspace.path().join(".crumb/agent.json"),
        serde_json::to_vec(&config).expect("json"),
    )
    .expect("config written");
    let mut completer = crate::completion::CrumbCompleter::new(
        crate::completion::CompletionWorkspace::new(workspace.path().to_path_buf()),
    );
    let settings = completer.complete("?", 1);
    let local = settings
        .suggestions()
        .iter()
        .find(|candidate| candidate.value == "/model use ollama/qwen3:8b")
        .expect("local model is selectable");
    assert!(
        local
            .display_override
            .as_deref()
            .is_some_and(|display| display.contains(LOCAL_LABEL)),
        "{:?}",
        local.display_override
    );
}

/// Approves every tool call: the test checks where requests go, not policy.
struct AllowAll;

impl ApprovalBroker for AllowAll {
    fn decide(
        &self,
        _request: &ApprovalRequest,
        _arguments: &serde_json::Value,
        _cancellation: &CancellationToken,
    ) -> ApprovalDecision {
        ApprovalDecision::AllowOnce
    }
}

fn sse(chunks: &[serde_json::Value]) -> String {
    let mut body = String::new();
    for chunk in chunks {
        body.push_str("data: ");
        body.push_str(&chunk.to_string());
        body.push_str("\n\n");
    }
    body.push_str("data: [DONE]\n\n");
    body
}

/// First a tool call, then plain answers (the final reply, then the summary).
fn chat_fixture() -> FakeServer {
    FakeServer::start(Box::new(|line: &str, index: usize| {
        if !line.starts_with("POST /v1/chat/completions ") {
            return (404, "application/json", "{}".to_owned());
        }
        let body = if index == 0 {
            sse(&[
                json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_1", "type": "function", "function": {"name": "current_time", "arguments": "{\"utc_offset\":\"+05:30\"}"}}]}, "finish_reason": null}]}),
                json!({"choices": [{"delta": {}, "finish_reason": "tool_calls"}]}),
            ])
        } else {
            sse(&[
                json!({"choices": [{"delta": {"content": "It is late afternoon in Kolkata."}, "finish_reason": null}]}),
                json!({"choices": [{"delta": {}, "finish_reason": "stop"}]}),
            ])
        };
        (200, "text/event-stream", body)
    }))
}

/// The network guard: with a local text model, the agent's tools hold
/// nothing that calls a remote service on its own. Every tool that can reach
/// the network asks first.
#[test]
fn a_local_model_turn_registers_no_automatic_remote_tools() {
    let workspace = tempfile::TempDir::new().expect("workspace");
    let mut config = crate::builtin_agent_config();
    upsert_provider(
        &mut config,
        LocalServer::Ollama,
        "http://127.0.0.1:11434/v1",
        &detected(),
    );
    crate::select_text_model(&mut config, "ollama", "qwen3:8b").expect("select");
    let host = crate::workspace_read_host(
        workspace.path(),
        &config,
        Some("fixture-key".to_owned()),
        None,
    )
    .expect("tools");
    let names = host
        .tools()
        .map(|tool| tool.name.clone())
        .collect::<Vec<_>>();
    assert!(
        !names
            .iter()
            .any(|name| name == "web_search" || name == "jev_decide"),
        "{names:?}"
    );
    for tool in host
        .tools()
        .filter(|tool| tool.risk == RiskClass::NetworkAccess)
    {
        // Discord tools exist only on a machine with a stored bot token.
        assert!(
            [
                "web_fetch",
                "github_issue",
                "github",
                "github_write",
                "screenshot",
            ]
            .contains(&tool.name.as_str())
                || tool.name.starts_with("discord_"),
            "{} reaches the network",
            tool.name
        );
    }
}

/// A full turn (chat, a tool call, the answer) and compaction against a fake
/// local server: every request goes to it, carries no credential, and offers
/// the model no Pollinations tool.
#[test]
fn chat_tools_and_compaction_stay_on_the_local_server() {
    let server = chat_fixture();
    let workspace = tempfile::TempDir::new().expect("workspace");
    let mut config = crate::builtin_agent_config();
    upsert_provider(&mut config, LocalServer::Ollama, &server.base, &detected());
    crate::select_text_model(&mut config, "ollama", "qwen3:8b").expect("select");
    let route = crate::selected_text_route(&config).expect("route").clone();
    let provider =
        crate::agent_runtime::native_chat_provider("ollama", &config.providers["ollama"])
            .expect("provider");
    let tools = crate::workspace_read_host(
        workspace.path(),
        &config,
        Some("fixture-key".to_owned()),
        None,
    )
    .expect("tools");
    let limits = HarnessLimits {
        max_model_rounds: NonZeroUsize::new(4).expect("non-zero"),
        max_tool_calls: NonZeroUsize::new(4).expect("non-zero"),
        max_output_bytes: NonZeroUsize::new(65_536).expect("non-zero"),
        max_history_turns: NonZeroUsize::new(12).expect("non-zero"),
        turn_timeout: Duration::from_secs(30),
        max_turn_tokens: 0,
    };
    let harness = NativeHarness::new(provider, tools, Arc::new(AllowAll), limits);
    let id = SessionId::new("local-offline").expect("id");
    let journal =
        SessionJournal::open(&workspace.path().join(".crumb/sessions"), &id).expect("journal");
    let mut session =
        AgentSession::start(id, AgentMode::Auto, workspace.path().to_path_buf(), journal)
            .expect("session");
    let mut conversation = harness.conversation();
    let turn = HarnessTurn {
        model: route.model.clone(),
        user_message: "What time is it in Kolkata?".to_owned(),
        images: Vec::new(),
        persona: None,
        project_instructions: Vec::new(),
        output_style: None,
        static_context: Vec::new(),
        selected_skills: Vec::new(),
        trusted_context: Vec::new(),
        max_output_tokens: None,
    };
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("runtime");
    let mut events: Vec<HarnessEvent> = Vec::new();
    let outcome = runtime
        .block_on(harness.run_turn(
            &mut session,
            &mut conversation,
            turn,
            &CancellationToken::default(),
            &mut events,
        ))
        .expect("turn");
    assert_eq!(outcome.tool_calls, 1);
    assert!(outcome.text.contains("Kolkata"));

    let summariser = crate::compaction::Summariser::for_route(&config, &route);
    let notice = crate::compaction::compact(&mut conversation, summariser.as_ref(), 0, None, false)
        .expect("compacted");
    assert!(notice.summarised);

    let requests = server.requests();
    assert_eq!(requests.len(), 3, "{requests:?}");
    for (head, body) in &requests {
        assert!(head.starts_with("POST /v1/chat/completions "), "{head}");
        assert!(
            !head.to_ascii_lowercase().contains("authorization:"),
            "{head}"
        );
        assert!(!body.contains("\"web_search\"") && !body.contains("\"jev_decide\""));
    }
}
