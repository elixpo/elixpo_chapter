//! The loopback proxy behind `permissions.network.mode: "allowlist"`.
//!
//! Crumb starts one HTTP proxy per session (per distinct allowlist) on
//! `127.0.0.1` at a random port. Sandboxed agent commands get
//! `HTTPS_PROXY`, `HTTP_PROXY` and `ALL_PROXY` pointing at it, and the OS
//! sandbox lets them connect only to that port (Landlock on Linux,
//! Seatbelt on macOS), so tools that ignore the proxy variables fail
//! closed.
//!
//! The proxy handles `CONNECT host:port` for HTTPS and absolute-URI
//! requests for plain HTTP. It allows a destination only when an allowlist
//! entry matches the CONNECT host or the request's host, checks that the
//! Host header agrees with the URL, and for TLS tunnels checks that the
//! `ClientHello`'s server name (SNI) is the CONNECT host. It resolves names
//! itself and refuses ones that resolve to loopback, private, link-local or
//! cloud metadata addresses unless an entry names that address. It never
//! decrypts traffic, and it records refused destinations as `host:port`
//! only, never request contents.

use std::collections::{BTreeMap, HashMap};
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use crumb_agent::network::{
    NetworkMode, NetworkPermissions, NetworkRule, is_allowed, is_restricted_address,
    normalize_request_host,
};

/// What agent shell commands may connect to, from `permissions.network`.
/// It only applies to commands started through the sandbox launcher.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub enum CommandNetwork {
    /// No restriction.
    #[default]
    Any,
    /// No outgoing connections.
    None,
    /// Only these destinations, through the session's loopback proxy.
    Allowlist(Vec<NetworkRule>),
}

impl CommandNetwork {
    /// The rule for the user's setting. An invalid allowlist never widens
    /// access: it blocks the network instead.
    #[must_use]
    pub fn from_permissions(permissions: &NetworkPermissions) -> Self {
        match permissions.mode {
            NetworkMode::Any => Self::Any,
            NetworkMode::None => Self::None,
            NetworkMode::Allowlist => permissions.rules().map_or(Self::None, Self::Allowlist),
        }
    }
}

/// Resolves host names for the proxy. Tests replace it so no real DNS is
/// needed.
pub trait ProxyResolver: Send + Sync {
    /// The addresses `host` resolves to, with `port`.
    ///
    /// # Errors
    ///
    /// Returns an error when the name cannot be resolved.
    fn resolve(&self, host: &str, port: u16) -> io::Result<Vec<SocketAddr>>;
}

/// The system resolver.
struct SystemResolver;

impl ProxyResolver for SystemResolver {
    fn resolve(&self, host: &str, port: u16) -> io::Result<Vec<SocketAddr>> {
        Ok((host, port).to_socket_addrs()?.collect())
    }
}

/// A destination the proxy refused, and how often.
#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct Refusal {
    /// `host:port`.
    pub destination: String,
    pub count: u64,
}

/// Connections served at once; more are closed straight away.
const MAX_CONNECTIONS: usize = 128;
/// Longest request head accepted.
const MAX_HEAD_BYTES: usize = 16 * 1024;
/// Largest TLS record read while looking for the server name.
const MAX_TLS_RECORD: usize = 16 * 1024 + 2048;
/// Refusals remembered one by one (counts keep going after that).
const MAX_REFUSAL_EVENTS: usize = 4096;
const HEAD_TIMEOUT: Duration = Duration::from_secs(30);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Default)]
struct RefusalLog {
    events: Vec<String>,
    counts: BTreeMap<String, u64>,
}

struct Shared {
    rules: Vec<NetworkRule>,
    resolver: Arc<dyn ProxyResolver>,
    refusals: Mutex<RefusalLog>,
    active: AtomicUsize,
    stop: AtomicBool,
}

impl Shared {
    fn refusals(&self) -> MutexGuard<'_, RefusalLog> {
        self.refusals.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn refuse(&self, host: &str, port: u16) {
        let destination = if host.contains(':') {
            format!("[{host}]:{port}")
        } else {
            format!("{host}:{port}")
        };
        let mut log = self.refusals();
        if log.events.len() < MAX_REFUSAL_EVENTS {
            log.events.push(destination.clone());
        }
        *log.counts.entry(destination).or_default() += 1;
    }
}

/// A running allowlist proxy. Dropping it stops accepting connections.
pub struct NetworkProxy {
    port: u16,
    shared: Arc<Shared>,
    acceptor: Option<JoinHandle<()>>,
}

impl NetworkProxy {
    /// Starts a proxy on `127.0.0.1` at a random port that uses the system
    /// resolver.
    ///
    /// # Errors
    ///
    /// Returns an error when the loopback listener cannot be opened.
    pub fn start(rules: Vec<NetworkRule>) -> io::Result<Self> {
        Self::start_with(rules, Arc::new(SystemResolver))
    }

    /// Like [`Self::start`] with another resolver.
    ///
    /// # Errors
    ///
    /// Returns an error when the loopback listener cannot be opened.
    pub fn start_with(
        rules: Vec<NetworkRule>,
        resolver: Arc<dyn ProxyResolver>,
    ) -> io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let port = listener.local_addr()?.port();
        let shared = Arc::new(Shared {
            rules,
            resolver,
            refusals: Mutex::new(RefusalLog::default()),
            active: AtomicUsize::new(0),
            stop: AtomicBool::new(false),
        });
        let accepting = Arc::clone(&shared);
        let acceptor = thread::Builder::new()
            .name("crumb-network-proxy".to_owned())
            .spawn(move || accept_connections(&listener, &accepting))?;
        Ok(Self {
            port,
            shared,
            acceptor: Some(acceptor),
        })
    }

    /// The loopback port the proxy listens on.
    #[must_use]
    pub const fn port(&self) -> u16 {
        self.port
    }

    /// A position in the refusal log, for [`Self::refusals_since`].
    #[must_use]
    pub fn refusal_mark(&self) -> usize {
        self.shared.refusals().events.len()
    }

    /// Destinations refused after `mark`, with counts.
    #[must_use]
    pub fn refusals_since(&self, mark: usize) -> Vec<Refusal> {
        let log = self.shared.refusals();
        let mut counts = BTreeMap::<&str, u64>::new();
        for event in log.events.iter().skip(mark) {
            *counts.entry(event).or_default() += 1;
        }
        counts
            .into_iter()
            .map(|(destination, count)| Refusal {
                destination: destination.to_owned(),
                count,
            })
            .collect()
    }

    /// Every destination refused since the proxy started, with counts.
    #[must_use]
    pub fn refusals(&self) -> Vec<Refusal> {
        self.shared
            .refusals()
            .counts
            .iter()
            .map(|(destination, count)| Refusal {
                destination: destination.clone(),
                count: *count,
            })
            .collect()
    }
}

impl Drop for NetworkProxy {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::SeqCst);
        // Wake the blocking accept so the thread sees the stop flag.
        let _ = TcpStream::connect((Ipv4Addr::LOCALHOST, self.port));
        if let Some(acceptor) = self.acceptor.take() {
            let _ = acceptor.join();
        }
    }
}

type SessionProxies = Mutex<HashMap<Vec<NetworkRule>, Arc<NetworkProxy>>>;

fn session_proxies() -> MutexGuard<'static, HashMap<Vec<NetworkRule>, Arc<NetworkProxy>>> {
    static PROXIES: OnceLock<SessionProxies> = OnceLock::new();
    PROXIES
        .get_or_init(SessionProxies::default)
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

/// This session's proxy for `rules`, started on first use. It runs until
/// Crumb exits.
///
/// # Errors
///
/// Returns an error when the proxy cannot be started.
pub fn session_proxy(rules: &[NetworkRule]) -> io::Result<Arc<NetworkProxy>> {
    let mut proxies = session_proxies();
    if let Some(proxy) = proxies.get(rules) {
        return Ok(Arc::clone(proxy));
    }
    let proxy = Arc::new(NetworkProxy::start(rules.to_vec())?);
    proxies.insert(rules.to_vec(), Arc::clone(&proxy));
    Ok(proxy)
}

/// Every destination this session's proxies refused, with counts.
#[must_use]
pub fn session_refusals() -> Vec<Refusal> {
    let mut merged = BTreeMap::<String, u64>::new();
    for proxy in session_proxies().values() {
        for refusal in proxy.refusals() {
            *merged.entry(refusal.destination).or_default() += refusal.count;
        }
    }
    merged
        .into_iter()
        .map(|(destination, count)| Refusal { destination, count })
        .collect()
}

/// The variables that send a sandboxed command's traffic through the proxy
/// on `port`. `NO_PROXY` is set empty so nothing skips it.
#[must_use]
pub fn proxy_environment(port: u16) -> Vec<(&'static str, String)> {
    let url = format!("http://127.0.0.1:{port}");
    let mut variables = [
        "HTTPS_PROXY",
        "HTTP_PROXY",
        "ALL_PROXY",
        "https_proxy",
        "http_proxy",
        "all_proxy",
    ]
    .into_iter()
    .map(|name| (name, url.clone()))
    .collect::<Vec<_>>();
    variables.push(("NO_PROXY", String::new()));
    variables.push(("no_proxy", String::new()));
    variables
}

fn accept_connections(listener: &TcpListener, shared: &Arc<Shared>) {
    for client in listener.incoming() {
        if shared.stop.load(Ordering::SeqCst) {
            break;
        }
        let Ok(client) = client else {
            // For example too many open files: back off instead of spinning.
            thread::sleep(Duration::from_millis(50));
            continue;
        };
        if shared.active.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
            shared.active.fetch_sub(1, Ordering::SeqCst);
            continue;
        }
        let connection = Arc::clone(shared);
        let spawned = thread::Builder::new()
            .name("crumb-proxy-connection".to_owned())
            .spawn(move || {
                let mut client = client;
                let _ = serve(&mut client, &connection);
                connection.active.fetch_sub(1, Ordering::SeqCst);
            });
        if spawned.is_err() {
            shared.active.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

/// A parsed request head.
#[derive(Debug, Eq, PartialEq)]
struct RequestHead {
    method: String,
    target: String,
    version: String,
    headers: Vec<(String, String)>,
}

impl RequestHead {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(header, _)| header.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

/// Where a request goes.
#[derive(Debug, Eq, PartialEq)]
struct Destination {
    /// Normalized host.
    host: String,
    port: u16,
    /// For plain HTTP, the origin-form target sent upstream; `None` for
    /// CONNECT.
    path: Option<String>,
}

fn serve(client: &mut TcpStream, shared: &Shared) -> io::Result<()> {
    client.set_read_timeout(Some(HEAD_TIMEOUT))?;
    client.set_write_timeout(Some(HEAD_TIMEOUT))?;
    let Some((head, early)) = read_head(client)? else {
        return respond(client, 400, "the request head is too long or incomplete");
    };
    let request = match parse_head(&head) {
        Ok(request) => request,
        Err(reason) => return respond(client, 400, &reason),
    };
    let destination = match destination(&request) {
        Ok(destination) => destination,
        Err(Refused::BadRequest(reason)) => return respond(client, 400, &reason),
        Err(Refused::Forbidden { host, port, reason }) => {
            shared.refuse(&host, port);
            return respond(client, 403, &reason);
        }
    };
    let addresses = match check_destination(shared, &destination.host, destination.port) {
        Ok(addresses) => addresses,
        Err(reason) => {
            shared.refuse(&destination.host, destination.port);
            return respond(client, 403, &reason);
        }
    };
    let Some(mut upstream) = addresses
        .iter()
        .find_map(|address| TcpStream::connect_timeout(address, CONNECT_TIMEOUT).ok())
    else {
        return respond(
            client,
            502,
            &format!("could not connect to {}", destination.host),
        );
    };
    client.set_read_timeout(None)?;
    client.set_write_timeout(None)?;
    if let Some(path) = &destination.path {
        upstream.write_all(forwarded_head(&request, path, &destination).as_bytes())?;
        upstream.write_all(&early)?;
        return relay(client, &mut upstream, Vec::new(), None, shared);
    }
    client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")?;
    relay(client, &mut upstream, early, Some(&destination), shared)
}

/// Why a request is not forwarded.
#[derive(Debug, Eq, PartialEq)]
enum Refused {
    BadRequest(String),
    Forbidden {
        host: String,
        port: u16,
        reason: String,
    },
}

/// Reads up to the blank line that ends the head. Returns the head and any
/// bytes the client sent after it, or `None` when the head is too long or
/// the client stopped early.
fn read_head(client: &mut TcpStream) -> io::Result<Option<(String, Vec<u8>)>> {
    let mut buffer = Vec::new();
    let mut chunk = [0_u8; 2048];
    loop {
        if let Some(end) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            let early = buffer.split_off(end + 4);
            return Ok(String::from_utf8(buffer).ok().map(|head| (head, early)));
        }
        if buffer.len() > MAX_HEAD_BYTES {
            return Ok(None);
        }
        let read = client.read(&mut chunk)?;
        if read == 0 {
            return Ok(None);
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
}

fn parse_head(head: &str) -> Result<RequestHead, String> {
    let mut lines = head.trim_end_matches("\r\n").split("\r\n");
    let request_line = lines.next().unwrap_or_default();
    let mut parts = request_line.split(' ');
    let (Some(method), Some(target), Some(version), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err("malformed request line".to_owned());
    };
    if !version.starts_with("HTTP/1.") || method.is_empty() || target.is_empty() {
        return Err("malformed request line".to_owned());
    }
    let mut headers = Vec::new();
    for line in lines {
        let (name, value) = line
            .split_once(':')
            .filter(|(name, _)| !name.is_empty() && !name.contains(char::is_whitespace))
            .ok_or_else(|| "malformed header".to_owned())?;
        headers.push((name.to_owned(), value.trim().to_owned()));
    }
    Ok(RequestHead {
        method: method.to_owned(),
        target: target.to_owned(),
        version: version.to_owned(),
        headers,
    })
}

/// Splits `host:port` (IPv6 as `[::1]:443`). Without a port, `default`.
fn split_authority(authority: &str, default: Option<u16>) -> Option<(String, u16)> {
    let (host, port) = if let Some(rest) = authority.strip_prefix('[') {
        let (host, after) = rest.split_once(']')?;
        (host, after.strip_prefix(':'))
    } else {
        match authority.rsplit_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (authority, None),
        }
    };
    let port = match port {
        Some(port) => port.parse::<u16>().ok().filter(|port| *port != 0)?,
        None => default?,
    };
    (!host.is_empty()).then(|| (normalize_request_host(host), port))
}

/// Where the request goes: the CONNECT target, or for plain HTTP the URL's
/// host, which must agree with the Host header.
fn destination(request: &RequestHead) -> Result<Destination, Refused> {
    let bad = |reason: &str| Refused::BadRequest(reason.to_owned());
    if request.method.eq_ignore_ascii_case("CONNECT") {
        let (host, port) =
            split_authority(&request.target, None).ok_or_else(|| bad("CONNECT needs host:port"))?;
        return Ok(Destination {
            host,
            port,
            path: None,
        });
    }
    let header = request
        .header("Host")
        .map(|host| split_authority(host, Some(80)).ok_or_else(|| bad("malformed Host header")))
        .transpose()?;
    let (host, port, path) = if request.target.starts_with('/') {
        let (host, port) = header.clone().ok_or_else(|| bad("missing Host header"))?;
        (host, port, request.target.clone())
    } else {
        let url = url::Url::parse(&request.target).map_err(|_| bad("malformed request URL"))?;
        if url.scheme() != "http" {
            return Err(bad(
                "only http:// URLs can be proxied directly; HTTPS goes through CONNECT",
            ));
        }
        let host = url
            .host_str()
            .map(normalize_request_host)
            .ok_or_else(|| bad("the request URL has no host"))?;
        let port = url.port_or_known_default().unwrap_or(80);
        let path = url[url::Position::BeforePath..url::Position::AfterQuery].to_owned();
        (host, port, path)
    };
    if let Some((header_host, header_port)) = header
        && (header_host != host || header_port != port)
    {
        return Err(Refused::Forbidden {
            reason: format!(
                "the Host header ({header_host}:{header_port}) does not match the request URL ({host}:{port})"
            ),
            host,
            port,
        });
    }
    Ok(Destination {
        host,
        port,
        path: Some(if path.is_empty() {
            "/".to_owned()
        } else {
            path
        }),
    })
}

/// Checks the allowlist, then resolves the host and checks every address.
fn check_destination(shared: &Shared, host: &str, port: u16) -> Result<Vec<SocketAddr>, String> {
    if !is_allowed(&shared.rules, host, port) {
        return Err(format!("{host}:{port} is not in permissions.network.allow"));
    }
    let addresses = shared
        .resolver
        .resolve(host, port)
        .ok()
        .filter(|addresses| !addresses.is_empty())
        .ok_or_else(|| format!("could not resolve {host}"))?;
    if let Some(address) = addresses.iter().find(|address| {
        is_restricted_address(address.ip())
            && !is_allowed(&shared.rules, &address.ip().to_string(), port)
    }) {
        return Err(format!(
            "{host} resolves to {}, a loopback, private, link-local or metadata address; add that address to permissions.network.allow to reach it",
            address.ip()
        ));
    }
    Ok(addresses)
}

/// The request head sent upstream for plain HTTP: origin-form target, no
/// proxy headers, and one request per connection.
fn forwarded_head(request: &RequestHead, path: &str, destination: &Destination) -> String {
    use std::fmt::Write as _;

    let mut head = format!("{} {path} {}\r\n", request.method, request.version);
    let mut has_host = false;
    for (name, value) in &request.headers {
        let lower = name.to_ascii_lowercase();
        if lower.starts_with("proxy-") || lower == "connection" || lower == "keep-alive" {
            continue;
        }
        has_host |= lower == "host";
        let _ = write!(head, "{name}: {value}\r\n");
    }
    if !has_host {
        let host = if destination.host.contains(':') {
            format!("[{}]", destination.host)
        } else {
            destination.host.clone()
        };
        let _ = write!(head, "Host: {host}:{}\r\n", destination.port);
    }
    head.push_str("Connection: close\r\n\r\n");
    head
}

fn respond(client: &mut TcpStream, status: u16, reason: &str) -> io::Result<()> {
    let text = match status {
        400 => "Bad Request",
        403 => "Forbidden",
        _ => "Bad Gateway",
    };
    let body = format!("crumb: {reason}\n");
    let response = format!(
        "HTTP/1.1 {status} {text}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    client.write_all(response.as_bytes())?;
    let _ = client.shutdown(Shutdown::Both);
    Ok(())
}

/// Copies both ways until both sides finish. For a CONNECT tunnel
/// (`tunnel` is the destination), the client's first bytes are held back
/// until a TLS `ClientHello`'s server name is checked against the host;
/// upstream bytes flow at once so protocols where the server speaks first
/// still work.
fn relay(
    client: &mut TcpStream,
    upstream: &mut TcpStream,
    mut early: Vec<u8>,
    tunnel: Option<&Destination>,
    shared: &Shared,
) -> io::Result<()> {
    let mut downstream_client = client.try_clone()?;
    let mut downstream_upstream = upstream.try_clone()?;
    let downstream = thread::Builder::new()
        .name("crumb-proxy-relay".to_owned())
        .spawn(move || {
            let _ = io::copy(&mut downstream_upstream, &mut downstream_client);
            let _ = downstream_client.shutdown(Shutdown::Write);
        })?;
    if let Some(destination) = tunnel
        && !server_name_allowed(client, &mut early, &destination.host)
    {
        shared.refuse(&destination.host, destination.port);
        let _ = upstream.shutdown(Shutdown::Both);
        let _ = client.shutdown(Shutdown::Both);
        let _ = downstream.join();
        return Ok(());
    }
    let result = upstream
        .write_all(&early)
        .and_then(|()| io::copy(client, upstream).map(|_| ()));
    let _ = upstream.shutdown(Shutdown::Write);
    let _ = downstream.join();
    result
}

/// Reads enough of the client's first bytes to decide. Bytes that are not
/// a TLS handshake pass (the destination is already allowed). A TLS
/// `ClientHello` passes only if its server name, when present, is `host`.
/// The bytes read stay in `buffer` to be forwarded.
fn server_name_allowed(client: &mut TcpStream, buffer: &mut Vec<u8>, host: &str) -> bool {
    fill(client, buffer, 1);
    if buffer.first() != Some(&0x16) {
        return true;
    }
    fill(client, buffer, 5);
    let Some(length) = buffer
        .get(3..5)
        .map(|bytes| usize::from(u16::from_be_bytes([bytes[0], bytes[1]])))
        .filter(|length| *length <= MAX_TLS_RECORD)
    else {
        return false;
    };
    fill(client, buffer, 5 + length);
    let server_name = buffer.get(5..5 + length).and_then(client_hello_server_name);
    match server_name {
        // Not a whole ClientHello: refuse rather than guess.
        None => false,
        Some(ServerName::Absent) => true,
        Some(ServerName::Name(name)) => normalize_request_host(&name) == host,
    }
}

/// Reads from `client` until `buffer` holds `needed` bytes or it stops.
fn fill(client: &mut TcpStream, buffer: &mut Vec<u8>, needed: usize) {
    let mut chunk = [0_u8; 4096];
    while buffer.len() < needed {
        match client.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(read) => buffer.extend_from_slice(&chunk[..read]),
        }
    }
}

/// Reads big-endian fields from a byte slice.
struct Fields<'a>(&'a [u8]);

impl<'a> Fields<'a> {
    fn take(&mut self, count: usize) -> Option<&'a [u8]> {
        let (taken, rest) = self.0.split_at_checked(count)?;
        self.0 = rest;
        Some(taken)
    }

    fn number(&mut self, width: usize) -> Option<usize> {
        Some(
            self.take(width)?
                .iter()
                .fold(0, |value, byte| (value << 8) | usize::from(*byte)),
        )
    }

    fn vector(&mut self, width: usize) -> Option<&'a [u8]> {
        let length = self.number(width)?;
        self.take(length)
    }
}

/// The server name in a `ClientHello`.
#[derive(Debug, Eq, PartialEq)]
enum ServerName {
    /// The hello carries no server name (SNI) extension.
    Absent,
    Name(String),
}

/// The server name (SNI) in the handshake message of a TLS record that
/// carries a `ClientHello`; `None` when the record is not a whole
/// `ClientHello`.
fn client_hello_server_name(record: &[u8]) -> Option<ServerName> {
    let mut message = Fields(record);
    if message.number(1)? != 1 {
        return None;
    }
    let mut hello = Fields(message.vector(3)?);
    hello.take(2 + 32)?;
    hello.vector(1)?;
    hello.vector(2)?;
    hello.vector(1)?;
    if hello.0.is_empty() {
        return Some(ServerName::Absent);
    }
    let mut extensions = Fields(hello.vector(2)?);
    while !extensions.0.is_empty() {
        let kind = extensions.number(2)?;
        let mut data = Fields(extensions.vector(2)?);
        if kind != 0 {
            continue;
        }
        let mut names = Fields(data.vector(2)?);
        while !names.0.is_empty() {
            let name_type = names.number(1)?;
            let name = names.vector(2)?;
            if name_type == 0 {
                return String::from_utf8(name.to_vec()).ok().map(ServerName::Name);
            }
        }
        return Some(ServerName::Absent);
    }
    Some(ServerName::Absent)
}

#[cfg(test)]
mod tests;
