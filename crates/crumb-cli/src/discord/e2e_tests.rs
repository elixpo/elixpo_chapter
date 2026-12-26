//! End to end with fakes: a Gateway mention → the inbound service → a rule
//! → a turn (fake runner) → a draft DM to the owner → the owner's Approve
//! button → the post through `Rest` (a fake HTTP server on localhost) → an
//! audit line. Only the model and Discord itself are fakes; the Gateway
//! session, the config loader, the rules, the draft store, `RestBridge`,
//! `Rest` and the audit log are the real ones.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread;

use anyhow::Result;
use serde_json::{Value, json};

use super::BotToken;
use super::bridge::{AuditLog, RestBridge};
use super::gateway::{Event, Session, Step};
use super::rest::Rest;
use crate::discord_inbound::drafts::DraftStore;
use crate::discord_inbound::events::parse_dispatch;
use crate::discord_inbound::ports::{Clock as _, OwnerOnly, ProjectConfig, SystemClock};
use crate::discord_inbound::runner::{TurnRequest, TurnRunner};
use crate::discord_inbound::{BotIdentity, InboundParts, InboundService, Work};

const OWNER: &str = "100000000000000100";
const BOT: &str = "100000000000000900";
const APP: &str = "100000000000000901";
const GUILD: &str = "100000000000000011";
const CHANNEL: &str = "100000000000000021";
const DM: &str = "100000000000000041";
const MESSAGE: &str = "100000000000000051";
const ANSWER: &str = "Here is the answer.";

/// One request the fake Discord received.
#[derive(Clone, Debug)]
struct Seen {
    method: String,
    path: String,
    authorized: bool,
    body: Value,
}

/// A tiny HTTP/1.1 server standing in for Discord's REST API.
fn fake_discord() -> (String, Arc<Mutex<Vec<Seen>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let base = format!("http://{}", listener.local_addr().expect("address"));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&seen);
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            if let Some(request) = answer(stream) {
                log.lock().expect("log").push(request);
            }
        }
    });
    (base, seen)
}

fn answer(stream: TcpStream) -> Option<Seen> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut line = String::new();
    reader.read_line(&mut line).ok()?;
    let mut parts = line.split_whitespace();
    let method = parts.next()?.to_owned();
    let path = parts.next()?.split('?').next()?.to_owned();
    let (mut length, mut authorized) = (0, false);
    loop {
        let mut header = String::new();
        reader.read_line(&mut header).ok()?;
        let header = header.trim_end();
        if header.is_empty() {
            break;
        }
        let lower = header.to_ascii_lowercase();
        if let Some(value) = lower.strip_prefix("content-length:") {
            length = value.trim().parse().unwrap_or(0);
        }
        authorized |= lower.starts_with("authorization: bot ");
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).ok()?;
    let body = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let reply = match (method.as_str(), path.as_str()) {
        ("POST", "/users/@me/channels") => json!({"id": DM, "type": 1}),
        ("POST", messages) if messages.ends_with("/messages") => {
            let channel = messages.split('/').nth(2).unwrap_or_default();
            json!({"id": "100000000000000777", "channel_id": channel})
        }
        _ => json!({}),
    }
    .to_string();
    let mut stream = stream;
    let _ = write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
        reply.len()
    );
    Some(Seen {
        method,
        path,
        authorized,
        body,
    })
}

struct FakeModel(Vec<TurnRequest>);

impl TurnRunner for FakeModel {
    fn run(&mut self, request: &TurnRequest) -> Result<String> {
        self.0.push(request.clone());
        Ok(ANSWER.to_owned())
    }
}

/// Feeds one Gateway frame to the session and hands every decoded dispatch
/// to the service, as `bot::run` does.
fn deliver(session: &mut Session, service: &InboundService, frame: &Value) -> Vec<Work> {
    let mut work = Vec::new();
    for step in session.on_text(&frame.to_string()) {
        if let Step::Event(Event::Raw(raw)) = step
            && let Some(event) = parse_dispatch(&raw.name, &raw.data)
        {
            work.extend(service.handle_event(event));
        }
    }
    work
}

/// A project with one allowed channel and a mention rule, and the inbound
/// service wired to `RestBridge` over a fake Discord.
fn setup(workspace: &std::path::Path) -> (InboundService, BotToken, Arc<Mutex<Vec<Seen>>>) {
    let crumb = workspace.join(".crumb");
    std::fs::create_dir_all(&crumb).expect("dir");
    std::fs::write(
        crumb.join("discord.json"),
        json!({
            "owner_id": OWNER,
            "servers": {GUILD: {
                "rules": [{"name": "answer", "trigger": "mention", "action": "reply"}],
                "channels": {CHANNEL: {"auto_post": false}}
            }}
        })
        .to_string(),
    )
    .expect("config");
    let (base, seen) = fake_discord();
    let token = BotToken::parse("fake.bot.token").expect("token");
    let bridge = Arc::new(RestBridge::from_rest(
        Rest::with_base(token.clone(), &base).expect("rest"),
    ));
    let service = InboundService::new(
        InboundParts {
            channel: bridge.clone(),
            reader: bridge,
            config: Arc::new(ProjectConfig::new(workspace)),
            audit: Arc::new(AuditLog::new(crumb.clone())),
            clock: Arc::new(SystemClock),
            store: DraftStore::in_workspace(workspace),
            router: Arc::new(OwnerOnly),
            notify: Arc::new(|_: &str| {}),
            ledger: crumb.join("discord/digests.json"),
        },
        BotIdentity::default(),
    );
    (service, token, seen)
}

#[test]
fn a_mention_becomes_an_approved_post_with_an_audit_line() {
    let workspace = tempfile::tempdir().expect("workspace");
    let crumb = workspace.path().join(".crumb");
    let (service, token, seen) = setup(workspace.path());
    let mut session = Session::new(token);

    // READY tells the service who the bot is.
    let ready = json!({"op": 0, "s": 1, "t": "READY", "d": {
        "session_id": "s", "resume_gateway_url": "wss://x",
        "user": {"id": BOT, "username": "crumb", "bot": true},
        "application": {"id": APP}, "guilds": []
    }});
    assert!(deliver(&mut session, &service, &ready).is_empty());

    // The owner mentions the bot; the rule turns it into work.
    let mention = json!({"op": 0, "s": 2, "t": "MESSAGE_CREATE", "d": {
        "id": MESSAGE, "channel_id": CHANNEL, "guild_id": GUILD,
        "author": {"id": OWNER, "username": "owner"},
        "content": format!("<@{BOT}> what shipped today?"),
        "mentions": [{"id": BOT}]
    }});
    let work = deliver(&mut session, &service, &mention);
    assert_eq!(work.len(), 1);
    assert!(matches!(&work[0], Work::Rule(dispatch) if dispatch.rule == "answer"));

    // The turn runs read-only and unattended; its reply becomes a draft DM.
    let mut model = FakeModel(Vec::new());
    service.complete(&work[0], &mut model);
    assert_eq!(model.0.len(), 1);
    assert!(!model.0[0].personal_context);
    let drafts = DraftStore::in_workspace(workspace.path())
        .pending(SystemClock.now_unix())
        .expect("drafts");
    assert_eq!(drafts.len(), 1);
    let draft = &drafts[0];
    assert_eq!(draft.text, ANSWER);
    {
        let seen = seen.lock().expect("seen");
        assert!(seen.iter().all(|request| request.authorized));
        assert!(
            seen.iter()
                .any(|request| request.path == "/users/@me/channels"
                    && request.body["recipient_id"] == OWNER)
        );
        let review = seen
            .iter()
            .find(|request| request.path == format!("/channels/{DM}/messages"))
            .expect("the review DM");
        assert_eq!(
            review.body["components"][0]["components"][0]["custom_id"],
            format!("crumb:draft:approve:{}", draft.id)
        );
        // Nothing was posted in the channel yet.
        assert!(
            !seen
                .iter()
                .any(|request| request.path == format!("/channels/{CHANNEL}/messages"))
        );
    }

    // The owner presses Approve.
    let press = json!({"op": 0, "s": 3, "t": "INTERACTION_CREATE", "d": {
        "id": "100000000000000061", "token": "interaction-token", "application_id": APP,
        "type": 3, "channel_id": DM,
        "user": {"id": OWNER, "username": "owner"},
        "data": {"custom_id": format!("crumb:draft:approve:{}", draft.id)}
    }});
    assert!(deliver(&mut session, &service, &press).is_empty());

    let seen = seen.lock().expect("seen").clone();
    let ack = seen
        .iter()
        .position(|request| request.path.starts_with("/interactions/"))
        .expect("acknowledged");
    let post = seen
        .iter()
        .position(|request| {
            request.method == "POST" && request.path == format!("/channels/{CHANNEL}/messages")
        })
        .expect("posted in the channel");
    assert!(ack < post, "the button is acknowledged before posting");
    let body = &seen[post].body;
    assert_eq!(body["content"], ANSWER);
    assert_eq!(body["allowed_mentions"], json!({"parse": []}));
    assert_eq!(body["message_reference"]["message_id"], MESSAGE);
    assert_eq!(
        DraftStore::in_workspace(workspace.path())
            .pending(SystemClock.now_unix())
            .expect("drafts"),
        [] as [crate::discord_inbound::drafts::Draft; 0]
    );

    let audit =
        std::fs::read_to_string(crumb.join(crumb_tools::DISCORD_AUDIT_FILE)).expect("audit log");
    let line: Value = serde_json::from_str(audit.lines().last().expect("a line")).expect("json");
    assert_eq!(line["rule"], "draft-approved");
    assert_eq!(line["channel_id"], CHANNEL);
    assert_eq!(line["message_id"], "100000000000000777");
    assert_eq!(line["content_sha256"].as_str().map(str::len), Some(64));
    assert!(!audit.contains(ANSWER));
}
