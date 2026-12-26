use std::collections::BTreeSet;
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use crumb_agent::{
    CancellationToken, CredentialReference, McpServer, McpTransport, RiskClass, ToolDescriptor,
    ToolHandler, ToolHost, ToolOutput, ToolTransport,
};
use crumb_auth::SecretString;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue};
use reqwest::{Client, Response};
use serde_json::{Value, json};

use crate::client::{
    DiscoveredTool, McpDiagnostic, parse_tool_output, parse_tools, redacted_error,
    validate_component,
};
use crate::oauth::{OAuthBearer, OAuthTokenStore, SIGN_IN_REQUIRED};

pub(crate) const PROTOCOL_VERSION: &str = "2025-11-25";
const SESSION_HEADER: &str = "mcp-session-id";
/// Upper bound on `tools/list` pages, so a server cannot loop discovery.
const MAX_TOOL_PAGES: usize = 64;

#[derive(Clone, Copy, Debug)]
pub struct StreamableHttpLimits {
    pub startup_timeout: Duration,
    pub request_timeout: Duration,
    pub max_response_bytes: usize,
    pub max_tools: usize,
}

impl Default for StreamableHttpLimits {
    fn default() -> Self {
        Self {
            startup_timeout: Duration::from_secs(10),
            request_timeout: Duration::from_secs(30),
            max_response_bytes: 1024 * 1024,
            max_tools: 256,
        }
    }
}

/// Registers enabled Streamable HTTP MCP servers. Static credentials are
/// resolved by the caller, and OAuth sign-ins are read from `oauth_store`, so
/// this transport never reads configuration secrets itself.
pub fn register_streamable_http_servers<F>(
    host: &mut ToolHost,
    servers: &[McpServer],
    limits: StreamableHttpLimits,
    oauth_store: &Arc<dyn OAuthTokenStore>,
    mut resolve_credential: F,
) -> Vec<McpDiagnostic>
where
    F: FnMut(&CredentialReference) -> Result<SecretString>,
{
    let mut diagnostics = Vec::new();
    for server in servers
        .iter()
        .filter(|server| server.enabled && server.transport == McpTransport::StreamableHttp)
    {
        let bearer = if server.oauth.is_some() {
            server
                .url
                .as_deref()
                .context("external MCP HTTP URL is missing")
                .and_then(|url| OAuthBearer::load(url, Arc::clone(oauth_store)))
                .map(|bearer| Some(Bearer::OAuth(Box::new(bearer))))
        } else {
            server
                .credential
                .as_ref()
                .map(&mut resolve_credential)
                .transpose()
                .map(|secret| secret.map(Bearer::Static))
        };
        let registered = bearer.and_then(|bearer| register_server(host, server, bearer, limits));
        if let Err(error) = registered {
            diagnostics.push(diagnostic(server, &error));
        }
    }
    diagnostics
}

/// A missing or expired sign-in says how to fix it; everything else is
/// reduced to the redacted vocabulary.
fn diagnostic(server: &McpServer, error: &anyhow::Error) -> McpDiagnostic {
    let message = if error.to_string().contains(SIGN_IN_REQUIRED) {
        format!("{SIGN_IN_REQUIRED} · run `crumb mcp login {}`", server.id)
    } else {
        redacted_error(error)
    };
    McpDiagnostic {
        server_id: server.id.clone(),
        message,
    }
}

/// How requests to one server are authorized.
enum Bearer {
    Static(SecretString),
    OAuth(Box<OAuthBearer>),
}

impl Bearer {
    fn token(&self) -> Result<SecretString> {
        match self {
            Self::Static(secret) => Ok(SecretString::new(secret.expose())),
            Self::OAuth(oauth) => oauth.token(),
        }
    }
}

/// The server rejected the request's credentials.
#[derive(Debug)]
struct Unauthorized;

impl fmt::Display for Unauthorized {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(SIGN_IN_REQUIRED)
    }
}

impl std::error::Error for Unauthorized {}

/// The server answered `404` to a request that carried a session ID: the
/// session is gone and a new one must be initialized.
#[derive(Debug)]
struct SessionExpired;

impl fmt::Display for SessionExpired {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("external MCP session expired")
    }
}

impl std::error::Error for SessionExpired {}

fn register_server(
    host: &mut ToolHost,
    server: &McpServer,
    bearer: Option<Bearer>,
    limits: StreamableHttpLimits,
) -> Result<()> {
    validate_component(&server.id, "server ID")?;
    let endpoint = server
        .url
        .as_deref()
        .context("external MCP HTTP URL is missing")?;
    let client = Arc::new(StreamableHttpClient::connect(endpoint, bearer, limits)?);
    let tools = client.discover()?;
    let mut names = BTreeSet::new();
    for tool in &tools {
        let namespaced = format!("mcp__{}__{}", server.id, tool.name);
        if !names.insert(namespaced.clone()) || host.descriptor(&namespaced).is_some() {
            bail!("external MCP tool namespace collision");
        }
    }
    for tool in tools {
        register_tool(host, server, &client, tool)?;
    }
    Ok(())
}

fn register_tool(
    host: &mut ToolHost,
    server: &McpServer,
    client: &Arc<StreamableHttpClient>,
    tool: DiscoveredTool,
) -> Result<()> {
    let namespaced = format!("mcp__{}__{}", server.id, tool.name);
    host.register(
        ToolDescriptor {
            name: namespaced,
            description: tool.description,
            input_schema: tool.input_schema,
            risk: RiskClass::NetworkAccess,
            transport: ToolTransport::Mcp {
                server_id: server.id.clone(),
                hints: tool.hints,
            },
        },
        Arc::new(HttpToolHandler {
            client: Arc::clone(client),
            remote_name: tool.name,
        }),
    )
}

struct StreamableHttpClient {
    client: Client,
    runtime: Mutex<tokio::runtime::Runtime>,
    endpoint: String,
    bearer: Option<Bearer>,
    session_id: Mutex<Option<String>>,
    request_lock: Mutex<()>,
    next_id: AtomicU64,
    limits: StreamableHttpLimits,
}

impl StreamableHttpClient {
    fn connect(
        endpoint: &str,
        bearer: Option<Bearer>,
        limits: StreamableHttpLimits,
    ) -> Result<Self> {
        if limits.max_response_bytes == 0 || limits.max_tools == 0 {
            bail!("MCP limits must be positive");
        }
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .context("external MCP HTTP runtime is unavailable")?;
        let client = runtime.block_on(async {
            Client::builder()
                .connect_timeout(limits.startup_timeout)
                .pool_max_idle_per_host(0)
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .context("external MCP HTTP client is unavailable")
        })?;
        let result = Self {
            client,
            runtime: Mutex::new(runtime),
            endpoint: endpoint.to_owned(),
            bearer,
            session_id: Mutex::new(None),
            request_lock: Mutex::new(()),
            next_id: AtomicU64::new(1),
            limits,
        };
        result.initialize()?;
        Ok(result)
    }

    fn initialize(&self) -> Result<()> {
        let _guard = self
            .request_lock
            .lock()
            .map_err(|_| anyhow!("external MCP HTTP request state is unavailable"))?;
        self.handshake()
    }

    /// Lists every tool, following `nextCursor` until the server stops.
    fn discover(&self) -> Result<Vec<DiscoveredTool>> {
        let mut tools = Vec::new();
        let mut cursors = BTreeSet::new();
        let mut params = json!({});
        loop {
            let result = self.request(
                "tools/list",
                &params,
                self.limits.startup_timeout,
                &CancellationToken::default(),
            )?;
            let page = result
                .get("tools")
                .and_then(Value::as_array)
                .context("external MCP tool list is malformed")?;
            if tools.len() + page.len() > self.limits.max_tools {
                bail!("external MCP advertised too many tools");
            }
            tools.extend(parse_tools(page));
            match result.get("nextCursor") {
                None | Some(Value::Null) => return Ok(tools),
                Some(Value::String(cursor))
                    if !cursor.is_empty()
                        && cursors.len() < MAX_TOOL_PAGES
                        && cursors.insert(cursor.clone()) =>
                {
                    params = json!({"cursor": cursor});
                }
                Some(_) => bail!("external MCP tool list pagination is invalid"),
            }
        }
    }

    fn call(
        &self,
        name: &str,
        arguments: &Value,
        cancellation: &CancellationToken,
    ) -> Result<ToolOutput> {
        let result = self.request(
            "tools/call",
            &json!({"name": name, "arguments": arguments}),
            self.limits.request_timeout,
            cancellation,
        )?;
        parse_tool_output(&result, self.limits.max_response_bytes)
    }

    fn request(
        &self,
        method: &str,
        params: &Value,
        timeout: Duration,
        cancellation: &CancellationToken,
    ) -> Result<Value> {
        let _guard = self
            .request_lock
            .lock()
            .map_err(|_| anyhow!("external MCP HTTP request state is unavailable"))?;
        match self.exchange(method, params, timeout, cancellation) {
            // The server ended the session without acting on the request:
            // start a new one, as the transport requires, and send it again.
            Err(error) if error.is::<SessionExpired>() && method != "initialize" => {
                self.clear_session()?;
                self.handshake()?;
                self.exchange(method, params, timeout, cancellation)
            }
            result => result,
        }
    }

    /// Sends `initialize` and `notifications/initialized`; the caller holds
    /// the request lock.
    fn handshake(&self) -> Result<()> {
        let result = self.exchange(
            "initialize",
            &json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "crumb", "version": env!("CARGO_PKG_VERSION")}
            }),
            self.limits.startup_timeout,
            &CancellationToken::default(),
        )?;
        if result.get("protocolVersion").and_then(Value::as_str) != Some(PROTOCOL_VERSION) {
            bail!("external MCP protocol version is invalid");
        }
        self.notification("notifications/initialized", &json!({}))
    }

    fn exchange(
        &self,
        method: &str,
        params: &Value,
        timeout: Duration,
        cancellation: &CancellationToken,
    ) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let message = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
        let retry_safe = matches!(method, "initialize" | "tools/list");
        // A rejected token is refreshed once; the server refused the request
        // before acting on it, so sending it again is safe.
        let (response, session_id) =
            match self.send(&message, Some(id), timeout, cancellation, retry_safe) {
                Err(error) if error.is::<Unauthorized>() && self.refresh_bearer()? => {
                    self.send(&message, Some(id), timeout, cancellation, retry_safe)?
                }
                result => result?,
            };
        self.update_session(session_id)?;
        if response.get("error").is_some() {
            bail!("external MCP request failed");
        }
        response
            .get("result")
            .cloned()
            .context("external MCP response has no result")
    }

    fn notification(&self, method: &str, params: &Value) -> Result<()> {
        let message = json!({"jsonrpc":"2.0","method":method,"params":params});
        let (_, session_id) = self.send(
            &message,
            None,
            self.limits.startup_timeout,
            &CancellationToken::default(),
            true,
        )?;
        self.update_session(session_id)
    }

    fn send(
        &self,
        message: &Value,
        expected_id: Option<u64>,
        timeout: Duration,
        cancellation: &CancellationToken,
        retry_safe: bool,
    ) -> Result<(Value, Option<String>)> {
        let encoded = serde_json::to_vec(message)?;
        if encoded.len() > self.limits.max_response_bytes {
            bail!("external MCP request exceeded the byte limit");
        }
        let session_id = self
            .session_id
            .lock()
            .map_err(|_| anyhow!("external MCP HTTP session state is unavailable"))?
            .clone();
        let maximum = self.limits.max_response_bytes;
        let request = HttpRequest {
            encoded,
            expected_id,
            retry_safe,
        };
        let runtime = self
            .runtime
            .lock()
            .map_err(|_| anyhow!("external MCP HTTP runtime is unavailable"))?;
        let runtime: &tokio::runtime::Runtime = &runtime;
        // Native turns call tools on a Tokio worker thread, where blocking on
        // another runtime panics, so each request runs on its own thread.
        thread::scope(|scope| {
            scope
                .spawn(|| {
                    // OAuth refreshes block on HTTP, so they also stay off
                    // the caller's runtime.
                    let token = self.bearer.as_ref().map(Bearer::token).transpose()?;
                    runtime.block_on(async {
                        match tokio::time::timeout(
                            timeout,
                            perform_request(
                                &self.client,
                                &self.endpoint,
                                token.as_ref(),
                                session_id.as_deref(),
                                maximum,
                                &request,
                                cancellation,
                            ),
                        )
                        .await
                        {
                            Ok(result) => result,
                            Err(_) => bail!("external MCP request timed out"),
                        }
                    })
                })
                .join()
                .map_err(|_| anyhow!("external MCP HTTP request failed"))?
        })
        .and_then(|result| {
            if cancellation.is_cancelled() {
                bail!("external MCP request cancelled");
            }
            Ok(result)
        })
    }

    /// Refreshes an OAuth sign-in; `false` when the credential is static.
    fn refresh_bearer(&self) -> Result<bool> {
        let Some(Bearer::OAuth(oauth)) = &self.bearer else {
            return Ok(false);
        };
        thread::scope(|scope| {
            scope
                .spawn(|| oauth.refresh())
                .join()
                .map_err(|_| anyhow!("{SIGN_IN_REQUIRED}"))?
        })?;
        Ok(true)
    }

    fn clear_session(&self) -> Result<()> {
        *self
            .session_id
            .lock()
            .map_err(|_| anyhow!("external MCP HTTP session state is unavailable"))? = None;
        Ok(())
    }

    fn update_session(&self, session_id: Option<String>) -> Result<()> {
        if let Some(session_id) = session_id {
            *self
                .session_id
                .lock()
                .map_err(|_| anyhow!("external MCP HTTP session state is unavailable"))? =
                Some(session_id);
        }
        Ok(())
    }
}

struct HttpRequest {
    encoded: Vec<u8>,
    expected_id: Option<u64>,
    retry_safe: bool,
}

async fn perform_request(
    client: &Client,
    endpoint: &str,
    credential: Option<&SecretString>,
    session_id: Option<&str>,
    maximum: usize,
    request: &HttpRequest,
    cancellation: &CancellationToken,
) -> Result<(Value, Option<String>)> {
    let mut headers = HeaderMap::new();
    headers.insert(
        ACCEPT,
        HeaderValue::from_static("application/json, text/event-stream"),
    );
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        "mcp-protocol-version",
        HeaderValue::from_static(PROTOCOL_VERSION),
    );
    if let Some(session_id) = session_id {
        headers.insert(
            SESSION_HEADER,
            HeaderValue::from_str(session_id).context("external MCP session ID is invalid")?,
        );
    }
    if let Some(credential) = credential {
        let mut value = HeaderValue::from_str(&format!("Bearer {}", credential.expose()))
            .context("external MCP credential is invalid")?;
        value.set_sensitive(true);
        headers.insert(AUTHORIZATION, value);
    }
    let send = || {
        client
            .post(endpoint)
            .headers(headers.clone())
            .body(request.encoded.clone())
            .send()
    };
    let first_attempt = tokio::select! {
        result = send() => result,
        () = cancellation.cancelled() => bail!("external MCP request cancelled"),
    };
    let response = match first_attempt {
        Ok(response) => response,
        Err(_) if request.retry_safe && !cancellation.is_cancelled() => tokio::select! {
            result = send() => result.map_err(|error| sanitized_http_error(&error))?,
            () = cancellation.cancelled() => bail!("external MCP request cancelled"),
        },
        Err(error) => return Err(sanitized_http_error(&error)),
    };
    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(anyhow::Error::new(Unauthorized));
    }
    if status == reqwest::StatusCode::NOT_FOUND && session_id.is_some() {
        return Err(anyhow::Error::new(SessionExpired));
    }
    if !status.is_success() {
        bail!("external MCP HTTP request failed with status {status}");
    }
    let session_id = response
        .headers()
        .get(SESSION_HEADER)
        .map(|value| value.to_str().map(str::to_owned))
        .transpose()
        .context("external MCP session ID is invalid")?;
    if request.expected_id.is_none() {
        return Ok((Value::Null, session_id));
    }
    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let body = read_bounded(response, maximum, cancellation).await?;
    if cancellation.is_cancelled() {
        bail!("external MCP request cancelled");
    }
    let value = if content_type.starts_with("text/event-stream") {
        parse_sse(&body, request.expected_id.expect("checked above"))?
    } else {
        serde_json::from_slice(&body).context("external MCP returned malformed JSON")?
    };
    if value.get("id").and_then(Value::as_u64) != request.expected_id {
        bail!("external MCP response ID is invalid");
    }
    Ok((value, session_id))
}

fn sanitized_http_error(error: &reqwest::Error) -> anyhow::Error {
    if error.is_timeout() {
        anyhow!("external MCP request timed out")
    } else {
        anyhow!("external MCP HTTP request failed")
    }
}

async fn read_bounded(
    mut response: Response,
    maximum: usize,
    cancellation: &CancellationToken,
) -> Result<Vec<u8>> {
    let mut body = Vec::new();
    while let Some(chunk) = tokio::select! {
        result = response.chunk() => result.context("external MCP HTTP response failed")?,
        () = cancellation.cancelled() => bail!("external MCP request cancelled"),
    } {
        if body.len().saturating_add(chunk.len()) > maximum {
            bail!("external MCP response exceeded the byte limit");
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

fn parse_sse(body: &[u8], expected_id: u64) -> Result<Value> {
    let text = std::str::from_utf8(body).context("external MCP SSE response is malformed")?;
    for line in text.lines() {
        let Some(data) = line.strip_prefix("data:") else {
            continue;
        };
        let value: Value =
            serde_json::from_str(data.trim()).context("external MCP SSE response is malformed")?;
        if value.get("id").and_then(Value::as_u64) == Some(expected_id) {
            return Ok(value);
        }
    }
    bail!("external MCP SSE response is malformed")
}

struct HttpToolHandler {
    client: Arc<StreamableHttpClient>,
    remote_name: String,
}

impl ToolHandler for HttpToolHandler {
    fn call(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<ToolOutput> {
        self.client.call(&self.remote_name, arguments, cancellation)
    }
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::thread;
    use std::time::Instant;

    use crumb_agent::{AgentMode, ConfiguredApprovals, DenyAllApprovals};

    use super::*;

    #[derive(Clone, Copy)]
    enum FixtureBehavior {
        Normal,
        HoldHeaders(&'static str),
        StreamThenHold(&'static str),
        DropFirst(&'static str),
        /// Answers `404` to the first request for this method, as a server
        /// does after it drops the session.
        ExpireSessionOnFirst(&'static str),
        /// Splits `tools/list` over two pages.
        Paginate,
    }

    struct FixtureSignals<'a> {
        calls: &'a AtomicUsize,
        headers: &'a Mutex<Vec<String>>,
        methods: &'a Mutex<Vec<String>>,
        requests: &'a mpsc::SyncSender<String>,
        chunks_sent: &'a mpsc::SyncSender<()>,
        connections_closed: &'a mpsc::SyncSender<bool>,
    }

    struct Fixture {
        url: String,
        calls: Arc<AtomicUsize>,
        headers: Arc<Mutex<Vec<String>>>,
        methods: Arc<Mutex<Vec<String>>>,
        requests: mpsc::Receiver<String>,
        chunks_sent: mpsc::Receiver<()>,
        connections_closed: mpsc::Receiver<bool>,
        stopped: Arc<AtomicBool>,
        worker: Option<thread::JoinHandle<()>>,
    }

    impl Fixture {
        fn start(malformed_list: bool) -> Self {
            Self::spawn(malformed_list, FixtureBehavior::Normal, None)
        }

        fn start_with_behavior(malformed_list: bool, behavior: FixtureBehavior) -> Self {
            Self::spawn(malformed_list, behavior, None)
        }

        fn start_with_redirect(redirect: (String, String)) -> Self {
            Self::spawn(false, FixtureBehavior::Normal, Some(redirect))
        }

        fn spawn(
            malformed_list: bool,
            behavior: FixtureBehavior,
            redirect: Option<(String, String)>,
        ) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").expect("fixture listener");
            listener.set_nonblocking(true).expect("fixture nonblocking");
            let address = listener.local_addr().expect("fixture address");
            let calls = Arc::new(AtomicUsize::new(0));
            let headers = Arc::new(Mutex::new(Vec::new()));
            let methods = Arc::new(Mutex::new(Vec::new()));
            let stopped = Arc::new(AtomicBool::new(false));
            let worker_calls = Arc::clone(&calls);
            let worker_headers = Arc::clone(&headers);
            let worker_methods = Arc::clone(&methods);
            let worker_stopped = Arc::clone(&stopped);
            let (request_sender, requests) = mpsc::sync_channel(16);
            let (chunk_sender, chunks_sent) = mpsc::sync_channel(2);
            let (closed_sender, connections_closed) = mpsc::sync_channel(2);
            let worker = thread::spawn(move || {
                while !worker_stopped.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            handle_request(
                                &mut stream,
                                &FixtureSignals {
                                    calls: &worker_calls,
                                    headers: &worker_headers,
                                    methods: &worker_methods,
                                    requests: &request_sender,
                                    chunks_sent: &chunk_sender,
                                    connections_closed: &closed_sender,
                                },
                                malformed_list,
                                behavior,
                                redirect.as_ref(),
                            );
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(2));
                        }
                        Err(_) => break,
                    }
                }
            });
            Self {
                url: format!("http://{address}/mcp"),
                calls,
                headers,
                methods,
                requests,
                chunks_sent,
                connections_closed,
                stopped,
                worker: Some(worker),
            }
        }

        fn server(&self) -> McpServer {
            McpServer {
                id: "remote".to_owned(),
                transport: McpTransport::StreamableHttp,
                command: std::path::PathBuf::new(),
                arguments: Vec::new(),
                url: Some(self.url.clone()),
                credential: None,
                oauth: None,
                enabled: true,
            }
        }
    }

    fn no_sign_ins() -> Arc<dyn OAuthTokenStore> {
        Arc::new(crate::oauth::MemoryTokenStore::default())
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            self.stopped.store(true, Ordering::Release);
            let _ = TcpStream::connect(
                self.url
                    .trim_start_matches("http://")
                    .trim_end_matches("/mcp"),
            );
            if let Some(worker) = self.worker.take() {
                let _ = worker.join();
            }
        }
    }

    fn handle_request(
        stream: &mut TcpStream,
        fixture: &FixtureSignals<'_>,
        malformed_list: bool,
        behavior: FixtureBehavior,
        redirect: Option<&(String, String)>,
    ) {
        // Windows inherits the listener's nonblocking mode on accept; block so the 1s
        // read timeout bounds the request instead of rejecting bytes that have not arrived.
        stream
            .set_nonblocking(false)
            .expect("fixture stream blocking");
        let Some((headers, body)) = read_http_request(stream) else {
            return;
        };
        fixture
            .headers
            .lock()
            .expect("fixture request headers")
            .push(headers);
        let Ok(message) = serde_json::from_slice::<Value>(&body) else {
            return;
        };
        let method = message.get("method").and_then(Value::as_str).unwrap_or("");
        let attempt = {
            let mut methods = fixture.methods.lock().expect("fixture request methods");
            methods.push(method.to_owned());
            methods
                .iter()
                .filter(|seen| seen.as_str() == method)
                .count()
        };
        let _ = fixture.requests.send(method.to_owned());

        if answer_with_behavior(stream, fixture, behavior, method, attempt) {
            return;
        }
        if let Some((redirect_method, location)) = redirect
            && method == redirect_method
        {
            let response = format!(
                "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            stream
                .write_all(response.as_bytes())
                .expect("fixture writes redirect response");
            stream.flush().expect("fixture flushes redirect response");
            stream
                .shutdown(std::net::Shutdown::Write)
                .expect("fixture closes redirect response");
            return;
        }
        if method == "notifications/initialized" {
            let _ = stream.write_all(
                b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
            return;
        }
        let id = message.get("id").cloned().unwrap_or(Value::Null);
        let payload = match method {
            "initialize" => json!({
                "jsonrpc":"2.0", "id":id,
                "result":{"protocolVersion":PROTOCOL_VERSION,"capabilities":{"tools":{}},"serverInfo":{"name":"fixture","version":"1"}}
            }),
            "tools/list" if malformed_list => {
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 1\r\nConnection: close\r\n\r\n{");
                let _ = stream.flush();
                let _ = stream.shutdown(std::net::Shutdown::Write);
                return;
            }
            "tools/list" if matches!(behavior, FixtureBehavior::Paginate) => {
                let cursor = message.pointer("/params/cursor").and_then(Value::as_str);
                let (name, next) = match cursor {
                    None => ("echo", json!("page-2")),
                    Some("page-2") => ("second", Value::Null),
                    Some(_) => return,
                };
                json!({
                    "jsonrpc":"2.0", "id":id,
                    "result":{"tools":[{"name":name,"description":"fixture","inputSchema":{"type":"object"}}],"nextCursor":next}
                })
            }
            "tools/list" => json!({
                "jsonrpc":"2.0", "id":id,
                "result":{"tools":[{"name":"echo","description":"fixture","inputSchema":{"type":"object"}}]}
            }),
            "tools/call" => {
                fixture.calls.fetch_add(1, Ordering::Relaxed);
                json!({"jsonrpc":"2.0","id":id,"result":{"content":[{"type":"text","text":"called"}],"isError":false}})
            }
            _ => return,
        };
        let encoded = serde_json::to_vec(&payload).expect("fixture JSON");
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: fixture-session\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            encoded.len()
        );
        let _ = stream.write_all(response.as_bytes());
        let _ = stream.write_all(&encoded);
    }

    /// Applies a fixture behavior that replaces the normal answer; `true`
    /// when the request has been answered.
    fn answer_with_behavior(
        stream: &mut TcpStream,
        fixture: &FixtureSignals<'_>,
        behavior: FixtureBehavior,
        method: &str,
        attempt: usize,
    ) -> bool {
        if let FixtureBehavior::DropFirst(drop_method) = behavior
            && method == drop_method
            && attempt == 1
        {
            let _ = stream.shutdown(std::net::Shutdown::Both);
            return true;
        }
        if let FixtureBehavior::ExpireSessionOnFirst(expired_method) = behavior
            && method == expired_method
            && attempt == 1
        {
            let _ = stream.write_all(
                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
            return true;
        }
        if let FixtureBehavior::HoldHeaders(held_method) = behavior
            && method == held_method
        {
            report_connection_close(stream, fixture.connections_closed);
            return true;
        }
        if let FixtureBehavior::StreamThenHold(held_method) = behavior
            && method == held_method
        {
            let body = b"{\"jsonrpc\":\"2.0\",";
            let response = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 256\r\nConnection: close\r\n\r\n";
            let _ = stream.write_all(response);
            let _ = stream.write_all(body);
            let _ = stream.flush();
            let _ = fixture.chunks_sent.send(());
            report_connection_close(stream, fixture.connections_closed);
            return true;
        }
        false
    }

    fn report_connection_close(stream: &mut TcpStream, closed: &mpsc::SyncSender<bool>) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let mut byte = [0_u8; 1];
        let disconnected = match stream.read(&mut byte) {
            Ok(0) => true,
            Err(error) => matches!(
                error.kind(),
                std::io::ErrorKind::ConnectionAborted
                    | std::io::ErrorKind::ConnectionReset
                    | std::io::ErrorKind::BrokenPipe
                    | std::io::ErrorKind::NotConnected
            ),
            Ok(_) => false,
        };
        let _ = closed.send(disconnected);
    }

    fn read_http_request(stream: &mut TcpStream) -> Option<(String, Vec<u8>)> {
        stream.set_read_timeout(Some(Duration::from_secs(1))).ok()?;
        let mut request = Vec::new();
        let mut byte = [0_u8; 1];
        while !request.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).ok()?;
            request.push(byte[0]);
            if request.len() > 16 * 1024 {
                return None;
            }
        }
        let headers = std::str::from_utf8(&request).ok()?;
        let length = headers
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        let mut body = vec![0; length];
        stream.read_exact(&mut body).ok()?;
        Some((headers.to_owned(), body))
    }

    fn header_value<'a>(headers: &'a str, expected_name: &str) -> Option<&'a str> {
        headers.lines().find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case(expected_name)
                .then(|| value.trim())
        })
    }

    fn wait_for_request(fixture: &Fixture, expected_method: &str) {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let method = fixture
                .requests
                .recv_timeout(remaining)
                .expect("fixture receives the expected request");
            if method == expected_method {
                return;
            }
        }
    }

    fn spawn_tool_call(
        client: StreamableHttpClient,
        cancellation: CancellationToken,
    ) -> (mpsc::Receiver<Result<ToolOutput>>, thread::JoinHandle<()>) {
        let (sender, receiver) = mpsc::sync_channel(1);
        let worker = thread::spawn(move || {
            let result = client.call("echo", &json!({}), &cancellation);
            let _ = sender.send(result);
        });
        (receiver, worker)
    }

    fn assert_connection_closed(fixture: &Fixture) {
        assert!(
            fixture
                .connections_closed
                .recv_timeout(Duration::from_secs(3))
                .expect("fixture observes client connection termination")
        );
    }

    #[test]
    fn remote_calls_are_discovered_and_denied_before_network() {
        let fixture = Fixture::start(false);
        let mut host = ToolHost::default();
        let diagnostics = register_streamable_http_servers(
            &mut host,
            &[fixture.server()],
            StreamableHttpLimits::default(),
            &no_sign_ins(),
            |_| unreachable!("fixture has no credential"),
        );
        assert_eq!(diagnostics, []);
        assert_eq!(
            host.descriptor("mcp__remote__echo")
                .expect("remote descriptor")
                .risk,
            RiskClass::NetworkAccess
        );
        assert!(
            host.call(
                "mcp__remote__echo",
                &json!({}),
                AgentMode::Auto,
                &DenyAllApprovals,
                &CancellationToken::default(),
            )
            .is_err()
        );
        assert_eq!(fixture.calls.load(Ordering::Relaxed), 0);

        let approvals = ConfiguredApprovals::default()
            .with_mcp_tools(["mcp__remote__echo".to_owned()].into_iter().collect());
        let output = host
            .call(
                "mcp__remote__echo",
                &json!({}),
                AgentMode::Auto,
                &approvals,
                &CancellationToken::default(),
            )
            .expect("approved remote call");
        assert_eq!(output.text, "called");
        assert_eq!(fixture.calls.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn remote_calls_work_from_inside_an_async_runtime() {
        let fixture = Fixture::start(false);
        let mut host = ToolHost::default();
        let diagnostics = register_streamable_http_servers(
            &mut host,
            &[fixture.server()],
            StreamableHttpLimits::default(),
            &no_sign_ins(),
            |_| unreachable!("fixture has no credential"),
        );
        assert_eq!(diagnostics, []);
        let approvals = ConfiguredApprovals::default()
            .with_mcp_tools(["mcp__remote__echo".to_owned()].into_iter().collect());
        // Native turns call tools on a Tokio worker thread.
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .expect("turn runtime");
        let output = runtime
            .block_on(async {
                host.call(
                    "mcp__remote__echo",
                    &json!({}),
                    AgentMode::Auto,
                    &approvals,
                    &CancellationToken::default(),
                )
            })
            .expect("remote call from inside a runtime");
        assert_eq!(output.text, "called");
    }

    #[test]
    fn malformed_remote_servers_are_isolated() {
        let fixture = Fixture::start(true);
        let mut host = ToolHost::default();
        let diagnostics = register_streamable_http_servers(
            &mut host,
            &[fixture.server()],
            StreamableHttpLimits::default(),
            &no_sign_ins(),
            |_| unreachable!("fixture has no credential"),
        );
        assert_eq!(diagnostics.len(), 1);
        assert!(diagnostics[0].message.contains("malformed"));
        assert!(host.descriptor("mcp__remote__echo").is_none());
    }

    #[test]
    fn bearer_authorization_and_protocol_headers_reach_the_configured_endpoint() {
        let fixture = Fixture::start(false);
        let token = "synthetic-mcp-test-token";
        let client = StreamableHttpClient::connect(
            &fixture.url,
            Some(Bearer::Static(SecretString::new(token))),
            StreamableHttpLimits::default(),
        )
        .expect("client initializes");
        client.discover().expect("tools are discovered");
        assert_eq!(
            client
                .call("echo", &json!({}), &CancellationToken::default())
                .expect("tool call succeeds")
                .text,
            "called"
        );

        let requests = fixture
            .headers
            .lock()
            .expect("fixture request headers")
            .clone();
        assert_eq!(requests.len(), 4, "initialize, notification, list, call");
        for headers in &requests {
            assert!(
                header_value(headers, "authorization")
                    .and_then(|value| value.strip_prefix("Bearer "))
                    .is_some_and(|value| value == token),
                "configured endpoint receives the synthetic bearer credential"
            );
            assert!(
                header_value(headers, "accept")
                    .is_some_and(|value| value == "application/json, text/event-stream"),
                "MCP Accept header is retained"
            );
            assert!(
                header_value(headers, "content-type")
                    .is_some_and(|value| value == "application/json"),
                "MCP Content-Type header is retained"
            );
            assert!(
                header_value(headers, "mcp-protocol-version")
                    .is_some_and(|value| value == PROTOCOL_VERSION),
                "MCP protocol version header is retained"
            );
            assert!(
                headers.starts_with("POST /mcp HTTP/1.1\r\n"),
                "MCP requests remain POST requests to the configured path"
            );
        }
        assert!(
            header_value(&requests[2], SESSION_HEADER).is_some(),
            "discovery request carries the negotiated session"
        );
        assert!(
            header_value(&requests[3], SESSION_HEADER).is_some(),
            "tool call carries the negotiated session"
        );
    }

    #[test]
    fn bearer_credentials_are_not_forwarded_to_a_redirect_destination() {
        let destination = Fixture::start(false);
        let token = "synthetic-mcp-redirect-test-token";
        let configured =
            Fixture::start_with_redirect(("tools/call".to_owned(), destination.url.clone()));
        let client = StreamableHttpClient::connect(
            &configured.url,
            Some(Bearer::Static(SecretString::new(token))),
            StreamableHttpLimits::default(),
        )
        .expect("client initializes");
        client.discover().expect("tools are discovered");
        let error = client
            .call("echo", &json!({}), &CancellationToken::default())
            .expect_err("redirect response must fail");

        assert!(
            error
                .to_string()
                .contains("external MCP HTTP request failed with status 302 Found"),
            "redirect produces a controlled HTTP error; received: {error:#}"
        );
        let configured_requests = configured
            .headers
            .lock()
            .expect("configured fixture request headers")
            .clone();
        assert_eq!(
            configured_requests.len(),
            4,
            "configured endpoint receives initialize, notification, discovery, and call"
        );
        assert!(
            header_value(&configured_requests[3], "authorization")
                .and_then(|value| value.strip_prefix("Bearer "))
                .is_some_and(|value| value == token),
            "configured endpoint receives the synthetic bearer credential"
        );
        assert!(
            destination
                .headers
                .lock()
                .expect("redirect fixture request headers")
                .is_empty(),
            "redirect destination receives no request or authorization header"
        );
    }

    #[test]
    fn credential_resolution_errors_are_redacted() {
        let fixture = Fixture::start(false);

        let mut host = ToolHost::default();
        let mut credential_server = fixture.server();
        credential_server.credential = Some(CredentialReference::Environment {
            name: "FIXTURE_SECRET".to_owned(),
        });
        let diagnostics = register_streamable_http_servers(
            &mut host,
            &[credential_server],
            StreamableHttpLimits::default(),
            &no_sign_ins(),
            |_| bail!("credential super-secret-value is missing"),
        );
        assert_eq!(diagnostics.len(), 1);
        assert!(!diagnostics[0].message.contains("super-secret-value"));
    }

    #[test]
    fn active_remote_calls_can_be_cancelled() {
        let fixture =
            Fixture::start_with_behavior(false, FixtureBehavior::HoldHeaders("tools/call"));
        let client = StreamableHttpClient::connect(
            &fixture.url,
            None,
            StreamableHttpLimits {
                request_timeout: Duration::from_secs(1),
                ..StreamableHttpLimits::default()
            },
        )
        .expect("client connects");
        let cancellation = CancellationToken::default();
        let (result, worker) = spawn_tool_call(client, cancellation.clone());
        wait_for_request(&fixture, "tools/call");
        cancellation.cancel();
        let error = result
            .recv_timeout(Duration::from_secs(3))
            .expect("cancelled call returns promptly")
            .expect_err("remote call is cancelled");
        worker.join().expect("tool call worker");
        assert!(error.to_string().contains("cancelled"));
        assert_connection_closed(&fixture);
    }

    #[test]
    fn cancellation_stops_response_body_streaming() {
        let fixture =
            Fixture::start_with_behavior(false, FixtureBehavior::StreamThenHold("tools/call"));
        let client = StreamableHttpClient::connect(
            &fixture.url,
            None,
            StreamableHttpLimits {
                request_timeout: Duration::from_secs(1),
                ..StreamableHttpLimits::default()
            },
        )
        .expect("client connects");
        let cancellation = CancellationToken::default();
        let (result, worker) = spawn_tool_call(client, cancellation.clone());
        wait_for_request(&fixture, "tools/call");
        fixture
            .chunks_sent
            .recv_timeout(Duration::from_secs(3))
            .expect("fixture sends a partial response body");
        cancellation.cancel();
        let error = result
            .recv_timeout(Duration::from_secs(3))
            .expect("cancelled streaming call returns promptly")
            .expect_err("remote call is cancelled");
        worker.join().expect("tool call worker");
        assert!(error.to_string().contains("cancelled"));
        assert_connection_closed(&fixture);
    }

    #[test]
    fn request_timeout_closes_the_in_flight_connection() {
        let fixture =
            Fixture::start_with_behavior(false, FixtureBehavior::HoldHeaders("tools/call"));
        let client = StreamableHttpClient::connect(
            &fixture.url,
            None,
            StreamableHttpLimits {
                request_timeout: Duration::from_millis(100),
                ..StreamableHttpLimits::default()
            },
        )
        .expect("client connects");
        let error = client
            .call("echo", &json!({}), &CancellationToken::default())
            .expect_err("delayed response times out");
        assert!(error.to_string().contains("timed out"));
        assert_connection_closed(&fixture);
    }

    #[test]
    fn startup_timeout_closes_the_initialization_connection() {
        let fixture =
            Fixture::start_with_behavior(false, FixtureBehavior::HoldHeaders("initialize"));
        let url = fixture.url.clone();
        let (sender, receiver) = mpsc::sync_channel(1);
        let worker = thread::spawn(move || {
            let result = StreamableHttpClient::connect(
                &url,
                None,
                StreamableHttpLimits {
                    startup_timeout: Duration::from_millis(100),
                    request_timeout: Duration::from_secs(1),
                    ..StreamableHttpLimits::default()
                },
            );
            let _ = sender.send(result);
        });
        wait_for_request(&fixture, "initialize");
        let result = receiver
            .recv_timeout(Duration::from_secs(3))
            .expect("initialization timeout returns promptly");
        let error = result.err().expect("delayed initialization times out");
        worker.join().expect("initialization worker");
        assert!(error.to_string().contains("timed out"));
        assert_connection_closed(&fixture);
    }

    #[test]
    fn discovery_follows_every_tool_page() {
        let fixture = Fixture::start_with_behavior(false, FixtureBehavior::Paginate);
        let tools =
            StreamableHttpClient::connect(&fixture.url, None, StreamableHttpLimits::default())
                .expect("client connects")
                .discover()
                .expect("paginated discovery");
        assert_eq!(tools.len(), 2, "both pages are discovered");

        let limited = StreamableHttpLimits {
            max_tools: 1,
            ..StreamableHttpLimits::default()
        };
        assert!(
            StreamableHttpClient::connect(&fixture.url, None, limited)
                .expect("client connects")
                .discover()
                .is_err(),
            "the tool limit counts every page"
        );
    }

    #[test]
    fn an_expired_session_is_initialized_again() {
        let fixture = Fixture::start_with_behavior(
            false,
            FixtureBehavior::ExpireSessionOnFirst("tools/call"),
        );
        let client =
            StreamableHttpClient::connect(&fixture.url, None, StreamableHttpLimits::default())
                .expect("client connects");
        client
            .call("echo", &json!({}), &CancellationToken::default())
            .expect("the call succeeds on a new session");
        let methods = fixture.methods.lock().expect("fixture methods").clone();
        assert_eq!(
            methods,
            [
                "initialize",
                "notifications/initialized",
                "tools/call",
                "initialize",
                "notifications/initialized",
                "tools/call",
            ]
        );
        assert_eq!(
            fixture.calls.load(Ordering::Relaxed),
            1,
            "the tool ran once"
        );
    }

    #[test]
    fn retries_only_idempotent_mcp_requests() {
        let discovery_fixture =
            Fixture::start_with_behavior(false, FixtureBehavior::DropFirst("tools/list"));
        // `connect` only initializes the session; discovery is a separate request.
        let tools = StreamableHttpClient::connect(
            &discovery_fixture.url,
            None,
            StreamableHttpLimits::default(),
        )
        .expect("client connects")
        .discover()
        .expect("tool discovery retries once");
        assert_eq!(tools.len(), 1);
        wait_for_request(&discovery_fixture, "tools/list");
        wait_for_request(&discovery_fixture, "tools/list");
        assert_eq!(
            discovery_fixture
                .methods
                .lock()
                .expect("fixture methods")
                .iter()
                .filter(|method| method.as_str() == "tools/list")
                .count(),
            2
        );

        let call_fixture =
            Fixture::start_with_behavior(false, FixtureBehavior::DropFirst("tools/call"));
        let client =
            StreamableHttpClient::connect(&call_fixture.url, None, StreamableHttpLimits::default())
                .expect("client connects");
        assert!(
            client
                .call("echo", &json!({}), &CancellationToken::default())
                .is_err()
        );
        wait_for_request(&call_fixture, "tools/call");
        assert_eq!(
            call_fixture
                .methods
                .lock()
                .expect("fixture methods")
                .iter()
                .filter(|method| method.as_str() == "tools/call")
                .count(),
            1
        );
    }

    #[test]
    fn sse_responses_select_the_matching_json_rpc_event() {
        let body = b"event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{}}\n\n";
        assert_eq!(
            parse_sse(body, 7).expect("valid SSE response")["id"],
            json!(7)
        );
    }

    #[test]
    fn duplicate_server_ids_report_a_tool_namespace_collision_diagnostic() {
        let fixture = Fixture::start(false);
        let mut host = ToolHost::default();
        let diagnostics = register_streamable_http_servers(
            &mut host,
            &[fixture.server(), fixture.server()],
            StreamableHttpLimits::default(),
            &no_sign_ins(),
            |_| unreachable!("fixture has no credential"),
        );
        assert_eq!(
            diagnostics,
            vec![McpDiagnostic {
                server_id: "remote".to_owned(),
                message: "external MCP tool namespace collision".to_owned(),
            }]
        );
    }
}
