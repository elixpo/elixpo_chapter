//! Proxy tests. Everything runs on loopback; names are mapped by a test
//! resolver, so no real DNS or internet access is used.

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream};
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::Duration;

use crumb_agent::network::{NetworkMode, NetworkPermissions, NetworkRule};

use super::*;

const WAIT: Duration = Duration::from_secs(5);

/// Maps test names to addresses; anything else fails to resolve.
struct MapResolver(HashMap<String, IpAddr>);

impl ProxyResolver for MapResolver {
    fn resolve(&self, host: &str, port: u16) -> io::Result<Vec<SocketAddr>> {
        if let Ok(ip) = host.parse::<IpAddr>() {
            return Ok(vec![SocketAddr::new(ip, port)]);
        }
        self.0
            .get(host)
            .map(|ip| vec![SocketAddr::new(*ip, port)])
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "unknown test name"))
    }
}

/// A loopback server that answers every connection with `reply` and sends
/// the first bytes it received to the returned channel.
fn upstream(reply: &'static [u8]) -> (u16, Receiver<Vec<u8>>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("upstream listener");
    let port = listener.local_addr().expect("address").port();
    let (sender, received) = mpsc::channel();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { break };
            stream.set_read_timeout(Some(WAIT)).expect("timeout");
            let mut buffer = vec![0_u8; 4096];
            let read = stream.read(&mut buffer).unwrap_or(0);
            buffer.truncate(read);
            let _ = stream.write_all(reply);
            let _ = sender.send(buffer);
        }
    });
    (port, received)
}

fn proxy(allow: &[String], names: &[(&str, &str)]) -> NetworkProxy {
    let rules = allow
        .iter()
        .map(|entry| NetworkRule::parse(entry).expect("valid entry"))
        .collect();
    let names = names
        .iter()
        .map(|(name, ip)| ((*name).to_owned(), ip.parse().expect("ip")))
        .collect();
    NetworkProxy::start_with(rules, Arc::new(MapResolver(names))).expect("proxy starts")
}

fn connect(proxy: &NetworkProxy) -> TcpStream {
    let stream = TcpStream::connect(("127.0.0.1", proxy.port())).expect("proxy reachable");
    stream.set_read_timeout(Some(WAIT)).expect("timeout");
    stream
}

/// Sends a request head and reads the response head.
fn request(stream: &mut TcpStream, head: &str) -> String {
    stream.write_all(head.as_bytes()).expect("request sent");
    let mut response = Vec::new();
    let mut byte = [0_u8; 1];
    while !response.ends_with(b"\r\n\r\n") {
        match stream.read(&mut byte) {
            Ok(1) => response.push(byte[0]),
            _ => break,
        }
    }
    String::from_utf8(response).expect("text response")
}

fn read_rest(stream: &mut TcpStream) -> Vec<u8> {
    let mut rest = Vec::new();
    let _ = stream.read_to_end(&mut rest);
    rest
}

fn length_prefixed(width: usize, bytes: &[u8]) -> Vec<u8> {
    let length = u32::try_from(bytes.len()).expect("small").to_be_bytes();
    let mut out = length[4 - width..].to_vec();
    out.extend_from_slice(bytes);
    out
}

/// A minimal TLS 1.2-style `ClientHello` record.
fn client_hello(server_name: Option<&str>) -> Vec<u8> {
    let mut body = vec![3, 3];
    body.extend_from_slice(&[7; 32]);
    body.push(0);
    body.extend(length_prefixed(2, &[0x13, 0x01]));
    body.extend(length_prefixed(1, &[0]));
    let mut extensions = Vec::new();
    // An unrelated extension first (supported_versions).
    extensions.extend_from_slice(&[0, 43]);
    extensions.extend(length_prefixed(2, &[2, 3, 4]));
    if let Some(name) = server_name {
        let mut entry = vec![0];
        entry.extend(length_prefixed(2, name.as_bytes()));
        extensions.extend_from_slice(&[0, 0]);
        extensions.extend(length_prefixed(2, &length_prefixed(2, &entry)));
    }
    body.extend(length_prefixed(2, &extensions));
    let mut handshake = vec![1];
    handshake.extend(length_prefixed(3, &body));
    let mut record = vec![0x16, 3, 1];
    record.extend(length_prefixed(2, &handshake));
    record
}

#[test]
fn connect_tunnels_reach_allowed_hosts_only() {
    let (port, received) = upstream(b"tunnel-ok");
    let proxy = proxy(
        &[format!("allowed.test:{port}"), format!("127.0.0.1:{port}")],
        &[("allowed.test", "127.0.0.1"), ("denied.test", "127.0.0.1")],
    );

    let mut allowed = connect(&proxy);
    let head = request(
        &mut allowed,
        &format!("CONNECT allowed.test:{port} HTTP/1.1\r\nHost: allowed.test:{port}\r\n\r\n"),
    );
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    let hello = client_hello(Some("Allowed.Test"));
    allowed.write_all(&hello).expect("hello sent");
    assert_eq!(read_rest(&mut allowed), b"tunnel-ok");
    assert_eq!(received.recv_timeout(WAIT).expect("forwarded"), hello);

    let mut denied = connect(&proxy);
    let head = request(
        &mut denied,
        &format!("CONNECT denied.test:{port} HTTP/1.1\r\n\r\n"),
    );
    assert!(head.starts_with("HTTP/1.1 403"), "{head}");
    let body = String::from_utf8(read_rest(&mut denied)).expect("text");
    assert!(
        body.contains(&format!(
            "denied.test:{port} is not in permissions.network.allow"
        )),
        "{body}"
    );
    assert_eq!(
        proxy.refusals(),
        [Refusal {
            destination: format!("denied.test:{port}"),
            count: 1
        }]
    );
}

#[test]
fn plain_http_is_checked_on_the_url_and_host_header() {
    let (port, received) = upstream(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    let proxy = proxy(
        &[format!("allowed.test:{port}"), format!("127.0.0.1:{port}")],
        &[("allowed.test", "127.0.0.1")],
    );

    let mut allowed = connect(&proxy);
    let head = request(
        &mut allowed,
        &format!(
            "GET http://allowed.test:{port}/index?x=1 HTTP/1.1\r\nHost: allowed.test:{port}\r\nProxy-Connection: keep-alive\r\n\r\n"
        ),
    );
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    let forwarded =
        String::from_utf8(received.recv_timeout(WAIT).expect("forwarded")).expect("text request");
    assert!(
        forwarded.starts_with("GET /index?x=1 HTTP/1.1\r\n"),
        "{forwarded}"
    );
    assert!(forwarded.contains("Connection: close\r\n"));
    assert!(!forwarded.to_ascii_lowercase().contains("proxy-connection"));

    let mut mismatched = connect(&proxy);
    let head = request(
        &mut mismatched,
        &format!("GET http://allowed.test:{port}/ HTTP/1.1\r\nHost: other.test\r\n\r\n"),
    );
    assert!(head.starts_with("HTTP/1.1 403"), "{head}");

    let mut denied = connect(&proxy);
    let head = request(
        &mut denied,
        "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n",
    );
    assert!(head.starts_with("HTTP/1.1 403"), "{head}");
    let refused = proxy
        .refusals()
        .into_iter()
        .map(|refusal| refusal.destination)
        .collect::<Vec<_>>();
    assert!(
        refused.contains(&"example.com:80".to_owned()),
        "{refused:?}"
    );
}

#[test]
fn names_resolving_to_private_or_metadata_addresses_are_refused() {
    let (port, _received) = upstream(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
    let proxy = proxy(
        &[
            format!("internal.test:{port}"),
            "metadata.test:80".to_owned(),
        ],
        &[
            ("internal.test", "127.0.0.1"),
            ("metadata.test", "169.254.169.254"),
        ],
    );
    for target in [
        format!("internal.test:{port}"),
        "metadata.test:80".to_owned(),
    ] {
        let mut stream = connect(&proxy);
        let head = request(&mut stream, &format!("CONNECT {target} HTTP/1.1\r\n\r\n"));
        assert!(head.starts_with("HTTP/1.1 403"), "{target}: {head}");
        let body = String::from_utf8(read_rest(&mut stream)).expect("text");
        assert!(
            body.contains("loopback, private, link-local or metadata"),
            "{body}"
        );
    }
    // A bare metadata address is refused too unless it is listed.
    let mut direct = connect(&proxy);
    let head = request(&mut direct, "CONNECT 169.254.169.254:80 HTTP/1.1\r\n\r\n");
    assert!(head.starts_with("HTTP/1.1 403"), "{head}");
}

#[test]
fn listing_the_address_allows_a_private_destination() {
    let (port, _received) = upstream(b"tunnel-ok");
    let proxy = proxy(
        &[format!("internal.test:{port}"), format!("127.0.0.1:{port}")],
        &[("internal.test", "127.0.0.1")],
    );
    let mut stream = connect(&proxy);
    let head = request(
        &mut stream,
        &format!("CONNECT internal.test:{port} HTTP/1.1\r\n\r\n"),
    );
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
}

#[test]
fn a_tls_server_name_other_than_the_connect_host_closes_the_tunnel() {
    let (port, received) = upstream(b"tunnel-ok");
    let proxy = proxy(
        &[format!("allowed.test:{port}"), format!("127.0.0.1:{port}")],
        &[("allowed.test", "127.0.0.1")],
    );
    let mut stream = connect(&proxy);
    let head = request(
        &mut stream,
        &format!("CONNECT allowed.test:{port} HTTP/1.1\r\n\r\n"),
    );
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    stream
        .write_all(&client_hello(Some("denied.test")))
        .expect("hello sent");
    let _ = read_rest(&mut stream);
    // The upstream saw the connection but none of the client's bytes.
    assert_eq!(received.recv_timeout(WAIT).expect("connected"), b"");
    assert_eq!(
        proxy.refusals(),
        [Refusal {
            destination: format!("allowed.test:{port}"),
            count: 1
        }]
    );
}

#[test]
fn refusals_since_a_mark_cover_only_later_requests() {
    let proxy = proxy(&[], &[]);
    let mut first = connect(&proxy);
    request(&mut first, "CONNECT one.test:443 HTTP/1.1\r\n\r\n");
    let mark = proxy.refusal_mark();
    for _ in 0..2 {
        let mut stream = connect(&proxy);
        request(&mut stream, "CONNECT two.test:443 HTTP/1.1\r\n\r\n");
    }
    assert_eq!(
        proxy.refusals_since(mark),
        [Refusal {
            destination: "two.test:443".to_owned(),
            count: 2
        }]
    );
    assert_eq!(proxy.refusals().len(), 2);
}

#[test]
fn the_client_hello_parser_finds_the_server_name() {
    let record = client_hello(Some("crates.io"));
    assert_eq!(
        client_hello_server_name(&record[5..]),
        Some(ServerName::Name("crates.io".to_owned()))
    );
    let without = client_hello(None);
    assert_eq!(
        client_hello_server_name(&without[5..]),
        Some(ServerName::Absent)
    );
    assert_eq!(client_hello_server_name(&record[5..record.len() - 3]), None);
    assert_eq!(client_hello_server_name(&[2, 0, 0, 0]), None);
}

#[test]
fn request_heads_and_destinations_parse() {
    let connect = parse_head("CONNECT [::1]:8443 HTTP/1.1\r\nHost: x\r\n\r\n").expect("parses");
    assert_eq!(
        destination(&connect),
        Ok(Destination {
            host: "::1".to_owned(),
            port: 8443,
            path: None
        })
    );
    let origin = parse_head("GET /a HTTP/1.1\r\nHost: Example.COM:8080\r\n\r\n").expect("parses");
    assert_eq!(
        destination(&origin),
        Ok(Destination {
            host: "example.com".to_owned(),
            port: 8080,
            path: Some("/a".to_owned())
        })
    );
    let https = parse_head("GET https://example.com/ HTTP/1.1\r\n\r\n").expect("parses");
    assert!(matches!(destination(&https), Err(Refused::BadRequest(_))));
    let no_port = parse_head("CONNECT example.com HTTP/1.1\r\n\r\n").expect("parses");
    assert!(matches!(destination(&no_port), Err(Refused::BadRequest(_))));
    assert!(parse_head("GET / HTTP/1.1 extra\r\n\r\n").is_err());
    assert!(parse_head("GET / HTTP/1.1\r\nbad header\r\n\r\n").is_err());
}

#[test]
fn the_proxy_environment_sets_every_proxy_variable_and_clears_no_proxy() {
    let variables = proxy_environment(41_234)
        .into_iter()
        .collect::<HashMap<_, _>>();
    for name in [
        "HTTPS_PROXY",
        "HTTP_PROXY",
        "ALL_PROXY",
        "https_proxy",
        "http_proxy",
        "all_proxy",
    ] {
        assert_eq!(variables[name], "http://127.0.0.1:41234", "{name}");
    }
    assert_eq!(variables["NO_PROXY"], "");
    assert_eq!(variables["no_proxy"], "");
}

#[test]
fn command_network_follows_the_setting_and_never_widens_on_errors() {
    let setting = |mode, allow: &[&str]| NetworkPermissions {
        mode,
        allow: allow.iter().map(|entry| (*entry).to_owned()).collect(),
    };
    assert_eq!(
        CommandNetwork::from_permissions(&setting(NetworkMode::Any, &[])),
        CommandNetwork::Any
    );
    assert_eq!(
        CommandNetwork::from_permissions(&setting(NetworkMode::None, &["crates.io"])),
        CommandNetwork::None
    );
    assert_eq!(
        CommandNetwork::from_permissions(&setting(NetworkMode::Allowlist, &["crates.io"])),
        CommandNetwork::Allowlist(vec![NetworkRule::parse("crates.io").expect("valid")])
    );
    assert_eq!(
        CommandNetwork::from_permissions(&setting(NetworkMode::Allowlist, &["*"])),
        CommandNetwork::None
    );
}

#[test]
fn session_proxies_are_shared_per_allowlist() {
    let rules = vec![NetworkRule::parse("session.test").expect("valid")];
    let first = session_proxy(&rules).expect("starts");
    let again = session_proxy(&rules).expect("reused");
    assert_eq!(first.port(), again.port());
    let other = session_proxy(&[]).expect("starts");
    assert_ne!(first.port(), other.port());
}
