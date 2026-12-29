//! The terminal when AI, MCP or memory fails: startup does not contact the
//! model provider, shell commands run, and the shell stays usable.

// Drives a POSIX shell, and `HOME` does not move the profile folder on Windows.
#![cfg(unix)]

use std::io::{ErrorKind, Read, Write};
use std::net::TcpListener;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;

const DEADLINE: Duration = Duration::from_mins(2);
const SHELL_COMMAND: &str = "echo shell-$((40+2))\n";

/// Runs the REPL on piped `input` in a fresh home and workspace whose only
/// model provider is `base_url`, and returns what it printed.
fn repl(base_url: &str, input: &str) -> String {
    repl_with(&config(base_url), None, input)
}

/// Like [`repl`], with this project config and, if given, these bytes as both
/// memory files.
fn repl_with(config: &Value, memory: Option<&str>, input: &str) -> String {
    let root = tempfile::tempdir().expect("temp dir");
    let home = root.path().join("home");
    let workspace = root.path().join("work");
    std::fs::create_dir_all(&home).expect("home");
    std::fs::create_dir_all(workspace.join(".crumb")).expect("workspace");
    std::fs::write(
        workspace.join(".crumb").join("agent.json"),
        serde_json::to_vec_pretty(config).expect("JSON"),
    )
    .expect("config written");
    if let Some(memory) = memory {
        std::fs::create_dir_all(home.join(".crumb/memory")).expect("memory folder");
        for path in [
            home.join(".crumb/memory/MEMORY.md"),
            workspace.join(".crumb/MEMORY.md"),
        ] {
            std::fs::write(path, memory).expect("memory written");
        }
    }

    let mut child = Command::new(env!("CARGO_BIN_EXE_crumb"))
        .current_dir(&workspace)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", &home)
        .env("NO_COLOR", "1")
        .env("CRUMB_DISCORD", "0")
        // Piped input does not ask, so the launcher vouches for the folder.
        .env("CRUMB_TRUSTED_WORKSPACE", &workspace)
        .env("OFFLINE_TEST_KEY", "fixture")
        // An environment key keeps every lookup away from the real keyring.
        .env("POLLINATIONS_API_KEY", "sk_fixture")
        // Nothing may leave this machine.
        .env("HTTPS_PROXY", "http://127.0.0.1:9")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("crumb starts");
    child
        .stdin
        .take()
        .expect("stdin")
        .write_all(input.as_bytes())
        .expect("input written");
    let mut stdout = child.stdout.take().expect("stdout");
    let reader = thread::spawn(move || {
        let mut output = Vec::new();
        stdout.read_to_end(&mut output).expect("output read");
        String::from_utf8_lossy(&output).into_owned()
    });
    let started = Instant::now();
    while child.try_wait().expect("status").is_none() {
        if started.elapsed() > DEADLINE {
            let _ = child.kill();
            panic!("crumb did not finish within {DEADLINE:?}");
        }
        thread::sleep(Duration::from_millis(50));
    }
    reader.join().expect("reader")
}

fn config(base_url: &str) -> Value {
    let mut config: Value =
        serde_json::from_str(include_str!("../assets/default-agent.json")).expect("default config");
    let mut provider = config["providers"]["pollinations"].clone();
    provider["display_name"] = Value::from("Offline");
    provider["base_url"] = Value::from(base_url);
    provider["credential"] =
        serde_json::json!({"source": "environment", "name": "OFFLINE_TEST_KEY"});
    provider["models"] =
        serde_json::json!([{"id": "offline-model", "input": ["text"], "tool_calling": true}]);
    config["providers"] = serde_json::json!({"offline": provider});
    let route = serde_json::json!({"provider": "offline", "model": "offline-model"});
    config["models"] = serde_json::json!({"text": [route.clone()], "web_search": [route]});
    config["active_model_pack"] = Value::Null;
    config
}

/// A URL on this machine where nothing listens.
fn dead_url() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    format!("http://{}/v1", listener.local_addr().expect("address"))
}

#[test]
fn startup_and_shell_commands_never_contact_a_provider_that_does_not_answer() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let base_url = format!("http://{}/v1", listener.local_addr().expect("address"));

    let output = repl(&base_url, SHELL_COMMAND);

    assert!(output.contains("shell-42"), "{output}");
    listener.set_nonblocking(true).expect("non-blocking");
    let waiting = listener.accept().map(|_| ());
    assert!(
        waiting
            .as_ref()
            .is_err_and(|error| error.kind() == ErrorKind::WouldBlock),
        "the provider was contacted: {waiting:?}"
    );
}

#[test]
fn a_failed_ai_turn_reports_why_and_the_shell_still_works() {
    let output = repl(&dead_url(), &format!(": say hello\n{SHELL_COMMAND}"));

    let (_, after_error) = output
        .split_once("Offline isn't running at")
        .unwrap_or_else(|| panic!("no clear error: {output}"));
    assert!(after_error.contains("shell-42"), "{output}");
}

#[test]
fn unreachable_mcp_servers_and_connectors_leave_the_shell_working() {
    let mut config = config(&dead_url());
    config["mcp_servers"] = serde_json::json!([
        {"id": "local", "command": "/nonexistent/mcp-server", "enabled": true},
        {"id": "remote", "transport": "streamable_http", "url": dead_url(), "enabled": true},
    ]);

    let output = repl_with(&config, None, &format!(": say hello\n{SHELL_COMMAND}"));

    // The turn got past both servers and failed only at the model.
    let (_, after_error) = output
        .split_once("Offline isn't running at")
        .unwrap_or_else(|| panic!("the turn stopped early: {output}"));
    assert!(after_error.contains("shell-42"), "{output}");
}

#[test]
fn unreadable_memory_leaves_the_shell_working() {
    let input = format!("{SHELL_COMMAND}: say hello\necho after-$((40+3))\n");

    let output = repl_with(&config(&dead_url()), Some("not a memory file"), &input);

    assert!(output.contains("shell-42"), "{output}");
    assert!(output.contains("after-43"), "{output}");
}
