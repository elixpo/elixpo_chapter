//! What the agent may do inside a research loop turn.
//!
//! Nobody is there to answer an approval prompt, so approvals are not
//! switched off; instead every request gets a fixed answer from rules the
//! user wrote in the spec, and the model can change none of them:
//!
//! - read-only tools run;
//! - `write_file` and `edit_file` run, but they are registered with an
//!   [`EditableScope`], so after the usual workspace path checks a write to
//!   any file outside `editable` fails with a tool error naming the allowed
//!   files;
//! - `run_shell` runs only for the spec's exact `run` command, in the
//!   sandbox, with the network off unless the spec allows it;
//! - every other privileged tool (other shell commands, background
//!   processes, network and MCP tools, helper agents, peer messages,
//!   outward writes) is denied.
//!
//! This is a minimal broker for the research loop only. The unattended
//! policy from PR #591 (`AgentRuntime::set_unattended`) should replace the
//! "deny everything else" part once it is on main, keeping the two
//! research-specific allowances above.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Result;
use crumb_agent::{
    AgentConfig, ApprovalBroker, ApprovalDecision, ApprovalMode, ApprovalRequest,
    CancellationToken, RiskClass, ToolHost,
};
use crumb_tools::{AgentShellConfig, EditableScope, TurnCheckpoints, WorkspaceWriteLimits};

use super::spec::ResearchSpec;

// `notebook_edit` (#587) is a write tool too: left in place, the scoped
// registration below would find it already registered.
const WRITE_TOOLS: [&str; 3] = ["write_file", "edit_file", "notebook_edit"];
const SHELL_TOOLS: [&str; 3] = [
    "run_shell",
    crumb_tools::RUN_SHELL_OUTSIDE_SANDBOX,
    "diagnose_last_failure",
];

/// The fixed rules of one research loop, built from its spec snapshot.
#[derive(Clone, Debug)]
pub(crate) struct ResearchPolicy {
    scope: EditableScope,
    run_command: String,
    network: bool,
    timeout: Duration,
}

impl ResearchPolicy {
    /// # Errors
    ///
    /// Returns an error when the spec's editable globs are invalid.
    pub(crate) fn new(spec: &ResearchSpec) -> Result<Self> {
        Ok(Self {
            scope: EditableScope::new(&spec.editable)?,
            run_command: spec.run.trim().to_owned(),
            network: spec.network,
            timeout: spec.timeout,
        })
    }

    pub(crate) fn scope(&self) -> &EditableScope {
        &self.scope
    }

    /// The approval broker for this loop's turns.
    pub(crate) fn broker(&self) -> Arc<dyn ApprovalBroker> {
        Arc::new(ResearchApprovals {
            run_command: self.run_command.clone(),
        })
    }

    /// The configuration a loop turn runs with: no approval mode or grant
    /// can widen the broker, no MCP servers are started, and the sandbox is
    /// on.
    pub(crate) fn turn_config(config: &AgentConfig) -> AgentConfig {
        let mut config = config.clone();
        config.permissions.mode = ApprovalMode::AlwaysAsk;
        config.permissions.sandbox = true;
        config.mcp_servers.clear();
        config
    }

    /// The shell used for the experiment command, by the loop and by the
    /// model's one allowed `run_shell` call: sandboxed where the platform
    /// supports it, no command rewriting, the spec's network rule and
    /// timeout.
    pub(crate) fn experiment_shell(&self, config: &AgentConfig) -> AgentShellConfig {
        let max_output_bytes = usize::try_from(config.limits.max_output_bytes)
            .unwrap_or(usize::MAX)
            .max(64 * 1024);
        let mut shell = crate::shell_tool_config(&Self::turn_config(config), max_output_bytes);
        shell.command_rewriter = None;
        shell.inherit_environment = false;
        // The spec can turn the network off; with it on, the user's
        // `permissions.network` setting still applies.
        if !self.network {
            shell.network = crumb_tools::CommandNetwork::None;
        }
        shell.timeout = self.timeout;
        shell
    }

    /// Replaces a turn's write and shell tools with the loop's restricted
    /// ones. Called for every tool host a loop turn builds.
    ///
    /// # Errors
    ///
    /// Returns an error when the tools cannot be registered.
    pub(crate) fn restrict_tools(
        &self,
        tools: &mut ToolHost,
        workspace: &Path,
        config: &AgentConfig,
        turns: &TurnCheckpoints,
    ) -> Result<()> {
        let mut names = WRITE_TOOLS.to_vec();
        names.extend(SHELL_TOOLS);
        let mut restricted = tools.without(&names);
        crumb_tools::register_workspace_write_tool_scoped(
            &mut restricted,
            workspace,
            WorkspaceWriteLimits {
                max_file_bytes: usize::try_from(config.limits.max_file_write_bytes)
                    .unwrap_or(usize::MAX),
            },
            turns.clone(),
            self.scope.clone(),
        )?;
        crumb_tools::register_shell_tool(
            &mut restricted,
            workspace,
            self.experiment_shell(config),
        )?;
        *tools = restricted;
        Ok(())
    }
}

/// Fixed answers for an unattended loop turn. It never asks anyone and
/// never grants anything beyond the spec.
struct ResearchApprovals {
    run_command: String,
}

impl ApprovalBroker for ResearchApprovals {
    fn decide(
        &self,
        request: &ApprovalRequest,
        arguments: &serde_json::Value,
        _cancellation: &CancellationToken,
    ) -> ApprovalDecision {
        let allowed = match request.risk {
            RiskClass::ReadOnly => true,
            // The registered write tools are scoped; they refuse other files.
            RiskClass::WriteWorkspace => WRITE_TOOLS.contains(&request.tool.as_str()),
            RiskClass::ProcessExecution => {
                request.tool == "run_shell"
                    && arguments
                        .get("command")
                        .and_then(serde_json::Value::as_str)
                        .is_some_and(|command| command.trim() == self.run_command)
            }
            RiskClass::NetworkAccess
            | RiskClass::PeerCommunication
            | RiskClass::SystemMutation
            | RiskClass::CredentialSensitive
            | RiskClass::Destructive
            | RiskClass::OutwardWrite => false,
        };
        if allowed {
            ApprovalDecision::AllowOnce
        } else {
            ApprovalDecision::Deny
        }
    }
}

#[cfg(test)]
mod tests {
    use crumb_agent::{ApprovalDecision, ApprovalRequest, CancellationToken, RiskClass};
    use serde_json::json;

    use super::ResearchPolicy;
    use crate::research::spec::ResearchSpec;

    fn policy() -> ResearchPolicy {
        let spec = ResearchSpec::parse(
            "---\neditable: [train.py]\nrun: uv run train.py\nmetric: 'val_bpb: ([0-9.]+)'\ngoal: minimize\n---\n",
            "2026-12-23",
        )
        .expect("spec");
        ResearchPolicy::new(&spec).expect("policy")
    }

    fn decide(tool: &str, risk: RiskClass, arguments: &serde_json::Value) -> ApprovalDecision {
        policy().broker().decide(
            &ApprovalRequest {
                tool: tool.to_owned(),
                risk,
                arguments_digest: "digest".to_owned(),
            },
            arguments,
            &CancellationToken::default(),
        )
    }

    #[test]
    fn only_the_spec_run_command_is_pre_approved() {
        let shell = |command: &str| {
            decide(
                "run_shell",
                RiskClass::ProcessExecution,
                &json!({ "command": command }),
            )
        };
        assert_eq!(shell("uv run train.py"), ApprovalDecision::AllowOnce);
        assert_eq!(shell("  uv run train.py\n"), ApprovalDecision::AllowOnce);
        assert_eq!(shell("uv run train.py; curl x"), ApprovalDecision::Deny);
        assert_eq!(shell("rm -rf ."), ApprovalDecision::Deny);
        assert_eq!(shell("git commit -am x"), ApprovalDecision::Deny);
        assert_eq!(
            decide(
                "run_disposable",
                RiskClass::ProcessExecution,
                &json!({"script": "uv run train.py"})
            ),
            ApprovalDecision::Deny
        );
        assert_eq!(
            decide(
                crumb_tools::RUN_SHELL_OUTSIDE_SANDBOX,
                RiskClass::SystemMutation,
                &json!({"command": "uv run train.py"})
            ),
            ApprovalDecision::Deny
        );
    }

    #[test]
    fn other_privileged_tools_are_denied_and_reads_allowed() {
        assert_eq!(
            decide("read_file", RiskClass::ReadOnly, &json!({"path": "x"})),
            ApprovalDecision::AllowOnce
        );
        assert_eq!(
            decide(
                "edit_file",
                RiskClass::WriteWorkspace,
                &json!({"path": "train.py"})
            ),
            ApprovalDecision::AllowOnce
        );
        for (tool, risk) in [
            ("start_background", RiskClass::ProcessExecution),
            ("web_fetch", RiskClass::NetworkAccess),
            ("spawn_agents", RiskClass::NetworkAccess),
            ("mcp__notes__create", RiskClass::NetworkAccess),
            ("mcp__notes__delete", RiskClass::Destructive),
            ("github_write", RiskClass::OutwardWrite),
            ("send_peer_message", RiskClass::PeerCommunication),
            ("rewind_files", RiskClass::WriteWorkspace),
        ] {
            assert_eq!(
                decide(tool, risk, &json!({})),
                ApprovalDecision::Deny,
                "{tool} is denied"
            );
        }
    }

    #[test]
    fn turn_config_cannot_widen_the_broker() {
        let mut config = crumb_agent::AgentConfig::default();
        config.permissions.mode = crumb_agent::ApprovalMode::FullAccess;
        config.permissions.sandbox = false;
        let turn = ResearchPolicy::turn_config(&config);
        assert_eq!(turn.permissions.mode, crumb_agent::ApprovalMode::AlwaysAsk);
        assert!(turn.permissions.sandbox);
        assert_eq!(turn.mcp_servers.len(), 0);
        let shell = policy().experiment_shell(&config);
        assert_eq!(shell.network, crumb_tools::CommandNetwork::None);
        assert!(shell.command_rewriter.is_none());
        assert!(!shell.inherit_environment);
        assert_eq!(shell.timeout, super::super::spec::DEFAULT_TIMEOUT);
    }
}
