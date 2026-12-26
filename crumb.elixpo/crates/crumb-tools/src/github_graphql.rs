//! Read-only GitHub GraphQL queries for Crumb's own commands.
//!
//! Review-thread resolution state is only available through GraphQL, which
//! GitHub does not serve anonymously. Credentials come from the same place as
//! the `github` tool (`GH_TOKEN`, `GITHUB_TOKEN`, or the `gh` CLI login) and
//! never appear in errors or results.

use std::thread;

use anyhow::{Context, Result, anyhow, bail};
use crumb_agent::CancellationToken;
use reqwest::Client;
use serde_json::{Value, json};

use crate::github::{GitHubIssueLimits, github_token};
use crate::github_read::status_message;

const GRAPHQL_URL: &str = "https://api.github.com/graphql";
const MAX_ERROR_CHARS: usize = 300;

/// Runs one GraphQL query against GitHub and returns its `data` object.
///
/// The query runs on its own thread with a bounded response size, the
/// configured timeout, and no redirects. `cancellation` stops it early.
///
/// # Errors
///
/// Returns an error when no GitHub sign-in is available, the request fails or
/// is cancelled, the response is too large or not JSON, or GitHub reports
/// errors without any data.
pub fn github_graphql(
    query: &str,
    variables: &Value,
    limits: GitHubIssueLimits,
    cancellation: &CancellationToken,
) -> Result<Value> {
    if limits.timeout.is_zero() || limits.max_output_bytes == 0 {
        bail!("GitHub limits must be positive");
    }
    let body = json!({ "query": query, "variables": variables });
    let cancellation = cancellation.clone();
    thread::Builder::new()
        .name("crumb-github-graphql".to_owned())
        .spawn(move || {
            let token = github_token(&cancellation).context(
                "GitHub sign-in is needed to read review threads. Run `gh auth login` or set \
                 GH_TOKEN, then retry.",
            )?;
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .context("failed to start GitHub runtime")?;
            let bytes = runtime.block_on(post(&body, &token, limits, &cancellation));
            drop(token);
            graphql_data(&bytes?)
        })
        .context("failed to start GitHub worker")?
        .join()
        .map_err(|_| anyhow!("GitHub worker failed"))?
}

async fn post(
    body: &Value,
    token: &str,
    limits: GitHubIssueLimits,
    cancellation: &CancellationToken,
) -> Result<Vec<u8>> {
    let client = Client::builder()
        .timeout(limits.timeout)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("crumb-cli")
        .build()
        .context("failed to construct GitHub client")?;
    let request = client
        .post(GRAPHQL_URL)
        .bearer_auth(token)
        .header(reqwest::header::ACCEPT, "application/json")
        .json(body);
    let mut response = tokio::select! {
        result = request.send() => result.context("GitHub request failed")?,
        () = cancellation.cancelled() => bail!("GitHub request cancelled"),
    };
    if let Some(message) = status_message(response.status(), true) {
        bail!(message);
    }
    let limit = limits.max_output_bytes.saturating_mul(8).max(256 * 1024);
    let mut bytes = Vec::new();
    while let Some(chunk) = tokio::select! {
        result = response.chunk() => result.context("GitHub response failed")?,
        () = cancellation.cancelled() => bail!("GitHub request cancelled"),
    } {
        if bytes.len().saturating_add(chunk.len()) > limit {
            bail!("GitHub response exceeded the configured size limit");
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// The `data` object of a GraphQL response. GitHub answers HTTP 200 even for
/// query errors, so an `errors` list without data becomes an error here.
fn graphql_data(bytes: &[u8]) -> Result<Value> {
    let mut response: Value =
        serde_json::from_slice(bytes).context("GitHub returned invalid JSON")?;
    let data = response.get_mut("data").map(Value::take);
    match data {
        Some(data) if !data.is_null() => Ok(data),
        _ => {
            let message = response
                .pointer("/errors/0/message")
                .and_then(Value::as_str)
                .unwrap_or("no data in the response");
            let message = message
                .chars()
                .filter(|character| !character.is_control())
                .take(MAX_ERROR_CHARS)
                .collect::<String>();
            bail!("GitHub GraphQL query failed: {message}")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::graphql_data;
    use serde_json::json;

    #[test]
    fn data_is_returned_and_errors_without_data_are_refused() {
        let ok = graphql_data(br#"{"data":{"repository":{"name":"r"}}}"#).expect("data");
        assert_eq!(ok, json!({"repository": {"name": "r"}}));

        let error = graphql_data(
            br#"{"data":null,"errors":[{"message":"Could not resolve to a PullRequest\u001b[2J"}]}"#,
        )
        .expect_err("errors");
        let text = error.to_string();
        assert!(
            text.contains("Could not resolve to a PullRequest"),
            "{text}"
        );
        assert!(!text.contains('\u{1b}'), "{text}");

        assert!(graphql_data(b"not json").is_err());
        assert!(graphql_data(br#"{"errors":[]}"#).is_err());
    }
}
