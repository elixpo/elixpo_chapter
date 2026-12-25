//! The `chat/` model provider: chat.elixpo's `OpenAI`-compatible
//! `/chat/completions`, charged to the signed-in person's credits.
//!
//! Requests go through the same `OpenAI` chat-completions client as every
//! other native provider, with redirects turned off so the token cannot be
//! sent anywhere else. Errors are reworded for chat.elixpo: 401 signs out,
//! 402 is "out of credits", "needs a higher plan" or "spending limit" by
//! its code, 413 "too large", 429 "rate limited", and 502 or another 5xx
//! (`upstream_error`) "the model provider failed". Only a 401 before the
//! answer starts signs out; an error inside the stream is a failed answer,
//! whatever its code says.

use std::sync::Arc;

use anyhow::{Context, Result, bail};
use crumb_agent::ProviderConfig;
use crumb_auth::SecretString;
use crumb_llm::{
    ChatRequest, ChatStream, EmbeddingRequest, EmbeddingResponse, LlmProvider, ModelInfo,
    ProviderError, ProviderFuture,
};
use crumb_pollinations::{PollinationsConfig, PollinationsProvider};
use url::Url;

use super::{
    ChatOrigin, NEEDS_SIGN_IN_FOR_MODELS, PROVIDER_ID, SIGN_IN_AGAIN, TokenStore, cached_plan,
};

/// The chat client appends `/v1/chat/completions` to this.
const PROVIDER_ROOT: &str = "/api/crumb";

/// The native provider for `chat/`, when `name` and the configured base URL
/// are chat.elixpo's. `None` leaves any other provider, including one the
/// person named `chat` themselves, to the ordinary path.
pub(crate) fn native_provider(
    name: &str,
    settings: &ProviderConfig,
) -> Result<Option<Arc<dyn LlmProvider>>> {
    let origin = ChatOrigin::production();
    if name != PROVIDER_ID || !Url::parse(&settings.base_url).is_ok_and(|url| origin.allows(&url)) {
        return Ok(None);
    }
    let store = TokenStore::default_store()?;
    let token = store.load()?.context(NEEDS_SIGN_IN_FOR_MODELS)?;
    let plan = cached_plan(store.dir());
    let forget: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        let _ = store.forget();
    });
    build(&origin, &token, settings, forget, plan).map(Some)
}

/// Builds the provider for `origin`. `forget` deletes the token after a 401.
pub(crate) fn build(
    origin: &ChatOrigin,
    token: &SecretString,
    settings: &ProviderConfig,
    forget: Arc<dyn Fn() + Send + Sync>,
    plan: Option<String>,
) -> Result<Arc<dyn LlmProvider>> {
    let root = format!("{}{PROVIDER_ROOT}", origin.serialized());
    let endpoint = Url::parse(&format!("{root}/v1/chat/completions"))?;
    if !origin.allows(&endpoint) {
        bail!(
            "Crumb sends the chat.elixpo token only to {}",
            origin.serialized()
        );
    }
    let mut client = PollinationsConfig::new(token.expose())?.with_base_url(root)?;
    client.follow_redirects = false;
    // chat.elixpo relays upstream SSE as written: an error inside the
    // stream, or a stream without `[DONE]`, is a failed answer.
    client.strict_stream = true;
    crate::agent_runtime::apply_client_settings(&mut client, settings);
    Ok(Arc::new(ChatProvider {
        inner: PollinationsProvider::new(client)?,
        forget,
        plan,
    }))
}

struct ChatProvider {
    inner: PollinationsProvider,
    forget: Arc<dyn Fn() + Send + Sync>,
    plan: Option<String>,
}

impl ChatProvider {
    fn reword(&self, error: &ProviderError) -> ProviderError {
        if http_status(&error.message) == Some(401) {
            (self.forget)();
        }
        map_error(error, self.plan.as_deref())
    }
}

impl LlmProvider for ChatProvider {
    fn name(&self) -> &'static str {
        "chat.elixpo"
    }

    fn list_models(&self) -> ProviderFuture<'_, Vec<ModelInfo>> {
        Box::pin(async move {
            self.inner
                .list_models()
                .await
                .map_err(|error| self.reword(&error))
        })
    }

    fn chat_stream(&self, request: ChatRequest) -> ProviderFuture<'_, Box<dyn ChatStream>> {
        Box::pin(async move {
            self.inner
                .chat_stream(request)
                .await
                .map_err(|error| self.reword(&error))
        })
    }

    fn embeddings(&self, request: EmbeddingRequest) -> ProviderFuture<'_, EmbeddingResponse> {
        Box::pin(async move {
            self.inner
                .embeddings(request)
                .await
                .map_err(|error| self.reword(&error))
        })
    }
}

/// The HTTP status in a chat client error such as "… failed with HTTP 402
/// Payment Required".
fn http_status(message: &str) -> Option<u16> {
    let (_, rest) = message.split_once("HTTP ")?;
    rest.get(..3)?.parse().ok()
}

/// Rewords a chat client error for chat.elixpo. `plan` is the plan name
/// from the last `/me`, if Crumb has one.
pub(crate) fn map_error(error: &ProviderError, plan: Option<&str>) -> ProviderError {
    let message = match http_status(&error.message) {
        Some(401) => SIGN_IN_AGAIN.to_owned(),
        Some(402) if error.message.contains("(upgrade_required)") => {
            let plan = plan.map_or_else(String::new, |plan| format!(" than {plan}"));
            format!(
                "This chat.elixpo model needs a higher plan{plan}. Choose another chat/ model \
                 with /model, or upgrade on chat.elixpo."
            )
        }
        Some(402) if error.message.contains("(credit_limit)") => {
            "This key's spending limit is reached. Ask whoever issued it for a higher limit, \
             or choose another model with /model."
                .to_owned()
        }
        Some(402) => {
            let plan = plan.map_or_else(String::new, |plan| format!(" on the {plan} plan"));
            format!(
                "You are out of chat.elixpo credits{plan} (credits held for calls still running \
                 count too). Daily credits renew each day; until then, add credits on \
                 chat.elixpo or choose another model with /model."
            )
        }
        Some(413) => "This request is too large for chat.elixpo (4 MiB at most). Run /compact \
                      or start a new session, then try again."
            .to_owned(),
        Some(429) => "chat.elixpo is rate limiting this sign-in (120 requests a minute). Crumb \
                      already waited and retried; wait a minute, then try again."
            .to_owned(),
        // `upstream_error`: the provider behind chat.elixpo failed. Never a
        // sign-out.
        Some(500..=599) => "chat.elixpo's model provider failed; try again in a moment.".to_owned(),
        _ => error.message.replace("Pollinations", "chat.elixpo"),
    };
    ProviderError::new(error.kind, message, error.retryable)
}
