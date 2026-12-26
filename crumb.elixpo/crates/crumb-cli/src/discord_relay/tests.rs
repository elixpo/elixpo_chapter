//! Protocol, client, settings and consent tests. No network: the client
//! runs over a fake transport. Bot and user role flows are tested in
//! `bot.rs` and `user.rs`.

use std::collections::VecDeque;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};

use super::client::{End, PING_EVERY, Pipe, RelayFatal, RelayStatus, close_end, drive, drive_with};
use super::consent::{AllowList, AllowedBot, consent_answer, consent_question};
use super::protocol::{
    ButtonAction, ContextEntry, MAX_SEND_BYTES, Message, PING, Role, Route, RouteKind, RouteStatus,
    clip, decode, encode, fit_route, postable, request_id, valid_request_id,
};
use super::{RelaySettings, socket_url};
use crate::discord::gateway::{Incoming, Transport, backoff};

fn value(message: &Message) -> Value {
    serde_json::from_str(&encode(message).expect("encodes")).expect("json")
}

#[test]
fn hello_matches_the_protocol_examples() {
    let user = Message::Hello {
        protocol: 2,
        role: Role::User,
        bot_user_id: None,
        guild_ids: None,
        device: Some("laptop (zsh)".to_owned()),
    };
    assert_eq!(
        value(&user),
        json!({"type":"hello","protocol":2,"role":"user","device":"laptop (zsh)"})
    );
    let bot = Message::Hello {
        protocol: 2,
        role: Role::Bot,
        bot_user_id: Some("900".to_owned()),
        guild_ids: Some(vec!["100".to_owned(), "101".to_owned()]),
        device: Some("raspberry pi".to_owned()),
    };
    assert_eq!(
        value(&bot),
        json!({"type":"hello","protocol":2,"role":"bot","bot_user_id":"900","guild_ids":["100","101"],"device":"raspberry pi"})
    );
}

#[test]
fn ping_is_the_exact_keepalive_text() {
    assert_eq!(encode(&Message::Ping).expect("ping"), r#"{"type":"ping"}"#);
    assert_eq!(PING, r#"{"type":"ping"}"#);
    assert_eq!(decode(r#"{"type":"pong"}"#), Some(Message::Pong));
}

#[test]
fn relay_messages_decode_from_the_protocol_examples() {
    assert_eq!(
        decode(
            r#"{"type":"hello_ok","protocol":2,"role":"user","account":"a","discord_linked":true}"#
        ),
        Some(Message::HelloOk {
            protocol: 2,
            role: Role::User,
            discord_linked: Some(true),
            bot_user_id: None,
            guilds: None,
        })
    );
    assert_eq!(
        decode(
            r#"{"type":"route_result","request_id":"6f1c0a52-aaaa","status":"unlinked","link_url":"https://crumb.elixpo.com/connect/discord"}"#
        ),
        Some(Message::RouteResult {
            request_id: "6f1c0a52-aaaa".to_owned(),
            status: RouteStatus::Unlinked,
            devices: None,
            link_url: Some("https://crumb.elixpo.com/connect/discord".to_owned()),
        })
    );
    assert!(matches!(
        decode(r#"{"type":"route_result","request_id":"6f1c0a52-aaaa","status":"something_new"}"#),
        Some(Message::RouteResult {
            status: RouteStatus::Unknown,
            ..
        })
    ));
    let Some(Message::Event(event)) = decode(
        r#"{"type":"event","request_id":"6f1c0a52-aaaa","kind":"mention","discord_user_id":"200","guild_id":"100","channel_id":"110","message_id":"120","content":"summarise this thread please","context":[{"id":"119","author_id":"300","author_name":"bo","content":"hi"}],"via_bot":{"bot_user_id":"900","guild_name":"Crumb fans","channel_name":"general"}}"#,
    ) else {
        panic!("expected an event");
    };
    assert_eq!(event.kind, RouteKind::Mention);
    assert_eq!(event.via_bot.bot_user_id, "900");
    assert_eq!(event.context[0].author_name, "bo");
    assert_eq!(
        decode(r#"{"type":"draft","request_id":"6f1c0a52-aaaa"}"#),
        Some(Message::Draft {
            request_id: "6f1c0a52-aaaa".to_owned(),
            text: None,
        })
    );
    assert_eq!(
        decode(
            r#"{"type":"button","request_id":"6f1c0a52-aaaa","action":"edit","text":"shorter"}"#
        ),
        Some(Message::Button {
            request_id: "6f1c0a52-aaaa".to_owned(),
            action: ButtonAction::Edit,
            text: Some("shorter".to_owned()),
        })
    );
    assert_eq!(
        decode(
            r#"{"type":"error","code":"unknown_request","message":"…","request_id":"6f1c0a52-aaaa"}"#
        ),
        Some(Message::Error {
            code: "unknown_request".to_owned(),
            message: Some("…".to_owned()),
            request_id: Some("6f1c0a52-aaaa".to_owned()),
        })
    );
}

#[test]
fn unknown_types_bad_json_and_huge_frames_are_dropped() {
    assert_eq!(decode(r#"{"type":"surprise"}"#), None);
    assert_eq!(decode("not json"), None);
    let huge = format!(
        r#"{{"type":"cancel","request_id":"6f1c0a52-aaaa","pad":"{}"}}"#,
        "x".repeat(300 * 1024)
    );
    assert_eq!(decode(&huge), None);
}

#[test]
fn answers_encode_as_the_protocol_shows() {
    assert_eq!(
        value(&Message::PostResult {
            request_id: "6f1c0a52-aaaa".to_owned(),
            ok: false,
            message_id: None,
            error: Some("channel not allowed".to_owned()),
        }),
        json!({"type":"post_result","request_id":"6f1c0a52-aaaa","ok":false,"error":"channel not allowed"})
    );
    assert_eq!(
        value(&Message::RequestButtons {
            request_id: "6f1c0a52-aaaa".to_owned(),
            text: "Here's a summary".to_owned(),
        }),
        json!({"type":"request_buttons","request_id":"6f1c0a52-aaaa","text":"Here's a summary"})
    );
    assert_eq!(
        value(&Message::Cancel {
            request_id: "6f1c0a52-aaaa".to_owned()
        }),
        json!({"type":"cancel","request_id":"6f1c0a52-aaaa"})
    );
}

fn route(content: &str, entries: usize) -> Route {
    Route {
        request_id: request_id(),
        bot_user_id: "900".to_owned(),
        kind: RouteKind::Mention,
        discord_user_id: "200".to_owned(),
        guild_id: Some("100".to_owned()),
        guild_name: Some("g".repeat(300)),
        channel_id: "110".to_owned(),
        channel_name: Some("general".to_owned()),
        message_id: "120".to_owned(),
        content: content.to_owned(),
        context: (0..entries)
            .map(|index| ContextEntry {
                id: index.to_string(),
                author_id: "300".to_owned(),
                author_name: "bo".to_owned(),
                content: "é".repeat(1000),
            })
            .collect(),
    }
}

#[test]
fn routes_are_fitted_into_one_frame() {
    let fitted = fit_route(route(&"😀".repeat(5000), 60)).expect("fits");
    assert_eq!(fitted.content.chars().count(), 4000);
    assert_eq!(fitted.guild_name.as_deref().map(str::len), Some(100));
    assert!(fitted.context.len() <= 50);
    let text = encode(&Message::Route(Box::new(fitted.clone()))).expect("encodes");
    assert!(text.len() <= MAX_SEND_BYTES);
    // The newest context is kept.
    assert_eq!(
        fitted.context.last().map(|entry| entry.id.as_str()),
        Some("59")
    );
    let value: Value = serde_json::from_str(&text).expect("json");
    assert_eq!(value["type"], "route");
    assert_eq!(value["kind"], "mention");
}

#[test]
fn request_ids_are_uuid_shaped_and_unique() {
    let first = request_id();
    let second = request_id();
    assert_ne!(first, second);
    assert_eq!(first.len(), 36);
    assert!(valid_request_id(&first));
    assert_eq!(first.as_bytes()[14], b'4');
    assert!(matches!(first.as_bytes()[19], b'8' | b'9' | b'a' | b'b'));
    assert!(!valid_request_id("short"));
    assert!(!valid_request_id("has spaces in it"));
}

#[test]
fn text_limits() {
    assert_eq!(clip("héllo", 2), "hé");
    assert!(postable("ok"));
    assert!(!postable("   "));
    assert!(!postable(&"x".repeat(2001)));
    assert!(postable(&"x".repeat(2000)));
}

#[test]
fn close_codes() {
    assert_eq!(close_end(Some(4001), true), End::Refresh);
    assert_eq!(
        close_end(Some(4002), false),
        End::Fatal(RelayFatal::Protocol)
    );
    assert_eq!(
        close_end(Some(4003), false),
        End::Fatal(RelayFatal::BotTaken)
    );
    assert_eq!(
        close_end(Some(4004), false),
        End::Fatal(RelayFatal::TooManyBots)
    );
    assert_eq!(
        close_end(Some(4005), true),
        End::Fatal(RelayFatal::Replaced)
    );
    assert!(RelayFatal::Replaced.is_quiet());
    assert!(!RelayFatal::BotTaken.is_quiet());
    assert!(matches!(
        close_end(Some(1011), true),
        End::Retry {
            connected: true,
            ..
        }
    ));
    assert!(matches!(
        close_end(None, false),
        End::Retry {
            connected: false,
            ..
        }
    ));
}

#[test]
fn backoff_is_jittered_and_capped_at_five_minutes() {
    assert_eq!(backoff(0, 0.0), Duration::from_millis(500));
    assert_eq!(backoff(3, 1.0), Duration::from_secs(8));
    assert!(backoff(30, 1.0) <= Duration::from_mins(5));
    assert!(backoff(30, 0.0) >= Duration::from_secs(150));
}

struct FakeTransport {
    incoming: VecDeque<Incoming>,
    sent: Vec<String>,
    closed_with: Option<u16>,
    hang: bool,
}

impl FakeTransport {
    fn new(frames: &[&str], hang: bool) -> Self {
        Self {
            incoming: frames
                .iter()
                .map(|frame| Incoming::Text((*frame).to_owned()))
                .collect(),
            sent: Vec::new(),
            closed_with: None,
            hang,
        }
    }

    fn close_after(mut self, code: u16) -> Self {
        self.incoming.push_back(Incoming::Closed(Some(code)));
        self
    }
}

impl Transport for FakeTransport {
    fn send(&mut self, text: &str) -> impl Future<Output = bool> {
        self.sent.push(text.to_owned());
        std::future::ready(true)
    }

    async fn next(&mut self) -> Incoming {
        match self.incoming.pop_front() {
            Some(incoming) => incoming,
            None if self.hang => std::future::pending().await,
            None => Incoming::Closed(None),
        }
    }

    async fn close(&mut self, code: u16) {
        self.closed_with = Some(code);
    }
}

fn block_on<F: std::future::Future>(future: F) -> F::Output {
    tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .expect("runtime")
        .block_on(future)
}

struct Harness {
    pipe: Pipe,
    hello: watch::Sender<Option<Message>>,
    outbox: mpsc::Sender<Message>,
    inbox: mpsc::Receiver<Message>,
}

fn harness() -> Harness {
    let (hello, hello_receiver) = watch::channel(Some(Message::Hello {
        protocol: 2,
        role: Role::User,
        bot_user_id: None,
        guild_ids: None,
        device: None,
    }));
    let (outbox, outbox_receiver) = mpsc::channel(8);
    let (inbox_sender, inbox) = mpsc::channel(8);
    Harness {
        pipe: Pipe {
            hello: hello_receiver,
            outbox: outbox_receiver,
            inbox: inbox_sender,
        },
        hello,
        outbox,
        inbox,
    }
}

#[test]
fn drive_sends_hello_passes_messages_and_maps_closes() {
    let mut harness = harness();
    let (_stop_sender, mut stop) = watch::channel(false);
    let mut statuses = Vec::new();
    let mut transport = FakeTransport::new(
        &[
            r#"{"type":"hello_ok","protocol":2,"role":"user","discord_linked":true}"#,
            r#"{"type":"pong"}"#,
            r#"{"type":"cancel","request_id":"6f1c0a52-aaaa"}"#,
        ],
        false,
    )
    .close_after(4001);
    let end = block_on(drive(
        &mut transport,
        &mut harness.pipe,
        &mut stop,
        &mut |status| {
            statuses.push(status);
        },
    ));
    assert_eq!(end, End::Refresh);
    assert_eq!(statuses, vec![RelayStatus::Connected]);
    let first: Value = serde_json::from_str(&transport.sent[0]).expect("hello");
    assert_eq!(first["type"], "hello");
    assert!(matches!(
        harness.inbox.try_recv(),
        Ok(Message::HelloOk { .. })
    ));
    assert!(matches!(
        harness.inbox.try_recv(),
        Ok(Message::Cancel { .. })
    ));
    // Pongs stay in the client.
    assert!(harness.inbox.try_recv().is_err());
    drop(harness.hello);
    drop(harness.outbox);
}

#[test]
fn drive_stops_on_unsupported_protocol_and_bot_codes() {
    let mut harness = harness();
    let (_stop_sender, mut stop) = watch::channel(false);
    let mut transport = FakeTransport::new(
        &[r#"{"type":"error","code":"unsupported_protocol","message":"x"}"#],
        false,
    );
    let end = block_on(drive(
        &mut transport,
        &mut harness.pipe,
        &mut stop,
        &mut |_| {},
    ));
    assert_eq!(end, End::Fatal(RelayFatal::UnsupportedProtocol));

    let mut taken = FakeTransport::new(&[], false).close_after(4003);
    let end = block_on(drive(&mut taken, &mut harness.pipe, &mut stop, &mut |_| {}));
    assert_eq!(end, End::Fatal(RelayFatal::BotTaken));
}

#[test]
fn drive_pings_every_thirty_seconds_and_sends_the_outbox() {
    let mut harness = harness();
    let (stop_sender, mut stop) = watch::channel(false);
    let outbox = harness.outbox.clone();
    let mut transport = FakeTransport::new(&[], true);
    let end = block_on(async {
        outbox
            .send(Message::Cancel {
                request_id: "6f1c0a52-aaaa".to_owned(),
            })
            .await
            .expect("queued");
        let mut status = |_: RelayStatus| {};
        let driving = drive_with(
            &mut transport,
            &mut harness.pipe,
            &mut stop,
            &mut status,
            Duration::from_millis(30),
        );
        let stopping = async {
            // Many intervals, so a stalled CI runner still sees two pings.
            tokio::time::sleep(Duration::from_millis(600)).await;
            let _ = stop_sender.send(true);
        };
        let (end, ()) = tokio::join!(driving, stopping);
        end
    });
    assert_eq!(end, End::Stopped);
    assert_eq!(transport.closed_with, Some(1000));
    assert_eq!(PING_EVERY, Duration::from_secs(30));
    let pings = transport.sent.iter().filter(|text| *text == PING).count();
    assert!(pings >= 2, "expected keepalives, got {pings}");
    assert!(
        transport
            .sent
            .iter()
            .any(|text| text.contains(r#""type":"cancel""#))
    );
}

#[test]
fn drive_sends_hello_again_when_it_changes() {
    let mut harness = harness();
    let (stop_sender, mut stop) = watch::channel(false);
    let hello = harness.hello.clone();
    let mut transport = FakeTransport::new(&[], true);
    block_on(async {
        let mut status = |_: RelayStatus| {};
        let driving = drive(&mut transport, &mut harness.pipe, &mut stop, &mut status);
        let changing = async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            hello.send_replace(Some(Message::Hello {
                protocol: 2,
                role: Role::Bot,
                bot_user_id: Some("900".to_owned()),
                guild_ids: Some(vec!["100".to_owned()]),
                device: None,
            }));
            tokio::time::sleep(Duration::from_millis(10)).await;
            let _ = stop_sender.send(true);
        };
        tokio::join!(driving, changing);
    });
    let hellos = transport
        .sent
        .iter()
        .filter(|text| text.contains(r#""type":"hello""#))
        .count();
    assert_eq!(hellos, 2);
    assert!(transport.sent[1].contains(r#""guild_ids":["100"]"#));
}

#[test]
fn settings_default_off_and_urls() {
    let settings = RelaySettings::from_section(&serde_json::Map::new());
    assert!(!settings.relay && !settings.receive && !settings.approve_in_discord);
    assert!(!settings.include_personal_memory);
    let section = json!({"relay": true, "receive": true, "approve_in_discord": true, "include_personal_memory": true, "relay_url": "https://relay.example"});
    let settings = RelaySettings::from_section(section.as_object().expect("object"));
    assert!(settings.relay && settings.receive && settings.approve_in_discord);
    assert!(settings.include_personal_memory);
    assert_eq!(settings.relay_url.as_deref(), Some("https://relay.example"));

    assert_eq!(
        socket_url(super::DEFAULT_RELAY_URL).expect("url").as_str(),
        "wss://crumb-discord.elixpo.workers.dev/relay"
    );
    assert_eq!(
        socket_url("http://localhost:8787").expect("local").as_str(),
        "ws://localhost:8787/relay"
    );
    assert!(socket_url("http://relay.example").is_err());
    assert!(socket_url("ftp://relay.example").is_err());
    assert!(socket_url("https://user:pw@relay.example").is_err());
    assert!(socket_url("not a url").is_err());
}

#[test]
fn allow_list_reads_saves_and_ignores_junk() {
    let section = json!({"allowed_bots": [
        {"bot_user_id": "900", "label": "Crumb fans/#general", "added_at": "2026-12-22T10:00:00Z"},
        {"bot_user_id": "not-an-id", "label": "x"},
        "junk"
    ]});
    let mut list = AllowList::from_section(section.as_object().expect("object"));
    assert_eq!(list.bots().len(), 1);
    assert!(list.contains("900"));
    let added = AllowedBot::new("901", "Other\u{1b}[31m server").expect("bot");
    assert_eq!(added.label, "Other server");
    assert!(list.allow(added.clone()));
    assert!(!list.allow(added));
    assert!(list.remove("900"));
    assert!(!list.remove("900"));
    assert!(AllowedBot::new("abc", "x").is_none());
}

#[test]
fn consent_prompt_and_answers() {
    assert_eq!(
        consent_question("900", "Crumb fans/#general"),
        "Bot 900 in Crumb fans/#general wants to send you mentions. Allow? [y/N]"
    );
    assert!(consent_answer("y\n"));
    assert!(consent_answer(" YES "));
    assert!(!consent_answer(""));
    assert!(!consent_answer("n"));
    assert!(!consent_answer("sure"));
}
