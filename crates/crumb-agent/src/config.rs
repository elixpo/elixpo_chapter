//! Live, user-editable agent configuration.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

use crate::{CodingBackend, ModelCapabilities};

/// Controls how much autonomy an agent receives for a turn.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentMode {
    /// Execute policy-approved steps without pausing for harmless operations.
    #[default]
    Auto,
    /// Present tool choices and negotiate actions with the user.
    Negotiate,
    /// Produce a plan without executing tools.
    Plan,
}

/// User-selected approval policy for tools that cross a trust boundary.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ApprovalMode {
    /// Ask before every network, write, process, MCP, or privileged operation.
    #[default]
    AlwaysAsk,
    /// Run ordinary operations automatically and ask before sensitive ones.
    SensitiveOnly,
    /// Run every registered tool without prompting. The model cannot select this mode.
    FullAccess,
    /// Like sensitive-only, but each call that would ask is first checked by
    /// fixed rules and a separate reviewer model. Calls they clear run; every
    /// other call still asks the user. The model cannot select this mode.
    Auto,
}

/// Controls optional AI assistance after a native command fails.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MistakePolicy {
    /// Render deterministic diagnostics and let the user request AI help.
    #[default]
    Prompt,
    /// Start cancellable AI diagnosis automatically after deterministic checks.
    Automatic,
    /// Never offer AI assistance for native command failures.
    Disabled,
}

/// Encoding used when structured context is sent to a model.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StructuredEncoding {
    Json,
    Toon,
    /// Select TOON only after a deterministic size comparison.
    #[default]
    Auto,
}

/// Replaceable agent-loop implementation.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum HarnessConfig {
    Native,
    Process {
        command: PathBuf,
        #[serde(default)]
        arguments: Vec<String>,
        #[serde(default)]
        cordis: Option<PathBuf>,
    },
    CodingCli {
        backend: CodingBackend,
        command: PathBuf,
        capabilities: Vec<ModelCapabilities>,
    },
}

/// Provider-neutral generation modality.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Modality {
    Text,
    WebSearch,
    Image,
    Video,
    Audio,
    ThreeD,
    Transcription,
    Embeddings,
}

/// Wire protocol spoken by a configurable Harness provider.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderProtocol {
    OpenAiCompletions,
    OpenAiResponses,
    AnthropicMessages,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderTransport {
    Sse,
    Websocket,
    WebsocketCached,
    Auto,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CacheRetention {
    None,
    Short,
    Long,
}

/// Non-secret reference used to resolve a provider credential at turn time.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "source", rename_all = "snake_case", deny_unknown_fields)]
pub enum CredentialReference {
    Environment {
        name: String,
    },
    Keyring {
        service: String,
        account: String,
    },
    /// A file that holds only the secret, readable by its owner alone. Tools
    /// such as `polli harness crumb on` write a scoped key there; the config
    /// stores just the path.
    File {
        path: PathBuf,
    },
}

/// Header material that is either explicitly public or resolved from an
/// environment variable. Secret header values cannot be represented directly.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "source", rename_all = "snake_case", deny_unknown_fields)]
pub enum ProviderHeader {
    Public { value: String },
    Environment { name: String },
}

/// Boolean compatibility switch understood by the provider adapter.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CompatibilityFlag {
    Store,
    DeveloperRole,
    ReasoningEffort,
    UsageInStreaming,
    StrictTools,
    Temperature,
}

/// OpenAI-compatible transport behavior advertised by a provider or model.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct ProviderCompatibility {
    pub flags: BTreeMap<CompatibilityFlag, bool>,
    pub max_tokens_field: Option<String>,
    pub thinking_format: Option<String>,
    pub cache_control_format: Option<String>,
}

/// Configurable retry policy owned by the provider adapter.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct ProviderRetryPolicy {
    pub max_retries: u32,
    pub base_delay_ms: u64,
    pub max_delay_ms: u64,
}

/// Exact model metadata used for local compatibility checks.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProviderModel {
    pub id: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub input: BTreeSet<Modality>,
    #[serde(default)]
    pub tool_calling: bool,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub max_output_tokens: Option<u64>,
    #[serde(default)]
    pub reasoning_efforts: BTreeMap<String, Option<String>>,
    #[serde(default)]
    pub compatibility: ProviderCompatibility,
}

impl ProviderModel {
    /// Creates explicit model metadata with no inferred capabilities.
    #[must_use]
    pub fn new(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            display_name: None,
            input: BTreeSet::new(),
            tool_calling: false,
            context_window: None,
            max_output_tokens: None,
            reasoning_efforts: BTreeMap::new(),
            compatibility: ProviderCompatibility::default(),
        }
    }
}

/// Provider-neutral endpoint configuration. It contains references and public
/// metadata only; credential and secret header values live outside this file.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProviderConfig {
    pub display_name: String,
    pub protocol: ProviderProtocol,
    pub base_url: String,
    #[serde(default)]
    pub credential: Option<CredentialReference>,
    #[serde(default)]
    pub headers: BTreeMap<String, ProviderHeader>,
    #[serde(default)]
    pub models: Vec<ProviderModel>,
    #[serde(default)]
    pub default_input: BTreeSet<Modality>,
    #[serde(default)]
    pub default_context_window: Option<u64>,
    #[serde(default)]
    pub default_max_output_tokens: Option<u64>,
    #[serde(default)]
    pub compatibility: ProviderCompatibility,
    #[serde(default)]
    pub reasoning: Option<String>,
    #[serde(default)]
    pub thinking_budgets: BTreeMap<String, u64>,
    #[serde(default)]
    pub cache_retention: Option<CacheRetention>,
    /// How long, in seconds, the provider keeps a prompt cache warm after a
    /// request. Crumb cannot read this from the provider, so the footer's
    /// countdown uses this when set and its own estimate otherwise; `0`
    /// hides the countdown for this provider.
    #[serde(default)]
    pub cache_ttl_seconds: Option<u64>,
    #[serde(default)]
    pub transport: Option<ProviderTransport>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub websocket_connect_timeout_ms: Option<u64>,
    #[serde(default)]
    pub stream_idle_timeout_ms: Option<u64>,
    #[serde(default)]
    pub max_request_image_bytes: Option<u64>,
    #[serde(default)]
    pub retry: ProviderRetryPolicy,
    #[serde(default)]
    pub pricing: BTreeMap<String, String>,
    #[serde(default)]
    pub optimizer: Option<String>,
}

impl ProviderConfig {
    /// Creates a provider with safe defaults and no credential material.
    #[must_use]
    pub fn new(
        display_name: impl Into<String>,
        protocol: ProviderProtocol,
        base_url: impl Into<String>,
    ) -> Self {
        Self {
            display_name: display_name.into(),
            protocol,
            base_url: base_url.into(),
            credential: None,
            headers: BTreeMap::new(),
            models: Vec::new(),
            default_input: BTreeSet::new(),
            default_context_window: None,
            default_max_output_tokens: None,
            compatibility: ProviderCompatibility::default(),
            reasoning: None,
            thinking_budgets: BTreeMap::new(),
            cache_retention: None,
            cache_ttl_seconds: None,
            transport: None,
            timeout_ms: None,
            websocket_connect_timeout_ms: None,
            stream_idle_timeout_ms: None,
            max_request_image_bytes: None,
            retry: ProviderRetryPolicy::default(),
            pricing: BTreeMap::new(),
            optimizer: None,
        }
    }
}

/// One configurable provider/model route.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ModelRoute {
    pub provider: String,
    pub model: String,
    /// Adapter-defined exact-model effort identifier, such as `high` or `max`.
    #[serde(default, rename = "effort", alias = "reasoning_effort")]
    pub reasoning_effort: Option<String>,
}

/// A named set of models selected together for the agent's distinct jobs.
///
/// Packs keep vision and generation explicit: `vision` understands image
/// inputs, while `image_generation` creates images.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ModelPack {
    pub label: String,
    pub router: ModelRoute,
    pub vision: ModelRoute,
    pub image_generation: ModelRoute,
    pub coder: ModelRoute,
    #[serde(default)]
    pub voice: Option<ModelRoute>,
    #[serde(default)]
    pub transcription: Option<ModelRoute>,
    #[serde(default)]
    pub text_to_speech: Option<ModelRoute>,
}

/// Hard runtime ceilings enforced outside model prompts.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default)]
pub struct AgentLimits {
    pub max_steps: u32,
    pub max_tool_calls: u32,
    /// Model rounds and tool calls for each subagent, never above the parent's.
    pub max_subagent_steps: u32,
    pub max_subagent_tool_calls: u32,
    pub max_wall_time_seconds: u64,
    /// Tokens one request may spend while it keeps making progress; 0 stops
    /// at the step limits instead.
    pub max_turn_tokens: u64,
    pub max_context_tokens: u64,
    pub max_output_bytes: u64,
    pub max_directory_entries: u64,
    pub max_harness_initialize_seconds: u64,
    pub max_harness_shutdown_seconds: u64,
    pub max_shell_command_seconds: u64,
    pub max_file_write_bytes: u64,
    pub max_steering_messages: u32,
    pub max_steering_bytes: u64,
    pub max_activity_events: u32,
}

impl Default for AgentLimits {
    fn default() -> Self {
        Self {
            max_steps: 60,
            max_tool_calls: 120,
            max_subagent_steps: 24,
            max_subagent_tool_calls: 48,
            max_wall_time_seconds: 900,
            max_turn_tokens: 2_000_000,
            max_context_tokens: 256_000,
            max_output_bytes: 1_048_576,
            max_directory_entries: 4_096,
            max_harness_initialize_seconds: 30,
            max_harness_shutdown_seconds: 5,
            max_shell_command_seconds: 300,
            max_file_write_bytes: 1_048_576,
            max_steering_messages: 8,
            max_steering_bytes: 32_768,
            max_activity_events: 128,
        }
    }
}

/// Configuration for a discoverable skill.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct SkillConfig {
    pub id: String,
    pub path: PathBuf,
    #[serde(default = "enabled")]
    pub enabled: bool,
}

const fn enabled() -> bool {
    true
}

/// Settings for automatic skill discovery.
///
/// When `auto_discover` is on, the native agent is shown the names and
/// descriptions of the skills it can load and gets a read-only `load_skill`
/// tool. Turning it off leaves explicit `@skill:<id>` references,
/// `crumb skill run` and the built-in keyword routing unchanged.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct SkillDiscoverySettings {
    pub auto_discover: bool,
}

impl Default for SkillDiscoverySettings {
    fn default() -> Self {
        Self {
            auto_discover: true,
        }
    }
}

/// Optional output optimizer executable.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct OptimizerConfig {
    pub id: String,
    pub command: PathBuf,
    #[serde(default)]
    pub arguments: Vec<String>,
    #[serde(default = "enabled")]
    pub enabled: bool,
}

/// User-owned grants for tools that cross a trust boundary.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct ToolPermissions {
    /// Global approval behavior selected by the user.
    #[serde(default = "default_approval_mode")]
    pub mode: ApprovalMode,
    /// Network tools allowed without an interactive approval bridge.
    pub allow_network_tools: BTreeSet<String>,
    /// Workspace-write tools explicitly enabled by the user.
    pub allow_workspace_tools: BTreeSet<String>,
    /// Process-execution tools explicitly enabled by the user.
    pub allow_execution_tools: BTreeSet<String>,
    /// Peer-communication tools explicitly enabled by the user.
    ///
    /// These grants remain required even when the global mode is full access,
    /// because communicating with another agent crosses a distinct disclosure
    /// boundary.
    pub allow_peer_tools: BTreeSet<String>,
    /// Supervised MCP tools explicitly allowed by the user.
    #[serde(alias = "allow_process_tools")]
    pub allow_mcp_tools: BTreeSet<String>,
    /// Confine agent shell commands with the operating system's sandbox
    /// (Landlock on Linux) unless the mode is full access.
    #[serde(default = "default_true")]
    pub sandbox: bool,
    /// Which hosts sandboxed agent shell commands may connect to. Only the
    /// user sets this; models cannot change it.
    #[serde(skip_serializing_if = "crate::network::NetworkPermissions::is_default")]
    pub network: crate::network::NetworkPermissions,
    /// How auto mode reviews calls. Only the user sets this.
    #[serde(skip_serializing_if = "AutoReviewConfig::is_default")]
    pub auto: AutoReviewConfig,
}

/// A fixed rule that sends a tool call to the user in auto mode, whatever
/// the reviewer model says. Rules for outward writes, leaving the sandbox,
/// privilege changes and credentials always apply and are not listed here.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum HardRule {
    /// File writes outside the workspace and the user's added folders.
    OutsideWorkspace,
    /// Changes that touch Crumb's protected settings (`.crumb/…`) or git hooks.
    ProtectedConfig,
    /// Network destinations outside `permissions.network` when it limits hosts.
    Network,
    /// `git push`, in any form.
    GitPush,
    /// Recursive or wildcard deletes and other wide destructive commands.
    MassDelete,
    /// Publishing packages, images or releases.
    Publish,
}

impl HardRule {
    pub const ALL: [Self; 6] = [
        Self::OutsideWorkspace,
        Self::ProtectedConfig,
        Self::Network,
        Self::GitPush,
        Self::MassDelete,
        Self::Publish,
    ];

    /// Stable identifier, as written in the configuration.
    #[must_use]
    pub const fn id(self) -> &'static str {
        match self {
            Self::OutsideWorkspace => "outside-workspace",
            Self::ProtectedConfig => "protected-config",
            Self::Network => "network",
            Self::GitPush => "git-push",
            Self::MassDelete => "mass-delete",
            Self::Publish => "publish",
        }
    }
}

/// `permissions.auto`: the reviewer auto mode consults and the fixed rules
/// that always ask.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct AutoReviewConfig {
    /// Model that reviews calls. Unset, the active pack's router is used,
    /// else the main text model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewer: Option<ModelRoute>,
    /// A review that takes longer asks the user instead.
    pub timeout_seconds: u64,
    /// Reviews one turn may make; later calls ask the user.
    pub max_reviews_per_turn: u32,
    /// Optional fixed rules in force. All of them by default.
    pub hard_rules: BTreeSet<HardRule>,
}

impl Default for AutoReviewConfig {
    fn default() -> Self {
        Self {
            reviewer: None,
            timeout_seconds: 15,
            max_reviews_per_turn: 40,
            hard_rules: HardRule::ALL.into_iter().collect(),
        }
    }
}

impl AutoReviewConfig {
    /// Whether this is the default, so it can be left out of saved settings.
    #[must_use]
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }

    /// Whether `rule` is in force.
    #[must_use]
    pub fn enforces(&self, rule: HardRule) -> bool {
        self.hard_rules.contains(&rule)
    }
}

const fn default_true() -> bool {
    true
}

impl Default for ToolPermissions {
    fn default() -> Self {
        Self {
            mode: default_approval_mode(),
            allow_network_tools: BTreeSet::new(),
            allow_workspace_tools: BTreeSet::new(),
            allow_execution_tools: BTreeSet::new(),
            allow_peer_tools: BTreeSet::new(),
            allow_mcp_tools: BTreeSet::new(),
            sandbox: true,
            network: crate::network::NetworkPermissions::default(),
            auto: AutoReviewConfig::default(),
        }
    }
}

const fn default_approval_mode() -> ApprovalMode {
    ApprovalMode::SensitiveOnly
}

/// Complete live configuration. Secrets are deliberately not representable.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct AgentConfig {
    pub mode: AgentMode,
    pub mistakes: MistakePolicy,
    pub routing: crate::routing::RoutePolicy,
    pub structured_encoding: StructuredEncoding,
    /// Session preference used only when the selected model advertises it.
    #[serde(rename = "effort", alias = "reasoning_effort")]
    pub reasoning_effort: Option<String>,
    pub limits: AgentLimits,
    pub harness: Option<HarnessConfig>,
    pub providers: BTreeMap<String, ProviderConfig>,
    pub models: BTreeMap<Modality, Vec<ModelRoute>>,
    /// User-selectable capability bundles. The active pack supplies the
    /// primary text and generation routes without hiding the full route list.
    pub model_packs: BTreeMap<String, ModelPack>,
    pub active_model_pack: Option<String>,
    pub skills: Vec<SkillConfig>,
    /// Automatic discovery of `SKILL.md` folders in `.crumb/skills/` and
    /// `~/.crumb/skills/`.
    pub skill_discovery: SkillDiscoverySettings,
    pub mcp_servers: Vec<crate::tools::McpServer>,
    pub optimizers: Vec<OptimizerConfig>,
    pub permissions: ToolPermissions,
    pub sessions: SessionSettings,
    pub status_line: StatusLineSettings,
    pub checks: CheckSettings,
    /// Suggestions offered after a turn, such as the likely next prompt.
    #[serde(skip_serializing_if = "SuggestionSettings::is_default")]
    pub suggestions: SuggestionSettings,
    pub hooks: HookSettings,
    /// What the `screenshot` tool may capture and which browser it uses.
    #[serde(skip_serializing_if = "ScreenshotSettings::is_default")]
    pub screenshots: ScreenshotSettings,
    /// Directories outside the workspace the agent may use like the
    /// workspace, for every session in this project (`/add-dir` adds more
    /// for one session). Relative entries are relative to the folder that
    /// holds `.crumb`. Crumb checks each entry before every turn and skips
    /// refused ones; no Crumb tool writes this list.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub additional_directories: Vec<PathBuf>,
    /// Background sub-agents the main agent hands work to.
    #[serde(skip_serializing_if = "DelegationSettings::is_default")]
    pub delegation: DelegationSettings,
    /// When foreground `run_shell` commands move to the background.
    #[serde(skip_serializing_if = "BackgroundSettings::is_default")]
    pub background: BackgroundSettings,
}

/// Commands run around agent tool calls and at the end of each turn.
///
/// Hooks receive a JSON description of the event on stdin. A `pre_tool` hook
/// that exits with status 2 blocks the call (stderr is the reason given to
/// the model); a `post_tool` hook that exits with status 2 adds its stderr
/// to the result. A `pre_compact` hook that exits with status 2 cancels a
/// manual `/compact`; automatic compaction always goes ahead. A
/// `user_prompt_submit` hook that exits with status 2 blocks the prompt.
/// `session_start`, `notification` and `sub_agent_stop` hooks only observe.
/// Hooks never approve anything.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct HookSettings {
    pub pre_tool: Vec<HookCommand>,
    pub post_tool: Vec<HookCommand>,
    pub on_stop: Vec<HookCommand>,
    /// Before `/compact` or automatic compaction.
    pub pre_compact: Vec<HookCommand>,
    /// When Crumb raises a desktop notification. Runs in the background.
    pub notification: Vec<HookCommand>,
    /// When a `spawn_agents` helper finishes.
    pub sub_agent_stop: Vec<HookCommand>,
    /// Before the first prompt of a new or resumed session.
    pub session_start: Vec<HookCommand>,
    /// Before a prompt is sent.
    pub user_prompt_submit: Vec<HookCommand>,
}

impl HookSettings {
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.pre_tool.is_empty()
            && self.post_tool.is_empty()
            && self.on_stop.is_empty()
            && self.pre_compact.is_empty()
            && self.notification.is_empty()
            && self.sub_agent_stop.is_empty()
            && self.session_start.is_empty()
            && self.user_prompt_submit.is_empty()
    }
}

/// One hook command.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct HookCommand {
    /// Shell command (`sh -c` on Unix, `cmd /C` on Windows), run in the
    /// workspace.
    pub command: String,
    /// Tool names this hook applies to; empty means every tool. Only used by
    /// `pre_tool` and `post_tool`.
    #[serde(default)]
    pub tools: Vec<String>,
    /// Seconds before the hook is stopped and treated as passing.
    #[serde(default = "default_hook_timeout")]
    pub timeout_secs: u64,
}

const fn default_hook_timeout() -> u64 {
    30
}

/// Automatic verification after the agent edits the workspace.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct CheckSettings {
    /// Run the project's fast check (for example `cargo check`) when a turn
    /// that changed the workspace is about to finish, and send failures back
    /// to the model.
    pub after_edit: bool,
    /// Shell command to run instead of the detected check.
    pub command: Option<String>,
    /// Seconds before the check is abandoned; an abandoned check never fails
    /// the turn.
    pub timeout_secs: u64,
    /// Most times the check runs in one turn. A check that still fails on
    /// the last run ends the turn with an answer that says what fails.
    pub max_rounds: u32,
}

impl Default for CheckSettings {
    fn default() -> Self {
        Self {
            after_edit: true,
            command: None,
            timeout_secs: 120,
            max_rounds: 3,
        }
    }
}

/// Suggestions Crumb offers after a turn.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct SuggestionSettings {
    /// After each agent turn, suggest the user's likely next prompt: from
    /// local rules when they fit, otherwise with one small call to the
    /// router model. `CRUMB_SUGGESTIONS=off` also turns it off.
    pub next_prompt: bool,
}

impl Default for SuggestionSettings {
    fn default() -> Self {
        Self { next_prompt: true }
    }
}

impl SuggestionSettings {
    fn is_default(&self) -> bool {
        *self == Self::default()
    }
}

/// Background sub-agents (`delegate`, `message_agent`, `stop_agent`).
///
/// Sub-agents run with the main agent's tools, permissions and sandbox,
/// never wider, and cannot delegate further. Only a person changes these
/// limits.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct DelegationSettings {
    /// Offer the delegation tools to the main agent.
    pub enabled: bool,
    /// Hand large, independent requests sent while the main agent is busy
    /// to a new sub-agent instead of queueing them.
    pub auto_assign: bool,
    /// Sub-agents working at once; the rest wait in the queue.
    pub max_running: u32,
    /// Sub-agents that may wait for a free slot.
    pub max_queued: u32,
    /// Input plus output tokens one sub-agent may spend.
    pub max_agent_tokens: u64,
    /// Input plus output tokens all sub-agents of a session may spend.
    pub max_total_tokens: u64,
}

impl Default for DelegationSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            auto_assign: true,
            max_running: 3,
            max_queued: 8,
            max_agent_tokens: 400_000,
            max_total_tokens: 2_000_000,
        }
    }
}

impl DelegationSettings {
    fn is_default(&self) -> bool {
        *self == Self::default()
    }
}

/// Long-running agent commands.
///
/// A `run_shell` command still running after `auto_after_seconds` moves to
/// the background as a job, keeping its process and output, and the agent
/// carries on. The model may ask for a shorter time, or none, for one
/// command; it cannot lengthen this or turn it on.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct BackgroundSettings {
    /// Seconds before a foreground command moves to the background; 0 keeps
    /// commands in the foreground until they end or time out.
    pub auto_after_seconds: u64,
}

impl Default for BackgroundSettings {
    fn default() -> Self {
        Self {
            auto_after_seconds: 120,
        }
    }
}

impl BackgroundSettings {
    fn is_default(&self) -> bool {
        *self == Self::default()
    }
}

/// The agent's `screenshot` tool.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct ScreenshotSettings {
    /// Let the agent capture the whole screen, not only web pages and
    /// workspace files. Off by default; models cannot turn it on.
    pub screen: bool,
    /// Browser to take page screenshots with, instead of looking for
    /// Chromium, Chrome, Edge, Brave or Firefox.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub browser: Option<PathBuf>,
}

impl ScreenshotSettings {
    /// Whether nothing is set, so it can be left out of the saved file.
    #[must_use]
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }
}

/// How sessions are kept between Crumb runs.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct SessionSettings {
    /// Save each session's conversation (secrets redacted, owner-only file)
    /// so an interrupted session resumes where it stopped.
    pub save_conversation: bool,
    /// Save each saved turn's steps (tool, detail, outcome, changed files)
    /// in the session's `steps.jsonl`, so a resumed session shows them
    /// again. Display only: never sent to the model.
    pub save_steps: bool,
    /// Keep a short, redacted preview of each step's output in the step
    /// log (the first and last lines, at most 4 KB).
    pub save_step_output: bool,
}

impl Default for SessionSettings {
    fn default() -> Self {
        Self {
            save_conversation: true,
            save_steps: true,
            save_step_output: true,
        }
    }
}

/// A user command whose output replaces the footer's context segment.
///
/// It runs in the user's own terminal context (not the agent sandbox) with a
/// JSON description of the session on stdin; the first line of stdout is
/// shown. Being user-configured, it needs no approval.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct StatusLineSettings {
    /// Shell command to run; unset keeps the default footer.
    pub command: Option<String>,
}

impl AgentConfig {
    /// Rejects incomplete routes and unsafe executable definitions.
    ///
    /// # Errors
    ///
    /// Returns an error when a configured identifier or required value is empty.
    pub fn validate(&self) -> Result<()> {
        for (id, provider) in &self.providers {
            validate_provider(id, provider)?;
        }
        for routes in self.models.values() {
            for route in routes {
                if route.provider.trim().is_empty() || route.model.trim().is_empty() {
                    bail!("model routes require non-empty provider and model identifiers");
                }
                validate_effort(route.reasoning_effort.as_deref())?;
                if let Some(provider) = self.providers.get(&route.provider) {
                    let model = provider
                        .models
                        .iter()
                        .find(|model| model.id == route.model)
                        .with_context(|| {
                            format!(
                                "selected model `{}` is not configured for provider `{}`",
                                route.model, route.provider
                            )
                        })?;
                    if let Some(effort) = self.reasoning_effort_for(route)
                        && !model.reasoning_efforts.is_empty()
                        && !model.reasoning_efforts.contains_key(effort)
                    {
                        bail!(
                            "selected provider model `{}/{}` does not support effort `{effort}`",
                            route.provider,
                            route.model
                        );
                    }
                }
            }
        }
        validate_effort(self.reasoning_effort.as_deref())?;
        self.validate_model_packs()?;
        self.validate_runtime_settings()
    }

    fn validate_runtime_settings(&self) -> Result<()> {
        if self.limits.max_output_bytes == 0
            || self.limits.max_directory_entries == 0
            || self.limits.max_wall_time_seconds == 0
            || self.limits.max_harness_initialize_seconds == 0
            || self.limits.max_harness_shutdown_seconds == 0
            || self.limits.max_steering_messages == 0
            || self.limits.max_steering_bytes == 0
            || self.limits.max_activity_events == 0
        {
            bail!("agent runtime limits must be positive");
        }
        if self.skills.iter().any(|skill| skill.id.trim().is_empty()) {
            bail!("skill identifiers cannot be empty");
        }
        match &self.harness {
            Some(HarnessConfig::Process { command, .. }) if command.as_os_str().is_empty() => {
                bail!("process harness requires a command");
            }
            Some(HarnessConfig::CodingCli {
                command,
                capabilities,
                ..
            }) => self.validate_coding_cli(command, capabilities)?,
            _ => {}
        }
        for server in &self.mcp_servers {
            validate_mcp_server(server)?;
        }
        if self.optimizers.iter().any(|optimizer| {
            optimizer.id.trim().is_empty() || optimizer.command.as_os_str().is_empty()
        }) {
            bail!("optimizers require an identifier and command");
        }
        if self
            .permissions
            .allow_network_tools
            .iter()
            .chain(&self.permissions.allow_workspace_tools)
            .chain(&self.permissions.allow_execution_tools)
            .chain(&self.permissions.allow_peer_tools)
            .any(|tool| !valid_identifier(tool))
            || self
                .permissions
                .allow_mcp_tools
                .iter()
                .any(|tool| !valid_mcp_tool_name(tool))
        {
            bail!("tool permission entries must be valid identifiers");
        }
        self.permissions
            .network
            .rules()
            .map_err(anyhow::Error::msg)?;
        Ok(())
    }

    fn validate_model_packs(&self) -> Result<()> {
        for (id, pack) in &self.model_packs {
            if !valid_identifier(id) || pack.label.trim().is_empty() {
                bail!("model packs require a valid ID and non-empty label");
            }
            self.validate_pack_route(&pack.router, &[Modality::Text], "router")?;
            self.validate_pack_route(&pack.vision, &[Modality::Text, Modality::Image], "vision")?;
            self.validate_pack_route(
                &pack.image_generation,
                &[Modality::Image],
                "image generation",
            )?;
            self.validate_pack_route(&pack.coder, &[Modality::Text], "coder")?;
            for (role, route, input) in [
                ("voice", pack.voice.as_ref(), Modality::Audio),
                (
                    "transcription",
                    pack.transcription.as_ref(),
                    Modality::Transcription,
                ),
                (
                    "text to speech",
                    pack.text_to_speech.as_ref(),
                    Modality::Audio,
                ),
            ] {
                if let Some(route) = route {
                    self.validate_pack_route(route, &[input], role)?;
                }
            }
        }
        if let Some(active) = &self.active_model_pack
            && !self.model_packs.contains_key(active)
        {
            bail!("active model pack `{active}` is not configured");
        }
        Ok(())
    }

    /// Resolves a per-model override before the session default.
    #[must_use]
    pub fn reasoning_effort_for<'a>(&'a self, route: &'a ModelRoute) -> Option<&'a str> {
        route
            .reasoning_effort
            .as_deref()
            .or(self.reasoning_effort.as_deref())
    }

    fn validate_pack_route(
        &self,
        route: &ModelRoute,
        required_input: &[Modality],
        role: &str,
    ) -> Result<()> {
        let provider = self.providers.get(&route.provider).with_context(|| {
            format!(
                "model pack {role} provider `{}` is not configured",
                route.provider
            )
        })?;
        let model = provider
            .models
            .iter()
            .find(|model| model.id == route.model)
            .with_context(|| {
                format!(
                    "model pack {role} model `{}/{}` is not configured",
                    route.provider, route.model
                )
            })?;
        if !required_input
            .iter()
            .all(|input| model.input.contains(input))
        {
            bail!(
                "model pack {role} route `{}/{}` lacks the required input capability",
                route.provider,
                route.model
            );
        }
        validate_effort(route.reasoning_effort.as_deref())
    }

    fn validate_coding_cli(
        &self,
        command: &Path,
        capabilities: &[ModelCapabilities],
    ) -> Result<()> {
        if command.as_os_str().is_empty() {
            bail!("coding CLI harness requires an explicit command");
        }
        let routes = self
            .models
            .get(&Modality::Text)
            .filter(|routes| routes.len() == 1)
            .context("coding CLI harness requires exactly one explicit text model route")?;
        let route = &routes[0];
        let mut identities = BTreeSet::new();
        for capability in capabilities {
            if capability.provider.trim().is_empty() || capability.model.trim().is_empty() {
                bail!("coding CLI capabilities require provider and model identifiers");
            }
            if !identities.insert((&capability.provider, &capability.model)) {
                bail!("coding CLI capabilities cannot contain duplicate models");
            }
            for effort in &capability.reasoning_efforts {
                validate_effort(Some(effort))?;
            }
        }
        let capability = capabilities
            .iter()
            .find(|capability| {
                capability.provider == route.provider && capability.model == route.model
            })
            .context("selected coding CLI model is not present in its capability metadata")?;
        if let Some(effort) = self.reasoning_effort_for(route)
            && !capability
                .reasoning_efforts
                .iter()
                .any(|supported| supported == effort)
        {
            bail!("selected coding CLI model does not support effort `{effort}`");
        }
        Ok(())
    }
}

fn validate_provider(id: &str, provider: &ProviderConfig) -> Result<()> {
    if !valid_identifier(id) || provider.display_name.trim().is_empty() {
        bail!("providers require a valid identifier and display name");
    }
    let endpoint = url::Url::parse(&provider.base_url)
        .with_context(|| format!("provider `{id}` has an invalid base URL"))?;
    if !matches!(endpoint.scheme(), "http" | "https")
        || endpoint.host_str().is_none()
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || endpoint.query().is_some()
        || endpoint.fragment().is_some()
    {
        bail!(
            "provider `{id}` base URL must be an HTTP origin or path without credentials, query, or fragment"
        );
    }
    if let Some(credential) = &provider.credential {
        let local = endpoint
            .host_str()
            .is_some_and(|host| matches!(host, "localhost" | "127.0.0.1" | "::1"));
        if endpoint.scheme() != "https" && !local {
            bail!("provider `{id}` credentials require HTTPS except on loopback");
        }
        validate_credential_reference(credential)?;
    }
    for (name, value) in &provider.headers {
        validate_provider_header(name, value)?;
    }
    for limit in [
        provider.default_context_window,
        provider.default_max_output_tokens,
        provider.timeout_ms,
        provider.websocket_connect_timeout_ms,
        provider.stream_idle_timeout_ms,
        provider.max_request_image_bytes,
    ] {
        if limit == Some(0) {
            bail!("provider `{id}` limits must be positive when configured");
        }
    }
    if provider.retry.max_retries > 0
        && (provider.retry.base_delay_ms == 0
            || provider.retry.max_delay_ms < provider.retry.base_delay_ms)
    {
        bail!("provider `{id}` retry delays must be positive and ordered");
    }
    validate_effort(provider.reasoning.as_deref())?;
    for (effort, budget) in &provider.thinking_budgets {
        validate_effort(Some(effort))?;
        if *budget == 0 {
            bail!("provider `{id}` thinking budgets must be positive");
        }
    }
    validate_compatibility(id, &provider.compatibility)?;
    let mut models = BTreeSet::new();
    for model in &provider.models {
        if model.id.trim().is_empty() || !models.insert(model.id.as_str()) {
            bail!("provider `{id}` models require unique non-empty identifiers");
        }
        if model.context_window == Some(0) || model.max_output_tokens == Some(0) {
            bail!("provider `{id}` model limits must be positive when configured");
        }
        for (effort, wire_value) in &model.reasoning_efforts {
            validate_effort(Some(effort))?;
            validate_effort(wire_value.as_deref())?;
            if wire_value.is_none() && effort != "off" {
                bail!("only the `off` reasoning effort may omit its wire value");
            }
        }
        validate_compatibility(id, &model.compatibility)?;
    }
    if let Some(optimizer) = &provider.optimizer
        && !valid_identifier(optimizer)
    {
        bail!("provider `{id}` optimizer must be a valid identifier");
    }
    for (metric, value) in &provider.pricing {
        let Ok(parsed) = value.parse::<f64>() else {
            bail!("provider `{id}` pricing entries require identifier keys and numeric values");
        };
        if !valid_identifier(metric) || !parsed.is_finite() || parsed < 0.0 {
            bail!("provider `{id}` pricing entries require identifier keys and numeric values");
        }
    }
    Ok(())
}

fn validate_mcp_server(server: &crate::tools::McpServer) -> Result<()> {
    use crate::tools::McpTransport;

    if !valid_identifier(&server.id) {
        bail!("MCP servers require a valid identifier");
    }
    match server.transport {
        McpTransport::Stdio => {
            if server.command.as_os_str().is_empty()
                || server.url.is_some()
                || server.credential.is_some()
                || server.oauth.is_some()
            {
                bail!("STDIO MCP servers require a command and cannot configure HTTP fields");
            }
        }
        McpTransport::StreamableHttp => {
            if !server.command.as_os_str().is_empty() || !server.arguments.is_empty() {
                bail!("Streamable HTTP MCP servers cannot configure a process command");
            }
            let endpoint = url::Url::parse(
                server
                    .url
                    .as_deref()
                    .context("Streamable HTTP MCP servers require a URL")?,
            )
            .context("Streamable HTTP MCP server URL is invalid")?;
            let loopback = endpoint
                .host_str()
                .is_some_and(|host| matches!(host, "localhost" | "127.0.0.1" | "::1"));
            if !matches!(endpoint.scheme(), "http" | "https")
                || endpoint.host_str().is_none()
                || !endpoint.username().is_empty()
                || endpoint.password().is_some()
                || endpoint.fragment().is_some()
                || (endpoint.scheme() != "https" && !loopback)
            {
                bail!(
                    "Streamable HTTP MCP URLs require HTTPS, except for credential-free loopback fixtures"
                );
            }
            if let Some(credential) = &server.credential {
                validate_credential_reference(credential)?;
                if endpoint.scheme() != "https" {
                    bail!("Streamable HTTP MCP credentials require HTTPS");
                }
            }
            if let Some(oauth) = &server.oauth {
                if server.credential.is_some() {
                    bail!("Streamable HTTP MCP servers use either OAuth or a credential, not both");
                }
                if oauth.scopes.len() > 32
                    || !oauth.scopes.iter().all(|scope| valid_oauth_scope(scope))
                {
                    bail!(
                        "MCP OAuth scopes must be 1-128 printable characters without spaces or quotes"
                    );
                }
            }
        }
    }
    Ok(())
}

fn validate_compatibility(id: &str, compatibility: &ProviderCompatibility) -> Result<()> {
    for value in [
        compatibility.max_tokens_field.as_deref(),
        compatibility.thinking_format.as_deref(),
        compatibility.cache_control_format.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if value.is_empty() || value.len() > 64 {
            bail!("provider `{id}` compatibility values must contain 1-64 bytes");
        }
    }
    Ok(())
}

fn validate_credential_reference(reference: &CredentialReference) -> Result<()> {
    match reference {
        CredentialReference::Environment { name } => validate_environment_name(name),
        CredentialReference::Keyring { service, account } => {
            if service.trim().is_empty() || account.trim().is_empty() {
                bail!("keyring credential references require service and account names");
            }
            Ok(())
        }
        CredentialReference::File { path } => {
            if !path.is_absolute() {
                bail!("file credential references require an absolute path");
            }
            Ok(())
        }
    }
}

fn validate_provider_header(name: &str, value: &ProviderHeader) -> Result<()> {
    if name.is_empty()
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte))
    {
        bail!("provider header names must be valid HTTP tokens");
    }
    match value {
        ProviderHeader::Environment { name } => validate_environment_name(name),
        ProviderHeader::Public { value } => {
            if value.is_empty() || value.len() > 4096 || value.chars().any(char::is_control) {
                bail!("public provider header values must contain 1-4096 bytes");
            }
            let sensitive = matches!(
                name.to_ascii_lowercase().as_str(),
                "authorization" | "proxy-authorization" | "x-api-key" | "api-key"
            );
            if sensitive {
                bail!("sensitive provider headers must use an environment reference");
            }
            Ok(())
        }
    }
}

fn validate_environment_name(name: &str) -> Result<()> {
    let mut bytes = name.bytes();
    let first = bytes.next();
    if !first.is_some_and(|byte| byte.is_ascii_alphabetic() || byte == b'_')
        || !bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    {
        bail!("environment references must use portable variable names");
    }
    Ok(())
}

/// RFC 6749 `scope-token`: printable ASCII except space, `"` and `\\`.
fn valid_oauth_scope(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| matches!(byte, 0x21 | 0x23..=0x5b | 0x5d..=0x7e))
}

fn valid_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-'))
}

fn valid_mcp_tool_name(value: &str) -> bool {
    value.starts_with("mcp__")
        && value.len() <= 135
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-'))
}

fn validate_effort(effort: Option<&str>) -> Result<()> {
    if let Some(effort) = effort
        && (effort.is_empty()
            || effort.len() > 32
            || !effort.chars().all(|character| {
                character.is_ascii_alphanumeric() || matches!(character, '-' | '_')
            }))
    {
        bail!("reasoning effort must be a 1-32 character adapter-defined identifier");
    }
    Ok(())
}

/// Reloads the configuration file for every new turn, making edits immediately live.
#[derive(Clone, Debug)]
pub struct LiveConfig {
    path: PathBuf,
}

impl LiveConfig {
    #[must_use]
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    #[must_use]
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Loads and validates the latest file contents.
    ///
    /// # Errors
    ///
    /// Returns an error when the file cannot be read, parsed, or validated.
    pub fn load(&self) -> Result<AgentConfig> {
        let bytes = fs::read(&self.path)
            .with_context(|| format!("failed to read agent config at {}", self.path.display()))?;
        let config: AgentConfig = serde_json::from_slice(&bytes)
            .with_context(|| format!("failed to parse agent config at {}", self.path.display()))?;
        config.validate()?;
        Ok(config)
    }

    /// Loads the file when present, otherwise returns safe defaults.
    ///
    /// # Errors
    ///
    /// Returns an error only when an existing file is invalid or unreadable.
    pub fn load_or_default(&self) -> Result<AgentConfig> {
        if self.path.exists() {
            self.load()
        } else {
            Ok(AgentConfig::default())
        }
    }

    /// Validates and atomically replaces the live configuration.
    ///
    /// The temporary file is created beside the destination so the final
    /// rename cannot cross a filesystem boundary. The original remains intact
    /// when mutation, validation, serialization, or persistence fails.
    ///
    /// # Errors
    ///
    /// Returns an error when the current configuration is invalid, the
    /// mutation fails, or the replacement cannot be persisted.
    pub fn update<F>(&self, mutate: F) -> Result<AgentConfig>
    where
        F: FnOnce(&mut AgentConfig) -> Result<()>,
    {
        let mut config = self.load_or_default()?;
        mutate(&mut config)?;
        self.replace(&config)?;
        Ok(config)
    }

    /// Validates `config` and atomically writes it as the live
    /// configuration. Returns the bytes written.
    ///
    /// # Errors
    ///
    /// Returns an error when `config` is invalid or cannot be persisted.
    pub fn replace(&self, config: &AgentConfig) -> Result<Vec<u8>> {
        config.validate()?;
        let mut encoded =
            serde_json::to_vec_pretty(config).context("failed to serialize agent configuration")?;
        encoded.push(b'\n');

        let parent = self
            .path
            .parent()
            .context("agent configuration path has no parent directory")?;
        fs::create_dir_all(parent).with_context(|| {
            format!(
                "failed to create agent config directory at {}",
                parent.display()
            )
        })?;
        let mut temporary = tempfile::NamedTempFile::new_in(parent).with_context(|| {
            format!(
                "failed to create temporary agent config beside {}",
                self.path.display()
            )
        })?;
        temporary
            .write_all(&encoded)
            .context("failed to write temporary agent configuration")?;
        temporary
            .as_file_mut()
            .sync_all()
            .context("failed to sync temporary agent configuration")?;
        temporary
            .persist(&self.path)
            .map_err(|error| error.error)
            .with_context(|| {
                format!(
                    "failed to atomically replace agent config at {}",
                    self.path.display()
                )
            })?;
        Ok(encoded)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::{
        AgentConfig, AgentMode, ApprovalMode, HarnessConfig, HookSettings, LiveConfig,
        MistakePolicy, Modality, ModelRoute,
    };
    use crate::{CodingBackend, McpTransport, ModelCapabilities};

    #[test]
    fn model_routes_are_data_driven() {
        let mut models = BTreeMap::new();
        models.insert(
            Modality::Text,
            vec![ModelRoute {
                provider: "fixture".to_owned(),
                model: "fixture-text".to_owned(),
                reasoning_effort: Some("high".to_owned()),
            }],
        );
        let config = AgentConfig {
            mode: AgentMode::Negotiate,
            mistakes: MistakePolicy::Automatic,
            models,
            ..AgentConfig::default()
        };

        assert!(config.validate().is_ok());
        assert_eq!(config.models[&Modality::Text][0].model, "fixture-text");
        assert_eq!(
            config.reasoning_effort_for(&config.models[&Modality::Text][0]),
            Some("high")
        );
    }

    #[test]
    fn background_settings_default_to_two_minutes_and_stay_out_of_saved_files() {
        let config = AgentConfig::default();
        assert_eq!(config.background.auto_after_seconds, 120);
        let saved = serde_json::to_value(&config).expect("serializes");
        assert!(saved.get("background").is_none());

        let off = serde_json::from_str::<AgentConfig>(r#"{"background":{"auto_after_seconds":0}}"#)
            .expect("parses");
        assert_eq!(off.background.auto_after_seconds, 0);
        let saved = serde_json::to_value(&off).expect("serializes");
        assert_eq!(saved["background"]["auto_after_seconds"], 0);
        assert!(
            serde_json::from_str::<AgentConfig>(r#"{"background":{"after":5}}"#).is_err(),
            "unknown keys are refused"
        );
    }

    #[test]
    fn secrets_are_not_part_of_the_config_schema() {
        let result = serde_json::from_str::<AgentConfig>(r#"{"api_key":"secret"}"#);
        assert!(result.is_err());
    }

    #[test]
    fn skill_discovery_defaults_on_and_can_be_turned_off() {
        assert!(AgentConfig::default().skill_discovery.auto_discover);
        let config =
            serde_json::from_str::<AgentConfig>(r#"{"skill_discovery":{"auto_discover":false}}"#)
                .expect("skill discovery settings parse");
        assert!(!config.skill_discovery.auto_discover);
        assert!(
            serde_json::from_str::<AgentConfig>(r#"{"skill_discovery":{"unknown":1}}"#).is_err()
        );
    }

    #[test]
    fn the_status_line_command_is_optional() {
        assert_eq!(AgentConfig::default().status_line.command, None);
        let config = serde_json::from_str::<AgentConfig>(
            r#"{"status_line":{"command":"~/.crumb/status.sh"}}"#,
        )
        .expect("status line parses");
        assert_eq!(
            config.status_line.command.as_deref(),
            Some("~/.crumb/status.sh")
        );
        assert!(serde_json::from_str::<AgentConfig>(r#"{"status_line":{"cmd":"x"}}"#).is_err());
    }

    #[test]
    fn next_prompt_suggestions_default_on_and_can_be_turned_off() {
        let default = AgentConfig::default();
        assert!(default.suggestions.next_prompt);
        let encoded = serde_json::to_value(&default).expect("config encodes");
        assert!(encoded.get("suggestions").is_none());
        let config =
            serde_json::from_str::<AgentConfig>(r#"{"suggestions":{"next_prompt":false}}"#)
                .expect("suggestions parse");
        assert!(!config.suggestions.next_prompt);
        assert!(serde_json::from_str::<AgentConfig>(r#"{"suggestions":{"next":1}}"#).is_err());
    }

    #[test]
    fn the_compaction_notification_and_helper_hooks_parse() {
        let config = serde_json::from_str::<AgentConfig>(
            r#"{"hooks":{
                "pre_compact":[{"command":"./guard-compact.sh"}],
                "notification":[{"command":"./ping.sh","timeout_secs":5}],
                "sub_agent_stop":[{"command":"./log-helper.sh"}]
            }}"#,
        )
        .expect("hooks parse");
        let hooks = &config.hooks;
        assert_eq!(hooks.pre_compact[0].command, "./guard-compact.sh");
        assert_eq!(hooks.pre_compact[0].timeout_secs, 30);
        assert_eq!(hooks.notification[0].timeout_secs, 5);
        assert_eq!(hooks.sub_agent_stop[0].command, "./log-helper.sh");
        assert!(!hooks.is_empty());
        assert!(HookSettings::default().is_empty());
        assert!(serde_json::from_str::<AgentConfig>(r#"{"hooks":{"pre_compaction":[]}}"#).is_err());
    }

    #[test]
    fn new_and_partial_configs_default_to_sensitive_only_approvals() {
        assert_eq!(
            AgentConfig::default().permissions.mode,
            ApprovalMode::SensitiveOnly
        );
        let config = serde_json::from_str::<AgentConfig>(r#"{"permissions":{}}"#)
            .expect("partial permissions parse");
        assert_eq!(config.permissions.mode, ApprovalMode::SensitiveOnly);
    }

    #[test]
    fn streamable_http_mcp_requires_https_except_for_loopback() {
        let secure = serde_json::from_str::<AgentConfig>(
            r#"{"mcp_servers":[{"id":"remote","transport":"streamable_http","url":"https://mcp.example.test/api","enabled":true}]}"#,
        )
        .expect("HTTP MCP shape parses");
        secure.validate().expect("HTTPS MCP validates");
        assert_eq!(
            secure.mcp_servers[0].transport,
            McpTransport::StreamableHttp
        );

        let loopback = serde_json::from_str::<AgentConfig>(
            r#"{"mcp_servers":[{"id":"fixture","transport":"streamable_http","url":"http://127.0.0.1:8765/mcp"}]}"#,
        )
        .expect("loopback shape parses");
        loopback.validate().expect("loopback fixture validates");

        let plaintext = serde_json::from_str::<AgentConfig>(
            r#"{"mcp_servers":[{"id":"unsafe","transport":"streamable_http","url":"http://mcp.example.test/api"}]}"#,
        )
        .expect("plaintext shape parses");
        assert!(plaintext.validate().is_err());
    }

    #[test]
    fn mcp_oauth_is_only_for_remote_servers_without_credentials() {
        let parse = |server: &str| {
            serde_json::from_str::<AgentConfig>(&format!(r#"{{"mcp_servers":[{server}]}}"#))
                .expect("MCP OAuth shape parses")
        };
        let signed_in = parse(
            r#"{"id":"linear","transport":"streamable_http","url":"https://mcp.example.test/mcp","oauth":{"scopes":["read","write:issues"]}}"#,
        );
        signed_in.validate().expect("OAuth server validates");
        assert_eq!(
            signed_in.mcp_servers[0]
                .oauth
                .as_ref()
                .map(|oauth| oauth.scopes.len()),
            Some(2)
        );
        let encoded = serde_json::to_string(&signed_in).expect("config serializes");
        assert!(encoded.contains(r#""oauth":{"scopes":["read","write:issues"]}"#));

        for invalid in [
            r#"{"id":"local","command":"server","oauth":{}}"#,
            r#"{"id":"both","transport":"streamable_http","url":"https://mcp.example.test/mcp","oauth":{},"credential":{"source":"environment","name":"TOKEN"}}"#,
            r#"{"id":"spaces","transport":"streamable_http","url":"https://mcp.example.test/mcp","oauth":{"scopes":["read write"]}}"#,
        ] {
            assert!(parse(invalid).validate().is_err(), "{invalid}");
        }
        assert!(
            serde_json::from_str::<AgentConfig>(
                r#"{"mcp_servers":[{"id":"x","transport":"streamable_http","url":"https://mcp.example.test","oauth":{"token":"secret"}}]}"#,
            )
            .is_err(),
            "tokens never belong in configuration"
        );
    }

    #[test]
    fn streamable_http_mcp_only_persists_credential_references() {
        let config = serde_json::from_str::<AgentConfig>(
            r#"{
                "mcp_servers":[{
                    "id":"remote",
                    "transport":"streamable_http",
                    "url":"https://mcp.example.test/api",
                    "credential":{"source":"environment","name":"REMOTE_MCP_TOKEN"}
                }],
                "permissions":{"allow_process_tools":["mcp__remote__query"]}
            }"#,
        )
        .expect("credential reference parses");
        config.validate().expect("credential reference validates");
        assert!(
            config
                .permissions
                .allow_mcp_tools
                .contains("mcp__remote__query")
        );
        let encoded = serde_json::to_string(&config).expect("config serializes");
        assert!(encoded.contains("allow_mcp_tools"));
        assert!(!encoded.contains("allow_process_tools"));
    }

    #[test]
    fn file_credential_references_need_an_absolute_path() {
        let config = |path: &str| {
            serde_json::from_str::<AgentConfig>(&format!(
                r#"{{"mcp_servers":[{{
                    "id":"remote",
                    "transport":"streamable_http",
                    "url":"https://mcp.example.test/api",
                    "credential":{{"source":"file","path":"{path}"}}
                }}]}}"#
            ))
            .expect("file reference parses")
        };
        // `/home/...` has no drive, so it is not absolute on Windows.
        let absolute = if cfg!(windows) {
            "C:/Users/user/.crumb/pollinations.key"
        } else {
            "/home/user/.crumb/pollinations.key"
        };
        config(absolute)
            .validate()
            .expect("absolute path validates");
        assert!(config("pollinations.key").validate().is_err());
    }

    #[test]
    fn peer_tool_permissions_are_backward_compatible_and_validated() {
        let legacy = serde_json::from_str::<AgentConfig>(
            r#"{"permissions":{"mode":"full-access","allow_network_tools":["web_fetch"]}}"#,
        )
        .expect("legacy permissions parse without a peer field");
        assert!(legacy.permissions.allow_peer_tools.is_empty());

        let configured = serde_json::from_str::<AgentConfig>(
            r#"{"permissions":{"allow_peer_tools":["send_peer_message"]}}"#,
        )
        .expect("peer permissions parse");
        configured.validate().expect("peer tool grant validates");
        let encoded = serde_json::to_string(&configured).expect("config serializes");
        assert!(encoded.contains("allow_peer_tools"));
        assert!(encoded.contains("send_peer_message"));

        let invalid = serde_json::from_str::<AgentConfig>(
            r#"{"permissions":{"allow_peer_tools":["peer/tool"]}}"#,
        )
        .expect("invalid grant has valid JSON shape");
        assert!(invalid.validate().is_err());
    }

    #[test]
    fn network_permissions_default_to_any_and_are_validated() {
        let legacy = serde_json::from_str::<AgentConfig>(r#"{"permissions":{"sandbox":true}}"#)
            .expect("permissions without a network field parse");
        assert_eq!(
            legacy.permissions.network.mode,
            crate::network::NetworkMode::Any
        );
        let encoded = serde_json::to_string(&legacy).expect("config serializes");
        assert!(!encoded.contains("\"network\""), "the default is not saved");

        let configured = serde_json::from_str::<AgentConfig>(
            r#"{"permissions":{"network":{"mode":"allowlist","allow":["crates.io","*.github.com:443"]}}}"#,
        )
        .expect("network permissions parse");
        configured.validate().expect("valid entries validate");
        assert!(
            serde_json::to_string(&configured)
                .expect("serializes")
                .contains("*.github.com:443")
        );

        for allow in [r#"["*"]"#, r#"["10.0.0.0/8"]"#, r#"["crates.io:0"]"#] {
            let invalid = serde_json::from_str::<AgentConfig>(&format!(
                r#"{{"permissions":{{"network":{{"mode":"allowlist","allow":{allow}}}}}}}"#
            ))
            .expect("invalid entries have a valid JSON shape");
            assert!(invalid.validate().is_err(), "{allow} is rejected");
        }
    }

    #[test]
    fn live_updates_are_validated_before_atomic_replacement() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let path = directory.path().join(".crumb").join("agent.json");
        let live = LiveConfig::new(&path);
        live.update(|config| {
            config.mode = AgentMode::Plan;
            Ok(())
        })
        .expect("initial update");
        let original = std::fs::read(&path).expect("persisted config");
        assert_eq!(live.load().expect("load").mode, AgentMode::Plan);

        let result = live.update(|config| {
            config.limits.max_output_bytes = 0;
            Ok(())
        });
        assert!(result.is_err());
        assert_eq!(std::fs::read(path).expect("preserved config"), original);
    }

    #[test]
    fn arbitrary_provider_configuration_is_validated_without_secrets() {
        let config = serde_json::from_str::<AgentConfig>(
            r#"{
                "providers": {
                    "custom_gateway": {
                        "display_name": "Custom Gateway",
                        "protocol": "open_ai_completions",
                        "base_url": "https://models.example.test/v1",
                        "credential": {"source": "environment", "name": "CUSTOM_API_KEY"},
                        "headers": {
                            "HTTP-Referer": {"source": "public", "value": "https://crumb.elixpo.com"},
                            "X-API-Key": {"source": "environment", "name": "CUSTOM_API_KEY"}
                        },
                        "models": [{
                            "id": "coding-model",
                            "input": ["text", "image"],
                            "tool_calling": true,
                            "context_window": 131072,
                            "max_output_tokens": 8192,
                            "reasoning_efforts": {"low": "low", "high": "high"}
                        }],
                        "pricing": {"input_tokens": "0.25", "output_tokens": "1.00"}
                    }
                },
                "models": {
                    "text": [{"provider": "custom_gateway", "model": "coding-model", "effort": "high"}]
                }
            }"#,
        )
        .expect("provider schema parses");
        config.validate().expect("provider configuration validates");
        let encoded = serde_json::to_string(&config).expect("config serializes");
        assert!(!encoded.contains("secret"));
        assert!(!encoded.contains("CUSTOM_API_KEY\":"));
    }

    #[test]
    fn sensitive_headers_cannot_store_literal_values() {
        let config = serde_json::from_str::<AgentConfig>(
            r#"{
                "providers": {
                    "fixture": {
                        "display_name": "Fixture",
                        "protocol": "open_ai_responses",
                        "base_url": "https://example.test/v1",
                        "headers": {
                            "Authorization": {"source": "public", "value": "Bearer secret"}
                        }
                    }
                }
            }"#,
        )
        .expect("shape parses");
        assert!(config.validate().is_err());
    }

    #[test]
    fn selected_custom_model_and_effort_must_exist() {
        let config = serde_json::from_str::<AgentConfig>(
            r#"{
                "providers": {
                    "fixture": {
                        "display_name": "Fixture",
                        "protocol": "anthropic_messages",
                        "base_url": "https://example.test/v1",
                        "models": [{"id": "known", "reasoning_efforts": {"high": "high"}}]
                    }
                },
                "models": {
                    "text": [{"provider": "fixture", "model": "missing", "effort": "max"}]
                }
            }"#,
        )
        .expect("shape parses");
        assert!(config.validate().is_err());
    }

    #[test]
    fn coding_cli_requires_one_explicit_supported_model_and_effort() {
        let mut models = BTreeMap::new();
        models.insert(
            Modality::Text,
            vec![ModelRoute {
                provider: "openai".to_owned(),
                model: "fixture-codex".to_owned(),
                reasoning_effort: Some("high".to_owned()),
            }],
        );
        let config = AgentConfig {
            harness: Some(HarnessConfig::CodingCli {
                backend: CodingBackend::Codex,
                command: "codex".into(),
                capabilities: vec![ModelCapabilities {
                    provider: "openai".to_owned(),
                    model: "fixture-codex".to_owned(),
                    reasoning_efforts: vec!["low".to_owned(), "high".to_owned()],
                }],
            }),
            models,
            ..AgentConfig::default()
        };
        assert!(config.validate().is_ok());

        let mut unsupported = config;
        unsupported.models.get_mut(&Modality::Text).expect("route")[0].reasoning_effort =
            Some("max".to_owned());
        assert!(unsupported.validate().is_err());
    }
}
