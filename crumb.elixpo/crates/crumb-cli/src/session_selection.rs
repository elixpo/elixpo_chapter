//! The active session's model combination, as the terminal shows it.
//!
//! The runtime decides what a turn uses. This copy, kept per workspace, lets
//! screens and requests made outside a turn read the same choice.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use crumb_agent::AgentConfig;
use crumb_agent::session_models::SessionModels;

static SHOWN: Mutex<BTreeMap<PathBuf, SessionModels>> = Mutex::new(BTreeMap::new());

pub(crate) fn show(workspace: &Path, models: Option<&SessionModels>) {
    let mut shown = SHOWN.lock().unwrap_or_else(PoisonError::into_inner);
    match models {
        Some(models) => shown.insert(workspace.to_path_buf(), models.clone()),
        None => shown.remove(workspace),
    };
}

/// Puts the workspace's current session selection over `config`.
///
/// A selection naming a provider that was removed is left out here; the next
/// turn reports it.
pub(crate) fn overlay(config: &mut AgentConfig, cwd: &Path) {
    let Ok(workspace) = std::fs::canonicalize(cwd) else {
        return;
    };
    let models = SHOWN
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(&workspace)
        .cloned();
    if let Some(models) = models {
        let _ = models.apply(config);
    }
}
