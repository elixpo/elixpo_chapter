//! One image and one audio file reach a scripted model through both
//! `crumb exec --attach` and ACP content blocks, and no session keeps them.

#![cfg(unix)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";
const PNG_BASE64: &str = "iVBORw0KGgo=";
const WAV: &[u8] = b"RIFF\x04\0\0\0WAVE";
const WAV_BASE64: &str = "UklGRgQAAABXQVZF";

const ANSWER: &str = concat!(
    "data: {\"choices\":[{\"delta\":{\"content\":\"Seen and heard.\"},",
    "\"finish_reason\":null}]}\n\n",
    "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
    "data: [DONE]\n\n",
);

type Bodies = Arc<Mutex<Vec<String>>>;

/// A model that answers every request and records what it was sent.
fn mock_endpoint() -> (String, Bodies) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let address = listener.local_addr().expect("address");
    let bodies = Bodies::default();
    let seen = Arc::clone(&bodies);
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let seen = Arc::clone(&seen);
            thread::spawn(move || answer(stream, &seen));
        }
    });
    (format!("http://{address}/v1"), bodies)
}

fn answer(mut stream: TcpStream, bodies: &Bodies) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let mut reader = BufReader::new(stream.try_clone().expect("clone"));
    let mut length = 0_usize;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        if line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("content-length")
        {
            length = value.trim().parse().unwrap_or(0);
        }
    }
    let mut body = vec![0_u8; length];
    if reader.read_exact(&mut body).is_err() {
        return;
    }
    bodies
        .lock()
        .expect("bodies")
        .push(String::from_utf8_lossy(&body).into_owned());
    let _ = write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ANSWER}",
        ANSWER.len()
    );
}

fn crumb(home: &Path, workspace: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_crumb"));
    command
        .current_dir(workspace)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", home)
        .env("CRUMB_EXEC_API_KEY", "session-token");
    command
}

fn assert_media_sent(bodies: &Bodies) {
    let bodies = bodies.lock().expect("bodies");
    let parts: Vec<Value> = bodies
        .iter()
        .filter_map(|body| serde_json::from_str::<Value>(body).ok())
        .flat_map(|body| body["messages"].as_array().cloned().unwrap_or_default())
        .flat_map(|message| message["content"].as_array().cloned().unwrap_or_default())
        .collect();
    let image = format!("data:image/png;base64,{PNG_BASE64}");
    assert!(
        parts.iter().any(|part| part["image_url"]["url"] == image),
        "no image in {parts:?}"
    );
    let audio = json!({"data": WAV_BASE64, "format": "wav"});
    assert!(
        parts.iter().any(|part| part["input_audio"] == audio),
        "no audio in {parts:?}"
    );
}

fn assert_no_bytes_saved(dir: &Path) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() {
            assert_no_bytes_saved(&path);
        } else {
            let saved = String::from_utf8_lossy(&std::fs::read(&path).expect("read")).into_owned();
            assert!(
                !saved.contains(PNG_BASE64) && !saved.contains(WAV_BASE64),
                "{} holds attachment bytes",
                path.display()
            );
        }
    }
}

#[test]
fn exec_attach_sends_an_image_and_audio_to_the_model() {
    let (endpoint, bodies) = mock_endpoint();
    let root = tempfile::tempdir().expect("temp dir");
    let (home, workspace) = (root.path().join("home"), root.path().join("work"));
    for dir in [&home, &workspace] {
        std::fs::create_dir_all(dir).expect("dir");
    }
    // Typed by content, so the names don't matter.
    std::fs::write(workspace.join("shot"), PNG).expect("image");
    std::fs::write(workspace.join("note.bin"), WAV).expect("audio");

    let output = crumb(&home, &workspace)
        .env("CRUMB_EXEC_BASE_URL", endpoint)
        .args(["exec", "--model", "exec/gemini", "--allow-unconfined"])
        .arg("--state-dir")
        .arg(root.path().join("state"))
        .args([
            "--attach",
            "shot",
            "--attach=note.bin",
            "--",
            "Describe these.",
        ])
        .stdin(Stdio::null())
        .output()
        .expect("crumb runs");

    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_media_sent(&bodies);
    assert_no_bytes_saved(&workspace.join(".crumb").join("sessions"));
}

fn write_config(workspace: &Path, endpoint: &str) {
    let mut config: Value =
        serde_json::from_str(include_str!("../assets/default-agent.json")).expect("default config");
    let mut provider = config["providers"]["pollinations"].clone();
    provider["base_url"] = Value::from(endpoint);
    provider["credential"] = json!({"source": "environment", "name": "CRUMB_EXEC_API_KEY"});
    provider["models"] =
        json!([{"id": "mock", "input": ["text", "image", "audio"], "tool_calling": true}]);
    config["providers"] = json!({"mock": provider});
    let route = json!({"provider": "mock", "model": "mock"});
    config["models"] = json!({"text": [route.clone()], "web_search": [route]});
    config["active_model_pack"] = Value::Null;
    let dir = workspace.join(".crumb");
    std::fs::create_dir_all(&dir).expect("dir");
    std::fs::write(
        dir.join("agent.json"),
        serde_json::to_vec_pretty(&config).expect("JSON"),
    )
    .expect("config written");
}

#[test]
fn acp_image_and_audio_blocks_reach_the_model() {
    let (endpoint, bodies) = mock_endpoint();
    let root = tempfile::tempdir().expect("temp dir");
    let (home, workspace) = (root.path().join("home"), root.path().join("work"));
    for dir in [&home, &workspace] {
        std::fs::create_dir_all(dir).expect("dir");
    }
    write_config(&workspace, &endpoint);

    let mut child = crumb(&home, &workspace)
        .env("CRUMB_TRUSTED_WORKSPACE", &workspace)
        .arg("acp")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("crumb starts");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut lines = BufReader::new(child.stdout.take().expect("stdout")).lines();
    let mut request = |id: u64, method: &str, params: Value| -> Value {
        let message = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        writeln!(stdin, "{message}").expect("sent");
        loop {
            let line = lines.next().expect("crumb answers").expect("a line");
            let line: Value = serde_json::from_str(&line).expect("JSON");
            if line.get("method").is_none() && line["id"] == id {
                return line;
            }
        }
    };

    let initialized = request(1, "initialize", json!({"protocolVersion": 1}));
    let capabilities = &initialized["result"]["agentCapabilities"]["promptCapabilities"];
    assert_eq!(capabilities["image"], true);
    assert_eq!(capabilities["audio"], true);
    let session = request(
        2,
        "session/new",
        json!({"cwd": workspace, "mcpServers": []}),
    );
    let answered = request(
        3,
        "session/prompt",
        json!({"sessionId": session["result"]["sessionId"], "prompt": [
            {"type": "text", "text": "Describe these."},
            {"type": "image", "mimeType": "image/png", "data": PNG_BASE64},
            {"type": "audio", "mimeType": "audio/wav", "data": WAV_BASE64},
        ]}),
    );
    assert_eq!(answered["result"]["stopReason"], "end_turn", "{answered}");
    drop(stdin);
    child.wait().expect("crumb exits");

    assert_media_sent(&bodies);
    assert_no_bytes_saved(&workspace.join(".crumb").join("sessions"));
}
