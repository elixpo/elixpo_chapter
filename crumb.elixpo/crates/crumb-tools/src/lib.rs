//! Native tools whose permissions remain owned by Crumb.

mod a2a;
mod background;
mod checkpoint;
mod clock;
mod code_search;
mod disposable;
mod github;
mod github_read;
mod github_write;
mod rewind;
mod sandbox;
mod shell;
mod stack_detection;
mod wait;
mod web;
mod workspace;

pub use a2a::{
    LIST_PEER_AGENTS_TOOL, ListPeerAgentsTool, SEND_PEER_MESSAGE_TOOL, SHARE_PEER_FILE_TOOL,
    SendPeerMessageTool, SharePeerFileTool, register_a2a_tools,
};
pub use background::{
    BackgroundJobs, CHECK_BACKGROUND, JobRecord, JobStatus, START_BACKGROUND, STOP_BACKGROUND,
    register_background_tools,
};
pub use checkpoint::{
    CheckpointDecision, CheckpointFile, CheckpointStatus, CheckpointStore, WorkspaceCheckpoint,
};
pub use clock::register_current_time_tool;
pub use code_search::{CodeSearchLimits, register_code_search_tool};
pub use disposable::{DisposableToolConfig, register_disposable_tool};
pub use github::{GitHubIssueLimits, register_github_issue_tool};
pub use github_read::{GITHUB, register_github_read_tool};
pub use github_write::{GITHUB_WRITE, github_write_preview, register_github_write_tool};
pub use rewind::{
    BeforeState, FileCheckpoint, REWIND_MAX_FILE_BYTES, RestoreReport, TurnCheckpoints,
    TurnManifest, detach_conversation, files_to_restore, first_affected_turn, list_turns,
    restore_code,
};
pub use sandbox::{
    ReadGrants, SANDBOX_EXEC_ARG, SEATBELT_EXEC, SandboxExec, hidden_paths, parse_sandbox_exec,
    read_grants, restrict_current_thread, sandbox_available, seatbelt_profile, writable_paths,
};
pub use shell::{
    AgentShellConfig, RUN_SHELL_OUTSIDE_SANDBOX, register_shell_tool,
    register_shell_tool_with_optimizer,
};
pub use stack_detection::{
    DetectedStack, LanguageDetection, StackConfidence, StackDetectionLimits,
    register_stack_detection_tool,
};
pub use wait::{WaitToolLimits, register_wait_tool};
pub use web::{WebFetchLimits, register_web_fetch_tool};
pub use workspace::{
    WorkspaceToolLimits, WorkspaceWriteLimits, register_workspace_read_tools,
    register_workspace_write_tool, register_workspace_write_tool_with_rewind,
};

fn bounded_text(mut text: String, limit: usize) -> String {
    if text.len() <= limit {
        return text;
    }
    let mut boundary = limit;
    while !text.is_char_boundary(boundary) {
        boundary -= 1;
    }
    text.truncate(boundary);
    text
}
