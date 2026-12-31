//! chat.elixpo sign-in, catalogue, provider errors and teleport, against a
//! local stand-in server whose answers follow chat.elixpo's
//! `docs/CRUMB_API.md` and `tests/devices.test.ts`. Nothing here reaches the
//! network.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use crumb_auth::{CredentialStore, MemoryCredentialStore, SecretString};
use crumb_llm::{ProviderError, ProviderErrorKind};
use url::Url;

use super::catalogue::{self, Window};
use super::provider::map_error;
use super::sessions::{fetch_export, is_session_id};
use super::{
    ChatApi, ChatCommand, ChatOrigin, LoginIo, SIGN_IN_AGAIN, StoredIn, TokenStore, cached_plan,
    login, logout, parse, refresh_account, status, token_for_url,
};

/// A stand-in for chat.elixpo: answers each connection with the next
/// response and keeps every request it read.
struct Server {
    origin: String,
    requests: Arc<Mutex<Vec<String>>>,
    thread: Option<JoinHandle<()>>,
}

impl Server {
    fn spawn(responses: Vec<String>) -> Self {
        Self::spawn_for(|_| responses)
    }

    /// Binds first, then builds the responses for that origin.
    fn spawn_for(responses: impl FnOnce(&str) -> Vec<String>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("server binds");
        let origin = format!("http://{}", listener.local_addr().expect("address"));
        let responses = responses(&origin);
        let requests = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&requests);
        let thread = thread::spawn(move || {
            for response in responses {
                let (mut stream, _) = listener.accept().expect("request connects");
                let request = read_request(&mut stream);
                seen.lock().expect("requests").push(request);
                stream
                    .write_all(response.as_bytes())
                    .expect("response writes");
                stream.flush().expect("response flushes");
            }
        });
        Self {
            origin,
            requests,
            thread: Some(thread),
        }
    }

    fn api(&self) -> ChatApi {
        ChatApi::new(ChatOrigin::loopback_for_tests(&self.origin)).expect("client builds")
    }

    /// Waits for every response to be served, then returns the requests.
    fn finish(mut self) -> Vec<String> {
        if let Some(thread) = self.thread.take() {
            thread.join().expect("server finishes");
        }
        self.requests.lock().expect("requests").clone()
    }
}

fn read_request(stream: &mut TcpStream) -> String {
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .expect("timeout applies");
    let mut bytes = Vec::new();
    let mut chunk = [0_u8; 4096];
    let header_end = loop {
        let count = stream.read(&mut chunk).expect("request reads");
        assert!(count > 0, "request ended before its headers");
        bytes.extend_from_slice(&chunk[..count]);
        if let Some(position) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
            break position + 4;
        }
    };
    let headers = String::from_utf8_lossy(&bytes[..header_end]).to_ascii_lowercase();
    let length = headers
        .lines()
        .find_map(|line| line.strip_prefix("content-length:"))
        .and_then(|value| value.trim().parse::<usize>().ok())
        .unwrap_or(0);
    while bytes.len() < header_end + length {
        let count = stream.read(&mut chunk).expect("body reads");
        assert!(count > 0, "request ended before its body");
        bytes.extend_from_slice(&chunk[..count]);
    }
    String::from_utf8(bytes).expect("request is UTF-8")
}

fn reply(status: &str, extra_headers: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\
         {extra_headers}Connection: close\r\n\r\n{body}",
        body.len()
    )
}

fn ok(body: &str) -> String {
    reply("200 OK", "", body)
}

/// `/device/token` errors are a plain string, as RFC 8628 has them.
fn device_error(error: &str) -> String {
    reply("400 Bad Request", "", &format!(r#"{{"error":"{error}"}}"#))
}

/// Every other route answers `{"error": {"code", "message"}}`.
fn api_error(status: &str, extra_headers: &str, code: &str) -> String {
    reply(
        status,
        extra_headers,
        &format!(r#"{{"error":{{"code":"{code}","message":"{code} happened"}}}}"#),
    )
}

fn has_token(request: &str) -> bool {
    request
        .to_ascii_lowercase()
        .contains("authorization: bearer crumb_test")
}

fn store_with(token: Option<&str>) -> (TokenStore, tempfile::TempDir) {
    let dir = tempfile::tempdir().expect("state folder");
    let keyring = MemoryCredentialStore::default();
    if let Some(token) = token {
        keyring.set(&SecretString::new(token)).expect("token saved");
    }
    (
        TokenStore::new(Some(Box::new(keyring)), dir.path().join("chat-elixpo")),
        dir,
    )
}

const ME: &str =
    r#"{"user":{"name":"Ada"},"plan":"free","credits":{"daily":40,"extra":12},"scope":"crumb"}"#;
const MODELS: &str = r#"{"object":"list","data":[
    {"id":"balanced","object":"model","name":"Balanced","context_window":200000,"capabilities":{"tools":true,"vision":true,"reasoning":false}},
    {"id":"code","object":"model","name":"Code","context_window":null,"capabilities":{"tools":true,"vision":false,"reasoning":true}},
    {"id":"quick","object":"model"},
    {"id":"some-named-model","object":"model"},
    {"id":"bad id","object":"model"}
]}"#;

fn challenge(origin: &str) -> String {
    ok(&format!(
        r#"{{"device_code":"dc-1","user_code":"WDJB-MJHT","verification_uri":"{origin}/device","verification_uri_complete":"{origin}/device?code=WDJB-MJHT","expires_in":600,"interval":5}}"#
    ))
}

/// Runs `login` with a browser that always opens and a clock that only
/// records waits.
fn run_login(server: &Server, store: &TokenStore) -> (anyhow::Result<()>, String, Vec<Duration>) {
    let mut output = Vec::new();
    let mut waits = Vec::new();
    let mut opened = Vec::new();
    let result = {
        let mut open = |link: &str, _: &mut dyn Write| {
            opened.push(link.to_owned());
            Ok::<bool, anyhow::Error>(true)
        };
        let mut sleep = |wait: Duration| waits.push(wait);
        let mut io = LoginIo {
            writer: &mut output,
            open: &mut open,
            sleep: &mut sleep,
        };
        login(&server.api(), store, None, &mut io)
    };
    assert!(
        opened
            .iter()
            .all(|link| link.ends_with("/device?code=WDJB-MJHT"))
    );
    (
        result,
        String::from_utf8(output).expect("output is UTF-8"),
        waits,
    )
}

#[test]
fn the_device_flow_waits_through_pending_and_slow_down() {
    let server = Server::spawn_for(|origin| {
        vec![
            challenge(origin),
            device_error("authorization_pending"),
            device_error("slow_down"),
            device_error("authorization_pending"),
            ok(
                r#"{"access_token":"crumb_test","token_type":"Bearer","expires_in":7776000,"scope":"crumb"}"#,
            ),
            ok(ME),
            ok(MODELS),
        ]
    });
    let (store, _dir) = store_with(None);
    let (result, output, waits) = run_login(&server, &store);
    result.expect("sign-in succeeds");
    // slow_down adds five seconds, and the longer wait stays.
    assert_eq!(waits, [5, 5, 10, 10].map(Duration::from_secs));
    assert_eq!(
        store.load().expect("load").expect("token").expose(),
        "crumb_test"
    );
    // The code is printed even though the browser opened: the page asks
    // people to compare it.
    assert!(output.contains("Enter the code WDJB-MJHT"), "{output}");
    assert!(output.contains("Signed in as Ada · free plan"), "{output}");
    assert!(output.contains("4 chat.elixpo models"), "{output}");
    assert!(!output.contains("crumb_test"), "the token was printed");
    assert_eq!(cached_plan(store.dir()).as_deref(), Some("free"));

    let requests = server.finish();
    let authorize = &requests[0];
    assert!(authorize.starts_with("POST /api/crumb/v1/device/authorize "));
    assert!(authorize.contains(r#""client_name":"Crumb""#));
    assert!(authorize.contains(r#""device_name":"Crumb on "#));
    for poll in &requests[1..5] {
        assert!(poll.starts_with("POST /api/crumb/v1/device/token "));
        assert!(poll.contains(r#""grant_type":"urn:ietf:params:oauth:grant-type:device_code""#));
        assert!(poll.contains(r#""device_code":"dc-1""#));
    }
    // Only signed-in calls carry the token.
    assert!(requests[..5].iter().all(|request| !has_token(request)));
    assert!(requests[5].starts_with("GET /api/crumb/v1/me ") && has_token(&requests[5]));
    assert!(requests[6].starts_with("GET /api/crumb/v1/models ") && has_token(&requests[6]));
}

#[test]
fn a_declined_or_expired_sign_in_stops_with_a_clear_message() {
    for (error, expected) in [
        ("access_denied", "declined in the browser"),
        ("expired_token", "expired before it was approved"),
    ] {
        let server = Server::spawn_for(|origin| vec![challenge(origin), device_error(error)]);
        let (store, _dir) = store_with(None);
        let (result, _, waits) = run_login(&server, &store);
        let message = result.expect_err("sign-in stops").to_string();
        assert!(message.contains(expected), "{error}: {message}");
        assert_eq!(waits.len(), 1);
        assert!(store.load().expect("load").is_none());
        server.finish();
    }
}

#[test]
fn a_token_that_is_not_a_crumb_token_is_refused() {
    let server = Server::spawn_for(|origin| {
        vec![
            challenge(origin),
            ok(r#"{"access_token":"ghp_other","token_type":"Bearer"}"#),
        ]
    });
    let (store, _dir) = store_with(None);
    let (result, _, _) = run_login(&server, &store);
    assert!(result.is_err());
    assert!(store.load().expect("load").is_none());
    server.finish();
}

#[test]
fn the_device_name_is_a_label_of_at_most_sixty_characters() {
    assert!(super::default_device_name().starts_with("Crumb on "));
    assert_eq!(super::device_name(Some("  ")), super::default_device_name());
    assert_eq!(
        super::device_name(Some("Crumb on\nLinux\u{202e}")),
        "Crumb onLinux"
    );
    assert_eq!(
        super::device_name(Some(&"x".repeat(80))).chars().count(),
        60
    );
}

#[test]
fn the_token_goes_only_to_the_exact_chat_elixpo_origin() {
    let origin = ChatOrigin::production();
    let allowed = |url: &str| origin.allows(&Url::parse(url).expect("url"));
    assert!(allowed("https://chat.elixpo.com/api/crumb/v1/me"));
    assert!(allowed(
        "https://chat.elixpo.com:443/api/crumb/v1/sessions/a/export"
    ));
    assert!(allowed("https://CHAT.elixpo.com/x"));
    for refused in [
        "http://chat.elixpo.com/api/crumb/v1/me",
        "https://chat.elixpo.com:8443/api",
        "https://chat.elixpo.com.evil.example/api",
        "https://evil.example/?https://chat.elixpo.com",
        "https://api.chat.elixpo.com/",
        "https://elixpo.com/",
        "https://crumb.elixpo.com/",
        "data:text/plain,chat.elixpo.com",
    ] {
        assert!(!allowed(refused), "{refused} was allowed");
    }

    let (store, _dir) = store_with(Some("crumb_test"));
    let token = |url: &str| token_for_url(&origin, &store, &Url::parse(url).expect("url"));
    assert!(token("https://chat.elixpo.com/api/crumb/v1/sessions/a/export").is_some());
    assert!(token("https://example.com/session.json").is_none());
    assert!(token("https://chat.elixpo.com.evil.example/x").is_none());
}

#[test]
#[should_panic(expected = "only a loopback origin")]
fn tests_cannot_stand_in_for_chat_elixpo_with_a_remote_origin() {
    let _ = ChatOrigin::loopback_for_tests("https://example.com");
}

#[test]
fn redirects_keep_the_token_on_the_origin() {
    // Another origin: a second server that must never be asked.
    let elsewhere = TcpListener::bind("127.0.0.1:0").expect("second server binds");
    elsewhere.set_nonblocking(true).expect("non-blocking");
    let target = format!(
        "http://{}/steal",
        elsewhere.local_addr().expect("second address")
    );
    let server = Server::spawn(vec![reply(
        "302 Found",
        &format!("Location: {target}\r\n"),
        "",
    )]);
    let (store, _dir) = store_with(Some("crumb_test"));
    let error = refresh_account(&server.api(), &store)
        .err()
        .expect("the redirect is not followed");
    assert!(error.to_string().contains("did not follow it"), "{error}");
    assert_eq!(server.finish().len(), 1);
    assert!(
        elsewhere.accept().is_err(),
        "the other origin was contacted"
    );
    // A refused redirect is not a sign-out.
    assert!(store.load().expect("load").is_some());

    // Within the origin, the redirect is followed with the token.
    let server = Server::spawn_for(|origin| {
        vec![
            reply(
                "307 Temporary Redirect",
                &format!("Location: {origin}/api/crumb/v1/me-v2\r\n"),
                "",
            ),
            ok(ME),
        ]
    });
    refresh_account(&server.api(), &store).expect("same-origin redirect is followed");
    let requests = server.finish();
    assert!(requests[1].starts_with("GET /api/crumb/v1/me-v2 "));
    assert!(has_token(&requests[1]));
}

#[test]
fn a_401_deletes_the_token_and_asks_to_sign_in_again() {
    let server = Server::spawn(vec![api_error("401 Unauthorized", "", "unauthorized")]);
    let (store, _dir) = store_with(Some("crumb_test"));
    super::write_private(store.dir(), catalogue::CATALOGUE_FILE, b"{\"models\":[]}")
        .expect("catalogue");
    let error = status(&server.api(), &store, &mut Vec::new()).expect_err("signed out");
    assert_eq!(error.to_string(), SIGN_IN_AGAIN);
    assert!(store.load().expect("load").is_none());
    assert!(!store.dir().join(catalogue::CATALOGUE_FILE).exists());
    server.finish();
}

#[test]
fn status_shows_the_name_plan_and_credits() {
    let server = Server::spawn(vec![ok(ME)]);
    let (store, _dir) = store_with(Some("crumb_test"));
    let mut output = Vec::new();
    status(&server.api(), &store, &mut output).expect("status");
    let output = String::from_utf8(output).expect("UTF-8");
    assert!(output.contains("Signed in as Ada · free plan"), "{output}");
    assert!(output.contains("Credits: 40 daily, 12 extra"), "{output}");
    assert!(output.contains("the OS keyring"));
    assert!(!output.contains("crumb_test"));
    server.finish();
}

#[test]
fn logout_deletes_the_token_even_when_chat_elixpo_fails() {
    let server = Server::spawn(vec![api_error("500 Internal Server Error", "", "internal")]);
    let (store, _dir) = store_with(Some("crumb_test"));
    let mut output = Vec::new();
    logout(&server.api(), &store, &mut output).expect("logout");
    assert!(store.load().expect("load").is_none());
    let output = String::from_utf8(output).expect("UTF-8");
    assert!(output.contains("Deleted the chat.elixpo token"), "{output}");
    assert!(output.contains("internal happened"), "{output}");
    let requests = server.finish();
    assert!(requests[0].starts_with("DELETE /api/crumb/v1/device ") && has_token(&requests[0]));

    // When chat.elixpo cannot be reached at all, the token still goes.
    let (store, _dir) = store_with(Some("crumb_test"));
    let unreachable = TcpListener::bind("127.0.0.1:0").expect("bind");
    let origin = format!("http://{}", unreachable.local_addr().expect("address"));
    drop(unreachable);
    let api = ChatApi::new(ChatOrigin::loopback_for_tests(&origin)).expect("client");
    logout(&api, &store, &mut Vec::new()).expect("logout");
    assert!(store.load().expect("load").is_none());
}

#[test]
fn logout_ends_the_token_on_chat_elixpo() {
    let server = Server::spawn(vec![ok(r#"{"ok":true}"#)]);
    let (store, _dir) = store_with(Some("crumb_test"));
    let mut output = Vec::new();
    logout(&server.api(), &store, &mut output).expect("logout");
    assert!(
        String::from_utf8(output)
            .expect("UTF-8")
            .contains("ended there and deleted here")
    );
    assert!(store.load().expect("load").is_none());
    server.finish();
}

#[test]
fn without_a_keyring_the_token_is_an_owner_only_file() {
    let dir = tempfile::tempdir().expect("state folder");
    let store = TokenStore::new(None, dir.path().join("chat-elixpo"));
    let stored = store.save(&SecretString::new("crumb_test")).expect("saved");
    let path = store.dir().join("token");
    assert_eq!(stored, StoredIn::File(path.clone()));
    assert_eq!(
        store.load().expect("load").expect("token").expose(),
        "crumb_test"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).expect("file").permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).expect("widen");
        assert!(store.load().is_err(), "a file others can read is refused");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).expect("narrow");
    }
    assert!(store.forget().expect("forget"));
    assert!(!path.exists());
    assert!(!store.forget().expect("forget again"));
}

#[test]
fn the_catalogue_uses_capabilities_and_falls_back_for_packs() {
    let entries = catalogue::parse(MODELS.as_bytes()).expect("parses");
    let ids = entries
        .iter()
        .map(|entry| entry.model.id.as_str())
        .collect::<Vec<_>>();
    assert_eq!(ids, ["balanced", "code", "quick", "some-named-model"]);

    let [balanced, code, quick, named] = entries.as_slice() else {
        panic!("four models");
    };
    assert_eq!(balanced.model.context_window, Some(200_000));
    assert_eq!(balanced.window, Window::Reported);
    assert_eq!(balanced.model.display_name.as_deref(), Some("Balanced"));
    assert!(balanced.model.tool_calling);
    assert!(balanced.model.input.contains(&crumb_agent::Modality::Image));
    // A pack with a null window gets Crumb's assumption, marked as such.
    assert_eq!(
        code.model.context_window,
        Some(catalogue::DEFAULT_CONTEXT_WINDOW)
    );
    assert_eq!(code.window, Window::Assumed);
    // Without capabilities: packs call tools, named models are unknown.
    assert!(quick.model.tool_calling);
    assert_eq!(quick.window, Window::Assumed);
    assert_eq!(
        quick.model.display_name.as_deref(),
        Some("chat.elixpo quick pack")
    );
    assert!(!named.model.tool_calling);
    assert_eq!(named.model.context_window, None);
    assert_eq!(named.window, Window::Unknown);

    let provider = catalogue::provider_config(
        entries.into_iter().map(|entry| entry.model).collect(),
        &ChatOrigin::production(),
    );
    assert_eq!(provider.base_url, "https://chat.elixpo.com/api/crumb/v1");
    assert_eq!(provider.display_name, catalogue::DISPLAY_NAME);
    assert!(
        provider.credential.is_none(),
        "no credential reference is written"
    );
    let mut config = crumb_agent::AgentConfig::default();
    config.providers.insert("chat".to_owned(), provider);
    config.validate().expect("the provider is valid");

    assert!(catalogue::parse(b"not json").is_err());
    assert_eq!(
        catalogue::parse(br#"{"data":[]}"#).expect("empty"),
        Vec::<catalogue::Entry>::new()
    );
}

#[test]
fn provider_errors_name_credits_plans_size_and_rate_limits() {
    let error = |kind, status: &str| {
        ProviderError::new(
            kind,
            format!("Pollinations request failed with HTTP {status}"),
            false,
        )
    };
    let credits = map_error(
        &error(
            ProviderErrorKind::Other,
            "402 Payment Required (out_of_credits)",
        ),
        Some("free"),
    );
    assert!(
        credits
            .message
            .contains("out of chat.elixpo credits on the free plan")
    );
    let credits = map_error(
        &error(ProviderErrorKind::Other, "402 Payment Required"),
        None,
    );
    assert!(credits.message.contains("out of chat.elixpo credits ("));
    let upgrade = map_error(
        &error(
            ProviderErrorKind::Other,
            "402 Payment Required (upgrade_required)",
        ),
        Some("free"),
    );
    assert!(
        upgrade.message.contains("needs a higher plan than free"),
        "{}",
        upgrade.message
    );
    let limited = map_error(
        &error(ProviderErrorKind::RateLimited, "429 Too Many Requests"),
        None,
    );
    assert!(limited.message.contains("rate limiting"));
    assert_eq!(limited.kind, ProviderErrorKind::RateLimited);
    let large = map_error(
        &error(ProviderErrorKind::Other, "413 Payload Too Large"),
        None,
    );
    assert!(large.message.contains("too large") && large.message.contains("/compact"));
    let signed_out = map_error(
        &error(ProviderErrorKind::Authentication, "401 Unauthorized"),
        None,
    );
    assert_eq!(signed_out.message, SIGN_IN_AGAIN);
    let limit = map_error(
        &error(
            ProviderErrorKind::Other,
            "402 Payment Required (credit_limit)",
        ),
        Some("free"),
    );
    assert!(limit.message.contains("spending limit is reached"));
    for status in [
        "502 Bad Gateway (upstream_error)",
        "503 Service Unavailable",
    ] {
        let upstream = map_error(&error(ProviderErrorKind::Unavailable, status), None);
        assert!(
            upstream.message.contains("model provider failed"),
            "{}",
            upstream.message
        );
        assert_eq!(upstream.kind, ProviderErrorKind::Unavailable);
    }
    let invalid = map_error(
        &error(
            ProviderErrorKind::InvalidRequest,
            "400 Bad Request (invalid_model)",
        ),
        None,
    );
    assert_eq!(
        invalid.message,
        "chat.elixpo request failed with HTTP 400 Bad Request (invalid_model)"
    );
}

fn chat_provider(server: &Server, store: &Arc<TokenStore>) -> Arc<dyn crumb_llm::LlmProvider> {
    let forget_store = Arc::clone(store);
    let forget: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        let _ = forget_store.forget();
    });
    let token = store.load().expect("load").expect("token");
    let settings = crumb_agent::ProviderConfig::new(
        "chat.elixpo",
        crumb_agent::ProviderProtocol::OpenAiCompletions,
        "http://127.0.0.1/api/crumb/v1",
    );
    super::provider::build(
        &ChatOrigin::loopback_for_tests(&server.origin),
        &token,
        &settings,
        forget,
        Some("free".to_owned()),
    )
    .expect("provider builds")
}

fn ask(provider: &dyn crumb_llm::LlmProvider) -> Result<String, ProviderError> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    let request = crumb_llm::ChatRequest {
        model: "balanced".to_owned(),
        messages: vec![crumb_llm::ChatMessage::text(
            crumb_llm::ChatRole::User,
            "hi",
        )],
        tools: Vec::new(),
        tool_choice: crumb_llm::ToolChoice::Auto,
        max_output_tokens: None,
    };
    runtime.block_on(async {
        let mut stream = provider.chat_stream(request).await?;
        let mut text = String::new();
        while let Some(event) = stream.next().await? {
            if let crumb_llm::ChatEvent::TextDelta(delta) = event {
                text.push_str(&delta);
            }
        }
        Ok::<String, ProviderError>(text)
    })
}

#[test]
fn the_chat_provider_streams_from_chat_completions() {
    let stream = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n\
                  data: {\"choices\":[{\"delta\":{\"content\":\"hello\"},\"finish_reason\":\"stop\"}]}\n\n\
                  data: [DONE]\n\n";
    let server = Server::spawn(vec![stream.to_owned()]);
    let (store, _dir) = store_with(Some("crumb_test"));
    let store = Arc::new(store);
    assert_eq!(
        ask(chat_provider(&server, &store).as_ref()).expect("answer"),
        "hello"
    );
    let requests = server.finish();
    assert!(requests[0].starts_with("POST /api/crumb/v1/chat/completions "));
    assert!(has_token(&requests[0]));
    assert!(requests[0].contains(r#""stream":true"#));
}

#[test]
fn the_chat_provider_tells_out_of_credits_from_upgrade_required_and_signs_out_on_401() {
    let server = Server::spawn(vec![
        api_error("402 Payment Required", "", "out_of_credits"),
        api_error("402 Payment Required", "", "upgrade_required"),
        api_error("401 Unauthorized", "", "unauthorized"),
    ]);
    let (store, _dir) = store_with(Some("crumb_test"));
    let store = Arc::new(store);
    let provider = chat_provider(&server, &store);
    let message =
        |provider: &dyn crumb_llm::LlmProvider| ask(provider).expect_err("refused").message;
    assert!(message(provider.as_ref()).contains("out of chat.elixpo credits on the free plan"));
    assert!(message(provider.as_ref()).contains("needs a higher plan than free"));
    assert_eq!(message(provider.as_ref()), SIGN_IN_AGAIN);
    assert!(store.load().expect("load").is_none(), "a 401 signs out");
    server.finish();
}

fn stream(body: &str) -> String {
    format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{body}")
}

#[test]
fn an_error_inside_the_stream_fails_the_answer_but_never_signs_out() {
    let server = Server::spawn(vec![
        stream(
            "data: {\"choices\":[{\"delta\":{\"content\":\"hel\"},\"finish_reason\":null}]}\n\n\
             data: {\"error\":{\"code\":\"401\",\"message\":\"invalid api key\"}}\n\n",
        ),
        stream("data: {\"error\":{\"code\":401,\"type\":\"auth\"}}\n\ndata: [DONE]\n\n"),
        // A 5xx is retried before it is reported: three attempts.
        api_error("502 Bad Gateway", "", "upstream_error"),
        api_error("502 Bad Gateway", "", "upstream_error"),
        api_error("502 Bad Gateway", "", "upstream_error"),
    ]);
    let (store, _dir) = store_with(Some("crumb_test"));
    let store = Arc::new(store);
    let provider = chat_provider(&server, &store);
    for _ in 0..2 {
        let error = ask(provider.as_ref()).expect_err("the answer fails");
        assert_ne!(error.message, SIGN_IN_AGAIN);
        assert!(
            error.message.contains("failed during the answer"),
            "{}",
            error.message
        );
        assert!(
            store.load().expect("load").is_some(),
            "a mid-stream 401 signed out"
        );
    }
    let upstream = ask(provider.as_ref()).expect_err("upstream failed");
    assert!(
        upstream.message.contains("model provider failed"),
        "{}",
        upstream.message
    );
    assert!(store.load().expect("load").is_some(), "a 502 signed out");
    server.finish();
}

#[test]
fn a_stream_without_done_is_a_failed_answer() {
    let server = Server::spawn(vec![stream(
        "data: {\"choices\":[{\"delta\":{\"content\":\"half an ans\"},\"finish_reason\":\"stop\"}]}\n\n",
    )]);
    let (store, _dir) = store_with(Some("crumb_test"));
    let store = Arc::new(store);
    let error = ask(chat_provider(&server, &store).as_ref()).expect_err("incomplete");
    assert!(
        error.message.contains("stopped before it was complete"),
        "{}",
        error.message
    );
    assert!(store.load().expect("load").is_some());
    server.finish();
}

const SESSION: &str = r#"{"format":"crumb-session","version":1,"session":{"id":"s1","label":"Fix the build","turns":1,"workspace":{"name":"demo","git_branch":"main","git_remote":"https://github.com/elixpo/demo.git"}},"conversation":{"turns":[{"user":"Fix it with [key removed]","assistant":"First."}],"action_facts":["changed a.js"],"summary":"Changes to a.js were not pushed; they exist only on the website."},"tasks":[]}"#;

#[test]
fn teleport_by_id_fetches_the_export_and_names_each_refusal() {
    let server = Server::spawn(vec![
        ok(SESSION),
        api_error("404 Not Found", "", "not_found"),
        api_error("409 Conflict", "", "busy"),
        api_error("413 Payload Too Large", "", "too_large"),
        api_error(
            "429 Too Many Requests",
            "Retry-After: 125\r\n",
            "rate_limited",
        ),
        api_error("401 Unauthorized", "", "unauthorized"),
    ]);
    let api = server.api();
    let (store, _dir) = store_with(Some("crumb_test"));

    let bytes = fetch_export(&api, &store, "s1").expect("export");
    let file = crate::session_file::parse_session_file(&bytes).expect("a session file");
    let conversation = file.conversation.expect("conversation");
    assert_eq!(conversation.turns.len(), 1);
    assert!(
        conversation
            .summary
            .is_some_and(|summary| summary.contains("not pushed"))
    );

    let error = |id: &str| {
        fetch_export(&api, &store, id)
            .expect_err("refused")
            .to_string()
    };
    assert!(error("s1").contains("not found, or it is not yours"));
    assert!(error("s1").contains("a turn is still running on the web"));
    assert!(error("s1").contains("too large to move"));
    let limited = error("s1");
    assert!(
        limited.contains("30 every 10 minutes") && limited.contains("3 minutes"),
        "{limited}"
    );
    assert_eq!(error("s1"), SIGN_IN_AGAIN);
    assert!(store.load().expect("load").is_none(), "a 401 signs out");
    // Signed out now: no request is made.
    assert!(error("s1").contains("needs sign-in to chat.elixpo"));

    let requests = server.finish();
    assert_eq!(requests.len(), 6);
    assert!(requests.iter().all(|request| {
        request.starts_with("GET /api/crumb/v1/sessions/s1/export ") && has_token(request)
    }));
}

#[test]
fn session_ids_follow_the_contract() {
    for id in ["a", "s1", "A_b-9", &"z".repeat(64)] {
        assert!(is_session_id(id), "{id}");
    }
    for not_id in ["", "a.json", "a/b", "../x", "a b", "é", &"z".repeat(65)] {
        assert!(!is_session_id(not_id), "{not_id}");
    }
}

#[test]
fn sessions_are_listed_with_repo_branch_and_status() {
    let server = Server::spawn(vec![ok(
        r#"{"sessions":[{"id":"s1","title":"Fix the build","repo":"elixpo/demo","branch":"main","status":"ready","updated_at_ms":1766400000000},{"id":"../bad","title":"skipped"}]}"#,
    )]);
    let (store, _dir) = store_with(Some("crumb_test"));
    let mut output = Vec::new();
    super::sessions::list(&server.api(), &store, &mut output).expect("list");
    let output = String::from_utf8(output).expect("UTF-8");
    assert!(output.contains("s1") && output.contains("Fix the build"));
    assert!(
        output.contains("elixpo/demo @ main · ready · updated 2025-12-22"),
        "{output}"
    );
    assert!(!output.contains("skipped"));
    server.finish();
}

#[test]
fn chat_commands_parse() {
    let words = |line: &str| {
        line.split(' ')
            .map(std::ffi::OsString::from)
            .collect::<Vec<_>>()
    };
    assert_eq!(
        parse(&words("chat login")).expect("parses"),
        Some(ChatCommand::Login { device_name: None })
    );
    assert_eq!(
        parse(&words("chat login --device-name laptop")).expect("parses"),
        Some(ChatCommand::Login {
            device_name: Some("laptop".to_owned())
        })
    );
    assert_eq!(
        parse(&words("chat login --device-name=desk")).expect("parses"),
        Some(ChatCommand::Login {
            device_name: Some("desk".to_owned())
        })
    );
    for (line, command) in [
        ("chat status", ChatCommand::Status),
        ("chat models", ChatCommand::Models),
        ("chat sessions", ChatCommand::Sessions),
        ("chat logout", ChatCommand::Logout),
    ] {
        assert_eq!(parse(&words(line)).expect("parses"), Some(command));
    }
    assert!(parse(&words("chat")).is_err());
    assert!(parse(&words("chat login --verbose")).is_err());
    assert_eq!(parse(&words("auth login")).expect("not ours"), None);
}
