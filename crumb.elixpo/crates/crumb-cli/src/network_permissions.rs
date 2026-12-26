//! `/permissions` lines and commands for `permissions.network`: which hosts
//! sandboxed agent commands may connect to, and whether this machine can
//! enforce it. The status never claims enforcement the machine cannot
//! provide.

use std::io::Write;
use std::path::Path;

use anyhow::{Result, bail};
use crumb_agent::{AgentConfig, ApprovalMode, NetworkMode, NetworkRule};
use crumb_tools::NetworkEnforcement;

/// What this machine can do for agent command network rules.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct NetworkSupport {
    /// Whether the agent command sandbox works at all.
    pub(crate) sandbox: bool,
    /// Whether outgoing connections can be limited.
    pub(crate) block: NetworkEnforcement,
    /// The Landlock ABI on Linux, to explain a missing feature.
    pub(crate) landlock_abi: Option<u32>,
}

impl NetworkSupport {
    /// Probes this machine.
    pub(crate) fn probe() -> Self {
        Self {
            sandbox: crumb_tools::sandbox_available(),
            block: crumb_tools::network_block_support(),
            landlock_abi: crumb_tools::landlock_abi(),
        }
    }
}

/// The `/permissions` line for `permissions.network`. `support` is only
/// called when a restriction is configured.
pub(crate) fn network_status(
    config: &AgentConfig,
    os: &str,
    support: impl FnOnce() -> NetworkSupport,
) -> String {
    let network = &config.permissions.network;
    let label = match network.mode {
        NetworkMode::Any => return "any · not restricted".to_owned(),
        NetworkMode::None => "none".to_owned(),
        NetworkMode::Allowlist => {
            let hosts = network.allow.len();
            format!(
                "allowlist ({hosts} {})",
                if hosts == 1 { "host" } else { "hosts" }
            )
        }
    };
    let open = "agent commands can connect to any host";
    if !matches!(os, "linux" | "macos") {
        return format!(
            "{label} · not enforced on this machine: this platform has no agent command sandbox; {open}"
        );
    }
    if config.permissions.mode == ApprovalMode::FullAccess {
        return format!("{label} · off in full access; {open}");
    }
    if !config.permissions.sandbox {
        return format!("{label} · off (permissions.sandbox = false); {open}");
    }
    let support = support();
    if !support.sandbox || support.block != NetworkEnforcement::Enforced {
        let reason = match (os, support.landlock_abi) {
            ("macos", _) => "sandbox-exec is unavailable".to_owned(),
            (_, Some(abi)) => {
                format!("kernel has Landlock ABI {abi}, needs 4 (Linux 6.7 or later)")
            }
            (_, None) => "this kernel has no Landlock".to_owned(),
        };
        return format!("{label} · not enforced on this machine: {reason}; {open}");
    }
    let how = match (os, network.mode) {
        ("macos", NetworkMode::Allowlist) => "Seatbelt + proxy",
        ("macos", _) => "Seatbelt denies all network use",
        (_, NetworkMode::Allowlist) => "Landlock TCP port rule + proxy; UDP not restricted",
        _ => "Landlock blocks outgoing TCP; UDP not restricted",
    };
    format!("{label} · enforced ({how})")
}

/// Writes the network lines of `/permissions`.
pub(crate) fn write_status(config: &AgentConfig, writer: &mut dyn Write) -> Result<()> {
    writeln!(
        writer,
        "  commands   network {}",
        network_status(config, std::env::consts::OS, NetworkSupport::probe)
    )?;
    let network = &config.permissions.network;
    if network.mode == NetworkMode::Allowlist {
        let allowed = if network.allow.is_empty() {
            "nothing (every host is refused)".to_owned()
        } else {
            network.allow.join(" · ")
        };
        writeln!(writer, "  allowed    {allowed}")?;
    }
    let refused = crumb_tools::session_refusals();
    if !refused.is_empty() {
        let refused = refused
            .iter()
            .map(|refusal| format!("{} ({})", refusal.destination, refusal.count))
            .collect::<Vec<_>>()
            .join(" · ");
        writeln!(writer, "  refused    {refused} this session")?;
    }
    Ok(())
}

const USAGE: &str = "usage: /permissions network [any|none|allowlist|allow <host>|remove <host>]";

/// `/permissions network …`: shows or changes `permissions.network`.
/// These are user commands; models cannot run them.
pub(crate) fn configure(arguments: &[&str], cwd: &Path, writer: &mut dyn Write) -> Result<()> {
    let message = match arguments {
        [] => {
            let config = crate::read_agent_config(cwd)?;
            return write_status(&config, writer);
        }
        [mode] => {
            let mode = match *mode {
                "any" => NetworkMode::Any,
                "none" => NetworkMode::None,
                "allowlist" => NetworkMode::Allowlist,
                _ => bail!(USAGE),
            };
            crate::update_agent_config(cwd, |config| {
                config.permissions.network.mode = mode;
                Ok(())
            })?;
            format!("agent command network set to {}", mode.name())
        }
        ["allow", entry] => {
            let rule = NetworkRule::parse(entry).map_err(anyhow::Error::msg)?;
            let entry = rule.to_string();
            crate::update_agent_config(cwd, |config| {
                let allow = &mut config.permissions.network.allow;
                if !allow.iter().any(|existing| {
                    NetworkRule::parse(existing).is_ok_and(|existing| existing == rule)
                }) {
                    allow.push(entry.clone());
                }
                Ok(())
            })?;
            format!("{entry} added to permissions.network.allow")
        }
        ["remove", entry] => {
            let rule = NetworkRule::parse(entry).map_err(anyhow::Error::msg)?;
            let mut removed = false;
            crate::update_agent_config(cwd, |config| {
                config.permissions.network.allow.retain(|existing| {
                    let keep = NetworkRule::parse(existing).ok().as_ref() != Some(&rule);
                    removed |= !keep;
                    keep
                });
                Ok(())
            })?;
            if !removed {
                bail!("{rule} is not in permissions.network.allow");
            }
            format!("{rule} removed from permissions.network.allow")
        }
        _ => bail!(USAGE),
    };
    writeln!(writer, "◇ {message}")?;
    let config = crate::read_agent_config(cwd)?;
    if config.permissions.network.mode == NetworkMode::Allowlist
        || arguments.first() == Some(&"allowlist")
    {
        writeln!(
            writer,
            "  Agent commands reach allowed hosts through a local proxy; tools that ignore HTTPS_PROXY (git over SSH, raw sockets) are refused."
        )?;
    }
    write_status(&config, writer)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(mode: NetworkMode, allow: &[&str]) -> AgentConfig {
        let mut config = AgentConfig::default();
        config.permissions.network.mode = mode;
        config.permissions.network.allow = allow.iter().map(|entry| (*entry).to_owned()).collect();
        config
    }

    fn support(block: NetworkEnforcement, landlock_abi: Option<u32>) -> NetworkSupport {
        NetworkSupport {
            sandbox: landlock_abi.is_some(),
            block,
            landlock_abi,
        }
    }

    #[test]
    fn any_is_reported_as_not_restricted_without_probing() {
        let status = network_status(&config(NetworkMode::Any, &[]), "linux", || {
            panic!("no probe is needed")
        });
        assert_eq!(status, "any · not restricted");
    }

    #[test]
    fn enforced_modes_name_the_mechanism_and_its_limits() {
        let allowlist = config(NetworkMode::Allowlist, &["crates.io", "*.github.com"]);
        let enforced = || support(NetworkEnforcement::Enforced, Some(5));
        assert_eq!(
            network_status(&allowlist, "linux", enforced),
            "allowlist (2 hosts) · enforced (Landlock TCP port rule + proxy; UDP not restricted)"
        );
        assert_eq!(
            network_status(&allowlist, "macos", enforced),
            "allowlist (2 hosts) · enforced (Seatbelt + proxy)"
        );
        let none = config(NetworkMode::None, &[]);
        assert_eq!(
            network_status(&none, "linux", enforced),
            "none · enforced (Landlock blocks outgoing TCP; UDP not restricted)"
        );
        assert_eq!(
            network_status(&none, "macos", enforced),
            "none · enforced (Seatbelt denies all network use)"
        );
    }

    #[test]
    fn unsupported_machines_never_read_as_enforced() {
        let allowlist = config(NetworkMode::Allowlist, &["crates.io"]);
        let old_kernel = network_status(&allowlist, "linux", || {
            support(NetworkEnforcement::NotSupported, Some(3))
        });
        assert_eq!(
            old_kernel,
            "allowlist (1 host) · not enforced on this machine: kernel has Landlock ABI 3, needs 4 (Linux 6.7 or later); agent commands can connect to any host"
        );
        let no_landlock = network_status(&allowlist, "linux", || {
            support(NetworkEnforcement::NotSupported, None)
        });
        assert!(no_landlock.contains("not enforced on this machine: this kernel has no Landlock"));
        let no_seatbelt = network_status(&allowlist, "macos", || NetworkSupport {
            sandbox: false,
            block: NetworkEnforcement::NotSupported,
            landlock_abi: None,
        });
        assert!(no_seatbelt.contains("not enforced on this machine: sandbox-exec is unavailable"));
        let windows = network_status(&allowlist, "windows", || panic!("no probe on Windows"));
        assert!(windows.contains("not enforced on this machine"));

        let mut full_access = config(NetworkMode::None, &[]);
        full_access.permissions.mode = ApprovalMode::FullAccess;
        assert_eq!(
            network_status(&full_access, "linux", || panic!("no probe in full access")),
            "none · off in full access; agent commands can connect to any host"
        );
        let mut sandbox_off = config(NetworkMode::None, &[]);
        sandbox_off.permissions.sandbox = false;
        assert!(
            network_status(&sandbox_off, "linux", || panic!("no probe"))
                .starts_with("none · off (permissions.sandbox = false)")
        );
        for (status, os) in [
            (old_kernel, "linux"),
            (no_landlock, "linux"),
            (no_seatbelt, "macos"),
        ] {
            assert!(!status.contains("· enforced"), "{os}: {status}");
        }
    }

    #[test]
    fn the_real_probe_agrees_with_the_network_block_probe() {
        let status = network_status(
            &config(NetworkMode::None, &[]),
            std::env::consts::OS,
            NetworkSupport::probe,
        );
        let enforced = crumb_tools::sandbox_available()
            && crumb_tools::network_block_support() == NetworkEnforcement::Enforced
            && matches!(std::env::consts::OS, "linux" | "macos");
        assert_eq!(status.contains("· enforced"), enforced, "{status}");
    }

    #[test]
    fn network_commands_update_the_setting() {
        let workspace = tempfile::tempdir().expect("workspace");
        let mut output = Vec::new();
        configure(&["allowlist"], workspace.path(), &mut output).expect("mode set");
        configure(&["allow", "Crates.IO"], workspace.path(), &mut output).expect("added");
        configure(&["allow", "crates.io"], workspace.path(), &mut output).expect("deduplicated");
        configure(
            &["allow", "*.github.com:443"],
            workspace.path(),
            &mut output,
        )
        .expect("added");
        let config = crate::read_agent_config(workspace.path()).expect("config");
        assert_eq!(config.permissions.network.mode, NetworkMode::Allowlist);
        assert_eq!(
            config.permissions.network.allow,
            ["crates.io", "*.github.com:443"]
        );
        assert!(configure(&["allow", "*"], workspace.path(), &mut output).is_err());
        assert!(configure(&["allow", "10.0.0.0/8"], workspace.path(), &mut output).is_err());
        configure(&["remove", "CRATES.io"], workspace.path(), &mut output).expect("removed");
        assert!(configure(&["remove", "crates.io"], workspace.path(), &mut output).is_err());
        configure(&["none"], workspace.path(), &mut output).expect("mode set");
        let config = crate::read_agent_config(workspace.path()).expect("config");
        assert_eq!(config.permissions.network.mode, NetworkMode::None);
        assert_eq!(config.permissions.network.allow, ["*.github.com:443"]);
        assert!(configure(&["sometimes"], workspace.path(), &mut output).is_err());
        let text = String::from_utf8(output).expect("text");
        assert!(text.contains("crates.io added to permissions.network.allow"));
        assert!(text.contains("commands   network"));
    }
}
