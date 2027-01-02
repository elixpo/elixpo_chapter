//! Session-scoped permission modes the user cycles from the composer.
//!
//! A permission mode is a policy layer that sits in front of the configured
//! approval broker. Only trusted UI code holds a [`PermissionModeCell`]; tools
//! and model output never see it, so a model cannot change its own mode.

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};

use crate::CancellationToken;
use crate::tools::{ApprovalBroker, ApprovalDecision, ApprovalRequest, RiskClass};

/// Network tools that only read, and so stay available while planning.
const PLAN_NETWORK_READS: [&str; 2] = ["web_fetch", "web_search"];

/// How the agent treats privileged tools for the rest of this session.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum PermissionMode {
    /// The configured approval policy decides, unchanged.
    #[default]
    Default,
    /// Workspace file edits run without asking; everything else still asks.
    AcceptEdits,
    /// Read-only research: writes and command execution are denied.
    Plan,
    /// Auto review: calls that would ask go to fixed rules and a reviewer
    /// model first; whatever they do not clear still asks the user. The
    /// mode defers here; the turn's approval policy runs the review.
    Auto,
}

impl PermissionMode {
    pub const ALL: [Self; 4] = [Self::Default, Self::AcceptEdits, Self::Plan, Self::Auto];

    /// The next mode in the Shift+Tab cycle.
    #[must_use]
    pub const fn next(self) -> Self {
        match self {
            Self::Default => Self::AcceptEdits,
            Self::AcceptEdits => Self::Plan,
            Self::Plan => Self::Auto,
            Self::Auto => Self::Default,
        }
    }

    /// Stable command-line identifier.
    #[must_use]
    pub const fn id(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::AcceptEdits => "accept-edits",
            Self::Plan => "plan",
            Self::Auto => "auto",
        }
    }

    /// Parses a command-line identifier.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|mode| mode.id() == value)
    }

    /// One-line explanation for status output.
    #[must_use]
    pub const fn description(self) -> &'static str {
        match self {
            Self::Default => "the configured permission level decides",
            Self::AcceptEdits => {
                "workspace file edits run without asking; shell, network and outside-workspace actions still ask"
            }
            Self::Plan => {
                "read-only: file writes and commands are denied; the agent researches and plans"
            }
            Self::Auto => {
                "a reviewer model and fixed safety rules check each action that would ask; cleared ones run, the rest still ask"
            }
        }
    }

    /// Trusted instruction added to each turn, if the mode needs one.
    #[must_use]
    pub const fn turn_instruction(self) -> Option<&'static str> {
        match self {
            Self::Plan => Some(
                "Permission mode: plan. You are read-only for this turn. File writes and command \
                 execution are denied by policy, so do not attempt them. Research the workspace \
                 with read-only tools, then reply with a concrete step-by-step plan. The user \
                 will leave plan mode themselves and ask you to carry it out.",
            ),
            Self::Default | Self::AcceptEdits | Self::Auto => None,
        }
    }

    const fn to_bits(self) -> u8 {
        match self {
            Self::Default => 0,
            Self::AcceptEdits => 1,
            Self::Plan => 2,
            Self::Auto => 3,
        }
    }

    const fn from_bits(bits: u8) -> Self {
        match bits {
            1 => Self::AcceptEdits,
            2 => Self::Plan,
            3 => Self::Auto,
            _ => Self::Default,
        }
    }

    /// The mode's own verdict for a request, or `None` to defer to the
    /// configured approval policy.
    #[must_use]
    pub fn decide(
        self,
        request: &ApprovalRequest,
        arguments: &serde_json::Value,
        workspace: &Path,
    ) -> Option<ApprovalDecision> {
        self.decide_in(request, arguments, workspace, &[])
    }

    /// [`Self::decide`] where `additional` are the directories the user
    /// added with `/add-dir`: in accept-edits mode an edit there is treated
    /// like a workspace edit, and nothing else changes.
    #[must_use]
    pub fn decide_in(
        self,
        request: &ApprovalRequest,
        arguments: &serde_json::Value,
        workspace: &Path,
        additional: &[PathBuf],
    ) -> Option<ApprovalDecision> {
        match self {
            Self::Default | Self::Auto => None,
            Self::AcceptEdits => workspace_edit(request, arguments, workspace, additional)
                .then_some(ApprovalDecision::AllowOnce),
            Self::Plan => match request.risk {
                RiskClass::ReadOnly => None,
                RiskClass::NetworkAccess if PLAN_NETWORK_READS.contains(&request.tool.as_str()) => {
                    None
                }
                _ => Some(ApprovalDecision::Deny),
            },
        }
    }
}

/// Whether a request is a native file edit whose target stays inside the
/// workspace. MCP tools are never treated as edits: their effects are opaque.
fn workspace_edit(
    request: &ApprovalRequest,
    arguments: &serde_json::Value,
    workspace: &Path,
    additional: &[PathBuf],
) -> bool {
    request.risk == RiskClass::WriteWorkspace
        && !request.tool.starts_with("mcp__")
        && arguments
            .get("path")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|path| {
                let path = Path::new(path);
                inside_workspace(path, workspace)
                    || (path.is_absolute()
                        && additional
                            .iter()
                            .any(|directory| inside_workspace(path, directory)))
            })
}

/// Lexical containment check. Parent components are refused outright, so a
/// path cannot climb out; the write tools still resolve symlinks themselves.
fn inside_workspace(path: &Path, workspace: &Path) -> bool {
    if path.as_os_str().is_empty()
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return false;
    }
    if path.is_absolute() {
        path.starts_with(workspace)
    } else {
        !path
            .components()
            .any(|component| matches!(component, Component::RootDir | Component::Prefix(_)))
    }
}

/// Shared, user-owned mode for one interactive session.
#[derive(Clone, Debug, Default)]
pub struct PermissionModeCell(Arc<AtomicU8>);

impl PermissionModeCell {
    #[must_use]
    pub fn get(&self) -> PermissionMode {
        PermissionMode::from_bits(self.0.load(Ordering::Relaxed))
    }

    pub fn set(&self, mode: PermissionMode) {
        self.0.store(mode.to_bits(), Ordering::Relaxed);
    }

    /// Advances to the next mode and returns it.
    #[must_use = "the new mode is usually shown to the user"]
    pub fn cycle(&self) -> PermissionMode {
        // Only the trusted UI thread writes the mode, so get-then-set is enough.
        let next = self.get().next();
        self.set(next);
        next
    }
}

/// Applies the live session mode before the configured approval policy. The
/// mode is read on every decision, so switching takes effect immediately.
pub struct ModeApprovals {
    inner: Arc<dyn ApprovalBroker>,
    mode: PermissionModeCell,
    workspace: PathBuf,
    additional: Vec<PathBuf>,
}

impl ModeApprovals {
    #[must_use]
    pub fn new(
        inner: Arc<dyn ApprovalBroker>,
        mode: PermissionModeCell,
        workspace: PathBuf,
    ) -> Self {
        Self {
            inner,
            mode,
            workspace,
            additional: Vec::new(),
        }
    }

    /// Adds the directories the user added with `/add-dir`, so accept-edits
    /// mode treats edits there like workspace edits.
    #[must_use]
    pub fn with_additional_directories(mut self, additional: Vec<PathBuf>) -> Self {
        self.additional = additional;
        self
    }
}

impl ApprovalBroker for ModeApprovals {
    fn decide(
        &self,
        request: &ApprovalRequest,
        arguments: &serde_json::Value,
        cancellation: &CancellationToken,
    ) -> ApprovalDecision {
        self.mode
            .get()
            .decide_in(request, arguments, &self.workspace, &self.additional)
            .unwrap_or_else(|| self.inner.decide(request, arguments, cancellation))
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use serde_json::json;

    use super::{ModeApprovals, PermissionMode, PermissionModeCell};
    use crate::CancellationToken;
    use crate::tools::{ApprovalBroker, ApprovalDecision, ApprovalRequest, RiskClass};

    #[cfg(not(windows))]
    const ROOT: &str = "/work/project";
    #[cfg(windows)]
    const ROOT: &str = r"C:\work\project";

    fn request(tool: &str, risk: RiskClass) -> ApprovalRequest {
        ApprovalRequest {
            tool: tool.to_owned(),
            risk,
            arguments_digest: "digest".to_owned(),
        }
    }

    fn decide(
        mode: PermissionMode,
        tool: &str,
        risk: RiskClass,
        path: &str,
    ) -> Option<ApprovalDecision> {
        mode.decide(
            &request(tool, risk),
            &json!({ "path": path }),
            Path::new(ROOT),
        )
    }

    const ALL_RISKS: [RiskClass; 8] = [
        RiskClass::ReadOnly,
        RiskClass::WriteWorkspace,
        RiskClass::ProcessExecution,
        RiskClass::NetworkAccess,
        RiskClass::PeerCommunication,
        RiskClass::SystemMutation,
        RiskClass::CredentialSensitive,
        RiskClass::Destructive,
    ];

    #[test]
    fn shift_tab_cycles_through_every_mode_and_back() {
        let cell = PermissionModeCell::default();
        assert_eq!(cell.get(), PermissionMode::Default);
        assert_eq!(cell.cycle(), PermissionMode::AcceptEdits);
        assert_eq!(cell.cycle(), PermissionMode::Plan);
        assert_eq!(cell.cycle(), PermissionMode::Auto);
        assert_eq!(cell.cycle(), PermissionMode::Default);
        for mode in PermissionMode::ALL {
            assert_eq!(PermissionMode::parse(mode.id()), Some(mode));
        }
        assert_eq!(PermissionMode::parse("full-access"), None);
    }

    #[test]
    fn default_mode_always_defers_to_configured_policy() {
        for risk in ALL_RISKS {
            assert_eq!(decide(PermissionMode::Default, "tool", risk, "a.rs"), None);
            // Auto mode's review runs in the turn's policy, never here.
            assert_eq!(decide(PermissionMode::Auto, "tool", risk, "a.rs"), None);
        }
    }

    #[test]
    fn accept_edits_allows_only_workspace_file_edits() {
        let mode = PermissionMode::AcceptEdits;
        let inside = format!("{ROOT}/src/lib.rs");
        for path in ["src/main.rs", "./notes.md", inside.as_str()] {
            assert_eq!(
                decide(mode, "edit_file", RiskClass::WriteWorkspace, path),
                Some(ApprovalDecision::AllowOnce),
                "{path}"
            );
        }
        let sibling = format!("{ROOT}-other/a");
        for path in [
            "../escape.rs",
            "/etc/passwd",
            "src/../../x",
            sibling.as_str(),
            "",
        ] {
            assert_eq!(
                decide(mode, "write_file", RiskClass::WriteWorkspace, path),
                None,
                "{path}"
            );
        }
        assert_eq!(
            mode.decide(
                &request("write_file", RiskClass::WriteWorkspace),
                &json!({}),
                Path::new(ROOT)
            ),
            None
        );
        assert_eq!(
            decide(mode, "mcp__fs__write", RiskClass::WriteWorkspace, "a.rs"),
            None
        );
        for risk in ALL_RISKS
            .into_iter()
            .filter(|risk| *risk != RiskClass::WriteWorkspace)
        {
            assert_eq!(decide(mode, "run_shell", risk, "a.rs"), None, "{risk:?}");
        }
    }

    #[test]
    fn plan_mode_denies_writes_and_execution_but_allows_reading() {
        let mode = PermissionMode::Plan;
        assert_eq!(decide(mode, "read_file", RiskClass::ReadOnly, "a.rs"), None);
        assert_eq!(
            decide(mode, "web_search", RiskClass::NetworkAccess, ""),
            None
        );
        assert_eq!(
            decide(mode, "web_fetch", RiskClass::NetworkAccess, ""),
            None
        );
        assert_eq!(
            decide(mode, "github_issue", RiskClass::NetworkAccess, ""),
            Some(ApprovalDecision::Deny)
        );
        for risk in ALL_RISKS
            .into_iter()
            .filter(|risk| !matches!(risk, RiskClass::ReadOnly | RiskClass::NetworkAccess))
        {
            assert_eq!(
                decide(mode, "write_file", risk, "src/main.rs"),
                Some(ApprovalDecision::Deny),
                "{risk:?}"
            );
        }
        assert!(mode.turn_instruction().is_some());
        assert!(PermissionMode::Default.turn_instruction().is_none());
    }

    struct Counting(AtomicUsize, ApprovalDecision);

    impl ApprovalBroker for Counting {
        fn decide(
            &self,
            _request: &ApprovalRequest,
            _arguments: &serde_json::Value,
            _cancellation: &CancellationToken,
        ) -> ApprovalDecision {
            self.0.fetch_add(1, Ordering::Relaxed);
            self.1
        }
    }

    #[test]
    fn broker_reads_the_live_mode_before_the_configured_policy() {
        let inner = Arc::new(Counting(AtomicUsize::new(0), ApprovalDecision::AllowOnce));
        let cell = PermissionModeCell::default();
        let broker = ModeApprovals::new(inner.clone(), cell.clone(), ROOT.into());
        let cancellation = CancellationToken::default();
        let shell = request("run_shell", RiskClass::ProcessExecution);
        let arguments = json!({ "command": "ls" });

        assert_eq!(
            broker.decide(&shell, &arguments, &cancellation),
            ApprovalDecision::AllowOnce
        );
        cell.set(PermissionMode::Plan);
        assert_eq!(
            broker.decide(&shell, &arguments, &cancellation),
            ApprovalDecision::Deny
        );
        assert_eq!(
            inner.0.load(Ordering::Relaxed),
            1,
            "plan never consults the inner policy"
        );

        let deny_inner = Arc::new(Counting(AtomicUsize::new(0), ApprovalDecision::Deny));
        let broker = ModeApprovals::new(deny_inner.clone(), cell.clone(), ROOT.into());
        cell.set(PermissionMode::AcceptEdits);
        let edit = request("edit_file", RiskClass::WriteWorkspace);
        assert_eq!(
            broker.decide(&edit, &json!({ "path": "src/a.rs" }), &cancellation),
            ApprovalDecision::AllowOnce
        );
        assert_eq!(
            deny_inner.0.load(Ordering::Relaxed),
            0,
            "edits skip the prompt"
        );
    }

    #[test]
    fn accept_edits_treats_added_directories_like_the_workspace_and_nothing_more() {
        #[cfg(not(windows))]
        let (library, sibling) = ("/work/library", "/work/sibling");
        #[cfg(windows)]
        let (library, sibling) = (r"C:\work\library", r"C:\work\sibling");
        let added = vec![std::path::PathBuf::from(library)];
        let decide = |tool: &str, risk: RiskClass, path: String| {
            PermissionMode::AcceptEdits.decide_in(
                &request(tool, risk),
                &json!({ "path": path }),
                Path::new(ROOT),
                &added,
            )
        };
        let inside = Path::new(library).join("src").join("lib.rs");
        let inside = inside.display().to_string();
        assert_eq!(
            decide("edit_file", RiskClass::WriteWorkspace, inside.clone()),
            Some(ApprovalDecision::AllowOnce)
        );
        let outside = Path::new(sibling).join("x.rs").display().to_string();
        assert_eq!(
            decide("edit_file", RiskClass::WriteWorkspace, outside),
            None
        );
        let climbing = Path::new(library).join("..").join("sibling").join("x.rs");
        assert_eq!(
            decide(
                "edit_file",
                RiskClass::WriteWorkspace,
                climbing.display().to_string()
            ),
            None
        );
        assert_eq!(
            decide("run_shell", RiskClass::ProcessExecution, inside),
            None,
            "only edits are affected"
        );
        assert_eq!(
            PermissionMode::AcceptEdits.decide(
                &request("edit_file", RiskClass::WriteWorkspace),
                &json!({ "path": Path::new(library).join("a.rs") }),
                Path::new(ROOT),
            ),
            None,
            "without added directories nothing changes"
        );
    }
}
