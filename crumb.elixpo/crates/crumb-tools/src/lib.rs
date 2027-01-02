//! Native tools whose permissions remain owned by Crumb.

mod a2a;
mod background;
mod checkpoint;
mod clock;
mod code_search;
mod discord;
mod disposable;
mod documents;
mod github;
mod github_graphql;
mod github_read;
mod github_write;
mod legacy;
mod long_running;
mod network_proxy;
mod notebook;
mod observation;
mod outside;
mod rewind;
mod sandbox;
mod screenshot;
mod shell;
mod stack_detection;
mod wait;
mod web;
mod workspace;

pub use a2a::{
    LIST_PEER_AGENTS_TOOL, ListPeerAgentsTool, SEND_PEER_MESSAGE_TOOL, SHARE_PEER_FILE_TOOL,
    SendPeerMessageTool, SharePeerFileTool, register_a2a_tools, short_peer_id,
};
pub use background::{
    BackgroundJobs, BackgroundTurns, CHECK_BACKGROUND, DEFAULT_AUTO_BACKGROUND_SECONDS,
    ForegroundShell, JobRecord, JobStatus, SEND_BACKGROUND_INPUT, START_BACKGROUND,
    STOP_BACKGROUND, StoppedBy, register_background_tools,
};
pub use checkpoint::{
    CheckpointDecision, CheckpointFile, CheckpointStatus, CheckpointStore, WorkspaceCheckpoint,
};
pub use clock::register_current_time_tool;
pub use code_search::{
    CodeSearchLimits, register_code_search_tool, register_code_search_tool_with_dirs,
};
pub use discord::{
    AUDIT_FILE as DISCORD_AUDIT_FILE, Allowlist as DiscordAllowlist, DISCORD_LIST_CHANNELS,
    DISCORD_POST, DISCORD_READ_CHANNEL, DISCORD_SEARCH, DISCORD_THREAD, DiscordAllowlistSource,
    DiscordApi, DiscordChannel, DiscordGuild, DiscordMessage, MessageQuery, PostRequest,
    SearchOutcome, SearchQuery, UnconfiguredDiscord, Verdict as DiscordVerdict,
    append_audit_line as append_discord_audit_line, audit_line, discord_post_preview,
    is_snowflake as is_discord_snowflake, register_discord_tools,
};
pub use disposable::{DisposableToolConfig, register_disposable_tool};
pub use documents::{document_text, is_document};
pub use github::{GitHubIssueLimits, register_github_issue_tool};
pub use github_graphql::github_graphql;
pub use github_read::{GITHUB, register_github_read_tool};
pub use github_write::{GITHUB_WRITE, github_write_preview, register_github_write_tool};
pub use network_proxy::{
    CommandNetwork, NetworkProxy, ProxyResolver, Refusal, proxy_environment, session_proxy,
    session_refusals,
};
pub use notebook::{NotebookEdit, edit_notebook, notebook_view};
pub use observation::{ObservationSummarizer, set_observation_summarizer};
pub use outside::{OutsideAccess, ask_before_outside_access};
pub use rewind::{
    BeforeState, FileCheckpoint, FilePreview, PreviewAction, REWIND_MAX_FILE_BYTES, RestoreReport,
    RewindPreview, TurnCheckpoints, TurnManifest, checkpoint_id, detach_conversation,
    files_to_restore, first_affected_turn, list_turns, parse_checkpoint_id, preview_rewind,
    redo_rewind, restore_code, rewind_to,
};
pub use sandbox::{
    NetworkAccess, NetworkEnforcement, ReadGrants, Restriction, SANDBOX_EXEC_ARG, SEATBELT_EXEC,
    SandboxExec, credential_overlap, dependency_cache_hint, dropped_writable_paths, hidden_paths,
    landlock_abi, landlock_connect_ports, looks_blocked, network_block_support, parse_sandbox_exec,
    prepare_toolchain_caches, read_grants, read_only_paths, restrict_current_thread,
    restrict_current_thread_with, sandbox_available, sandboxed_command, sandboxed_command_with,
    seatbelt_profile, seatbelt_profile_with, writable_paths, writable_paths_with,
};
pub use screenshot::{SCREENSHOT, SCREENSHOT_DIR, ScreenshotConfig, register_screenshot_tool};
pub use shell::{
    AgentShellConfig, ExperimentRun, RUN_SHELL_OUTSIDE_SANDBOX, register_shell_tool,
    register_shell_tool_with_optimizer, remove_credential_variables, run_experiment_command,
};
pub use stack_detection::{
    DetectedStack, LanguageDetection, StackConfidence, StackDetectionLimits,
    register_stack_detection_tool,
};
pub use wait::{WaitToolLimits, register_wait_tool};
pub use web::{WebFetchLimits, register_web_fetch_tool};
pub use workspace::{
    EditableScope, WorkspaceToolLimits, WorkspaceWriteLimits, register_workspace_read_tools,
    register_workspace_read_tools_with_dirs, register_workspace_write_tool,
    register_workspace_write_tool_scoped, register_workspace_write_tool_with_dirs,
    register_workspace_write_tool_with_rewind,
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
