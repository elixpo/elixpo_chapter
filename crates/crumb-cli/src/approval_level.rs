//! The permission level an editor picks while a turn runs.
//!
//! A turn reads its level from the config when it starts. When the user
//! picks another level in the editor before the turn ends, `crumb acp` puts
//! it here, and the turn's approvals and auto mode's check read it on every
//! tool call, so the new level applies from the next action. Only the user's
//! choice in the editor sets it; no tool can reach it.

use std::sync::{Mutex, PoisonError};

use crumb_agent::ApprovalMode;

static LEVEL: Mutex<Option<ApprovalMode>> = Mutex::new(None);

/// The level picked since the running turn started, if any.
pub(crate) fn current() -> Option<ApprovalMode> {
    *LEVEL.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Sets the level for the running turn; `None` when a turn starts.
pub(crate) fn set(level: Option<ApprovalMode>) {
    *LEVEL.lock().unwrap_or_else(PoisonError::into_inner) = level;
}
