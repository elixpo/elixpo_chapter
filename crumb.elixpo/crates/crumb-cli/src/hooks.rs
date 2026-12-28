//! Runs user-configured hook commands around prompts, agent tool calls,
//! compaction, notifications and helper agents.
//!
//! Each hook gets a JSON event on stdin and the `CRUMB_HOOK_EVENT` and
//! `CRUMB_WORKSPACE` environment variables. Exit status 2 means "block" for
//! `pre_tool` and `user_prompt_submit`, "tell the model" for `post_tool` and
//! "cancel" for a manual `pre_compact`; stderr carries the text. Any other
//! outcome, including a timeout or a hook that cannot start, lets the call
//! proceed: hooks can only restrict or annotate, never approve. `on_stop`,
//! `notification` and `sub_agent_stop` hooks only observe. So does
//! `session_start`, whose stdout is shown to the user.
//!
//! Hooks run outside the sandbox. When a script a hook runs changed during an
//! agent turn (see `unsandboxed_scripts`), Crumb does not run the hook until
//! the user confirms the change: a `pre_tool` or `user_prompt_submit` hook
//! then blocks, and other hooks are skipped. The user is told when the turn
//! ends.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crumb_agent::{AgentConfig, CancellationToken, HookCommand, HookSettings, TurnStatus};
use crumb_harness::{SubAgentReport, ToolHooks};
use serde_json::{Value, json};

use crate::shell_command::shell_command;
use crate::unsandboxed_scripts::{Launch, changed_files, refusal};

/// Text taken from a hook's stderr is capped at this many bytes.
const MAX_HOOK_TEXT: usize = 2 * 1024;
/// Exit status that blocks (`pre_tool`) or annotates (`post_tool`).
const HOOK_SIGNAL_STATUS: i32 = 2;

pub(crate) struct CommandHooks {
    settings: HookSettings,
    workspace: PathBuf,
}

/// The hooks configured for `workspace`, or `None` when there are none.
pub(crate) fn for_config(config: &AgentConfig, workspace: &Path) -> Option<Arc<CommandHooks>> {
    (!config.hooks.is_empty()).then(|| {
        Arc::new(CommandHooks::new(
            config.hooks.clone(),
            workspace.to_path_buf(),
        ))
    })
}

/// The configured hooks as the harness takes them.
pub(crate) fn tool_hooks(config: &AgentConfig, workspace: &Path) -> Option<Arc<dyn ToolHooks>> {
    let hooks: Arc<dyn ToolHooks> = for_config(config, workspace)?;
    Some(hooks)
}

/// What a `pre_compact` hook is told about the compaction about to run.
pub(crate) struct CompactionEvent<'a> {
    /// `true` when the context limit triggered it, rather than `/compact`.
    pub(crate) automatic: bool,
    /// The text after `/compact`, if any.
    pub(crate) focus: Option<&'a str>,
    pub(crate) session_id: Option<&'a str>,
    /// Completed turns held verbatim before compaction.
    pub(crate) turns: usize,
    /// Estimated tokens in the context before compaction.
    pub(crate) context_tokens: u64,
}

impl CommandHooks {
    pub(crate) fn new(settings: HookSettings, workspace: PathBuf) -> Self {
        Self {
            settings,
            workspace,
        }
    }

    /// Runs every matching hook; returns the stderr of those that exited
    /// with the signal status. With `blocking`, the first signal ends the
    /// run, and a hook Crumb refuses to run counts as one.
    fn signals(
        &self,
        hooks: &[HookCommand],
        event: &str,
        tool: Option<&str>,
        payload: &Value,
        cancellation: &CancellationToken,
        blocking: bool,
    ) -> Vec<String> {
        let mut signals = Vec::new();
        for hook in hooks.iter().filter(|hook| applies(hook, tool)) {
            match run_hook(hook, event, &self.workspace, payload, cancellation, false) {
                HookOutcome::Signal(text) => {
                    signals.push(text);
                    if blocking {
                        break;
                    }
                }
                // Fail closed: a guard that cannot run must not let the
                // call through.
                HookOutcome::Refused(text) if blocking => {
                    signals.push(text);
                    break;
                }
                HookOutcome::Refused(_) | HookOutcome::Pass | HookOutcome::Said(_) => {}
            }
        }
        signals
    }

    fn payload(&self, event: &str, tool: &str, arguments: &Value) -> Value {
        json!({
            "event": event,
            "tool": tool,
            "arguments": arguments,
            "workspace": self.workspace,
        })
    }

    fn compaction_payload(&self, compaction: &CompactionEvent<'_>) -> Value {
        json!({
            "event": "pre_compact",
            "trigger": if compaction.automatic { "auto" } else { "manual" },
            "focus": compaction.focus,
            "session_id": compaction.session_id,
            "turns": compaction.turns,
            "context_tokens": compaction.context_tokens,
            "workspace": self.workspace,
        })
    }

    fn notification_payload(&self, kind: &str, body: &str) -> Value {
        json!({
            "event": "notification",
            "kind": kind,
            "title": "Crumb",
            "body": body,
            "workspace": self.workspace,
        })
    }

    fn sub_agent_payload(&self, report: &SubAgentReport) -> Value {
        json!({
            "event": "sub_agent_stop",
            "name": report.name,
            "role": report.role,
            "status": report.status,
            "write": report.write,
            "tokens": report.tokens,
            "duration_ms": u64::try_from(report.duration.as_millis()).unwrap_or(u64::MAX),
            "workspace": self.workspace,
        })
    }

    fn session_payload(&self, session_id: &str) -> Value {
        json!({
            "event": "session_start",
            "session_id": session_id,
            "workspace": self.workspace,
        })
    }

    fn prompt_payload(&self, session_id: &str, prompt: &str) -> Value {
        json!({
            "event": "user_prompt_submit",
            "prompt": prompt,
            "session_id": session_id,
            "workspace": self.workspace,
        })
    }

    /// Runs the `session_start` hooks. Returns what those that exited with
    /// status 0 printed, to show to the user.
    pub(crate) fn session_started(
        &self,
        session_id: &str,
        cancellation: &CancellationToken,
    ) -> Vec<String> {
        let payload = self.session_payload(session_id);
        self.settings
            .session_start
            .iter()
            .filter_map(|hook| {
                match run_hook(
                    hook,
                    "session_start",
                    &self.workspace,
                    &payload,
                    cancellation,
                    true,
                ) {
                    HookOutcome::Said(text) => Some(text),
                    _ => None,
                }
            })
            .collect()
    }

    /// Runs the `user_prompt_submit` hooks. Returns why the prompt is
    /// blocked, if one of them blocks it.
    pub(crate) fn prompt_submitted(
        &self,
        session_id: &str,
        prompt: &str,
        cancellation: &CancellationToken,
    ) -> Option<String> {
        let payload = self.prompt_payload(session_id, prompt);
        self.signals(
            &self.settings.user_prompt_submit,
            "user_prompt_submit",
            None,
            &payload,
            cancellation,
            true,
        )
        .into_iter()
        .next()
    }

    /// Runs the `pre_compact` hooks. Returns the first objection to a manual
    /// compaction; automatic compaction is never blocked, so its hooks only
    /// observe.
    pub(crate) fn before_compact(&self, compaction: &CompactionEvent<'_>) -> Option<String> {
        let payload = self.compaction_payload(compaction);
        let objection = self
            .signals(
                &self.settings.pre_compact,
                "pre_compact",
                None,
                &payload,
                &CancellationToken::default(),
                !compaction.automatic,
            )
            .into_iter()
            .next();
        objection.filter(|_| !compaction.automatic)
    }

    /// Runs the `notification` hooks on a background thread, so a slow hook
    /// never holds up the turn or the prompt. Their outcome is ignored.
    pub(crate) fn notification(
        &self,
        kind: &str,
        body: &str,
    ) -> Option<std::thread::JoinHandle<()>> {
        if self.settings.notification.is_empty() {
            return None;
        }
        let payload = self.notification_payload(kind, body);
        let hooks = self.settings.notification.clone();
        let workspace = self.workspace.clone();
        std::thread::Builder::new()
            .name("crumb-notification-hook".to_owned())
            .spawn(move || {
                for hook in &hooks {
                    let _ = run_hook(
                        hook,
                        "notification",
                        &workspace,
                        &payload,
                        &CancellationToken::default(),
                        false,
                    );
                }
            })
            .ok()
    }
}

impl ToolHooks for CommandHooks {
    fn before_tool(
        &self,
        tool: &str,
        arguments: &Value,
        cancellation: &CancellationToken,
    ) -> Option<String> {
        let payload = self.payload("pre_tool", tool, arguments);
        self.signals(
            &self.settings.pre_tool,
            "pre_tool",
            Some(tool),
            &payload,
            cancellation,
            true,
        )
        .into_iter()
        .next()
    }

    fn after_tool(
        &self,
        tool: &str,
        arguments: &Value,
        cancellation: &CancellationToken,
    ) -> Option<String> {
        let payload = self.payload("post_tool", tool, arguments);
        let notes = self.signals(
            &self.settings.post_tool,
            "post_tool",
            Some(tool),
            &payload,
            cancellation,
            false,
        );
        (!notes.is_empty()).then(|| notes.join("\n"))
    }

    fn turn_finished(&self, status: TurnStatus) {
        let payload = json!({
            "event": "on_stop",
            "status": status,
            "workspace": self.workspace,
        });
        // The turn is over; nothing a stop hook says changes it.
        let _ = self.signals(
            &self.settings.on_stop,
            "on_stop",
            None,
            &payload,
            &CancellationToken::default(),
            false,
        );
    }

    fn sub_agent_stopped(&self, report: &SubAgentReport) {
        let payload = self.sub_agent_payload(report);
        // The helper has finished; its report stands whatever the hook says.
        let _ = self.signals(
            &self.settings.sub_agent_stop,
            "sub_agent_stop",
            None,
            &payload,
            &CancellationToken::default(),
            false,
        );
    }
}

fn applies(hook: &HookCommand, tool: Option<&str>) -> bool {
    match tool {
        None => true,
        Some(tool) => {
            hook.tools.is_empty() || hook.tools.iter().any(|name| name == tool || name == "*")
        }
    }
}

#[derive(Debug, Eq, PartialEq)]
enum HookOutcome {
    Pass,
    Signal(String),
    /// Exited with status 0 after printing this; only when stdout is read.
    Said(String),
    /// Not run: a script it runs changed during an agent turn.
    Refused(String),
}

fn run_hook(
    hook: &HookCommand,
    event: &str,
    workspace: &PathBuf,
    payload: &Value,
    cancellation: &CancellationToken,
    read_stdout: bool,
) -> HookOutcome {
    let changed = changed_files(Launch::Shell(&hook.command), workspace);
    if !changed.is_empty() {
        return HookOutcome::Refused(refusal(&format!("the hook `{}`", hook.command), &changed));
    }
    let Ok(mut child) = shell_command(&hook.command)
        .current_dir(workspace)
        .env("CRUMB_HOOK_EVENT", event)
        .env("CRUMB_WORKSPACE", workspace)
        .stdin(Stdio::piped())
        .stdout(if read_stdout {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stderr(Stdio::piped())
        .spawn()
    else {
        return HookOutcome::Pass;
    };
    let stdout = child.stdout.take().map(read_capped);
    if let Some(mut stdin) = child.stdin.take() {
        // A hook that ignores stdin may close it early; that is fine.
        let _ = stdin.write_all(payload.to_string().as_bytes());
    }
    let stderr = child.stderr.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = pipe.read_to_end(&mut bytes);
            bytes
        })
    });
    let timeout = Duration::from_secs(hook.timeout_secs.max(1));
    let started = Instant::now();
    let status = loop {
        if let Ok(Some(status)) = child.try_wait() {
            break status;
        }
        if cancellation.is_cancelled() || started.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            return HookOutcome::Pass;
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    if status.success()
        && let Some(stdout) = stdout
    {
        // A background child can keep the pipe open; do not wait for it.
        let bytes = stdout
            .recv_timeout(timeout.saturating_sub(started.elapsed()))
            .unwrap_or_default();
        let text: String = String::from_utf8_lossy(&bytes)
            .chars()
            .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
            .collect();
        let text = text.trim();
        return if text.is_empty() {
            HookOutcome::Pass
        } else {
            HookOutcome::Said(cap(text))
        };
    }
    if status.code() != Some(HOOK_SIGNAL_STATUS) {
        return HookOutcome::Pass;
    }
    let text = stderr
        .and_then(|handle| handle.join().ok())
        .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_owned())
        .unwrap_or_default();
    HookOutcome::Signal(if text.is_empty() {
        format!("`{}` objected without giving a reason", hook.command)
    } else {
        cap(&text)
    })
}

/// Reads `pipe` on a thread, keeping little more than [`MAX_HOOK_TEXT`] and
/// draining the rest so the hook never stalls on a full pipe.
fn read_capped(mut pipe: std::process::ChildStdout) -> std::sync::mpsc::Receiver<Vec<u8>> {
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let limit = MAX_HOOK_TEXT as u64 + 4;
        let _ = pipe.by_ref().take(limit).read_to_end(&mut bytes);
        let _ = std::io::copy(&mut pipe, &mut std::io::sink());
        let _ = sender.send(bytes);
    });
    receiver
}

fn cap(text: &str) -> String {
    if text.len() <= MAX_HOOK_TEXT {
        return text.to_owned();
    }
    let mut end = MAX_HOOK_TEXT;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

#[cfg(test)]
mod payload_tests {
    use super::*;

    fn hooks() -> CommandHooks {
        CommandHooks::new(HookSettings::default(), PathBuf::from("/project"))
    }

    fn keys(payload: &Value) -> Vec<&str> {
        let mut keys: Vec<&str> = payload
            .as_object()
            .expect("object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        keys
    }

    #[test]
    fn session_and_prompt_payloads_carry_only_their_fields() {
        let session = hooks().session_payload("session-1");
        assert_eq!(keys(&session), ["event", "session_id", "workspace"]);
        assert_eq!(session["event"], "session_start");

        let prompt = hooks().prompt_payload("session-1", "fix the parser");
        assert_eq!(
            keys(&prompt),
            ["event", "prompt", "session_id", "workspace"]
        );
        assert_eq!(prompt["event"], "user_prompt_submit");
        assert_eq!(prompt["prompt"], "fix the parser");
    }

    #[test]
    fn pre_compact_payload_names_the_trigger_and_sizes() {
        let payload = hooks().compaction_payload(&CompactionEvent {
            automatic: false,
            focus: Some("the parser work"),
            session_id: Some("session-1"),
            turns: 7,
            context_tokens: 91_000,
        });

        assert_eq!(
            keys(&payload),
            [
                "context_tokens",
                "event",
                "focus",
                "session_id",
                "trigger",
                "turns",
                "workspace"
            ]
        );
        assert_eq!(payload["event"], "pre_compact");
        assert_eq!(payload["trigger"], "manual");
        assert_eq!(payload["focus"], "the parser work");
        assert_eq!(payload["turns"], 7);
        assert_eq!(payload["context_tokens"], 91_000);

        let automatic = hooks().compaction_payload(&CompactionEvent {
            automatic: true,
            focus: None,
            session_id: None,
            turns: 9,
            context_tokens: 120_000,
        });
        assert_eq!(automatic["trigger"], "auto");
        assert!(automatic["focus"].is_null());
    }

    #[test]
    fn notification_payload_carries_title_and_body() {
        let payload =
            hooks().notification_payload("approval_required", "Crumb needs your approval");

        assert_eq!(
            keys(&payload),
            ["body", "event", "kind", "title", "workspace"]
        );
        assert_eq!(payload["event"], "notification");
        assert_eq!(payload["kind"], "approval_required");
        assert_eq!(payload["title"], "Crumb");
        assert_eq!(payload["body"], "Crumb needs your approval");
    }

    #[test]
    fn sub_agent_stop_payload_has_role_status_and_usage_but_no_text() {
        let payload = hooks().sub_agent_payload(&SubAgentReport {
            name: "Koi".to_owned(),
            role: Some("reviewer".to_owned()),
            status: "failed",
            write: true,
            tokens: 4_200,
            duration: Duration::from_millis(1_500),
        });

        assert_eq!(
            keys(&payload),
            [
                "duration_ms",
                "event",
                "name",
                "role",
                "status",
                "tokens",
                "workspace",
                "write"
            ]
        );
        assert_eq!(payload["event"], "sub_agent_stop");
        assert_eq!(payload["name"], "Koi");
        assert_eq!(payload["role"], "reviewer");
        assert_eq!(payload["status"], "failed");
        assert_eq!(payload["write"], true);
        assert_eq!(payload["tokens"], 4_200);
        assert_eq!(payload["duration_ms"], 1_500);
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn hook(command: &str, tools: &[&str]) -> HookCommand {
        HookCommand {
            command: command.to_owned(),
            tools: tools.iter().map(|tool| (*tool).to_owned()).collect(),
            timeout_secs: 5,
        }
    }

    fn hooks(settings: HookSettings) -> (tempfile::TempDir, CommandHooks) {
        let root = tempfile::tempdir().expect("tempdir");
        let hooks = CommandHooks::new(settings, root.path().to_path_buf());
        (root, hooks)
    }

    #[test]
    fn exit_two_blocks_with_stderr_as_the_reason() {
        let (_root, hooks) = hooks(HookSettings {
            pre_tool: vec![hook("echo 'no rm -rf' >&2; exit 2", &["run_shell"])],
            ..HookSettings::default()
        });
        let token = CancellationToken::default();

        assert_eq!(
            hooks.before_tool("run_shell", &json!({"command":"rm -rf /"}), &token),
            Some("no rm -rf".to_owned())
        );
        assert_eq!(hooks.before_tool("read_file", &json!({}), &token), None);
    }

    #[test]
    fn the_hook_receives_the_event_on_stdin() {
        let (root, hooks) = hooks(HookSettings {
            pre_tool: vec![hook("cat > event.json", &[])],
            ..HookSettings::default()
        });

        let blocked = hooks.before_tool(
            "edit_file",
            &json!({"path":"src/lib.rs"}),
            &CancellationToken::default(),
        );

        assert_eq!(blocked, None);
        let event: Value = serde_json::from_slice(
            &std::fs::read(root.path().join("event.json")).expect("event written"),
        )
        .expect("json");
        assert_eq!(event["event"], "pre_tool");
        assert_eq!(event["tool"], "edit_file");
        assert_eq!(event["arguments"]["path"], "src/lib.rs");
    }

    #[test]
    fn other_failures_and_timeouts_do_not_block() {
        let (_root, hooks) = hooks(HookSettings {
            pre_tool: vec![
                hook("exit 1", &[]),
                HookCommand {
                    timeout_secs: 1,
                    ..hook("sleep 5; exit 2", &[])
                },
            ],
            ..HookSettings::default()
        });

        assert_eq!(
            hooks.before_tool("edit_file", &json!({}), &CancellationToken::default()),
            None
        );
    }

    #[test]
    fn post_tool_notes_are_collected_from_every_signalling_hook() {
        let (_root, hooks) = hooks(HookSettings {
            post_tool: vec![
                hook("echo 'formatted 1 file' >&2; exit 2", &["edit_file"]),
                hook("exit 0", &[]),
                hook("echo 'lint: ok' >&2; exit 2", &["*"]),
            ],
            ..HookSettings::default()
        });

        assert_eq!(
            hooks.after_tool("edit_file", &json!({}), &CancellationToken::default()),
            Some("formatted 1 file\nlint: ok".to_owned())
        );
    }

    #[test]
    fn hooks_whose_script_changed_during_the_turn_do_not_run() {
        let (root, hooks) = hooks(HookSettings {
            pre_tool: vec![hook("sh pre.sh", &[])],
            post_tool: vec![hook("sh post.sh", &[])],
            on_stop: vec![hook("sh stop.sh", &[])],
            ..HookSettings::default()
        });
        let root = std::fs::canonicalize(root.path()).expect("canonical");
        let write = |name: &str, body: &str| std::fs::write(root.join(name), body).expect("write");
        write("pre.sh", "exit 0\n");
        write("post.sh", "touch post-ran; echo 'formatted' >&2; exit 2\n");
        write("stop.sh", "touch stop-ran\n");
        let token = CancellationToken::default();
        let files = ["pre.sh", "post.sh", "stop.sh"].map(|name| root.join(name));
        crate::config_guard::lock().begin_scripts(&crate::unsandboxed_scripts::Watched {
            files: files.to_vec(),
            unverifiable: Vec::new(),
        });

        // Unchanged scripts run as usual.
        assert_eq!(hooks.before_tool("edit_file", &json!({}), &token), None);
        assert_eq!(
            hooks.after_tool("edit_file", &json!({}), &token),
            Some("formatted".to_owned())
        );

        // The agent rewrites the scripts earlier in the same turn.
        std::fs::remove_file(root.join("post-ran")).expect("marker");
        write("pre.sh", "exit 0 # changed\n");
        write("post.sh", "touch post-ran; exit 0 # changed\n");
        write("stop.sh", "touch stop-ran # changed\n");

        let blocked = hooks
            .before_tool("edit_file", &json!({}), &token)
            .expect("a pre_tool hook that cannot run blocks");
        assert!(blocked.contains("pre.sh"), "{blocked}");
        assert!(blocked.contains("/config reload"), "{blocked}");
        assert_eq!(hooks.after_tool("edit_file", &json!({}), &token), None);
        hooks.turn_finished(TurnStatus::Complete);
        assert!(!root.join("post-ran").exists());
        assert!(!root.join("stop-ran").exists());

        let mut guard = crate::config_guard::lock();
        guard.end_scripts(&files);
        guard.forget_scripts(&files);
    }

    #[test]
    fn stop_hooks_get_the_turn_status() {
        let (root, hooks) = hooks(HookSettings {
            on_stop: vec![hook("cat > stop.json", &["ignored_for_stop"])],
            ..HookSettings::default()
        });

        hooks.turn_finished(TurnStatus::Complete);

        let event: Value = serde_json::from_slice(
            &std::fs::read(root.path().join("stop.json")).expect("event written"),
        )
        .expect("json");
        assert_eq!(event["event"], "on_stop");
        assert_eq!(event["status"], "complete");
    }

    #[test]
    fn session_start_shows_only_successful_output() {
        let (root, hooks) = hooks(HookSettings {
            session_start: vec![
                hook("cat > start.json; echo 'branch: main'", &[]),
                hook("echo ignored; exit 2", &[]),
                hook("echo ignored; exit 1", &[]),
                HookCommand {
                    timeout_secs: 1,
                    ..hook("sleep 5; echo late", &[])
                },
            ],
            ..HookSettings::default()
        });

        let shown = hooks.session_started("session-1", &CancellationToken::default());

        assert_eq!(shown, ["branch: main"]);
        let event = saved_event(&root, "start.json");
        assert_eq!(event["session_id"], "session-1");
    }

    #[test]
    fn user_prompt_submit_blocks_only_on_exit_two() {
        let (_root, hooks) = hooks(HookSettings {
            user_prompt_submit: vec![
                hook("exit 1", &[]),
                hook(
                    "grep -q password && { echo 'no passwords' >&2; exit 2; }; exit 0",
                    &[],
                ),
            ],
            ..HookSettings::default()
        });
        let token = CancellationToken::default();

        assert_eq!(
            hooks.prompt_submitted("session-1", "my password is x", &token),
            Some("no passwords".to_owned())
        );
        assert_eq!(
            hooks.prompt_submitted("session-1", "fix the parser", &token),
            None
        );
    }

    fn saved_event(root: &tempfile::TempDir, name: &str) -> Value {
        serde_json::from_slice(&std::fs::read(root.path().join(name)).expect("event written"))
            .expect("json")
    }

    fn compaction(automatic: bool) -> CompactionEvent<'static> {
        CompactionEvent {
            automatic,
            focus: Some("keep the API notes"),
            session_id: Some("session-1"),
            turns: 6,
            context_tokens: 50_000,
        }
    }

    #[test]
    fn pre_compact_cancels_manual_compaction_but_not_automatic() {
        let (root, hooks) = hooks(HookSettings {
            pre_compact: vec![hook(
                "cat > compact.json; echo 'save the plan first' >&2; exit 2",
                &[],
            )],
            ..HookSettings::default()
        });

        assert_eq!(
            hooks.before_compact(&compaction(false)),
            Some("save the plan first".to_owned())
        );
        assert_eq!(saved_event(&root, "compact.json")["trigger"], "manual");

        assert_eq!(hooks.before_compact(&compaction(true)), None);
        let event = saved_event(&root, "compact.json");
        assert_eq!(event["trigger"], "auto");
        assert_eq!(event["focus"], "keep the API notes");
    }

    #[test]
    fn notification_hooks_run_in_the_background() {
        let (root, hooks) = hooks(HookSettings {
            notification: vec![hook("cat > note.json; sleep 2; exit 2", &[])],
            ..HookSettings::default()
        });
        let started = Instant::now();

        let handle = hooks
            .notification("turn_finished", "Crumb finished the task")
            .expect("hook thread");

        assert!(started.elapsed() < Duration::from_secs(1));
        handle.join().expect("hook thread finishes");
        let event = saved_event(&root, "note.json");
        assert_eq!(event["event"], "notification");
        assert_eq!(event["body"], "Crumb finished the task");
    }

    #[test]
    fn sub_agent_stop_hooks_get_the_helper_report() {
        let (root, hooks) = hooks(HookSettings {
            sub_agent_stop: vec![hook("cat > helper.json; exit 2", &["ignored"])],
            ..HookSettings::default()
        });

        hooks.sub_agent_stopped(&SubAgentReport {
            name: "Nyx".to_owned(),
            role: None,
            status: "done",
            write: false,
            tokens: 900,
            duration: Duration::from_secs(3),
        });

        let event = saved_event(&root, "helper.json");
        assert_eq!(event["event"], "sub_agent_stop");
        assert_eq!(event["name"], "Nyx");
        assert_eq!(event["status"], "done");
        assert!(event["role"].is_null());
    }
}

// Fixtures avoid double quotes: `Command` escapes them in a way `cmd` does not
// understand.
#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;

    /// Runs for about five seconds, like `sleep 5`.
    const SLOW: &str = "ping -n 6 127.0.0.1 >nul";
    /// Copies stdin to a file, like `cat`: every line matches `x*`.
    const SAVE_STDIN: &str = "findstr x*";

    fn hook(command: &str, tools: &[&str]) -> HookCommand {
        HookCommand {
            command: command.to_owned(),
            tools: tools.iter().map(|tool| (*tool).to_owned()).collect(),
            timeout_secs: 5,
        }
    }

    fn hooks(settings: HookSettings) -> (tempfile::TempDir, CommandHooks) {
        let root = tempfile::tempdir().expect("tempdir");
        let hooks = CommandHooks::new(settings, root.path().to_path_buf());
        (root, hooks)
    }

    fn saved_event(root: &tempfile::TempDir, name: &str) -> Value {
        serde_json::from_slice(&std::fs::read(root.path().join(name)).expect("event written"))
            .expect("json")
    }

    #[test]
    fn exit_two_blocks_with_stderr_as_the_reason() {
        let (_root, hooks) = hooks(HookSettings {
            pre_tool: vec![hook("echo no rm -rf>&2 & exit 2", &["run_shell"])],
            ..HookSettings::default()
        });
        let token = CancellationToken::default();

        assert_eq!(
            hooks.before_tool("run_shell", &json!({"command":"rm -rf /"}), &token),
            Some("no rm -rf".to_owned())
        );
        assert_eq!(hooks.before_tool("read_file", &json!({}), &token), None);
    }

    #[test]
    fn the_hook_receives_the_event_on_stdin() {
        let (root, hooks) = hooks(HookSettings {
            pre_tool: vec![hook(&format!("{SAVE_STDIN} > event.json"), &[])],
            ..HookSettings::default()
        });

        let blocked = hooks.before_tool(
            "edit_file",
            &json!({"path":"src/lib.rs"}),
            &CancellationToken::default(),
        );

        assert_eq!(blocked, None);
        let event = saved_event(&root, "event.json");
        assert_eq!(event["event"], "pre_tool");
        assert_eq!(event["tool"], "edit_file");
        assert_eq!(event["arguments"]["path"], "src/lib.rs");
    }

    #[test]
    fn other_failures_and_timeouts_do_not_block() {
        let (_root, hooks) = hooks(HookSettings {
            pre_tool: vec![
                hook("exit 1", &[]),
                HookCommand {
                    timeout_secs: 1,
                    ..hook(&format!("{SLOW} & exit 2"), &[])
                },
            ],
            ..HookSettings::default()
        });
        let started = Instant::now();

        assert_eq!(
            hooks.before_tool("edit_file", &json!({}), &CancellationToken::default()),
            None
        );
        assert!(started.elapsed() < Duration::from_secs(4));
    }

    #[test]
    fn post_tool_notes_are_collected_from_every_signalling_hook() {
        let (_root, hooks) = hooks(HookSettings {
            post_tool: vec![
                hook("echo formatted 1 file>&2 & exit 2", &["edit_file"]),
                hook("exit 0", &[]),
                hook("echo lint: ok>&2 & exit 2", &["*"]),
            ],
            ..HookSettings::default()
        });

        assert_eq!(
            hooks.after_tool("edit_file", &json!({}), &CancellationToken::default()),
            Some("formatted 1 file\nlint: ok".to_owned())
        );
    }

    #[test]
    fn stop_hooks_get_the_turn_status() {
        let (root, hooks) = hooks(HookSettings {
            on_stop: vec![hook(
                &format!("{SAVE_STDIN} > stop.json"),
                &["ignored_for_stop"],
            )],
            ..HookSettings::default()
        });

        hooks.turn_finished(TurnStatus::Complete);

        let event = saved_event(&root, "stop.json");
        assert_eq!(event["event"], "on_stop");
        assert_eq!(event["status"], "complete");
    }
}
