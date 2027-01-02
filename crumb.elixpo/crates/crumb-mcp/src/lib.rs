//! Policy-enforcing MCP server owned by Crumb.

mod client;
mod http_client;
pub mod oauth;

pub use client::{
    McpDiagnostic, McpResource, StdioMcpLimits, list_stdio_resources, read_stdio_resource,
    register_stdio_servers,
};
pub use http_client::{StreamableHttpLimits, register_streamable_http_servers};
pub use oauth::{DefaultTokenStore, FileTokenStore, KeyringTokenStore, OAuthTokenStore};

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use crumb_agent::{
    AgentMode, ApprovalBroker, CancellationToken, RiskClass, ToolCallErrorKind, ToolHost,
};
use serde_json::{Map, Value, json};

const JSON_RPC_VERSION: &str = "2.0";
const MODERN_PROTOCOL: &str = "2026-07-28";
const LEGACY_PROTOCOL: &str = "2025-11-25";
const MAX_LINE_BYTES: usize = 1024 * 1024;
/// Requests read ahead of the running one; a full queue pauses reading stdin.
const MAX_QUEUED_FRAMES: usize = 64;

type InFlight = Mutex<HashMap<RequestKey, CancellationToken>>;

/// JSON-RPC dispatcher supporting the modern stateless protocol and the
/// immediately preceding initialize-based protocol.
pub struct McpDispatcher {
    host: ToolHost,
    approvals: Arc<dyn ApprovalBroker>,
    mode: AgentMode,
    server_version: String,
    in_flight: Arc<InFlight>,
}

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
enum RequestKey {
    String(String),
    Int(i64),
    Uint(u64),
    Other(String),
}

impl RequestKey {
    fn from_value(value: &Value) -> Option<Self> {
        if value.is_null() {
            return None;
        }
        if let Some(int) = value.as_i64() {
            Some(Self::Int(int))
        } else if let Some(uint) = value.as_u64() {
            Some(Self::Uint(uint))
        } else if let Some(text) = value.as_str() {
            Some(Self::String(text.to_owned()))
        } else {
            Some(Self::Other(value.to_string()))
        }
    }
}

struct InFlightRequestGuard<'a> {
    in_flight: &'a InFlight,
    key: Option<RequestKey>,
    token: CancellationToken,
}

impl Drop for InFlightRequestGuard<'_> {
    fn drop(&mut self) {
        let Some(key) = self.key.take() else {
            return;
        };
        let mut active = self
            .in_flight
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(current) = active.get(&key)
            && current.shares_signal_with(&self.token)
        {
            active.remove(&key);
        }
    }
}

impl McpDispatcher {
    #[must_use]
    pub fn new(
        host: ToolHost,
        approvals: Arc<dyn ApprovalBroker>,
        mode: AgentMode,
        server_version: impl Into<String>,
    ) -> Self {
        Self {
            host,
            approvals,
            mode,
            server_version: server_version.into(),
            in_flight: Arc::default(),
        }
    }

    pub fn set_mode(&mut self, mode: AgentMode) {
        self.mode = mode;
    }

    /// Handles one complete newline-delimited JSON-RPC frame.
    ///
    /// Notifications return `None`; requests always return a response, including
    /// parse and protocol errors.
    #[must_use]
    pub fn handle_line(&self, line: &str, cancellation: &CancellationToken) -> Option<Vec<u8>> {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            return Some(response_error(&Value::Null, -32700, "parse error"));
        };
        let Some(object) = value.as_object() else {
            return Some(response_error(&Value::Null, -32600, "invalid request"));
        };
        let id = object.get("id").cloned();
        if object.get("jsonrpc").and_then(Value::as_str) != Some(JSON_RPC_VERSION) {
            return id.map(|id| response_error(&id, -32600, "invalid request"));
        }
        let Some(method) = object.get("method").and_then(Value::as_str) else {
            return id.map(|id| response_error(&id, -32600, "invalid request"));
        };
        let params = object.get("params").unwrap_or(&Value::Null);
        let Some(id) = id else {
            if method == "notifications/cancelled" {
                cancel(&self.in_flight, params);
            }
            return None;
        };
        Some(match method {
            "server/discover" => response_result(&id, &self.discovery()),
            "initialize" => self.initialize(&id, params),
            "ping" => response_result(&id, &json!({})),
            "tools/list" => response_result(&id, &self.list_tools()),
            "tools/call" => self.call_tool(&id, params, cancellation),
            _ => response_error(&id, -32601, "method not found"),
        })
    }

    fn discovery(&self) -> Value {
        json!({
            "protocolVersion": MODERN_PROTOCOL,
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "crumb", "version": self.server_version}
        })
    }

    fn initialize(&self, id: &Value, params: &Value) -> Vec<u8> {
        let requested = params.get("protocolVersion").and_then(Value::as_str);
        if requested != Some(LEGACY_PROTOCOL) {
            return response_error(id, -32602, "unsupported protocol version");
        }
        response_result(
            id,
            &json!({
                "protocolVersion": LEGACY_PROTOCOL,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "crumb", "version": self.server_version}
            }),
        )
    }

    fn list_tools(&self) -> Value {
        let tools = self
            .host
            .tools()
            .map(|tool| {
                json!({
                    "name": tool.name,
                    "description": tool.description,
                    "inputSchema": tool.input_schema,
                    "annotations": annotations(tool.risk),
                    "execution": {"taskSupport": "forbidden"}
                })
            })
            .collect::<Vec<_>>();
        json!({"tools": tools})
    }

    fn call_tool(&self, id: &Value, params: &Value, cancellation: &CancellationToken) -> Vec<u8> {
        let guard = self.register_request(id, cancellation);
        let Some(name) = params.get("name").and_then(Value::as_str) else {
            return response_error(id, -32602, "tool name is required");
        };
        let arguments = params
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| Value::Object(Map::new()));
        if !arguments.is_object() {
            return response_error(id, -32602, "tool arguments must be an object");
        }
        match self.host.call(
            name,
            &arguments,
            self.mode,
            self.approvals.as_ref(),
            &guard.token,
        ) {
            Ok(output) => response_result(id, &tool_result(output)),
            Err(error) if error.kind == ToolCallErrorKind::UnknownTool => {
                response_error(id, -32602, "unknown tool")
            }
            Err(error) => response_result(
                id,
                &json!({
                    "content": [{"type":"text", "text":error.to_string()}],
                    "isError": true
                }),
            ),
        }
    }

    fn register_request(
        &self,
        id: &Value,
        cancellation: &CancellationToken,
    ) -> InFlightRequestGuard<'_> {
        let key = RequestKey::from_value(id);
        let token = key.as_ref().map_or_else(CancellationToken::default, |key| {
            register(&self.in_flight, key.clone())
        });
        if cancellation.is_cancelled() {
            token.cancel();
        }
        InFlightRequestGuard {
            in_flight: &self.in_flight,
            key,
            token,
        }
    }
}

/// Returns the request's token, keeping one registered when its line was read.
fn register(in_flight: &InFlight, key: RequestKey) -> CancellationToken {
    in_flight
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .entry(key)
        .or_default()
        .clone()
}

fn cancel(in_flight: &InFlight, params: &Value) {
    let Some(key) = params.get("requestId").and_then(RequestKey::from_value) else {
        return;
    };
    let active = in_flight
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(token) = active.get(&key) {
        token.cancel();
    }
}

/// Serves newline-delimited MCP until EOF.
///
/// Input is read on its own thread so a cancel reaches a running call.
/// Requests run one at a time and are answered in arrival order.
///
/// # Errors
///
/// Returns an error for I/O failures or oversized protocol frames.
pub fn serve_stdio(
    dispatcher: &McpDispatcher,
    reader: impl BufRead + Send + 'static,
    writer: &mut dyn Write,
    cancellation: &CancellationToken,
) -> Result<()> {
    serve_stdio_with_heartbeat(dispatcher, reader, writer, cancellation, HEARTBEAT_INTERVAL)
}

/// How often a running call that carries a progress token reports progress.
/// Clients such as Claude Code drop a server that stays silent for too long,
/// and a delegated `crumb_agent` task can run for many minutes.
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);

fn serve_stdio_with_heartbeat(
    dispatcher: &McpDispatcher,
    reader: impl BufRead + Send + 'static,
    writer: &mut dyn Write,
    cancellation: &CancellationToken,
    heartbeat: Duration,
) -> Result<()> {
    let (sender, frames) = mpsc::sync_channel(MAX_QUEUED_FRAMES);
    let in_flight = Arc::clone(&dispatcher.in_flight);
    // Not joined: a failed write must not wait for a read blocked on stdin.
    std::thread::spawn(move || read_frames(reader, &in_flight, &sender));
    for frame in frames {
        let text: String = frame?;
        let response = match progress_token(&text) {
            Some(token) => {
                handle_with_heartbeat(dispatcher, &text, cancellation, &token, heartbeat, writer)?
            }
            None => dispatcher.handle_line(&text, cancellation),
        };
        if let Some(response) = response {
            write_message(writer, &response)?;
        }
    }
    Ok(())
}

/// Queues frames until EOF, applying cancellations as soon as they arrive.
fn read_frames(
    mut reader: impl BufRead,
    in_flight: &InFlight,
    sender: &mpsc::SyncSender<Result<String>>,
) {
    loop {
        let frame = match read_line(&mut reader) {
            Ok(Some(line)) if line.iter().all(u8::is_ascii_whitespace) => continue,
            Ok(Some(line)) => String::from_utf8(line).context("MCP input is not UTF-8"),
            Ok(None) => return,
            Err(error) => Err(error),
        };
        if let Ok(text) = &frame
            && on_arrival(text, in_flight)
        {
            continue;
        }
        let failed = frame.is_err();
        if sender.send(frame).is_err() || failed {
            return;
        }
    }
}

/// Applies a cancel or registers a tool call; true when the frame is finished.
fn on_arrival(line: &str, in_flight: &InFlight) -> bool {
    let Ok(request) = serde_json::from_str::<Value>(line) else {
        return false;
    };
    if request.get("jsonrpc").and_then(Value::as_str) != Some(JSON_RPC_VERSION) {
        return false;
    }
    let method = request.get("method").and_then(Value::as_str);
    match (method, request.get("id")) {
        (Some("notifications/cancelled"), None) => {
            cancel(in_flight, request.get("params").unwrap_or(&Value::Null));
            true
        }
        (Some("tools/call"), Some(id)) => {
            if let Some(key) = RequestKey::from_value(id) {
                register(in_flight, key);
            }
            false
        }
        _ => false,
    }
}

/// The progress token of a `tools/call` request, when the client sent one.
fn progress_token(line: &str) -> Option<Value> {
    let request = serde_json::from_str::<Value>(line).ok()?;
    if request.get("method").and_then(Value::as_str) != Some("tools/call") {
        return None;
    }
    request
        .pointer("/params/_meta/progressToken")
        .filter(|token| token.is_string() || token.is_number())
        .cloned()
}

/// Runs one request on a worker thread and reports progress until it ends.
fn handle_with_heartbeat(
    dispatcher: &McpDispatcher,
    line: &str,
    cancellation: &CancellationToken,
    token: &Value,
    heartbeat: Duration,
    writer: &mut dyn Write,
) -> Result<Option<Vec<u8>>> {
    std::thread::scope(|scope| {
        let (done, finished) = mpsc::channel();
        scope.spawn(move || {
            let _ = done.send(dispatcher.handle_line(line, cancellation));
        });
        let started = Instant::now();
        let mut beats = 0_u64;
        loop {
            match finished.recv_timeout(heartbeat) {
                Ok(response) => return Ok(response),
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    beats += 1;
                    let notification = encode(&json!({
                        "jsonrpc": JSON_RPC_VERSION,
                        "method": "notifications/progress",
                        "params": {
                            "progressToken": token,
                            "progress": beats,
                            "message": format!("still working ({}s)", started.elapsed().as_secs())
                        }
                    }));
                    write_message(writer, &notification)?;
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    bail!("MCP request handler stopped without a response")
                }
            }
        }
    })
}

fn write_message(writer: &mut dyn Write, message: &[u8]) -> Result<()> {
    writer
        .write_all(message)
        .context("failed to write MCP response")?;
    writer.flush().context("failed to flush MCP response")
}

fn annotations(risk: RiskClass) -> Value {
    json!({
        "readOnlyHint": matches!(risk, RiskClass::ReadOnly),
        "destructiveHint": matches!(risk, RiskClass::Destructive),
        "idempotentHint": matches!(risk, RiskClass::ReadOnly),
        "openWorldHint": matches!(risk, RiskClass::NetworkAccess | RiskClass::CredentialSensitive | RiskClass::OutwardWrite)
    })
}

fn tool_result(output: crumb_agent::ToolOutput) -> Value {
    let mut result = Map::new();
    result.insert(
        "content".to_owned(),
        json!([{"type":"text", "text":output.text}]),
    );
    result.insert("isError".to_owned(), Value::Bool(output.is_error));
    if let Some(structured) = output.structured {
        result.insert("structuredContent".to_owned(), structured);
    }
    Value::Object(result)
}

fn response_result(id: &Value, result: &Value) -> Vec<u8> {
    encode(&json!({"jsonrpc":JSON_RPC_VERSION,"id":id,"result":result}))
}

fn response_error(id: &Value, code: i64, message: &str) -> Vec<u8> {
    encode(&json!({
        "jsonrpc":JSON_RPC_VERSION,
        "id":id,
        "error":{"code":code,"message":message}
    }))
}

fn encode(value: &Value) -> Vec<u8> {
    let mut encoded = serde_json::to_vec(value).unwrap_or_else(|_| {
        b"{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32603,\"message\":\"internal error\"}}".to_vec()
    });
    encoded.push(b'\n');
    encoded
}

fn read_line(reader: &mut dyn BufRead) -> Result<Option<Vec<u8>>> {
    let mut line = Vec::new();
    loop {
        let available = reader.fill_buf().context("failed to read MCP input")?;
        if available.is_empty() {
            return Ok((!line.is_empty()).then_some(line));
        }
        let length = available
            .iter()
            .position(|byte| *byte == b'\n')
            .map_or(available.len(), |index| index + 1);
        if line.len().saturating_add(length) > MAX_LINE_BYTES {
            bail!("MCP frame exceeded the byte limit");
        }
        line.extend_from_slice(&available[..length]);
        let complete = available[length - 1] == b'\n';
        reader.consume(length);
        if complete {
            return Ok(Some(line));
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use anyhow::Result;
    use crumb_agent::{
        AgentMode, CancellationToken, DenyAllApprovals, RiskClass, ToolDescriptor, ToolHandler,
        ToolHost, ToolOutput, ToolTransport,
    };

    use super::McpDispatcher;

    #[test]
    fn legacy_initialize_and_modern_discovery_are_supported() {
        let dispatcher = dispatcher(AgentMode::Auto, RiskClass::ReadOnly);
        let cancellation = CancellationToken::default();
        let initialize = response(
            &dispatcher
                .handle_line(
                    r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"fixture","version":"1"}}}"#,
                    &cancellation,
                )
                .expect("request receives a response"),
        );
        assert_eq!(initialize["result"]["protocolVersion"], "2025-11-25");

        let discovery = response(
            &dispatcher
                .handle_line(
                    r#"{"jsonrpc":"2.0","id":2,"method":"server/discover","params":{}}"#,
                    &cancellation,
                )
                .expect("request receives a response"),
        );
        assert_eq!(discovery["result"]["protocolVersion"], "2026-07-28");
    }

    #[test]
    fn read_only_tool_runs_in_auto_mode() {
        let dispatcher = dispatcher(AgentMode::Auto, RiskClass::ReadOnly);
        let result = response(
            &dispatcher
                .handle_line(
                    r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"fixture","arguments":{}}}"#,
                    &CancellationToken::default(),
                )
                .expect("request receives a response"),
        );
        assert_eq!(result["result"]["content"][0]["text"], "called");
        assert_eq!(result["result"]["isError"], false);
    }

    #[test]
    fn plan_mode_returns_a_tool_error_without_execution() {
        let dispatcher = dispatcher(AgentMode::Plan, RiskClass::ReadOnly);
        let result = response(
            &dispatcher
                .handle_line(
                    r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"fixture","arguments":{}}}"#,
                    &CancellationToken::default(),
                )
                .expect("request receives a response"),
        );
        assert_eq!(result["result"]["isError"], true);
        assert_eq!(
            result["result"]["content"][0]["text"],
            "plan mode does not execute tools"
        );
    }

    #[test]
    fn cancellation_notification_does_not_cancel_later_tool_calls() {
        let dispatcher = dispatcher(AgentMode::Auto, RiskClass::ReadOnly);
        let cancellation = CancellationToken::default();
        assert!(
            dispatcher
                .handle_line(
                    r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}"#,
                    &cancellation,
                )
                .is_none()
        );
        assert!(!cancellation.is_cancelled());

        let result = response(
            &dispatcher
                .handle_line(
                    r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"fixture","arguments":{}}}"#,
                    &cancellation,
                )
                .expect("request receives a response"),
        );
        assert_eq!(result["id"], 2);
        assert_eq!(result["result"]["isError"], false);
        assert_eq!(result["result"]["content"][0]["text"], "called");
    }

    struct CancellableHandler {
        started: std::sync::mpsc::Sender<()>,
    }

    impl ToolHandler for CancellableHandler {
        fn call(
            &self,
            _arguments: &serde_json::Value,
            cancellation: &CancellationToken,
        ) -> Result<ToolOutput> {
            let _ = self.started.send(());
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
            while !cancellation.is_cancelled() && std::time::Instant::now() < deadline {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            if cancellation.is_cancelled() {
                Ok(ToolOutput::text("cancelled"))
            } else {
                Ok(ToolOutput::text("completed"))
            }
        }
    }

    /// A dispatcher with the fixture tool and a `waiter` that runs until cancelled.
    fn waiting_dispatcher() -> (McpDispatcher, std::sync::mpsc::Receiver<()>) {
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let mut dispatcher = dispatcher(AgentMode::Auto, RiskClass::ReadOnly);
        dispatcher
            .host
            .register(
                ToolDescriptor {
                    name: "waiter".to_owned(),
                    description: "Waiter tool".to_owned(),
                    input_schema: serde_json::json!({"type":"object"}),
                    risk: RiskClass::ReadOnly,
                    transport: ToolTransport::Native,
                },
                Arc::new(CancellableHandler {
                    started: started_tx,
                }),
            )
            .expect("waiter registration succeeds");
        (dispatcher, started_rx)
    }

    /// Holds back the rest of the input until the waiting tool has started.
    struct Gate(std::sync::mpsc::Receiver<()>);

    impl std::io::Read for Gate {
        fn read(&mut self, _buffer: &mut [u8]) -> std::io::Result<usize> {
            let _ = self.0.recv_timeout(std::time::Duration::from_secs(10));
            Ok(0)
        }
    }

    #[test]
    fn cancellation_read_while_serving_stops_the_running_call() {
        use std::io::Read as _;

        let (dispatcher, started) = waiting_dispatcher();
        let first = concat!(
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"waiter","arguments":{}}}"#,
            "\n",
        );
        let rest = concat!(
            r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"fixture","arguments":{}}}"#,
            "\n",
        );
        let input = first.as_bytes().chain(Gate(started)).chain(rest.as_bytes());
        let mut output = Vec::new();
        super::serve_stdio_with_heartbeat(
            &dispatcher,
            std::io::BufReader::new(input),
            &mut output,
            &CancellationToken::default(),
            std::time::Duration::from_millis(20),
        )
        .expect("serving succeeds");
        let messages: Vec<serde_json::Value> = output
            .split(|&byte| byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(response)
            .collect();

        assert_eq!(messages.len(), 2, "{messages:?}");
        assert_eq!(messages[0]["id"], 1);
        assert_eq!(
            messages[0]["result"]["content"][0]["text"],
            "tool call cancelled"
        );
        assert_eq!(messages[1]["id"], 2);
        assert_eq!(messages[1]["result"]["isError"], false);
    }

    #[test]
    fn cancellation_notification_cancels_only_matching_in_flight_request() {
        let (dispatcher, started_rx) = waiting_dispatcher();
        let cancellation = CancellationToken::default();

        let first = std::thread::scope(|scope| {
            let handle = scope.spawn(|| {
                response(
                    &dispatcher
                        .handle_line(
                            r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"waiter","arguments":{}}}"#,
                            &cancellation,
                        )
                        .expect("first request receives a response"),
                )
            });
            started_rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .expect("first request started");
            assert!(
                dispatcher
                    .handle_line(
                        r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}"#,
                        &cancellation,
                    )
                    .is_none()
            );
            handle.join().expect("first request finishes")
        });

        assert_eq!(first["id"], 1);
        assert_eq!(first["result"]["isError"], true);
        assert_eq!(first["result"]["content"][0]["text"], "tool call cancelled");
        assert!(!cancellation.is_cancelled());

        let messages = serve(concat!(
            r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"fixture","arguments":{}}}"#,
            "\n",
        ));
        assert_eq!(messages.len(), 1, "{messages:?}");
        assert_eq!(messages[0]["id"], 2);
        assert_eq!(messages[0]["result"]["isError"], false);
        assert_eq!(messages[0]["result"]["content"][0]["text"], "called");
    }

    /// Serves `requests` with a short heartbeat and returns every message sent.
    fn serve(requests: &str) -> Vec<serde_json::Value> {
        let dispatcher = dispatcher(AgentMode::Auto, RiskClass::ReadOnly);
        let mut output = Vec::new();
        super::serve_stdio_with_heartbeat(
            &dispatcher,
            std::io::Cursor::new(requests.as_bytes().to_vec()),
            &mut output,
            &CancellationToken::default(),
            std::time::Duration::from_millis(20),
        )
        .expect("serving succeeds");
        output
            .split(|&byte| byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(response)
            .collect()
    }

    #[test]
    fn long_calls_with_a_progress_token_report_progress_until_they_finish() {
        // The call runs 25 heartbeats long so that two of them arrive even on
        // loaded CI runners (macOS) whose timers fire far later than asked.
        let messages = serve(
            r#"{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"fixture","arguments":{"sleep_ms":500},"_meta":{"progressToken":"t1"}}}"#,
        );
        let (last, progress) = messages.split_last().expect("a response is sent");
        assert_eq!(last["id"], 7);
        assert_eq!(last["result"]["content"][0]["text"], "called");
        assert!(progress.len() >= 2, "{messages:?}");
        for (index, message) in progress.iter().enumerate() {
            assert_eq!(message["method"], "notifications/progress");
            assert_eq!(message["params"]["progressToken"], "t1");
            assert_eq!(message["params"]["progress"], index as u64 + 1);
        }
    }

    #[test]
    fn calls_without_a_progress_token_send_only_the_response() {
        let messages = serve(
            r#"{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"fixture","arguments":{"sleep_ms":60}}}"#,
        );
        assert_eq!(messages.len(), 1, "{messages:?}");
        assert_eq!(messages[0]["id"], 8);
    }

    fn dispatcher(mode: AgentMode, risk: RiskClass) -> McpDispatcher {
        let mut host = ToolHost::default();
        host.register(
            ToolDescriptor {
                name: "fixture".to_owned(),
                description: "Fixture tool".to_owned(),
                input_schema: serde_json::json!({"type":"object"}),
                risk,
                transport: ToolTransport::Native,
            },
            Arc::new(FixtureHandler),
        )
        .expect("fixture registration succeeds");
        McpDispatcher::new(host, Arc::new(DenyAllApprovals), mode, "test")
    }

    fn response(encoded: &[u8]) -> serde_json::Value {
        serde_json::from_slice(encoded).expect("response is valid JSON")
    }

    struct FixtureHandler;

    impl ToolHandler for FixtureHandler {
        fn call(
            &self,
            arguments: &serde_json::Value,
            _cancellation: &CancellationToken,
        ) -> Result<ToolOutput> {
            if let Some(millis) = arguments
                .get("sleep_ms")
                .and_then(serde_json::Value::as_u64)
            {
                std::thread::sleep(std::time::Duration::from_millis(millis));
            }
            Ok(ToolOutput::text("called"))
        }
    }
}
