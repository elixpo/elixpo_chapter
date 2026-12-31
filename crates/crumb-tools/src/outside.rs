//! Asks the user before a file tool reaches outside the workspace.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use anyhow::Result;
use crumb_agent::{CancellationToken, ToolHandler, ToolHost, ToolOutput};
use serde_json::{Value, json};

const READERS: [&str; 3] = ["read_file", "list_directory", "search_code"];
const WRITERS: [&str; 3] = ["write_file", "edit_file", "notebook_edit"];

/// The user's answers, kept so each folder is asked about once.
#[derive(Clone, Default)]
pub struct OutsideAccess {
    answers: Arc<Mutex<Vec<Answer>>>,
}

struct Answer {
    folder: PathBuf,
    write: bool,
    allowed: bool,
}

impl OutsideAccess {
    fn answers(&self) -> MutexGuard<'_, Vec<Answer>> {
        self.answers.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn answer(&self, folder: &Path, write: bool) -> Option<bool> {
        self.answers()
            .iter()
            .rev()
            .find(|answer| answer.write == write && folder.starts_with(&answer.folder))
            .map(|answer| answer.allowed)
    }

    fn allowed(&self, write: bool) -> Vec<PathBuf> {
        self.answers()
            .iter()
            .filter(|answer| answer.write == write && answer.allowed)
            .map(|answer| answer.folder.clone())
            .collect()
    }
}

/// Registers the file tools again with extra folders.
type Rebuild = dyn Fn(&[PathBuf]) -> Result<ToolHost> + Send + Sync;
/// Picks the folder to ask about, or `None` to leave the call refused.
type Scope = dyn Fn(&Path) -> Option<PathBuf> + Send + Sync;

struct Shared {
    workspace: PathBuf,
    additional: Vec<PathBuf>,
    access: OutsideAccess,
    scope: Box<Scope>,
    rebuild: Box<Rebuild>,
}

struct AskingTool {
    name: String,
    write: bool,
    inner: Arc<dyn ToolHandler>,
    shared: Arc<Shared>,
}

/// Returns `host` with file tools that ask before leaving the workspace.
#[must_use]
pub fn ask_before_outside_access(
    host: &ToolHost,
    workspace: &Path,
    additional: Vec<PathBuf>,
    access: OutsideAccess,
    scope: impl Fn(&Path) -> Option<PathBuf> + Send + Sync + 'static,
    rebuild: impl Fn(&[PathBuf]) -> Result<ToolHost> + Send + Sync + 'static,
) -> ToolHost {
    let shared = Arc::new(Shared {
        workspace: workspace.to_path_buf(),
        additional,
        access,
        scope: Box::new(scope),
        rebuild: Box::new(rebuild),
    });
    host.narrowed(|descriptor, handler| {
        let name = descriptor.name.as_str();
        let write = WRITERS.contains(&name);
        if !write && !READERS.contains(&name) {
            return Some(Arc::clone(handler));
        }
        Some(Arc::new(AskingTool {
            name: name.to_owned(),
            write,
            inner: Arc::clone(handler),
            shared: Arc::clone(&shared),
        }))
    })
}

/// `path` with links resolved, also when its last parts do not exist yet.
fn resolved(path: &Path) -> Option<PathBuf> {
    let existing = path.ancestors().find(|part| part.exists())?;
    let rest = path.strip_prefix(existing).ok()?;
    if rest
        .components()
        .any(|part| part == std::path::Component::ParentDir)
    {
        return None;
    }
    Some(fs::canonicalize(existing).ok()?.join(rest))
}

impl AskingTool {
    /// The resolved target when it lies outside the workspace and added folders.
    fn outside(&self, arguments: &Value) -> Option<PathBuf> {
        let requested = arguments.get("path")?.as_str()?;
        let target = resolved(&self.shared.workspace.join(requested))?;
        let inside = std::iter::once(&self.shared.workspace)
            .chain(&self.shared.additional)
            .any(|root| target.starts_with(root));
        (!inside).then_some(target)
    }

    /// The handler to run: rebuilt with the allowed folders when outside.
    fn handler(&self, arguments: &Value) -> Result<Arc<dyn ToolHandler>> {
        let Some(target) = self.outside(arguments) else {
            return Ok(Arc::clone(&self.inner));
        };
        if self.shared.access.answer(&target, self.write) != Some(true) {
            return Ok(Arc::clone(&self.inner));
        }
        let mut folders = self.shared.additional.clone();
        folders.extend(self.shared.access.allowed(self.write));
        let mut found = None;
        let _ = (self.shared.rebuild)(&folders)?.narrowed(|descriptor, handler| {
            if descriptor.name == self.name {
                found = Some(Arc::clone(handler));
            }
            None
        });
        Ok(found.unwrap_or_else(|| Arc::clone(&self.inner)))
    }
}

impl ToolHandler for AskingTool {
    fn access_request(&self, arguments: &Value) -> Option<Value> {
        let target = self.outside(arguments)?;
        if self.shared.access.answer(&target, self.write).is_some() {
            return None;
        }
        let folder = (self.shared.scope)(&target)?;
        let verb = if self.write { "change" } else { "read" };
        Some(json!({
            "request": format!("Allow Crumb to {verb} files in {}", folder.display()),
            "folder": folder,
            "write": self.write,
        }))
    }

    fn access_decided(&self, access: &Value, allowed: bool) {
        if let Some(folder) = access.get("folder").and_then(Value::as_str) {
            self.shared.access.answers().push(Answer {
                folder: PathBuf::from(folder),
                write: self.write,
                allowed,
            });
        }
    }

    fn prepare(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<Value> {
        self.inner.prepare(arguments, cancellation)
    }

    fn call(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<ToolOutput> {
        self.handler(arguments)?.call(arguments, cancellation)
    }

    fn call_with_progress(
        &self,
        arguments: &Value,
        cancellation: &CancellationToken,
        progress: &mut dyn FnMut(&str),
    ) -> Result<ToolOutput> {
        self.handler(arguments)?
            .call_with_progress(arguments, cancellation, progress)
    }
}

#[cfg(test)]
mod tests {
    use crumb_agent::{AgentMode, ApprovalBroker, ApprovalDecision, ApprovalRequest, RiskClass};

    use super::*;
    use crate::{WorkspaceToolLimits, register_workspace_read_tools_with_dirs};

    struct Answering(ApprovalDecision);

    impl ApprovalBroker for Answering {
        fn decide(
            &self,
            request: &ApprovalRequest,
            _arguments: &Value,
            _cancellation: &CancellationToken,
        ) -> ApprovalDecision {
            if request.risk == RiskClass::ReadOnly {
                ApprovalDecision::AllowOnce
            } else {
                self.0
            }
        }
    }

    fn read_outside(decision: ApprovalDecision) -> bool {
        let workspace = tempfile::tempdir().expect("workspace");
        let other = tempfile::tempdir().expect("other");
        let file = other.path().join("note.txt");
        fs::write(&file, "hello").expect("note");
        let root = fs::canonicalize(workspace.path()).expect("root");
        let build = {
            let root = root.clone();
            move |folders: &[PathBuf]| {
                let mut host = ToolHost::default();
                register_workspace_read_tools_with_dirs(
                    &mut host,
                    &root,
                    folders,
                    WorkspaceToolLimits {
                        max_output_bytes: 4096,
                        max_directory_entries: 64,
                    },
                )?;
                Ok(host)
            }
        };
        let host = ask_before_outside_access(
            &build(&[]).expect("tools"),
            &root,
            Vec::new(),
            OutsideAccess::default(),
            |target| target.parent().map(Path::to_path_buf),
            build,
        );
        host.call(
            "read_file",
            &json!({"path": file}),
            AgentMode::Auto,
            &Answering(decision),
            &CancellationToken::default(),
        )
        .is_ok_and(|output| output.text.contains("hello"))
    }

    #[test]
    fn outside_reads_follow_the_users_answer() {
        assert!(read_outside(ApprovalDecision::AllowOnce));
        assert!(!read_outside(ApprovalDecision::Deny));
    }
}
