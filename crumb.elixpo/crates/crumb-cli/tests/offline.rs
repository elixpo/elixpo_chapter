//! The terminal with a dead model provider: startup does not contact it,
//! shell commands run, and a failed turn leaves the shell usable.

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
    let root = tempfile::tempdir().expect("temp dir");
    let home = root.path().join("home");
    let workspace = root.path().join("work");
    std::fs::create_dir_all(&home).expect("home");
    std::fs::create_dir_all(workspace.join(".crumb")).expect("workspace");
    std::fs::write(
        workspace.join(".crumb").join("agent.json"),
        config(base_url),
    )
    .expect("config written");

    let mut child = Command::new(env!("CARGO_BIN_EXE_crumb"))
        .current_dir(&workspace)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", &home)
        .env("NO_COLOR", "1")
        .env("CRUMB_DISCORD", "0")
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

fn config(base_url: &str) -> Vec<u8> {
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
    serde_json::to_vec_pretty(&config).expect("JSON")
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
    let base_url = {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        format!("http://{}/v1", listener.local_addr().expect("address"))
    };

    let output = repl(&base_url, &format!(": say hello\n{SHELL_COMMAND}"));

    let (_, after_error) = output
        .split_once("Offline isn't running at")
        .unwrap_or_else(|| panic!("no clear error: {output}"));
    assert!(after_error.contains("shell-42"), "{output}");
}
