//! `discord_post`: posting as the user's bot, approved call by call, with a
//! local audit line for every message sent.

use std::fmt::Write as _;
use std::fs::OpenOptions;
use std::io::Write as _;
use std::path::Path;
use std::sync::Arc;

use anyhow::Result;
use chrono::{SecondsFormat, Utc};
use crumb_agent::{
    CancellationToken, RiskClass, ToolDescriptor, ToolHandler, ToolHost, ToolOutput, ToolTransport,
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use super::remote::{MESSAGE_CHANNEL_TYPES, PostRequest};
use super::{Shared, Step, api_error, finish, render, required_snowflake, snowflake};

pub const DISCORD_POST: &str = "discord_post";
/// The audit log, next to `discord.json` in the same `.crumb` directory.
pub const AUDIT_FILE: &str = "discord-audit.jsonl";
/// Discord's limit for one message from a bot, in characters.
const MAX_CONTENT_CHARS: usize = 2000;
/// Filled in by Crumb before approval with the names the user sees; a value
/// the model sends is discarded.
const TARGET: &str = "resolved_target";

pub(super) fn register(host: &mut ToolHost, shared: Arc<Shared>) -> Result<()> {
    let id = json!({"type": "string", "description": "Discord id (digits)"});
    host.register(
        ToolDescriptor {
            name: DISCORD_POST.to_owned(),
            description: "Post a message as the user's Discord bot in a channel or thread the \
                          user allowed in .crumb/discord.json. The user approves every post \
                          after seeing the full text and target. Mentions never ping anyone. \
                          Give reply_to (a message id) to reply."
                .to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "channel_id": id,
                    "content": {"type": "string", "minLength": 1, "maxLength": MAX_CONTENT_CHARS},
                    "reply_to": id
                },
                "required": ["channel_id", "content"],
                "additionalProperties": false
            }),
            risk: RiskClass::OutwardWrite,
            transport: ToolTransport::Native,
        },
        Arc::new(Post { shared }),
    )
}

/// The approval text for a `discord_post` call: the server and channel
/// (names and ids), whether it is a reply, and the full message exactly as
/// it would be sent. `None` when the arguments are invalid; the call then
/// fails without posting.
#[must_use]
pub fn discord_post_preview(arguments: &Value) -> Option<String> {
    let plan = plan(arguments).ok()?;
    let mut preview = "Discord post as your bot".to_owned();
    match &plan.target {
        Some(target) => {
            let _ = write!(
                preview,
                "\nserver  {} ({})\nchannel #{} ({})",
                render::name(&target.server),
                target.server_id,
                render::name(&target.channel),
                plan.channel_id
            );
        }
        None => {
            let _ = write!(
                preview,
                "\nserver  (could not be looked up)\nchannel {}",
                plan.channel_id
            );
        }
    }
    if let Some(message) = &plan.reply_to {
        let _ = write!(preview, "\nreply   to message {message}");
    }
    preview.push_str("\npings   none (mentions are not sent as pings)\nmessage:");
    for line in plan.content.lines() {
        let _ = write!(preview, "\n  │ {line}");
    }
    Some(preview)
}

/// One validated post.
#[derive(Debug)]
struct Plan {
    channel_id: String,
    content: String,
    reply_to: Option<String>,
    target: Option<Target>,
}

/// The names Crumb looked up for the approval prompt.
#[derive(Debug, Eq, PartialEq)]
struct Target {
    server_id: String,
    server: String,
    channel: String,
}

fn plan(arguments: &Value) -> Step<Plan> {
    let channel_id = required_snowflake(arguments, "channel_id")?;
    let reply_to = snowflake(arguments, "reply_to")?;
    let content = arguments
        .get("content")
        .and_then(Value::as_str)
        .ok_or("content is required")?
        .replace("\r\n", "\n");
    if content.trim().is_empty() {
        return Err("content is empty".to_owned());
    }
    if content.chars().count() > MAX_CONTENT_CHARS {
        return Err(format!(
            "content is longer than Discord's {MAX_CONTENT_CHARS} characters; shorten it"
        ));
    }
    if content.chars().any(|character| {
        (character.is_control() && !matches!(character, '\n' | '\t')) || render::hidden(character)
    }) {
        return Err("content may not contain control or text-direction characters".to_owned());
    }
    let target = arguments.get(TARGET).and_then(|target| {
        let text = |key: &str| target.get(key).and_then(Value::as_str).map(str::to_owned);
        Some(Target {
            server_id: text("server_id")?,
            server: text("server")?,
            channel: text("channel")?,
        })
    });
    Ok(Plan {
        channel_id,
        content,
        reply_to,
        target,
    })
}

struct Post {
    shared: Arc<Shared>,
}

impl ToolHandler for Post {
    /// Replaces any model-sent target with the server and channel names
    /// Crumb looks up, so the approval prompt shows where the post goes.
    fn prepare(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<Value> {
        let mut prepared = arguments.clone();
        if let Some(object) = prepared.as_object_mut() {
            object.remove(TARGET);
            if let Some(target) = self.look_up(arguments, cancellation) {
                object.insert(TARGET.to_owned(), Value::Object(target));
            }
        }
        Ok(prepared)
    }

    fn call(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<ToolOutput> {
        finish(self.post(arguments, cancellation), cancellation)
    }
}

impl Post {
    fn look_up(
        &self,
        arguments: &Value,
        cancellation: &CancellationToken,
    ) -> Option<Map<String, Value>> {
        let channel_id = required_snowflake(arguments, "channel_id").ok()?;
        let channel = self.shared.api.channel(&channel_id, cancellation).ok()?;
        let server_id = channel.guild_id?;
        let server = self.shared.api.guild(&server_id, cancellation).ok()?;
        let mut target = Map::new();
        target.insert("server_id".to_owned(), Value::String(server_id));
        target.insert("server".to_owned(), Value::String(server.name));
        target.insert("channel".to_owned(), Value::String(channel.name));
        Some(target)
    }

    fn post(&self, arguments: &Value, cancellation: &CancellationToken) -> Step<String> {
        let plan = plan(arguments)?;
        let (list, crumb) = self.shared.allowlist()?;
        let api = &self.shared.api;
        let channel = api
            .channel(&plan.channel_id, cancellation)
            .map_err(|error| api_error(&error))?;
        super::verdict(list.channel(&channel))?;
        let server_id = channel
            .guild_id
            .clone()
            .ok_or("Direct messages are not available to the Discord tools.")?;
        if !MESSAGE_CHANNEL_TYPES.contains(&channel.kind) {
            return Err(format!(
                "Channel {} does not take messages; post in a text channel or a thread.",
                plan.channel_id
            ));
        }
        if let Some(approved) = &plan.target {
            let server = api
                .guild(&server_id, cancellation)
                .map_err(|error| api_error(&error))?;
            let current = Target {
                server_id: server_id.clone(),
                server: server.name,
                channel: channel.name.clone(),
            };
            if *approved != current {
                return Err(
                    "The server or channel changed after it was approved; nothing \
                            was posted. Ask again."
                        .to_owned(),
                );
            }
        }
        let request = PostRequest {
            channel_id: plan.channel_id.clone(),
            content: plan.content.clone(),
            reply_to: plan.reply_to.clone(),
        };
        let message = api
            .post(&request, cancellation)
            .map_err(|error| api_error(&error))?;
        let time = Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true);
        let line = audit_line(&time, &server_id, &channel.id, &message.id, &plan.content);
        let mut output = format!(
            "Posted message {} to channel {} in server {server_id}.",
            message.id, channel.id
        );
        if let Err(error) = append_audit_line(&crumb, &line) {
            let _ = write!(
                output,
                " The audit log .crumb/{AUDIT_FILE} could not be written: {error}"
            );
        }
        Ok(output)
    }
}

/// One audit record as a JSON line: when, where, which message, and the
/// SHA-256 of the text. The text itself is never recorded.
#[must_use]
pub fn audit_line(
    time: &str,
    server_id: &str,
    channel_id: &str,
    message_id: &str,
    content: &str,
) -> String {
    json!({
        "time": time,
        "tool": DISCORD_POST,
        "server_id": server_id,
        "channel_id": channel_id,
        "message_id": message_id,
        "content_sha256": format!("{:x}", Sha256::digest(content.as_bytes())),
    })
    .to_string()
}

/// Appends one audit line to `.crumb/discord-audit.jsonl` in `crumb_dir`,
/// creating it readable by the user only (mode 0600 on Unix).
///
/// # Errors
///
/// Returns an error when the log cannot be opened or written.
pub fn append_audit_line(crumb_dir: &Path, line: &str) -> std::io::Result<()> {
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(crumb_dir.join(AUDIT_FILE))?;
    writeln!(file, "{line}")
}
