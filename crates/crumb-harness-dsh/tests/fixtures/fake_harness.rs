//! A stand-in Harness process for the supervisor tests, compiled by them with
//! `rustc`, so it uses only the standard library.
//!
//! It answers `initialize`, `session/prompt` and `shutdown`, and appends each
//! start and shutdown to the log file named by its first argument. A prompt
//! whose text is `fail` gets an error response.

use std::fs::OpenOptions;
use std::io::{BufRead, Write};

fn main() {
    let log = std::env::args().nth(1).expect("log path argument");
    let record = |entry: &str| {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log)
            .expect("open log");
        writeln!(file, "{entry}").expect("write log");
    };
    record("start");

    for line in std::io::stdin().lock().lines() {
        let line = line.expect("request line");
        let id: String = line
            .split_once("\"id\":")
            .expect("request id")
            .1
            .chars()
            .take_while(char::is_ascii_digit)
            .collect();
        if line.contains("\"method\":\"initialize\"") {
            reply(
                &id,
                r#""result":{"serverInfo":{"name":"deepseek-harness-sdk-runtime","version":"0"}}"#,
            );
        } else if line.contains("\"method\":\"session/prompt\"") {
            if line.contains("\"text\":\"fail\"") {
                reply(&id, r#""error":{"code":1,"message":"asked to fail"}"#);
                continue;
            }
            reply(&id, r#""result":{"messageId":"m1"}"#);
            send(
                r#"{"jsonrpc":"2.0","method":"session.event","params":{"sessionId":"s1","event":{"type":"agent/inbox/spliced","data":{"inserted":[{"id":"m1"}]}}}}"#,
            );
            send(
                r#"{"jsonrpc":"2.0","method":"session.status","params":{"sessionId":"s1","status":"idle"}}"#,
            );
        } else {
            record("shutdown");
            reply(&id, r#""result":{}"#);
            return;
        }
    }
}

fn reply(id: &str, outcome: &str) {
    send(&format!(r#"{{"jsonrpc":"2.0","id":{id},{outcome}}}"#));
}

fn send(frame: &str) {
    let mut stdout = std::io::stdout().lock();
    writeln!(stdout, "{frame}").expect("write frame");
    stdout.flush().expect("flush");
}
