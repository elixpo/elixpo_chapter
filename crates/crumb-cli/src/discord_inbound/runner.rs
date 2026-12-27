//! Runs one inbound turn with the owner's Crumb and read-only tools.
//!
//! The real runner reuses the path `crumb exec` and scheduled jobs take:
//! an [`AgentRuntime`] running `run_local_job` with the owner's
//! configuration, on the inbound worker thread so the interactive shell
//! never waits for it. Each Discord channel gets its own runtime and session,
//! labelled `discord: #channel`, so these turns show up in `/sessions`
//! without mixing into the terminal conversation.
//!
//! The tools and approvals are those of every unattended turn:
//! [`UnattendedToolPolicy`] (clock, web reads, the Discord read tools and
//! the read-only tools of the connectors listed in `.crumb/discord.json`)
//! and [`UnattendedApprovals`], which never asks anyone. The owner's
//! personal memory, persona and skills, and the project memory, stay out
//! unless `include_personal_memory` is true.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result};
use crumb_agent::{
    AgentConfig, AgentMode, ApprovalBroker, CancellationToken, HarnessConfig, ToolHost,
    UnattendedApprovals, UnattendedToolPolicy, set_session_label, usable_connectors,
};

use crate::agent_runtime::{AgentRuntime, UnattendedTurn};

/// Channel sessions kept warm at once; the least recently created goes first.
const MAX_CHANNEL_SESSIONS: usize = 32;

/// One turn to run.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TurnRequest {
    /// Groups turns into one session: the Discord channel id, or the rule.
    pub session_key: String,
    /// Shown in `/sessions`, such as `discord: #general`.
    pub session_label: String,
    /// The fenced prompt.
    pub prompt: String,
    /// Connectors `.crumb/discord.json` allows (`connectors`); the runner
    /// keeps those that are configured, enabled and signed in.
    pub connectors: BTreeSet<String>,
    /// `include_personal_memory` from `.crumb/discord.json`.
    pub personal_context: bool,
}

/// Runs a turn and returns the model's reply text.
pub trait TurnRunner {
    /// # Errors
    ///
    /// Returns an error when the turn fails; nothing is posted then.
    fn run(&mut self, request: &TurnRequest) -> Result<String>;
}

/// The real runner: the owner's Crumb through [`AgentRuntime`].
pub struct CrumbAgentTurns {
    workspace: PathBuf,
    config: AgentConfig,
    approvals: Arc<dyn ApprovalBroker>,
    sessions: BTreeMap<String, (u64, AgentRuntime)>,
    created: u64,
}

impl CrumbAgentTurns {
    /// Loads the owner's agent configuration for `workspace`. Inbound turns
    /// always use the native harness, whose tools Crumb controls, in auto
    /// mode: the tool set is already read-only, and network reads still
    /// follow the owner's approval settings without asking anyone.
    ///
    /// # Errors
    ///
    /// Returns an error when the workspace or configuration is unusable.
    pub fn new(workspace: &Path) -> Result<Self> {
        let workspace = std::fs::canonicalize(workspace)
            .with_context(|| format!("workspace `{}` is unavailable", workspace.display()))?;
        let mut config = crate::read_agent_config(&workspace)?;
        config.harness = Some(HarnessConfig::Native);
        config.mode = AgentMode::Auto;
        let approvals: Arc<dyn ApprovalBroker> =
            Arc::new(UnattendedApprovals::new(&config.permissions));
        Ok(Self {
            workspace,
            config,
            approvals,
            sessions: BTreeMap::new(),
            created: 0,
        })
    }

    /// The tool policy for this turn: web reads, Discord reads, and the
    /// allowed connectors that are configured, enabled and signed in.
    fn policy(&self, allowed: &BTreeSet<String>) -> UnattendedToolPolicy {
        if allowed.is_empty() {
            return UnattendedToolPolicy::default();
        }
        let store = crate::mcp_command::token_store();
        UnattendedToolPolicy::new(usable_connectors(
            allowed,
            &self.config.mcp_servers,
            |server| crate::mcp_panel::signed_in(server, store.as_ref()),
        ))
    }

    fn runtime_for(&mut self, request: &TurnRequest) -> Result<&mut AgentRuntime> {
        if !self.sessions.contains_key(&request.session_key) {
            if self.sessions.len() >= MAX_CHANNEL_SESSIONS
                && let Some(oldest) = self
                    .sessions
                    .iter()
                    .min_by_key(|(_, (created, _))| *created)
                    .map(|(key, _)| key.clone())
            {
                self.sessions.remove(&oldest);
            }
            let mut runtime = AgentRuntime::new()?;
            let session = runtime.prepare_local_job(self.config.mode, &self.workspace)?;
            // A label is a convenience: a failure leaves the session unnamed.
            let _ = set_session_label(
                &crate::agent_runtime::session_root(&self.workspace),
                session.as_str(),
                &request.session_label,
            );
            self.created += 1;
            self.sessions
                .insert(request.session_key.clone(), (self.created, runtime));
        }
        let policy = self.policy(&request.connectors);
        let unattended = UnattendedTurn {
            filter: Arc::new(move |host: &ToolHost| policy.apply(host)),
            approvals: Arc::clone(&self.approvals),
            personal_context: request.personal_context,
        };
        let runtime = self
            .sessions
            .get_mut(&request.session_key)
            .map(|(_, runtime)| runtime)
            .context("inbound session is unavailable")?;
        runtime.set_unattended(unattended);
        Ok(runtime)
    }
}

impl TurnRunner for CrumbAgentTurns {
    fn run(&mut self, request: &TurnRequest) -> Result<String> {
        let config = self.config.clone();
        let workspace = self.workspace.clone();
        let runtime = self.runtime_for(request)?;
        let cancellation = CancellationToken::default();
        let result = runtime.run_local_job(&request.prompt, &config, &workspace, &cancellation)?;
        Ok(crumb_ui::visible_agent_text(&result.final_response))
    }
}

#[cfg(test)]
mod tests {
    use crumb_agent::{
        RiskClass, ToolDescriptor, ToolHandler, ToolOutput, ToolTransport, UnattendedToolPolicy,
    };
    use serde_json::{Value, json};

    use super::*;

    struct Noop;

    impl ToolHandler for Noop {
        fn call(
            &self,
            _arguments: &Value,
            _cancellation: &CancellationToken,
        ) -> Result<ToolOutput> {
            Ok(ToolOutput::text("ok"))
        }
    }

    fn register(host: &mut ToolHost, name: &str, risk: RiskClass) {
        host.register(
            ToolDescriptor {
                name: name.to_owned(),
                description: name.to_owned(),
                input_schema: json!({"type": "object"}),
                risk,
                transport: ToolTransport::Native,
            },
            Arc::new(Noop),
        )
        .expect("registers");
    }

    /// Discord turns use the one unattended policy: Discord and web reads
    /// stay, posting and everything local goes.
    #[test]
    fn discord_turns_keep_reads_and_drop_posting() {
        let mut host = ToolHost::default();
        for (name, risk) in [
            ("read_file", RiskClass::ReadOnly),
            ("write_file", RiskClass::WriteWorkspace),
            ("run_command", RiskClass::ProcessExecution),
            ("spawn_agents", RiskClass::ReadOnly),
            ("web_fetch", RiskClass::NetworkAccess),
            ("current_time", RiskClass::ReadOnly),
            ("discord_read_channel", RiskClass::NetworkAccess),
            ("discord_thread", RiskClass::NetworkAccess),
            ("discord_search", RiskClass::NetworkAccess),
            ("discord_list_channels", RiskClass::NetworkAccess),
            ("discord_post", RiskClass::OutwardWrite),
        ] {
            register(&mut host, name, risk);
        }
        let kept = UnattendedToolPolicy::default().apply(&host);
        let names: Vec<&str> = kept.tools().map(|tool| tool.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "current_time",
                "discord_list_channels",
                "discord_read_channel",
                "discord_search",
                "discord_thread",
                "web_fetch"
            ]
        );
    }
}
