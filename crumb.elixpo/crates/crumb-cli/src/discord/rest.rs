//! The Discord REST calls Crumb makes, over the workspace's reqwest client:
//! the bot's identity and Gateway URL, the reads the agent tools and inbound
//! turns need, posting, DMs, interaction answers and command registration.
//! `bridge::RestBridge` puts them behind the synchronous traits the tools
//! and the inbound service use.
//!
//! Every request carries `Authorization: Bot <token>` as a sensitive header
//! and Discord's required `DiscordBot (url, version)` User-Agent. A 429 is
//! waited out (up to [`MAX_RATE_LIMIT_WAIT`], [`MAX_RETRIES`] times). Errors
//! never contain the token.

use std::fmt;
use std::time::Duration;

use reqwest::Method;
use reqwest::header::{AUTHORIZATION, HeaderMap, HeaderValue, RETRY_AFTER};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use zeroize::Zeroizing;

use super::BotToken;

/// Discord's REST API, version 10.
const API_BASE: &str = "https://discord.com/api/v10";
/// The longest rate-limit wait Crumb sits through before giving up.
const MAX_RATE_LIMIT_WAIT: Duration = Duration::from_mins(1);
/// How many times one request is retried after a 429.
const MAX_RETRIES: u32 = 3;
/// How long one request may take.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

/// The application flag set when Message Content is enabled.
const GATEWAY_MESSAGE_CONTENT: u64 = 1 << 18;
/// The same, for apps under the 100-server line that have not been verified.
const GATEWAY_MESSAGE_CONTENT_LIMITED: u64 = 1 << 19;

/// The User-Agent Discord asks bots to send.
pub(crate) fn user_agent() -> String {
    format!(
        "DiscordBot (https://github.com/elixpo/crumb.elixpo, {})",
        env!("CARGO_PKG_VERSION")
    )
}

/// Why a REST call failed. None of these carry the token.
#[derive(Debug)]
pub(crate) enum RestError {
    /// Discord rejected the token (401).
    Unauthorized,
    /// Still rate limited after waiting, or asked to wait too long.
    RateLimited(Duration),
    /// Any other unsuccessful status.
    Status(u16),
    /// The request did not reach Discord or its answer was cut off.
    Network(String),
    /// Discord answered with something Crumb could not read.
    Decode,
}

impl fmt::Display for RestError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unauthorized => formatter.write_str(
                "Discord rejected the bot token; copy a new one from the Developer Portal (Bot → Reset Token) and run `crumb discord login`",
            ),
            Self::RateLimited(wait) => write!(
                formatter,
                "Discord is rate limiting this bot; try again in {} s",
                wait.as_secs().max(1)
            ),
            Self::Status(status) => write!(formatter, "Discord answered HTTP {status}"),
            Self::Network(reason) => write!(formatter, "could not reach Discord: {reason}"),
            Self::Decode => formatter.write_str("Discord sent an answer Crumb could not read"),
        }
    }
}

impl std::error::Error for RestError {}

/// The bot's own user.
#[derive(Clone, Debug, Deserialize)]
pub(crate) struct BotUser {
    pub id: String,
    pub username: String,
    #[serde(default)]
    pub global_name: Option<String>,
}

impl BotUser {
    /// The display name, or the username when there is none.
    pub(crate) fn display_name(&self) -> &str {
        self.global_name
            .as_deref()
            .filter(|name| !name.trim().is_empty())
            .unwrap_or(&self.username)
    }
}

/// `GET /gateway/bot`: where to connect and how many new sessions are left.
#[derive(Clone, Debug, Deserialize)]
pub(crate) struct GatewayBot {
    pub url: String,
    pub session_start_limit: SessionStartLimit,
}

/// How many IDENTIFYs the bot may still send before the limit resets.
#[derive(Clone, Copy, Debug, Deserialize)]
pub(crate) struct SessionStartLimit {
    pub remaining: u32,
    /// Milliseconds until `remaining` resets.
    pub reset_after: u64,
}

/// A server the bot is in.
#[derive(Clone, Debug, Deserialize)]
pub(crate) struct Guild {
    pub id: String,
    pub name: String,
}

/// `GET /applications/@me`.
#[derive(Clone, Debug, Deserialize)]
pub(crate) struct Application {
    pub id: String,
    #[serde(default)]
    pub flags: u64,
}

impl Application {
    /// Whether the Message Content intent is switched on for this app.
    pub(crate) fn message_content_enabled(&self) -> bool {
        self.flags & (GATEWAY_MESSAGE_CONTENT | GATEWAY_MESSAGE_CONTENT_LIMITED) != 0
    }
}

#[derive(Debug, Default, Deserialize)]
struct RateLimitBody {
    #[serde(default)]
    retry_after: Option<f64>,
}

/// A REST client authorised as one bot.
pub(crate) struct Rest {
    client: reqwest::Client,
    token: BotToken,
    /// [`API_BASE`], or a local fake in tests.
    base: String,
}

impl fmt::Debug for Rest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Rest")
            .field("token", &self.token)
            .finish_non_exhaustive()
    }
}

impl Rest {
    /// Builds a client for `token`.
    ///
    /// # Errors
    ///
    /// Fails when the HTTP client cannot be built.
    pub(crate) fn new(token: BotToken) -> Result<Self, RestError> {
        let client = reqwest::Client::builder()
            .user_agent(user_agent())
            .timeout(REQUEST_TIMEOUT)
            .build()
            .map_err(|error| RestError::Network(error.to_string()))?;
        Ok(Self {
            client,
            token,
            base: API_BASE.to_owned(),
        })
    }

    /// A client that talks to `base` instead of Discord, for tests.
    #[cfg(test)]
    pub(crate) fn with_base(token: BotToken, base: &str) -> Result<Self, RestError> {
        let mut rest = Self::new(token)?;
        base.trim_end_matches('/').clone_into(&mut rest.base);
        Ok(rest)
    }

    /// `GET /users/@me`: checks the token and names the bot.
    pub(crate) async fn current_user(&self) -> Result<BotUser, RestError> {
        self.get("/users/@me").await
    }

    /// `GET /gateway/bot`.
    pub(crate) async fn gateway_bot(&self) -> Result<GatewayBot, RestError> {
        self.get("/gateway/bot").await
    }

    /// `GET /users/@me/guilds`: the servers the bot is in (the first 200).
    pub(crate) async fn guilds(&self) -> Result<Vec<Guild>, RestError> {
        self.get("/users/@me/guilds").await
    }

    /// `GET /applications/@me`.
    pub(crate) async fn application(&self) -> Result<Application, RestError> {
        self.get("/applications/@me").await
    }

    async fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T, RestError> {
        let (status, value) = self.call(Method::GET, path, &[], None).await?;
        success(status)?;
        serde_json::from_value(value).map_err(|_| RestError::Decode)
    }

    /// One request with the bot's authorization. A 429 is waited out and a
    /// 401 is an error; any other status is returned with the JSON body
    /// (`Null` when there is none), for the caller to judge.
    pub(crate) async fn call(
        &self,
        method: Method,
        path: &str,
        query: &[(&'static str, String)],
        body: Option<&Value>,
    ) -> Result<(u16, Value), RestError> {
        let mut retries = 0;
        loop {
            let header = Zeroizing::new(format!("Bot {}", self.token.expose()));
            let mut authorization =
                HeaderValue::from_str(&header).map_err(|_| RestError::Unauthorized)?;
            authorization.set_sensitive(true);
            let mut url = reqwest::Url::parse(&format!("{}{path}", self.base))
                .map_err(|_| RestError::Network("bad request path".to_owned()))?;
            if !query.is_empty() {
                url.query_pairs_mut()
                    .extend_pairs(query.iter().map(|(key, value)| (*key, value.as_str())));
            }
            let mut request = self
                .client
                .request(method.clone(), url)
                .header(AUTHORIZATION, authorization);
            if let Some(body) = body {
                request = request.json(body);
            }
            let response = request
                .send()
                .await
                .map_err(|error| RestError::Network(error.without_url().to_string()))?;
            let status = response.status().as_u16();
            if status == 429 {
                let header = retry_after_header(response.headers());
                let body = response.json::<RateLimitBody>().await.unwrap_or_default();
                let wait = retry_after(body.retry_after, header);
                if retries >= MAX_RETRIES || wait > MAX_RATE_LIMIT_WAIT {
                    return Err(RestError::RateLimited(wait));
                }
                retries += 1;
                tokio::time::sleep(wait).await;
                continue;
            }
            if status == 401 {
                return Err(RestError::Unauthorized);
            }
            let bytes = response
                .bytes()
                .await
                .map_err(|error| RestError::Network(error.without_url().to_string()))?;
            let value = if bytes.is_empty() {
                Value::Null
            } else {
                serde_json::from_slice(&bytes).unwrap_or(Value::Null)
            };
            return Ok((status, value));
        }
    }

    /// A request that must succeed; its JSON answer.
    pub(crate) async fn send(
        &self,
        method: Method,
        path: &str,
        query: &[(&'static str, String)],
        body: Option<&Value>,
    ) -> Result<Value, RestError> {
        let (status, value) = self.call(method, path, query, body).await?;
        success(status)?;
        Ok(value)
    }
}

/// `Ok` for a 2xx status.
fn success(status: u16) -> Result<(), RestError> {
    if (200..300).contains(&status) {
        Ok(())
    } else {
        Err(RestError::Status(status))
    }
}

fn retry_after_header(headers: &HeaderMap) -> Option<f64> {
    headers
        .get(RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<f64>().ok())
}

/// How long a 429 asks to wait: the body's `retry_after` (seconds, with
/// fractions), else the `Retry-After` header, else one second.
fn retry_after(body: Option<f64>, header: Option<f64>) -> Duration {
    body.or(header)
        .filter(|seconds| seconds.is_finite() && *seconds >= 0.0)
        .and_then(|seconds| Duration::try_from_secs_f64(seconds).ok())
        .unwrap_or(Duration::from_secs(1))
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::{Application, BotUser, Rest, RestError, retry_after, user_agent};
    use crate::discord::BotToken;

    #[test]
    fn rate_limit_waits_prefer_the_body() {
        assert_eq!(
            retry_after(Some(1.5), Some(9.0)),
            Duration::from_millis(1500)
        );
        assert_eq!(retry_after(None, Some(2.0)), Duration::from_secs(2));
        assert_eq!(retry_after(None, None), Duration::from_secs(1));
        assert_eq!(retry_after(Some(f64::NAN), None), Duration::from_secs(1));
        assert_eq!(retry_after(Some(-3.0), None), Duration::from_secs(1));
    }

    #[test]
    fn user_agent_names_the_project_and_version() {
        assert_eq!(
            user_agent(),
            format!(
                "DiscordBot (https://github.com/elixpo/crumb.elixpo, {})",
                env!("CARGO_PKG_VERSION")
            )
        );
    }

    #[test]
    fn message_content_flag_is_read() {
        let app = |flags| Application {
            id: "1".to_owned(),
            flags,
        };
        assert!(app(1 << 18).message_content_enabled());
        assert!(app(1 << 19).message_content_enabled());
        assert!(!app(1 << 12).message_content_enabled());
    }

    #[test]
    fn display_name_falls_back_to_the_username() {
        let user: BotUser =
            serde_json::from_str(r#"{"id":"1","username":"crumb","global_name":null,"bot":true}"#)
                .expect("user");
        assert_eq!(user.display_name(), "crumb");
    }

    #[test]
    fn debug_and_errors_hide_the_token() {
        let rest =
            Rest::new(BotToken::parse("secret.token.value").expect("token")).expect("client");
        assert!(!format!("{rest:?}").contains("secret"));
        assert!(!RestError::Unauthorized.to_string().contains("secret"));
    }
}
