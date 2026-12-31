//! `permissions.network`: which hosts agent shell commands may connect to.
//!
//! Only the user sets this, in `.crumb/agent.json` or with
//! `/permissions network …`; models cannot change it. The setting is parsed
//! and matched here, without any network access. `crumb-tools` enforces it
//! with the OS sandbox and a loopback proxy.

use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use serde::{Deserialize, Serialize};

/// How much of the network agent shell commands may use.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NetworkMode {
    /// No restriction (the default, and the behaviour before this setting).
    #[default]
    Any,
    /// No outgoing connections.
    None,
    /// Only the hosts in `allow`, through Crumb's loopback proxy.
    Allowlist,
}

impl NetworkMode {
    /// The name used in the configuration file.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Any => "any",
            Self::None => "none",
            Self::Allowlist => "allowlist",
        }
    }
}

/// The `permissions.network` setting.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct NetworkPermissions {
    pub mode: NetworkMode,
    /// Destinations allowed in `allowlist` mode: `host`, `*.domain`
    /// (subdomains only) or an IP literal, each with an optional `:port`.
    /// Without a port an entry matches ports 443 and 80.
    pub allow: Vec<String>,
}

impl NetworkPermissions {
    /// Whether this is the default (`any`, nothing listed), so it can be
    /// left out of the saved configuration.
    #[must_use]
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }

    /// The parsed `allow` entries.
    ///
    /// # Errors
    ///
    /// Returns the first invalid entry with the reason.
    pub fn rules(&self) -> Result<Vec<NetworkRule>, String> {
        self.allow
            .iter()
            .map(|entry| {
                NetworkRule::parse(entry)
                    .map_err(|reason| format!("permissions.network.allow: {reason}"))
            })
            .collect()
    }
}

/// The host part of an allow entry.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum HostPattern {
    /// Exactly this host name (lower case, no trailing dot).
    Exact(String),
    /// Any subdomain of this domain, but not the domain itself.
    Subdomains(String),
    /// This IP address.
    Ip(IpAddr),
}

/// One parsed `permissions.network.allow` entry.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct NetworkRule {
    pub host: HostPattern,
    /// The only port allowed; `None` allows 443 and 80.
    pub port: Option<u16>,
}

impl NetworkRule {
    /// Parses `host`, `*.domain` or an IP literal, with an optional
    /// `:port` (IPv6 with a port is written `[::1]:443`).
    ///
    /// # Errors
    ///
    /// Returns a reason for empty entries, a bare `*`, URLs, IP ranges,
    /// invalid host names and invalid ports.
    pub fn parse(entry: &str) -> Result<Self, String> {
        let entry = entry.trim();
        if entry.is_empty() {
            return Err("an entry cannot be empty".to_owned());
        }
        if entry == "*" || entry.starts_with("*:") {
            return Err("`*` is not an allowlist; set mode to \"any\" instead".to_owned());
        }
        if entry.contains('/') || entry.contains('@') {
            return Err(format!(
                "`{entry}` must be a host name or IP address with an optional port, not a URL or an address range"
            ));
        }
        let (host, port) = split_host_port(entry)?;
        let host = if let Some(domain) = host.strip_prefix("*.") {
            HostPattern::Subdomains(normalize_dns_name(domain, entry)?)
        } else if let Ok(ip) = host.parse::<IpAddr>() {
            HostPattern::Ip(ip)
        } else {
            HostPattern::Exact(normalize_dns_name(host, entry)?)
        };
        Ok(Self { host, port })
    }

    /// Whether a connection to `host` (as normalized by
    /// [`normalize_request_host`]) on `port` is allowed by this entry.
    #[must_use]
    pub fn matches(&self, host: &str, port: u16) -> bool {
        let port_allowed = self
            .port
            .map_or(port == 443 || port == 80, |allowed| allowed == port);
        port_allowed
            && match &self.host {
                HostPattern::Exact(name) => host == name,
                HostPattern::Subdomains(domain) => host
                    .strip_suffix(domain.as_str())
                    .and_then(|prefix| prefix.strip_suffix('.'))
                    .is_some_and(|prefix| !prefix.is_empty()),
                HostPattern::Ip(ip) => host.parse::<IpAddr>().is_ok_and(|host| host == *ip),
            }
    }
}

impl fmt::Display for NetworkRule {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match (&self.host, self.port) {
            (HostPattern::Exact(name), port) => write!(formatter, "{name}")
                .and_then(|()| port.map_or(Ok(()), |port| write!(formatter, ":{port}"))),
            (HostPattern::Subdomains(domain), port) => write!(formatter, "*.{domain}")
                .and_then(|()| port.map_or(Ok(()), |port| write!(formatter, ":{port}"))),
            (HostPattern::Ip(IpAddr::V6(ip)), Some(port)) => write!(formatter, "[{ip}]:{port}"),
            (HostPattern::Ip(ip), Some(port)) => write!(formatter, "{ip}:{port}"),
            (HostPattern::Ip(ip), None) => write!(formatter, "{ip}"),
        }
    }
}

/// Whether any rule allows `host` on `port`.
#[must_use]
pub fn is_allowed(rules: &[NetworkRule], host: &str, port: u16) -> bool {
    rules.iter().any(|rule| rule.matches(host, port))
}

/// Lower-cases a host from a request, removes IPv6 brackets and a trailing
/// dot, so it can be compared with [`NetworkRule::matches`].
#[must_use]
pub fn normalize_request_host(host: &str) -> String {
    let host = host
        .strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .unwrap_or(host);
    host.strip_suffix('.').unwrap_or(host).to_ascii_lowercase()
}

/// Whether `ip` is an address agent commands must not reach through a name:
/// loopback, private, link-local (which includes cloud metadata at
/// `169.254.169.254`), shared (`100.64.0.0/10`), unspecified, broadcast,
/// multicast and reserved ranges, and the IPv6 equivalents including
/// unique-local (`fd00:ec2::254` is AWS metadata) and IPv4-mapped forms.
#[must_use]
pub fn is_restricted_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => is_restricted_v4(ip),
        IpAddr::V6(ip) => {
            if let Some(mapped) = ip.to_ipv4_mapped() {
                return is_restricted_v4(mapped);
            }
            ip.is_loopback()
                || ip.is_unspecified()
                || ip.is_multicast()
                || ip.is_unique_local()
                || ip.is_unicast_link_local()
                // IPv4-compatible (::a.b.c.d), deprecated but still routable
                // on some stacks.
                || ip.segments()[..6] == [0; 6]
        }
    }
}

fn is_restricted_v4(ip: Ipv4Addr) -> bool {
    let [first, second, ..] = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || first == 0
        || first >= 240
        || (first == 100 && (64..128).contains(&second))
        || (first == 192 && second == 0 && ip.octets()[2] == 0)
}

fn split_host_port(entry: &str) -> Result<(&str, Option<u16>), String> {
    if let Some(rest) = entry.strip_prefix('[') {
        let (ip, after) = rest
            .split_once(']')
            .ok_or_else(|| format!("`{entry}` is missing `]`"))?;
        if ip.parse::<Ipv6Addr>().is_err() {
            return Err(format!("`{ip}` in `{entry}` is not an IPv6 address"));
        }
        let port = match after {
            "" => None,
            after => Some(parse_port(
                after
                    .strip_prefix(':')
                    .ok_or_else(|| format!("`{entry}` has text after `]`"))?,
                entry,
            )?),
        };
        return Ok((ip, port));
    }
    if entry.parse::<Ipv6Addr>().is_ok() {
        return Ok((entry, None));
    }
    match entry.rsplit_once(':') {
        Some((host, port)) => Ok((host, Some(parse_port(port, entry)?))),
        None => Ok((entry, None)),
    }
}

fn parse_port(port: &str, entry: &str) -> Result<u16, String> {
    port.parse::<u16>()
        .ok()
        .filter(|port| *port != 0)
        .ok_or_else(|| format!("`{port}` in `{entry}` is not a port (1-65535)"))
}

fn normalize_dns_name(name: &str, entry: &str) -> Result<String, String> {
    let name = name.strip_suffix('.').unwrap_or(name).to_ascii_lowercase();
    let valid_label = |label: &str| {
        (1..=63).contains(&label.len())
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    };
    if name.is_empty() || name.len() > 253 || !name.split('.').all(valid_label) {
        return Err(format!(
            "`{entry}` is not a host name, `*.domain` or IP address"
        ));
    }
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(entry: &str) -> NetworkRule {
        NetworkRule::parse(entry).expect(entry)
    }

    #[test]
    fn entries_parse_hosts_wildcards_ips_and_ports() {
        assert_eq!(
            rule("Crates.IO."),
            NetworkRule {
                host: HostPattern::Exact("crates.io".to_owned()),
                port: None
            }
        );
        assert_eq!(rule("static.crates.io:443").port, Some(443));
        assert_eq!(
            rule("*.github.com").host,
            HostPattern::Subdomains("github.com".to_owned())
        );
        assert_eq!(
            rule("10.0.0.5:8080"),
            NetworkRule {
                host: HostPattern::Ip("10.0.0.5".parse().expect("ip")),
                port: Some(8080)
            }
        );
        assert_eq!(rule("[::1]:3000").port, Some(3000));
        assert_eq!(
            rule("::1").host,
            HostPattern::Ip(IpAddr::V6(Ipv6Addr::LOCALHOST))
        );
        for entry in [
            "crates.io",
            "static.crates.io:443",
            "*.github.com",
            "10.0.0.5:8080",
            "[::1]:3000",
            "::1",
        ] {
            assert_eq!(rule(entry).to_string(), entry);
        }
    }

    #[test]
    fn invalid_entries_are_rejected() {
        for entry in [
            "",
            "*",
            "*:443",
            "https://crates.io",
            "10.0.0.0/8",
            "crates.io:0",
            "crates.io:99999",
            "crates.io:",
            "-bad.example",
            "bad..example",
            "user@example.com",
            "exa mple.com",
            "*.*.example.com",
            "[::1",
            "[not-ip]:1",
        ] {
            assert!(NetworkRule::parse(entry).is_err(), "{entry:?} is rejected");
        }
    }

    #[test]
    fn wildcards_match_subdomains_but_not_the_apex() {
        let wildcard = rule("*.github.com");
        assert!(wildcard.matches("api.github.com", 443));
        assert!(wildcard.matches("a.b.github.com", 80));
        assert!(!wildcard.matches("github.com", 443));
        assert!(!wildcard.matches("evilgithub.com", 443));
        assert!(!wildcard.matches("api.github.com", 22));
        let exact = rule("github.com");
        assert!(exact.matches("github.com", 443));
        assert!(!exact.matches("api.github.com", 443));
    }

    #[test]
    fn ports_default_to_https_and_http() {
        let default_ports = rule("crates.io");
        assert!(default_ports.matches("crates.io", 443));
        assert!(default_ports.matches("crates.io", 80));
        assert!(!default_ports.matches("crates.io", 8443));
        let pinned = rule("crates.io:8443");
        assert!(pinned.matches("crates.io", 8443));
        assert!(!pinned.matches("crates.io", 443));
        let ip = rule("127.0.0.1:9000");
        assert!(ip.matches("127.0.0.1", 9000));
        assert!(!ip.matches("localhost", 9000));
        assert!(rule("[::1]:9000").matches(&normalize_request_host("[::1]"), 9000));
    }

    #[test]
    fn request_hosts_are_normalized() {
        assert_eq!(normalize_request_host("Crates.IO."), "crates.io");
        assert_eq!(normalize_request_host("[::1]"), "::1");
    }

    #[test]
    fn private_link_local_and_metadata_addresses_are_restricted() {
        for address in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.100.100.200",
            "0.0.0.0",
            "255.255.255.255",
            "224.0.0.1",
            "::1",
            "::",
            "fe80::1",
            "fd00:ec2::254",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
        ] {
            let ip = address.parse().expect(address);
            assert!(is_restricted_address(ip), "{address} is restricted");
        }
        for address in ["140.82.112.3", "151.101.1.137", "2606:4700::6810:84e5"] {
            let ip = address.parse().expect(address);
            assert!(!is_restricted_address(ip), "{address} is public");
        }
    }

    #[test]
    fn the_setting_defaults_to_any_and_round_trips() {
        let default = NetworkPermissions::default();
        assert_eq!(default.mode, NetworkMode::Any);
        assert!(default.is_default());
        let parsed: NetworkPermissions = serde_json::from_str(
            r#"{"mode": "allowlist", "allow": ["crates.io", "*.github.com"]}"#,
        )
        .expect("parses");
        assert_eq!(parsed.mode, NetworkMode::Allowlist);
        assert_eq!(parsed.rules().expect("valid").len(), 2);
        assert!(serde_json::from_str::<NetworkPermissions>(r#"{"mode": "some"}"#).is_err());
        assert!(serde_json::from_str::<NetworkPermissions>(r#"{"hosts": []}"#).is_err());
        let invalid = NetworkPermissions {
            mode: NetworkMode::Allowlist,
            allow: vec!["*".to_owned()],
        };
        assert!(invalid.rules().is_err());
    }
}
