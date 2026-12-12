//! GitHub write actions: open a pull request, comment on an issue or pull
//! request, reply to a review comment, and add labels.
//!
//! Every action posts where other people see it, so the tool carries the
//! [`RiskClass::OutwardWrite`] risk: no approval mode or grant allows it, and
//! the user approves each call after seeing [`github_write_preview`], the
//! exact repository, target and text. Credentials come from the same place as
//! the read-only `github` tool (`GH_TOKEN`, `GITHUB_TOKEN`, or the `gh` CLI
//! login) and never appear in tool output or the preview.

use std::fmt::Write as _;
use std::sync::Arc;
use std::thread;

use anyhow::{Context, Result, anyhow, bail};
use crumb_agent::{
    CancellationToken, RiskClass, ToolDescriptor, ToolHandler, ToolHost, ToolOutput, ToolTransport,
};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use url::Url;

use crate::bounded_text;
use crate::github::{GitHubIssueLimits, github_token, valid_slug};
use crate::github_read::{git_ref, repository, text};

pub const GITHUB_WRITE: &str = "github_write";
const OPERATIONS: [&str; 4] = ["create_pr", "comment", "reply", "label"];
const MAX_TITLE_BYTES: usize = 256;
const MAX_BODY_BYTES: usize = 16 * 1024;
const MAX_LABELS: usize = 20;
const MAX_LABEL_BYTES: usize = 50;
const MAX_RESPONSE_BYTES: usize = 256 * 1024;

/// Registers the `github_write` tool.
///
/// # Errors
///
/// Returns an error when limits are invalid or the tool cannot be registered.
pub fn register_github_write_tool(host: &mut ToolHost, limits: GitHubIssueLimits) -> Result<()> {
    if limits.timeout.is_zero() || limits.max_output_bytes == 0 {
        bail!("GitHub limits must be positive");
    }
    register(
        host,
        GitHubWrite {
            transport: Arc::new(HttpTransport { limits }),
            token: Arc::new(github_token),
            max_output_bytes: limits.max_output_bytes,
        },
    )
}

fn register(host: &mut ToolHost, handler: GitHubWrite) -> Result<()> {
    host.register(
        ToolDescriptor {
            name: GITHUB_WRITE.to_owned(),
            description: "Post to GitHub as the signed-in user; the user approves every call. \
                          create_pr (head, base, title, body, draft), comment (number, body), \
                          reply to a PR review comment (number, comment_id, body), label \
                          (number, labels)."
                .to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "operation": {"type": "string", "enum": OPERATIONS},
                    "repo": {"type": "string", "description": "owner/name"},
                    "number": {"type": "integer", "minimum": 1, "description": "issue or PR"},
                    "comment_id": {"type": "integer", "minimum": 1},
                    "head": {"type": "string", "description": "branch or owner:branch"},
                    "base": {"type": "string"},
                    "title": {"type": "string"},
                    "body": {"type": "string"},
                    "draft": {"type": "boolean"},
                    "labels": {"type": "array", "items": {"type": "string"}}
                },
                "required": ["operation", "repo"],
                "additionalProperties": false
            }),
            risk: RiskClass::OutwardWrite,
            transport: ToolTransport::Native,
        },
        Arc::new(handler),
    )
}

/// The approval text for a `github_write` call: the action, the repository,
/// the target, and everything that would be posted, exactly as sent. `None`
/// when the arguments are invalid; the call then fails without posting.
#[must_use]
pub fn github_write_preview(arguments: &Value) -> Option<String> {
    plan(arguments).ok().map(|request| request.preview())
}

type TokenSource = dyn Fn(&CancellationToken) -> Option<String> + Send + Sync;

struct GitHubWrite {
    transport: Arc<dyn Transport>,
    token: Arc<TokenSource>,
    max_output_bytes: usize,
}

impl ToolHandler for GitHubWrite {
    fn call(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<ToolOutput> {
        let request = plan(arguments)?;
        let Some(token) = (self.token)(cancellation) else {
            return Ok(ToolOutput::error(
                "GitHub write actions need a signed-in account. Run `gh auth login` or set \
                 GH_TOKEN, then retry.",
            ));
        };
        let (status, bytes) =
            self.transport
                .post(&request.url, &request.payload, &token, cancellation)?;
        drop(token);
        let output = match failure(status, &bytes) {
            Some(message) => ToolOutput::error(message),
            None => ToolOutput::text(render(&request, &bytes)),
        };
        Ok(ToolOutput {
            text: bounded_text(output.text, self.max_output_bytes),
            ..output
        })
    }
}

/// Sends one authenticated POST and returns the status and response body.
trait Transport: Send + Sync {
    fn post(
        &self,
        url: &Url,
        payload: &Value,
        token: &str,
        cancellation: &CancellationToken,
    ) -> Result<(StatusCode, Vec<u8>)>;
}

struct HttpTransport {
    limits: GitHubIssueLimits,
}

impl Transport for HttpTransport {
    fn post(
        &self,
        url: &Url,
        payload: &Value,
        token: &str,
        cancellation: &CancellationToken,
    ) -> Result<(StatusCode, Vec<u8>)> {
        let url = url.clone();
        let body = serde_json::to_vec(payload).context("GitHub request could not be encoded")?;
        let token = token.to_owned();
        let timeout = self.limits.timeout;
        let cancellation = cancellation.clone();
        thread::Builder::new()
            .name("crumb-github-write".to_owned())
            .spawn(move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .context("failed to start GitHub runtime")?;
                runtime.block_on(send(url, body, &token, timeout, &cancellation))
            })
            .context("failed to start GitHub worker")?
            .join()
            .map_err(|_| anyhow!("GitHub worker failed"))?
    }
}

async fn send(
    url: Url,
    body: Vec<u8>,
    token: &str,
    timeout: std::time::Duration,
    cancellation: &CancellationToken,
) -> Result<(StatusCode, Vec<u8>)> {
    let client = Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("crumb-cli")
        .build()
        .context("failed to construct GitHub client")?;
    let builder = client
        .post(url)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .bearer_auth(token)
        .body(body);
    let mut response = tokio::select! {
        result = builder.send() => result.context("GitHub request failed")?,
        () = cancellation.cancelled() => bail!("GitHub request cancelled"),
    };
    let status = response.status();
    let mut bytes = Vec::new();
    while let Some(chunk) = tokio::select! {
        result = response.chunk() => result.context("GitHub response failed")?,
        () = cancellation.cancelled() => bail!("GitHub request cancelled"),
    } {
        // The post already happened; an oversized answer is only cut short.
        let room = MAX_RESPONSE_BYTES.saturating_sub(bytes.len());
        bytes.extend_from_slice(&chunk[..chunk.len().min(room)]);
        if room <= chunk.len() {
            break;
        }
    }
    Ok((status, bytes))
}

/// One validated write: where it goes, what it sends, and how to show it.
#[derive(Debug)]
struct Request {
    operation: &'static str,
    repo: String,
    target: String,
    url: Url,
    payload: Value,
}

fn plan(arguments: &Value) -> Result<Request> {
    let operation = text(arguments, "operation")?
        .and_then(|name| OPERATIONS.into_iter().find(|known| *known == name))
        .context("operation must be one of create_pr, comment, reply, label")?;
    let (owner, name) = repository(arguments)?;
    let number = || {
        arguments
            .get("number")
            .and_then(Value::as_u64)
            .filter(|number| *number > 0)
            .with_context(|| format!("{operation} needs the issue or pull request number"))
    };
    let (segments, target, payload) = match operation {
        "create_pr" => {
            let head = head(text(arguments, "head")?.context("create_pr needs head")?)?;
            let base = git_ref(text(arguments, "base")?.context("create_pr needs base")?)?;
            let title = single_line(text(arguments, "title")?.context("create_pr needs title")?)?;
            let body = optional_body(arguments)?.unwrap_or_default();
            let draft = match arguments.get("draft") {
                None | Some(Value::Null) => false,
                Some(value) => value.as_bool().context("draft must be true or false")?,
            };
            (
                vec!["pulls".to_owned()],
                format!("new pull request {head} → {base}"),
                json!({"title": title, "head": head, "base": base, "body": body, "draft": draft}),
            )
        }
        "comment" => {
            let number = number()?;
            (
                vec![
                    "issues".to_owned(),
                    number.to_string(),
                    "comments".to_owned(),
                ],
                format!("issue or pull request #{number}"),
                json!({"body": required_body(arguments, operation)?}),
            )
        }
        "reply" => {
            let number = number()?;
            let comment = arguments
                .get("comment_id")
                .and_then(Value::as_u64)
                .filter(|id| *id > 0)
                .context("reply needs the review comment_id")?;
            (
                vec![
                    "pulls".to_owned(),
                    number.to_string(),
                    "comments".to_owned(),
                    comment.to_string(),
                    "replies".to_owned(),
                ],
                format!("pull request #{number}, review comment {comment}"),
                json!({"body": required_body(arguments, operation)?}),
            )
        }
        _ => {
            let number = number()?;
            (
                vec!["issues".to_owned(), number.to_string(), "labels".to_owned()],
                format!("issue or pull request #{number}"),
                json!({"labels": labels(arguments)?}),
            )
        }
    };
    let mut url = Url::parse("https://api.github.com/").context("GitHub API origin")?;
    url.path_segments_mut()
        .map_err(|()| anyhow!("GitHub API origin cannot take a path"))?
        .pop_if_empty()
        .extend(["repos", owner, name])
        .extend(segments);
    Ok(Request {
        operation,
        repo: format!("{owner}/{name}"),
        target,
        url,
        payload,
    })
}

/// `branch` or `owner:branch` for a pull request from a fork.
fn head(head: &str) -> Result<String> {
    match head.split_once(':') {
        Some((owner, branch)) if valid_slug(owner) => Ok(format!("{owner}:{}", git_ref(branch)?)),
        Some(_) => bail!("head must be a branch or owner:branch"),
        None => Ok(git_ref(head)?.to_owned()),
    }
}

fn single_line(title: &str) -> Result<String> {
    if title.len() > MAX_TITLE_BYTES {
        bail!("title is longer than {MAX_TITLE_BYTES} bytes");
    }
    if title
        .chars()
        .any(|character| character.is_control() || hidden(character))
    {
        bail!("title must be one line of visible text");
    }
    Ok(title.to_owned())
}

fn required_body(arguments: &Value, operation: &str) -> Result<String> {
    optional_body(arguments)?.with_context(|| format!("{operation} needs a body"))
}

/// The text to post, as shown to the user: line endings are normalised and
/// anything that would display differently from what GitHub receives
/// (terminal controls, direction overrides) is refused.
fn optional_body(arguments: &Value) -> Result<Option<String>> {
    let Some(body) = text(arguments, "body")? else {
        return Ok(None);
    };
    let body = body.replace("\r\n", "\n");
    if body.len() > MAX_BODY_BYTES {
        bail!("body is longer than {MAX_BODY_BYTES} bytes; shorten it");
    }
    if body.chars().any(|character| {
        (character.is_control() && !matches!(character, '\n' | '\t')) || hidden(character)
    }) {
        bail!("body may not contain control or text-direction characters");
    }
    Ok(Some(body))
}

/// Characters that change how surrounding text displays without showing.
fn hidden(character: char) -> bool {
    matches!(character, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}')
}

fn labels(arguments: &Value) -> Result<Vec<String>> {
    let labels = arguments
        .get("labels")
        .and_then(Value::as_array)
        .filter(|labels| !labels.is_empty())
        .context("label needs a non-empty labels list")?;
    if labels.len() > MAX_LABELS {
        bail!("at most {MAX_LABELS} labels at a time");
    }
    labels
        .iter()
        .map(|label| {
            let label = label.as_str().map(str::trim).unwrap_or_default();
            if label.is_empty() || label.len() > MAX_LABEL_BYTES {
                bail!("each label must be 1 to {MAX_LABEL_BYTES} bytes of text");
            }
            single_line(label)
        })
        .collect()
}

impl Request {
    fn preview(&self) -> String {
        let action = match self.operation {
            "create_pr" => "open a pull request",
            "comment" => "comment",
            "reply" => "reply to a review comment",
            _ => "add labels",
        };
        let mut preview = format!(
            "GitHub {action} as you\nrepo   {}\ntarget {}",
            self.repo, self.target
        );
        if let Some(title) = self.payload.get("title").and_then(Value::as_str) {
            let _ = write!(preview, "\ntitle  {title}");
        }
        if self.payload.get("draft") == Some(&Value::Bool(true)) {
            preview.push_str("\ndraft  yes");
        }
        if let Some(labels) = self.payload.get("labels").and_then(Value::as_array) {
            let names = labels
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", ");
            let _ = write!(preview, "\nlabels {names}");
        }
        if let Some(body) = self.payload.get("body").and_then(Value::as_str) {
            if body.is_empty() {
                preview.push_str("\nbody   (empty)");
            } else {
                preview.push_str("\nbody:");
                for line in body.lines() {
                    let _ = write!(preview, "\n  │ {line}");
                }
            }
        }
        preview
    }
}

/// A controlled message for a failed write, or `None` on success.
fn failure(status: StatusCode, bytes: &[u8]) -> Option<String> {
    if status.is_success() {
        return None;
    }
    let reason = match status {
        StatusCode::UNAUTHORIZED => {
            return Some(
                "GitHub authentication failed. Run `gh auth login`, then retry.".to_owned(),
            );
        }
        StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS => {
            "GitHub refused the request: the account or token may lack write access, or a rate \
             limit was hit"
        }
        StatusCode::NOT_FOUND => "Not found, or the signed-in account cannot write to it",
        StatusCode::UNPROCESSABLE_ENTITY => "GitHub rejected the request",
        _ => return Some(format!("GitHub API returned HTTP {}", status.as_u16())),
    };
    Some(match github_message(bytes) {
        Some(detail) => format!("{reason}: {detail}"),
        None => format!("{reason}."),
    })
}

/// GitHub's own explanation (`message` plus validation errors), bounded.
fn github_message(bytes: &[u8]) -> Option<String> {
    let value: Value = serde_json::from_slice(bytes).ok()?;
    let mut parts = Vec::new();
    if let Some(message) = value.get("message").and_then(Value::as_str) {
        parts.push(message.to_owned());
    }
    for error in value
        .get("errors")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if let Some(message) = error.get("message").and_then(Value::as_str) {
            parts.push(message.to_owned());
        }
    }
    let joined = parts.join("; ");
    (!joined.is_empty()).then(|| bounded_text(joined, 1024))
}

fn render(request: &Request, bytes: &[u8]) -> String {
    let value = serde_json::from_slice::<Value>(bytes).unwrap_or(Value::Null);
    let url = value.get("html_url").and_then(Value::as_str).unwrap_or("");
    match request.operation {
        "create_pr" => {
            let number = value.get("number").and_then(Value::as_u64).unwrap_or(0);
            format!("Opened pull request #{number} in {}: {url}", request.repo)
        }
        "comment" => format!("Commented on {} {}: {url}", request.repo, request.target),
        "reply" => format!("Replied in {} {}: {url}", request.repo, request.target),
        _ => {
            let names = value
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|label| label.get("name").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join(", ");
            format!(
                "Labels on {} {} are now: {names}",
                request.repo, request.target
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use crumb_agent::{
        AgentMode, ApprovalBroker, ApprovalDecision, ApprovalRequest, ConfiguredApprovals,
        DenyAllApprovals, ToolCallErrorKind,
    };

    use super::*;

    const SECRET: &str = "ghp_test-secret-never-shown";

    /// Records every request and answers with a fixed response; nothing
    /// leaves the process.
    struct FakeTransport {
        status: StatusCode,
        response: Value,
        sent: Mutex<Vec<(String, Value, String)>>,
    }

    impl Transport for FakeTransport {
        fn post(
            &self,
            url: &Url,
            payload: &Value,
            token: &str,
            _cancellation: &CancellationToken,
        ) -> Result<(StatusCode, Vec<u8>)> {
            self.sent.lock().expect("sent").push((
                url.to_string(),
                payload.clone(),
                token.to_owned(),
            ));
            Ok((self.status, serde_json::to_vec(&self.response)?))
        }
    }

    fn fixture(
        status: StatusCode,
        response: Value,
        token: Option<&'static str>,
    ) -> (ToolHost, Arc<FakeTransport>) {
        let transport = Arc::new(FakeTransport {
            status,
            response,
            sent: Mutex::new(Vec::new()),
        });
        let mut host = ToolHost::default();
        register(
            &mut host,
            GitHubWrite {
                transport: transport.clone(),
                token: Arc::new(move |_: &CancellationToken| token.map(str::to_owned)),
                max_output_bytes: 4096,
            },
        )
        .expect("registers");
        (host, transport)
    }

    /// Calls the tool the way an approved request runs.
    fn call(host: &ToolHost, arguments: &Value) -> ToolOutput {
        struct Approve;
        impl ApprovalBroker for Approve {
            fn decide(
                &self,
                _: &ApprovalRequest,
                _: &Value,
                _: &CancellationToken,
            ) -> ApprovalDecision {
                ApprovalDecision::AllowOnce
            }
        }
        host.call(
            GITHUB_WRITE,
            arguments,
            AgentMode::Auto,
            &Approve,
            &CancellationToken::default(),
        )
        .expect("call runs")
    }

    #[test]
    fn requests_map_to_fixed_write_endpoints() {
        let cases = [
            (
                json!({"operation":"create_pr","repo":"o/r","head":"me:feat/x","base":"main","title":"Add x","body":"Why\r\nHow","draft":true}),
                "https://api.github.com/repos/o/r/pulls",
                json!({"title":"Add x","head":"me:feat/x","base":"main","body":"Why\nHow","draft":true}),
            ),
            (
                json!({"operation":"comment","repo":"https://github.com/o/r","number":7,"body":"Thanks"}),
                "https://api.github.com/repos/o/r/issues/7/comments",
                json!({"body":"Thanks"}),
            ),
            (
                json!({"operation":"reply","repo":"o/r","number":7,"comment_id":99,"body":"Done"}),
                "https://api.github.com/repos/o/r/pulls/7/comments/99/replies",
                json!({"body":"Done"}),
            ),
            (
                json!({"operation":"label","repo":"o/r","number":7,"labels":["bug"," good first issue "]}),
                "https://api.github.com/repos/o/r/issues/7/labels",
                json!({"labels":["bug","good first issue"]}),
            ),
        ];
        for (arguments, url, payload) in cases {
            let request = plan(&arguments).expect("valid");
            assert_eq!(request.url.as_str(), url);
            assert_eq!(request.payload, payload);
        }
    }

    #[test]
    fn invalid_or_disguised_requests_are_refused() {
        for arguments in [
            json!({"operation":"merge","repo":"o/r"}),
            json!({"operation":"comment","repo":"o","number":1,"body":"x"}),
            json!({"operation":"comment","repo":"o/r","body":"x"}),
            json!({"operation":"comment","repo":"o/r","number":1}),
            json!({"operation":"comment","repo":"o/r","number":1,"body":"  "}),
            json!({"operation":"comment","repo":"o/r","number":1,"body":"ok\u{1b}[2Jhidden"}),
            json!({"operation":"comment","repo":"o/r","number":1,"body":"ok\u{202e}txt.exe"}),
            json!({"operation":"comment","repo":"o/r","number":1,"body":"x".repeat(MAX_BODY_BYTES + 1)}),
            json!({"operation":"reply","repo":"o/r","number":1,"body":"x"}),
            json!({"operation":"create_pr","repo":"o/r","head":"../x","base":"main","title":"t"}),
            json!({"operation":"create_pr","repo":"o/r","head":"a","base":"main","title":"two\nlines"}),
            json!({"operation":"create_pr","repo":"o/r","head":"a","base":"main"}),
            json!({"operation":"label","repo":"o/r","number":1,"labels":[]}),
            json!({"operation":"label","repo":"o/r","number":1,"labels":[3]}),
        ] {
            assert!(plan(&arguments).is_err(), "{arguments} must be refused");
            assert_eq!(github_write_preview(&arguments), None);
        }
    }

    #[test]
    fn preview_shows_repo_target_and_the_exact_text() {
        let preview = github_write_preview(&json!({
            "operation":"create_pr","repo":"o/r","head":"feat","base":"main",
            "title":"Add x","body":"First line\nSecond line","draft":true
        }))
        .expect("preview");
        assert_eq!(
            preview,
            "GitHub open a pull request as you\nrepo   o/r\ntarget new pull request feat → main\ntitle  Add x\ndraft  yes\nbody:\n  │ First line\n  │ Second line"
        );
        let labels = github_write_preview(
            &json!({"operation":"label","repo":"o/r","number":3,"labels":["bug","ui"]}),
        )
        .expect("preview");
        assert!(labels.contains("target issue or pull request #3"));
        assert!(labels.ends_with("labels bug, ui"));
    }

    #[test]
    fn writes_always_need_the_user_even_with_full_access() {
        let (host, transport) = fixture(StatusCode::CREATED, json!({}), Some(SECRET));
        let descriptor = host.descriptor(GITHUB_WRITE).expect("registered");
        assert_eq!(descriptor.risk, RiskClass::OutwardWrite);
        let policy = ConfiguredApprovals::new(std::iter::once(GITHUB_WRITE.to_owned()).collect())
            .with_mode(crumb_agent::ApprovalMode::FullAccess);
        for broker in [&policy as &dyn ApprovalBroker, &DenyAllApprovals] {
            let error = host
                .call(
                    GITHUB_WRITE,
                    &json!({"operation":"comment","repo":"o/r","number":1,"body":"hi"}),
                    AgentMode::Auto,
                    broker,
                    &CancellationToken::default(),
                )
                .expect_err("denied without the user");
            assert_eq!(error.kind, ToolCallErrorKind::Denied);
        }
        assert!(transport.sent.lock().expect("sent").is_empty());
    }

    #[test]
    fn approved_write_sends_the_token_only_to_the_transport() {
        let (host, transport) = fixture(
            StatusCode::CREATED,
            json!({"number":12,"html_url":"https://github.com/o/r/pull/12"}),
            Some(SECRET),
        );
        let output = call(
            &host,
            &json!({"operation":"create_pr","repo":"o/r","head":"feat","base":"main","title":"Add x"}),
        );
        assert!(!output.is_error);
        assert_eq!(
            output.text,
            "Opened pull request #12 in o/r: https://github.com/o/r/pull/12"
        );
        let sent = transport.sent.lock().expect("sent");
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, "https://api.github.com/repos/o/r/pulls");
        assert_eq!(sent[0].1["draft"], json!(false));
        assert_eq!(sent[0].1["body"], json!(""));
        assert_eq!(sent[0].2, SECRET);
        assert!(!output.text.contains(SECRET));
    }

    #[test]
    fn missing_credentials_post_nothing() {
        let (host, transport) = fixture(StatusCode::CREATED, json!({}), None);
        let output = call(
            &host,
            &json!({"operation":"comment","repo":"o/r","number":1,"body":"hi"}),
        );
        assert!(output.is_error);
        assert!(output.text.contains("gh auth login"));
        assert!(transport.sent.lock().expect("sent").is_empty());
    }

    #[test]
    fn github_errors_are_reported_with_its_reason() {
        let (host, _) = fixture(
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({"message":"Validation Failed","errors":[{"message":"A pull request already exists for o:feat."}]}),
            Some(SECRET),
        );
        let output = call(
            &host,
            &json!({"operation":"create_pr","repo":"o/r","head":"feat","base":"main","title":"t"}),
        );
        assert!(output.is_error);
        assert_eq!(
            output.text,
            "GitHub rejected the request: Validation Failed; A pull request already exists for o:feat."
        );
        assert_eq!(
            failure(StatusCode::UNAUTHORIZED, b""),
            Some("GitHub authentication failed. Run `gh auth login`, then retry.".to_owned())
        );
        assert_eq!(
            failure(StatusCode::NOT_FOUND, b"not json"),
            Some("Not found, or the signed-in account cannot write to it.".to_owned())
        );
        assert_eq!(
            failure(StatusCode::BAD_GATEWAY, b""),
            Some("GitHub API returned HTTP 502".to_owned())
        );
    }

    #[test]
    fn labels_and_comments_render_what_github_returned() {
        let (host, _) = fixture(
            StatusCode::OK,
            json!([{"name":"bug"},{"name":"ui"}]),
            Some(SECRET),
        );
        let output = call(
            &host,
            &json!({"operation":"label","repo":"o/r","number":4,"labels":["ui"]}),
        );
        assert_eq!(
            output.text,
            "Labels on o/r issue or pull request #4 are now: bug, ui"
        );
        let (host, _) = fixture(
            StatusCode::CREATED,
            json!({"html_url":"https://github.com/o/r/pull/4#discussion_r9"}),
            Some(SECRET),
        );
        let output = call(
            &host,
            &json!({"operation":"reply","repo":"o/r","number":4,"comment_id":8,"body":"Fixed"}),
        );
        assert_eq!(
            output.text,
            "Replied in o/r pull request #4, review comment 8: https://github.com/o/r/pull/4#discussion_r9"
        );
    }
}
