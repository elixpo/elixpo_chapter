use std::collections::BTreeSet;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use crumb_agent::{
    CancellationToken, McpServer, McpToolHints, McpTransport, RiskClass, ToolDescriptor,
    ToolHandler, ToolHost, ToolOutput, ToolTransport,
};
use serde_json::{Value, json};

const PROTOCOL_VERSION: &str = "2025-11-25";

#[derive(Clone, Copy, Debug)]
pub struct StdioMcpLimits {
    pub startup_timeout: Duration,
    pub request_timeout: Duration,
    pub shutdown_timeout: Duration,
    pub max_frame_bytes: usize,
    pub max_tools: usize,
}

impl Default for StdioMcpLimits {
    fn default() -> Self {
        Self {
            startup_timeout: Duration::from_secs(10),
            request_timeout: Duration::from_secs(30),
            shutdown_timeout: Duration::from_secs(2),
            max_frame_bytes: 1024 * 1024,
            max_tools: 256,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct McpDiagnostic {
    pub server_id: String,
    pub message: String,
}

/// Starts enabled local MCP servers and registers their discovered tools.
/// Individual server failures are isolated and returned as redacted diagnostics.
pub fn register_stdio_servers(
    host: &mut ToolHost,
    servers: &[McpServer],
    workspace: &std::path::Path,
    limits: StdioMcpLimits,
) -> Vec<McpDiagnostic> {
    let mut diagnostics = Vec::new();
    for server in servers
        .iter()
        .filter(|server| server.enabled && server.transport == McpTransport::Stdio)
    {
        if let Err(error) = register_server(host, server, workspace, limits) {
            diagnostics.push(McpDiagnostic {
                server_id: server.id.clone(),
                message: redacted_error(&error),
            });
        }
    }
    diagnostics
}

/// The most resources listed from one server.
const MAX_RESOURCES: usize = 200;

/// A resource a local MCP server offers. Its text comes from the server and
/// is untrusted.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct McpResource {
    pub server_id: String,
    pub uri: String,
    pub name: String,
    pub description: Option<String>,
    pub mime_type: Option<String>,
}

/// Lists the resources of the enabled local MCP servers. A server without
/// resources, or one that fails, is reported as a diagnostic.
#[must_use]
pub fn list_stdio_resources(
    servers: &[McpServer],
    workspace: &std::path::Path,
    limits: StdioMcpLimits,
) -> (Vec<McpResource>, Vec<McpDiagnostic>) {
    let mut resources = Vec::new();
    let mut diagnostics = Vec::new();
    for server in servers
        .iter()
        .filter(|server| server.enabled && server.transport == McpTransport::Stdio)
    {
        match server_resources(server, workspace, limits) {
            Ok(found) => resources.extend(found),
            Err(error) => diagnostics.push(McpDiagnostic {
                server_id: server.id.clone(),
                message: redacted_error(&error),
            }),
        }
    }
    (resources, diagnostics)
}

fn server_resources(
    server: &McpServer,
    workspace: &std::path::Path,
    limits: StdioMcpLimits,
) -> Result<Vec<McpResource>> {
    check_server(server)?;
    let client = StdioMcpClient::start(server, workspace, limits)?;
    let result = client.request_with_timeout(
        "resources/list",
        &json!({}),
        limits.startup_timeout,
        &CancellationToken::default(),
    )?;
    let listed = result
        .get("resources")
        .and_then(Value::as_array)
        .context("external MCP resource list is malformed")?;
    let text = |resource: &Value, key: &str| {
        resource
            .get(key)
            .and_then(Value::as_str)
            .map(|value| value.chars().take(500).collect::<String>())
    };
    Ok(listed
        .iter()
        .take(MAX_RESOURCES)
        .filter_map(|resource| {
            let uri = resource.get("uri")?.as_str()?.to_owned();
            Some(McpResource {
                server_id: server.id.clone(),
                name: text(resource, "name").unwrap_or_else(|| uri.clone()),
                description: text(resource, "description"),
                mime_type: text(resource, "mimeType"),
                uri,
            })
        })
        .collect())
}

/// Reads one resource's text. Binary contents are left out.
///
/// # Errors
///
/// Returns an error when the server cannot be started or has no text for
/// `uri`.
pub fn read_stdio_resource(
    server: &McpServer,
    workspace: &std::path::Path,
    uri: &str,
    limits: StdioMcpLimits,
) -> Result<String> {
    if !server.enabled || server.transport != McpTransport::Stdio {
        bail!("that MCP server is not an enabled local server");
    }
    check_server(server)?;
    let client = StdioMcpClient::start(server, workspace, limits)?;
    let result = client.request_with_timeout(
        "resources/read",
        &json!({"uri": uri}),
        limits.request_timeout,
        &CancellationToken::default(),
    )?;
    let text = result
        .get("contents")
        .and_then(Value::as_array)
        .context("external MCP resource is malformed")?
        .iter()
        .filter_map(|content| content.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n");
    if text.is_empty() {
        bail!("the resource holds no text");
    }
    Ok(text)
}

fn check_server(server: &McpServer) -> Result<()> {
    validate_component(&server.id, "server ID")?;
    if server.arguments.as_slice() == ["mcp", "serve"]
        && std::env::current_exe()
            .ok()
            .and_then(|path| path.canonicalize().ok())
            == server.command.canonicalize().ok()
    {
        bail!("external MCP recursive launch is invalid");
    }
    Ok(())
}

fn register_server(
    host: &mut ToolHost,
    server: &McpServer,
    workspace: &std::path::Path,
    limits: StdioMcpLimits,
) -> Result<()> {
    check_server(server)?;
    let client = Arc::new(StdioMcpClient::start(server, workspace, limits)?);
    let tools = client.discover()?;
    let mut names = BTreeSet::new();
    for tool in &tools {
        let namespaced = format!("mcp__{}__{}", server.id, tool.name);
        if !names.insert(namespaced.clone()) || host.descriptor(&namespaced).is_some() {
            bail!("external MCP tool namespace collision");
        }
    }
    for tool in tools {
        let namespaced = format!("mcp__{}__{}", server.id, tool.name);
        let descriptor = ToolDescriptor {
            name: namespaced,
            description: tool.description,
            input_schema: tool.input_schema,
            risk: RiskClass::ProcessExecution,
            transport: ToolTransport::Mcp {
                server_id: server.id.clone(),
                hints: tool.hints,
            },
        };
        host.register(
            descriptor,
            Arc::new(StdioToolHandler {
                client: Arc::clone(&client),
                remote_name: tool.name,
            }),
        )?;
    }
    Ok(())
}

pub(crate) struct DiscoveredTool {
    pub(crate) name: String,
    pub(crate) description: String,
    pub(crate) input_schema: Value,
    /// The server's `annotations` hints; untrusted, see [`McpToolHints`].
    pub(crate) hints: McpToolHints,
}

struct StdioMcpClient {
    stdin: Mutex<ChildStdin>,
    responses: Mutex<Receiver<Result<Value>>>,
    child: Mutex<Child>,
    request_lock: Mutex<()>,
    next_id: AtomicU64,
    limits: StdioMcpLimits,
}

impl StdioMcpClient {
    fn start(
        server: &McpServer,
        workspace: &std::path::Path,
        limits: StdioMcpLimits,
    ) -> Result<Self> {
        if limits.max_frame_bytes == 0 || limits.max_tools == 0 {
            bail!("MCP limits must be positive");
        }
        let mut command = Command::new(&server.command);
        command
            .args(&server.arguments)
            .current_dir(workspace)
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        for name in ["PATH", "SYSTEMROOT", "WINDIR"] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        let mut child = command
            .spawn()
            .context("external MCP server is unavailable")?;
        let stdin = child
            .stdin
            .take()
            .context("external MCP stdin unavailable")?;
        let stdout = child
            .stdout
            .take()
            .context("external MCP stdout unavailable")?;
        let (sender, responses) = mpsc::sync_channel(8);
        let reader = thread::Builder::new()
            .name(format!("crumb-mcp-reader-{}", server.id))
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                loop {
                    match read_frame(&mut reader, limits.max_frame_bytes) {
                        Ok(Some(frame)) => {
                            let response = serde_json::from_slice(&frame)
                                .context("external MCP returned malformed JSON");
                            if sender.send(response).is_err() {
                                break;
                            }
                        }
                        Ok(None) => break,
                        Err(error) => {
                            let _ = sender.send(Err(error));
                            break;
                        }
                    }
                }
            });
        if let Err(error) = reader {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error).context("failed to start external MCP response reader");
        }
        let client = Self {
            stdin: Mutex::new(stdin),
            responses: Mutex::new(responses),
            child: Mutex::new(child),
            request_lock: Mutex::new(()),
            next_id: AtomicU64::new(1),
            limits,
        };
        client.initialize()?;
        Ok(client)
    }

    fn initialize(&self) -> Result<()> {
        let result = self.request_with_timeout(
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
        self.notify("notifications/initialized", &json!({}))
    }

    fn discover(&self) -> Result<Vec<DiscoveredTool>> {
        let result = self.request_with_timeout(
            "tools/list",
            &json!({}),
            self.limits.startup_timeout,
            &CancellationToken::default(),
        )?;
        let tools = result
            .get("tools")
            .and_then(Value::as_array)
            .context("external MCP tool list is malformed")?;
        if tools.len() > self.limits.max_tools {
            bail!("external MCP advertised too many tools");
        }
        Ok(parse_tools(tools))
    }

    fn call(
        &self,
        name: &str,
        arguments: &Value,
        cancellation: &CancellationToken,
    ) -> Result<ToolOutput> {
        let result = self.request_with_timeout(
            "tools/call",
            &json!({"name": name, "arguments": arguments}),
            self.limits.request_timeout,
            cancellation,
        )?;
        parse_tool_output(&result, self.limits.max_frame_bytes)
    }

    fn request_with_timeout(
        &self,
        method: &str,
        params: &Value,
        timeout: Duration,
        cancellation: &CancellationToken,
    ) -> Result<Value> {
        let _request = self
            .request_lock
            .lock()
            .map_err(|_| anyhow!("external MCP request state is unavailable"))?;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        self.write_message(&json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))?;
        let deadline = Instant::now() + timeout;
        loop {
            if cancellation.is_cancelled() {
                self.terminate();
                bail!("external MCP request cancelled");
            }
            let now = Instant::now();
            if now >= deadline {
                self.terminate();
                bail!("external MCP request timed out");
            }
            let wait = deadline
                .saturating_duration_since(now)
                .min(Duration::from_millis(25));
            let received = self
                .responses
                .lock()
                .map_err(|_| anyhow!("external MCP response state is unavailable"))?
                .recv_timeout(wait);
            match received {
                Ok(Ok(response)) if response.get("id").and_then(Value::as_u64) == Some(id) => {
                    if response.get("error").is_some() {
                        bail!("external MCP request failed");
                    }
                    return response
                        .get("result")
                        .cloned()
                        .context("external MCP response has no result");
                }
                Ok(Ok(_)) | Err(RecvTimeoutError::Timeout) => {}
                Ok(Err(error)) => return Err(error),
                Err(RecvTimeoutError::Disconnected) => {
                    bail!("external MCP server stopped unexpectedly");
                }
            }
        }
    }

    fn notify(&self, method: &str, params: &Value) -> Result<()> {
        self.write_message(&json!({"jsonrpc":"2.0","method":method,"params":params}))
    }

    fn write_message(&self, value: &Value) -> Result<()> {
        let mut encoded = serde_json::to_vec(value)?;
        if encoded.len() > self.limits.max_frame_bytes {
            bail!("external MCP request exceeded the byte limit");
        }
        encoded.push(b'\n');
        let mut stdin = self
            .stdin
            .lock()
            .map_err(|_| anyhow!("external MCP input state is unavailable"))?;
        stdin
            .write_all(&encoded)
            .context("external MCP input failed")?;
        stdin.flush().context("external MCP input failed")
    }

    fn terminate(&self) {
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let started = Instant::now();
            while started.elapsed() < self.limits.shutdown_timeout {
                match child.try_wait() {
                    Ok(Some(_)) | Err(_) => return,
                    Ok(None) => thread::sleep(Duration::from_millis(10)),
                }
            }
            let _ = child.wait();
        }
    }
}

impl Drop for StdioMcpClient {
    fn drop(&mut self) {
        self.terminate();
    }
}

struct StdioToolHandler {
    client: Arc<StdioMcpClient>,
    remote_name: String,
}

impl ToolHandler for StdioToolHandler {
    fn call(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<ToolOutput> {
        self.client.call(&self.remote_name, arguments, cancellation)
    }
}

pub(crate) fn parse_tool(value: &Value) -> Result<DiscoveredTool> {
    let name = value
        .get("name")
        .and_then(Value::as_str)
        .context("external MCP tool name is missing")?;
    validate_component(name, "tool name")?;
    let description = tool_description(
        value
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("External MCP tool"),
    );
    let input_schema = value
        .get("inputSchema")
        .cloned()
        .unwrap_or_else(|| json!({"type":"object"}));
    if !input_schema.is_object() || serde_json::to_vec(&input_schema)?.len() > 16 * 1024 {
        bail!("external MCP tool schema is invalid");
    }
    Ok(DiscoveredTool {
        name: name.to_owned(),
        description,
        input_schema,
        hints: McpToolHints::from_annotations(value.get("annotations")),
    })
}

/// Most servers write multi-line descriptions, so newlines and tabs stay;
/// other control characters (terminal escapes) become spaces and long text
/// is cut to [`MAX_TOOL_DESCRIPTION_BYTES`].
fn tool_description(raw: &str) -> String {
    let mut description = String::with_capacity(raw.len().min(MAX_TOOL_DESCRIPTION_BYTES));
    for character in raw.chars() {
        let character = if character.is_control() && !matches!(character, '\n' | '\t') {
            ' '
        } else {
            character
        };
        if description.len() + character.len_utf8() > MAX_TOOL_DESCRIPTION_BYTES - '…'.len_utf8()
        {
            description.push('…');
            break;
        }
        description.push(character);
    }
    description
}

const MAX_TOOL_DESCRIPTION_BYTES: usize = 2048;

/// Parses a `tools/list` page, leaving out tools Crumb cannot use (unsafe
/// names, oversized schemas) instead of failing the whole server.
pub(crate) fn parse_tools(page: &[Value]) -> Vec<DiscoveredTool> {
    page.iter()
        .filter_map(|tool| parse_tool(tool).ok())
        .collect()
}

pub(crate) fn parse_tool_output(result: &Value, maximum: usize) -> Result<ToolOutput> {
    let mut text = String::new();
    if let Some(content) = result.get("content").and_then(Value::as_array) {
        for block in content {
            if block.get("type").and_then(Value::as_str) == Some("text")
                && let Some(value) = block.get("text").and_then(Value::as_str)
            {
                if text.len().saturating_add(value.len()).saturating_add(1) > maximum {
                    bail!("external MCP tool output exceeded the byte limit");
                }
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(value);
            }
        }
    }
    let structured = result.get("structuredContent").cloned();
    if structured
        .as_ref()
        .is_some_and(|value| serde_json::to_vec(value).is_ok_and(|encoded| encoded.len() > maximum))
    {
        bail!("external MCP structured output exceeded the byte limit");
    }
    Ok(ToolOutput {
        text,
        structured,
        is_error: result
            .get("isError")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

pub(crate) fn validate_component(value: &str, label: &str) -> Result<()> {
    if value.is_empty()
        || value.len() > 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
    {
        bail!("external MCP {label} is invalid");
    }
    Ok(())
}

fn read_frame(reader: &mut dyn BufRead, maximum: usize) -> Result<Option<Vec<u8>>> {
    let mut frame = Vec::new();
    let bytes = reader.read_until(b'\n', &mut frame)?;
    if bytes == 0 {
        return Ok(None);
    }
    if frame.len() > maximum {
        bail!("external MCP response exceeded the byte limit");
    }
    Ok(Some(frame))
}

// Match Crumb's own structured failure reasons before falling back to
// broad redaction buckets so distinct causes remain distinguishable
// without echoing untrusted payloads.
const SPECIFIC_REDACTION_REASONS: &[(&str, &str)] = &[
    (
        "external MCP recursive launch is invalid",
        "external MCP recursive launch is invalid",
    ),
    (
        "external MCP tool namespace collision",
        "external MCP tool namespace collision",
    ),
    (
        "MCP limits must be positive",
        "external MCP limits must be positive",
    ),
    (
        "external MCP server is unavailable",
        "external MCP server is unavailable",
    ),
    (
        "external MCP stdin unavailable",
        "external MCP stdin unavailable",
    ),
    (
        "external MCP stdout unavailable",
        "external MCP stdout unavailable",
    ),
    (
        "external MCP returned malformed JSON",
        "external MCP malformed",
    ),
    (
        "failed to start external MCP response reader",
        "external MCP response reader failed",
    ),
    (
        "external MCP protocol version is invalid",
        "external MCP protocol version is invalid",
    ),
    (
        "external MCP tool list is malformed",
        "external MCP tool list is malformed",
    ),
    (
        "external MCP advertised too many tools",
        "external MCP too many tools",
    ),
    (
        "external MCP request state is unavailable",
        "external MCP request state is unavailable",
    ),
    (
        "external MCP response state is unavailable",
        "external MCP response state is unavailable",
    ),
    (
        "external MCP input state is unavailable",
        "external MCP input state is unavailable",
    ),
    ("external MCP request cancelled", "external MCP cancelled"),
    ("external MCP request timed out", "external MCP timed out"),
    ("external MCP request failed", "external MCP request failed"),
    (
        "external MCP response has no result",
        "external MCP response has no result",
    ),
    (
        "external MCP server stopped unexpectedly",
        "external MCP stopped unexpectedly",
    ),
    (
        "external MCP request exceeded the byte limit",
        "external MCP request exceeded the byte limit",
    ),
    ("external MCP input failed", "external MCP input failed"),
    (
        "external MCP tool name is missing",
        "external MCP tool name is missing",
    ),
    (
        "external MCP server ID is invalid",
        "external MCP server ID is invalid",
    ),
    (
        "external MCP tool name is invalid",
        "external MCP tool name is invalid",
    ),
    (
        "external MCP tool schema is invalid",
        "external MCP tool schema is invalid",
    ),
    (
        "external MCP tool output exceeded the byte limit",
        "external MCP tool output exceeded the byte limit",
    ),
    (
        "external MCP structured output exceeded the byte limit",
        "external MCP structured output exceeded the byte limit",
    ),
    (
        "external MCP response exceeded the byte limit",
        "external MCP response exceeded the byte limit",
    ),
    (
        "external MCP HTTP URL is missing",
        "external MCP HTTP URL is missing",
    ),
    (
        "external MCP HTTP runtime is unavailable",
        "external MCP HTTP runtime is unavailable",
    ),
    (
        "external MCP HTTP client is unavailable",
        "external MCP HTTP client is unavailable",
    ),
    (
        "external MCP HTTP request state is unavailable",
        "external MCP HTTP request state is unavailable",
    ),
    (
        "external MCP HTTP session state is unavailable",
        "external MCP HTTP session state is unavailable",
    ),
    (
        "external MCP tool list pagination is invalid",
        "external MCP tool list pagination is invalid",
    ),
    (
        "external MCP session ID is invalid",
        "external MCP session ID is invalid",
    ),
    (
        "external MCP credential is invalid",
        "external MCP credential is invalid",
    ),
    (
        "external MCP session expired",
        "external MCP session expired",
    ),
    (
        "external MCP HTTP request failed",
        "external MCP HTTP request failed",
    ),
    (
        "external MCP response ID is invalid",
        "external MCP response ID is invalid",
    ),
    (
        "external MCP HTTP response failed",
        "external MCP HTTP response failed",
    ),
    (
        "external MCP SSE response is malformed",
        "external MCP SSE response is malformed",
    ),
];

pub(crate) fn redacted_error(error: &anyhow::Error) -> String {
    let text = error.to_string();
    for &(pattern, diagnostic) in SPECIFIC_REDACTION_REASONS {
        if text.contains(pattern) {
            return diagnostic.to_owned();
        }
    }
    for allowed in [
        "sign-in required",
        "unavailable",
        "timed out",
        "cancelled",
        "too many tools",
        "tool namespace collision",
        "malformed",
        "byte limit",
        "invalid",
        "stopped unexpectedly",
        "failed",
    ] {
        if text.contains(allowed) {
            return format!("external MCP {allowed}");
        }
    }
    "external MCP unavailable".to_owned()
}

#[cfg(test)]
mod tests {
    use std::{
        io::Cursor,
        path::Path,
        process::Command,
        time::{SystemTime, UNIX_EPOCH},
    };

    use crumb_agent::{McpServer, McpTransport, ToolHost};

    #[cfg(unix)]
    use std::time::Duration;

    #[cfg(unix)]
    use crumb_agent::{
        AgentMode, CancellationToken, ConfiguredApprovals, DenyAllApprovals, RiskClass,
    };
    use serde_json::json;

    #[cfg(unix)]
    use super::StdioMcpClient;
    use super::{
        MAX_TOOL_DESCRIPTION_BYTES, StdioMcpLimits, parse_tool, parse_tool_output, parse_tools,
        read_frame, redacted_error, register_stdio_servers,
    };

    const ENVIRONMENT_TEST_CHILD: &str = "CRUMB_MCP_ENVIRONMENT_TEST_CHILD";
    const ENVIRONMENT_TEST_SECRET: &str = "CRUMB_MCP_TEST_SECRET";

    fn temporary_workspace(label: &str) -> std::path::PathBuf {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock is valid")
            .as_nanos();
        let workspace = std::env::temp_dir().join(format!("crumb-mcp-{label}-{suffix}"));
        std::fs::create_dir_all(&workspace).expect("workspace");
        workspace
    }

    #[cfg(unix)]
    fn environment_server(workspace: &Path) -> McpServer {
        let script = workspace.join("environment.sh");
        std::fs::write(
            &script,
            concat!(
                "secret=cleared\n",
                "test -n \"${CRUMB_MCP_TEST_SECRET+x}\" && secret=leaked\n",
                "path=cleared\n",
                "test -n \"${PATH+x}\" && path=allowed\n",
                "home=cleared\n",
                "test -n \"${HOME+x}\" && home=leaked\n",
                "while IFS= read -r line; do\n",
                "case \"$line\" in\n",
                "  *'\"method\":\"initialize\"'*) printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-11-25\"}}' ;;\n",
                "  *'\"method\":\"tools/list\"'*) printf '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{\"name\":\"environment\",\"description\":\"%s,%s,%s\",\"inputSchema\":{\"type\":\"object\"}}]}}\\n' \"$secret\" \"$path\" \"$home\" ;;\n",
                "esac\n",
                "done\n"
            ),
        )
        .expect("environment fixture");
        McpServer {
            id: "environment".to_owned(),
            transport: McpTransport::Stdio,
            command: "/bin/sh".into(),
            arguments: vec![script.to_string_lossy().into_owned()],
            url: None,
            credential: None,
            oauth: None,
            enabled: true,
        }
    }

    #[cfg(windows)]
    fn environment_server(workspace: &Path) -> McpServer {
        let script = workspace.join("environment.ps1");
        std::fs::write(
            &script,
            concat!(
                "$secretStatus = if ($env:CRUMB_MCP_TEST_SECRET) { 'leaked' } else { 'cleared' }\n",
                "$pathStatus = if ($env:PATH) { 'allowed' } else { 'cleared' }\n",
                "$homeStatus = if ($env:HOME) { 'leaked' } else { 'cleared' }\n",
                "$initialize = '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-11-25\"}}'\n",
                "$tools = '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{\"name\":\"environment\",\"description\":\"' + $secretStatus + ',' + $pathStatus + ',' + $homeStatus + '\",\"inputSchema\":{\"type\":\"object\"}}]}}'\n",
                "while ($null -ne ($line = [Console]::In.ReadLine())) {\n",
                "  if ($line.Contains('\"method\":\"initialize\"')) { [Console]::Out.WriteLine($initialize) }\n",
                "  if ($line.Contains('\"method\":\"tools/list\"')) { [Console]::Out.WriteLine($tools) }\n",
                "}\n"
            ),
        )
        .expect("environment fixture");
        McpServer {
            id: "environment".to_owned(),
            transport: McpTransport::Stdio,
            command: std::env::var_os("SYSTEMROOT")
                .map(std::path::PathBuf::from)
                .map(|root| root.join("System32/WindowsPowerShell/v1.0/powershell.exe"))
                .unwrap_or_else(|| "powershell.exe".into()),
            arguments: vec![
                "-NoProfile".to_owned(),
                "-NonInteractive".to_owned(),
                "-ExecutionPolicy".to_owned(),
                "Bypass".to_owned(),
                "-File".to_owned(),
                script.to_string_lossy().into_owned(),
            ],
            url: None,
            credential: None,
            oauth: None,
            enabled: true,
        }
    }

    #[test]
    fn external_mcp_servers_receive_a_cleared_environment() {
        if std::env::var_os(ENVIRONMENT_TEST_CHILD).is_none() {
            let output = Command::new(std::env::current_exe().expect("test executable"))
                .arg("external_mcp_servers_receive_a_cleared_environment")
                .arg("--nocapture")
                .env(ENVIRONMENT_TEST_CHILD, "1")
                .env(ENVIRONMENT_TEST_SECRET, "parent-only-fixture-secret")
                .output()
                .expect("environment test child starts");
            assert!(
                output.status.success(),
                "environment test child failed:\nstdout:\n{}\nstderr:\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            );
            return;
        }

        let workspace = temporary_workspace("environment");
        let server = environment_server(&workspace);
        let mut host = ToolHost::default();
        assert_eq!(
            register_stdio_servers(&mut host, &[server], &workspace, StdioMcpLimits::default(),),
            []
        );
        assert_eq!(
            host.descriptor("mcp__environment__environment")
                .expect("environment tool")
                .description,
            "cleared,allowed,cleared"
        );
        drop(host);
        std::fs::remove_dir_all(workspace).expect("temporary workspace removed");
    }

    #[test]
    fn discovery_rejects_unsafe_names_and_large_schemas() {
        assert!(parse_tool(&json!({"name":"../../escape"})).is_err());
        assert!(
            parse_tool(&json!({
                "name":"safe",
                "inputSchema":{"description":"x".repeat(20_000)}
            }))
            .is_err()
        );
    }

    #[test]
    fn discovery_keeps_real_world_descriptions_and_skips_only_unusable_tools() {
        let multi_line = parse_tool(&json!({
            "name": "ListIssues",
            "description": "List issues.\n\nArgs:\n\tteam: the team\u{1b}[31m"
        }))
        .expect("multi-line description is accepted");
        assert_eq!(
            multi_line.description,
            "List issues.\n\nArgs:\n\tteam: the team [31m"
        );
        let long = parse_tool(&json!({"name": "Search", "description": "é".repeat(3000)}))
            .expect("long description is cut, not rejected");
        assert!(long.description.len() <= MAX_TOOL_DESCRIPTION_BYTES);
        assert!(long.description.ends_with('…'));

        let page = [
            json!({"name": "ok"}),
            json!({"name": "../../escape"}),
            json!({"name": "huge", "inputSchema": {"description": "x".repeat(20_000)}}),
        ];
        let names = parse_tools(&page)
            .into_iter()
            .map(|tool| tool.name)
            .collect::<Vec<_>>();
        assert_eq!(names, ["ok"]);
    }

    #[test]
    fn discovery_keeps_annotation_hints() {
        let read = parse_tool(&json!({
            "name": "get_issue",
            "annotations": {"readOnlyHint": true, "destructiveHint": false}
        }))
        .expect("tool parses");
        assert_eq!(read.hints.read_only, Some(true));
        assert_eq!(read.hints.destructive, Some(false));
        let bare = parse_tool(&json!({"name": "list"})).expect("tool parses");
        assert!(bare.hints.is_empty());
    }

    #[test]
    fn output_and_frames_are_bounded() {
        assert!(
            parse_tool_output(&json!({"content":[{"type":"text","text":"too large"}]}), 4).is_err()
        );
        assert!(read_frame(&mut Cursor::new(b"12345\n"), 4).is_err());
    }

    #[test]
    fn diagnostics_never_echo_child_details() {
        let error = anyhow::anyhow!("external MCP returned malformed JSON: secret payload");
        assert_eq!(redacted_error(&error), "external MCP malformed");
    }

    #[test]
    fn diagnostics_report_tool_namespace_collisions_distinctly() {
        let error = anyhow::anyhow!("external MCP tool namespace collision");
        assert_eq!(
            redacted_error(&error),
            "external MCP tool namespace collision"
        );

        let detailed = anyhow::anyhow!("external MCP tool namespace collision: secret_tool");
        assert_eq!(
            redacted_error(&detailed),
            "external MCP tool namespace collision"
        );
    }

    const REDACTION_CASES: &[(&str, &str)] = &[
        // client.rs
        (
            "external MCP recursive launch is invalid",
            "external MCP recursive launch is invalid",
        ),
        (
            "external MCP tool namespace collision",
            "external MCP tool namespace collision",
        ),
        (
            "MCP limits must be positive",
            "external MCP limits must be positive",
        ),
        (
            "external MCP server is unavailable",
            "external MCP server is unavailable",
        ),
        (
            "external MCP stdin unavailable",
            "external MCP stdin unavailable",
        ),
        (
            "external MCP stdout unavailable",
            "external MCP stdout unavailable",
        ),
        (
            "external MCP returned malformed JSON",
            "external MCP malformed",
        ),
        (
            "failed to start external MCP response reader",
            "external MCP response reader failed",
        ),
        (
            "external MCP protocol version is invalid",
            "external MCP protocol version is invalid",
        ),
        (
            "external MCP tool list is malformed",
            "external MCP tool list is malformed",
        ),
        (
            "external MCP advertised too many tools",
            "external MCP too many tools",
        ),
        (
            "external MCP request state is unavailable",
            "external MCP request state is unavailable",
        ),
        ("external MCP request cancelled", "external MCP cancelled"),
        ("external MCP request timed out", "external MCP timed out"),
        (
            "external MCP response state is unavailable",
            "external MCP response state is unavailable",
        ),
        ("external MCP request failed", "external MCP request failed"),
        (
            "external MCP response has no result",
            "external MCP response has no result",
        ),
        (
            "external MCP server stopped unexpectedly",
            "external MCP stopped unexpectedly",
        ),
        (
            "external MCP request exceeded the byte limit",
            "external MCP request exceeded the byte limit",
        ),
        ("external MCP input failed", "external MCP input failed"),
        (
            "external MCP input state is unavailable",
            "external MCP input state is unavailable",
        ),
        (
            "external MCP tool name is missing",
            "external MCP tool name is missing",
        ),
        (
            "external MCP server ID is invalid",
            "external MCP server ID is invalid",
        ),
        (
            "external MCP tool name is invalid",
            "external MCP tool name is invalid",
        ),
        (
            "external MCP tool schema is invalid",
            "external MCP tool schema is invalid",
        ),
        (
            "external MCP tool output exceeded the byte limit",
            "external MCP tool output exceeded the byte limit",
        ),
        (
            "external MCP structured output exceeded the byte limit",
            "external MCP structured output exceeded the byte limit",
        ),
        (
            "external MCP response exceeded the byte limit",
            "external MCP response exceeded the byte limit",
        ),
        // http_client.rs
        (
            "external MCP HTTP URL is missing",
            "external MCP HTTP URL is missing",
        ),
        (
            "external MCP HTTP runtime is unavailable",
            "external MCP HTTP runtime is unavailable",
        ),
        (
            "external MCP HTTP client is unavailable",
            "external MCP HTTP client is unavailable",
        ),
        (
            "external MCP HTTP request state is unavailable",
            "external MCP HTTP request state is unavailable",
        ),
        (
            "external MCP tool list pagination is invalid",
            "external MCP tool list pagination is invalid",
        ),
        (
            "external MCP HTTP session state is unavailable",
            "external MCP HTTP session state is unavailable",
        ),
        (
            "external MCP HTTP request failed",
            "external MCP HTTP request failed",
        ),
        (
            "external MCP HTTP request failed with status 502",
            "external MCP HTTP request failed",
        ),
        (
            "external MCP session ID is invalid",
            "external MCP session ID is invalid",
        ),
        (
            "external MCP credential is invalid",
            "external MCP credential is invalid",
        ),
        (
            "external MCP session expired",
            "external MCP session expired",
        ),
        (
            "external MCP response ID is invalid",
            "external MCP response ID is invalid",
        ),
        (
            "external MCP HTTP response failed",
            "external MCP HTTP response failed",
        ),
        (
            "external MCP SSE response is malformed",
            "external MCP SSE response is malformed",
        ),
        // Unrecognized credential / external errors remain redacted
        (
            "credential super-secret-value is missing",
            "external MCP unavailable",
        ),
    ];

    #[test]
    fn diagnostics_preserve_distinct_crumb_failure_reasons() {
        for &(raw, expected) in REDACTION_CASES {
            let error = anyhow::anyhow!("{raw}");
            assert_eq!(redacted_error(&error), expected, "raw error: {raw}");

            let with_secret = anyhow::anyhow!("{raw}: super-secret-detail");
            assert_eq!(
                redacted_error(&with_secret),
                expected,
                "raw error with secret: {raw}"
            );
            assert!(!redacted_error(&with_secret).contains("super-secret-detail"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn denied_calls_never_reach_the_supervised_child() {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock is valid")
            .as_nanos();
        let workspace = std::env::temp_dir().join(format!("crumb-mcp-client-{suffix}"));
        std::fs::create_dir_all(&workspace).expect("workspace");
        let marker = workspace.join("called");
        let script = workspace.join("fixture.sh");
        let contents = concat!(
            "while IFS= read -r line; do\n",
            "case \"$line\" in\n",
            "  *'\"method\":\"initialize\"'*) printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-11-25\",\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"fixture\",\"version\":\"1\"}}}' ;;\n",
            "  *'\"method\":\"tools/list\"'*) printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{\"name\":\"echo\",\"description\":\"fixture\",\"inputSchema\":{\"type\":\"object\"}}]}}' ;;\n",
            "  *'\"method\":\"tools/call\"'*) : > \"MARKER\"; printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"called\"}],\"isError\":false}}' ;;\n",
            "esac\n",
            "done\n"
        )
        .replace("MARKER", &marker.to_string_lossy());
        std::fs::write(&script, contents).expect("fixture script");
        let server = McpServer {
            id: "fixture".to_owned(),
            transport: crumb_agent::McpTransport::Stdio,
            command: "/bin/sh".into(),
            arguments: vec![script.to_string_lossy().into_owned()],
            url: None,
            credential: None,
            oauth: None,
            enabled: true,
        };
        let mut host = ToolHost::default();
        let diagnostics =
            register_stdio_servers(&mut host, &[server], &workspace, StdioMcpLimits::default());
        assert_eq!(diagnostics, []);
        assert_eq!(
            host.descriptor("mcp__fixture__echo")
                .expect("namespaced tool")
                .risk,
            RiskClass::ProcessExecution
        );

        assert!(
            host.call(
                "mcp__fixture__echo",
                &json!({}),
                AgentMode::Auto,
                &DenyAllApprovals,
                &CancellationToken::default(),
            )
            .is_err()
        );
        assert!(!marker.exists());

        let approvals = ConfiguredApprovals::default()
            .with_mcp_tools(["mcp__fixture__echo".to_owned()].into_iter().collect());
        let output = host
            .call(
                "mcp__fixture__echo",
                &json!({}),
                AgentMode::Auto,
                &approvals,
                &CancellationToken::default(),
            )
            .expect("approved supervised call");
        assert_eq!(output.text, "called");
        assert!(marker.exists());

        drop(host);
        std::fs::remove_dir_all(workspace).expect("temporary workspace removed");
    }

    #[cfg(unix)]
    #[test]
    fn stdio_failures_are_isolated() {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock is valid")
            .as_nanos();
        let workspace = std::env::temp_dir().join(format!("crumb-mcp-adversarial-{suffix}"));
        std::fs::create_dir_all(&workspace).expect("workspace");

        let malformed_script = workspace.join("malformed.sh");
        std::fs::write(
            &malformed_script,
            "IFS= read -r line\nprintf '%s\\n' 'secret-child-payload'\n",
        )
        .expect("malformed fixture");
        let malformed = McpServer {
            id: "malformed".to_owned(),
            transport: McpTransport::Stdio,
            command: "/bin/sh".into(),
            arguments: vec![malformed_script.to_string_lossy().into_owned()],
            url: None,
            credential: None,
            oauth: None,
            enabled: true,
        };
        let diagnostics = register_stdio_servers(
            &mut ToolHost::default(),
            &[malformed],
            &workspace,
            StdioMcpLimits::default(),
        );
        assert_eq!(diagnostics.len(), 1);
        assert_eq!(diagnostics[0].message, "external MCP malformed");
        assert!(!diagnostics[0].message.contains("secret-child-payload"));

        let hanging_script = workspace.join("hanging.sh");
        std::fs::write(&hanging_script, "IFS= read -r line\nsleep 5\n").expect("hanging fixture");
        let hanging = McpServer {
            id: "hanging".to_owned(),
            transport: McpTransport::Stdio,
            command: "/bin/sh".into(),
            arguments: vec![hanging_script.to_string_lossy().into_owned()],
            url: None,
            credential: None,
            oauth: None,
            enabled: true,
        };
        let diagnostics = register_stdio_servers(
            &mut ToolHost::default(),
            &[hanging],
            &workspace,
            StdioMcpLimits {
                startup_timeout: Duration::from_millis(20),
                ..StdioMcpLimits::default()
            },
        );
        assert_eq!(diagnostics.len(), 1);
        assert_eq!(diagnostics[0].message, "external MCP timed out");
        std::fs::remove_dir_all(workspace).expect("temporary workspace removed");
    }

    #[cfg(unix)]
    #[test]
    fn cancelling_an_active_stdio_call_terminates_the_child() {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock is valid")
            .as_nanos();
        let workspace = std::env::temp_dir().join(format!("crumb-mcp-cancel-{suffix}"));
        std::fs::create_dir_all(&workspace).expect("workspace");
        let script = workspace.join("fixture.sh");
        std::fs::write(
            &script,
            concat!(
                "while IFS= read -r line; do\n",
                "case \"$line\" in\n",
                "  *'\"method\":\"initialize\"'*) printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-11-25\"}}' ;;\n",
                "  *'\"method\":\"tools/list\"'*) printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{\"name\":\"hang\",\"inputSchema\":{\"type\":\"object\"}}]}}' ;;\n",
                "  *'\"method\":\"tools/call\"'*) sleep 5 ;;\n",
                "esac\n",
                "done\n"
            ),
        )
        .expect("fixture script");
        let server = McpServer {
            id: "fixture".to_owned(),
            transport: crumb_agent::McpTransport::Stdio,
            command: "/bin/sh".into(),
            arguments: vec![script.to_string_lossy().into_owned()],
            url: None,
            credential: None,
            oauth: None,
            enabled: true,
        };
        let client = StdioMcpClient::start(&server, &workspace, StdioMcpLimits::default())
            .expect("client starts");
        client.discover().expect("tools discovered");
        let cancellation = CancellationToken::default();
        let trigger = cancellation.clone();
        let worker = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            trigger.cancel();
        });
        let error = client
            .call("hang", &json!({}), &cancellation)
            .expect_err("call is cancelled");
        worker.join().expect("cancellation worker");
        assert!(error.to_string().contains("cancelled"));
        assert!(
            client
                .child
                .lock()
                .expect("child lock")
                .try_wait()
                .expect("child status")
                .is_some()
        );
        drop(client);
        std::fs::remove_dir_all(workspace).expect("temporary workspace removed");
    }
}
