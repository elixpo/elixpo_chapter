//! Model, pack and effort commands typed while a terminal turn runs.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use crumb_agent::AgentConfig;
use crumb_agent::session_models::SessionModels;

use crate::agent_runtime::{AgentRuntime, AgentTurnTask};

/// The config the running work uses, and the picks still to be saved.
#[derive(Clone)]
pub(crate) struct LivePicks {
    pub config: AgentConfig,
    workspace: PathBuf,
    commands: Vec<String>,
}

impl LivePicks {
    pub fn new(workspace: &Path, config: AgentConfig) -> Self {
        Self {
            config,
            workspace: workspace.to_path_buf(),
            commands: Vec::new(),
        }
    }

    /// Applies `input` to the running turn. `None` when it is another message.
    pub fn apply(&mut self, input: &str, task: &AgentTurnTask) -> Option<Result<String>> {
        ["/model use ", "/pack use ", "/effort use "]
            .iter()
            .any(|command| input.starts_with(command))
            .then(|| {
                let mut config = self.config.clone();
                pick(&mut config, input)?;
                config.validate()?;
                crate::agent_runtime::change_live_route(&task.live_settings(), &config)?;
                crate::session_selection::show(&self.workspace, Some(&SessionModels::of(&config)));
                self.config = config;
                self.commands.push(input.to_owned());
                Ok(format!("{input} · from the next model request"))
            })
    }

    /// Saves the picks to the session once the turn hands its runtime back.
    pub fn save(&mut self, runtime: &mut AgentRuntime) -> Result<()> {
        for command in self.commands.drain(..) {
            crate::change_session_models(&self.workspace, runtime, |config| {
                pick(config, &command)
            })?;
        }
        Ok(())
    }
}

fn pick(config: &mut AgentConfig, command: &str) -> Result<()> {
    if let Some(id) = command.strip_prefix("/pack use ") {
        return crate::apply_model_pack(config, id.trim());
    }
    if let Some(selection) = command.strip_prefix("/model use ") {
        let (provider, model) = selection
            .trim()
            .split_once('/')
            .context("usage: /model use <provider>/<model>")?;
        return crate::select_text_model(config, provider, model);
    }
    let Some(value) = command.strip_prefix("/effort use ") else {
        bail!("`{command}` does not pick a model or effort");
    };
    let effort = crate::effort_wire_name(value.trim())?;
    crate::apply_reasoning_effort(config, effort.as_deref())
}
