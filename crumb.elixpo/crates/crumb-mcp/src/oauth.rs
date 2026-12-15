//! Standard MCP authorization (OAuth 2.1) for remote MCP servers.
//!
//! Sign-in runs only from an explicit command. It discovers the server's
//! authorization server through its protected-resource metadata (RFC 9728),
//! registers Crumb (dynamic client registration, RFC 7591, or a client ID
//! metadata document), and completes an authorization code flow with PKCE
//! through a loopback redirect (RFC 8252), binding tokens to the server with
//! resource indicators (RFC 8707).
//!
//! Grants live in the OS credential store and are refreshed transparently.
//! Tokens never appear in configuration, prompts, logs or diagnostics, and
//! errors never echo provider responses.

use std::collections::BTreeMap;
use std::fmt;
use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use crumb_auth::{CredentialStore, OsCredentialStore, SecretString};
use reqwest::blocking::{Client, RequestBuilder, Response};
use reqwest::header::{ACCEPT, CONTENT_TYPE, WWW_AUTHENTICATE};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use url::Url;

use crate::http_client::PROTOCOL_VERSION;

/// Diagnostic for a server whose sign-in is missing, expired or revoked.
pub const SIGN_IN_REQUIRED: &str = "external MCP sign-in required";

/// Client ID metadata document Crumb publishes for servers that accept one.
pub const CLIENT_METADATA_URL: &str = "https://crumb.elixpo.com/oauth/client-metadata.json";

const KEYRING_SERVICE: &str = "crumb.elixpo";
const KEYRING_PREFIX: &str = "mcp-oauth:";
const RESPONSE_LIMIT: usize = 64 * 1024;
const REQUEST_HEAD_LIMIT: usize = 8 * 1024;
const HTTP_TIMEOUT: Duration = Duration::from_secs(20);
const REFRESH_MARGIN_SECONDS: u64 = 60;

const SIGNED_IN_PAGE: &str = "<!doctype html><meta charset=utf-8><title>Crumb</title>\
<body style=\"font-family:system-ui,sans-serif;margin:4rem auto;max-width:32rem\">\
<h1>Signed in</h1><p>You can close this tab and return to Crumb.</p>";
const FAILED_PAGE: &str = "<!doctype html><meta charset=utf-8><title>Crumb</title>\
<body style=\"font-family:system-ui,sans-serif;margin:4rem auto;max-width:32rem\">\
<h1>Sign-in did not finish</h1><p>Return to Crumb and try again.</p>";

/// How Crumb authenticates to the token endpoint.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientAuth {
    /// Public client: only `client_id` is sent.
    #[default]
    None,
    ClientSecretPost,
    ClientSecretBasic,
}

/// One server's stored sign-in. Serialized only into the OS credential store.
#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
pub struct OAuthGrant {
    /// Canonical server URL; the storage key.
    pub resource: String,
    /// Resource indicator sent to the authorization server.
    pub resource_indicator: String,
    pub issuer: String,
    pub token_endpoint: String,
    pub client_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_secret: Option<String>,
    #[serde(default)]
    pub client_auth: ClientAuth,
    pub access_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    /// Unix seconds after which the access token is no longer valid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
}

impl fmt::Debug for OAuthGrant {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("OAuthGrant")
            .field("resource", &self.resource)
            .field("issuer", &self.issuer)
            .field("expires_at", &self.expires_at)
            .finish_non_exhaustive()
    }
}

/// Persistence for sign-ins, keyed by canonical server URL.
pub trait OAuthTokenStore: Send + Sync {
    /// Loads the sign-in for `resource`, if any.
    ///
    /// # Errors
    ///
    /// Returns an error when the credential store is unavailable.
    fn load(&self, resource: &str) -> Result<Option<OAuthGrant>>;

    /// Saves or replaces a sign-in.
    ///
    /// # Errors
    ///
    /// Returns an error when the credential store is unavailable.
    fn save(&self, grant: &OAuthGrant) -> Result<()>;

    /// Removes the sign-in for `resource`; `true` when one existed.
    ///
    /// # Errors
    ///
    /// Returns an error when the credential store is unavailable.
    fn delete(&self, resource: &str) -> Result<bool>;
}

/// Sign-ins in the operating system's credential store.
#[derive(Clone, Copy, Debug, Default)]
pub struct KeyringTokenStore;

impl KeyringTokenStore {
    fn entry(resource: &str) -> Result<OsCredentialStore> {
        OsCredentialStore::named(KEYRING_SERVICE, &format!("{KEYRING_PREFIX}{resource}"))
            .map_err(|_| anyhow!("MCP sign-in storage is unavailable"))
    }
}

impl OAuthTokenStore for KeyringTokenStore {
    fn load(&self, resource: &str) -> Result<Option<OAuthGrant>> {
        let stored = Self::entry(resource)?
            .get()
            .map_err(|_| anyhow!("MCP sign-in storage is unavailable"))?;
        Ok(stored.and_then(|secret| decode_grant(resource, secret.expose())))
    }

    fn save(&self, grant: &OAuthGrant) -> Result<()> {
        let encoded = SecretString::new(serde_json::to_string(grant)?);
        Self::entry(&grant.resource)?
            .set(&encoded)
            .map_err(|_| anyhow!("MCP sign-in storage is unavailable"))
    }

    fn delete(&self, resource: &str) -> Result<bool> {
        Self::entry(resource)?
            .delete()
            .map_err(|_| anyhow!("MCP sign-in storage is unavailable"))
    }
}

/// In-memory sign-ins for tests and embedders without a keychain.
#[derive(Debug, Default)]
pub struct MemoryTokenStore {
    grants: Mutex<BTreeMap<String, String>>,
}

impl OAuthTokenStore for MemoryTokenStore {
    fn load(&self, resource: &str) -> Result<Option<OAuthGrant>> {
        let grants = self
            .grants
            .lock()
            .map_err(|_| anyhow!("MCP sign-in storage is unavailable"))?;
        Ok(grants
            .get(resource)
            .and_then(|encoded| decode_grant(resource, encoded)))
    }

    fn save(&self, grant: &OAuthGrant) -> Result<()> {
        self.grants
            .lock()
            .map_err(|_| anyhow!("MCP sign-in storage is unavailable"))?
            .insert(grant.resource.clone(), serde_json::to_string(grant)?);
        Ok(())
    }

    fn delete(&self, resource: &str) -> Result<bool> {
        Ok(self
            .grants
            .lock()
            .map_err(|_| anyhow!("MCP sign-in storage is unavailable"))?
            .remove(resource)
            .is_some())
    }
}

/// A stored grant for a different URL is treated as no sign-in at all.
fn decode_grant(resource: &str, encoded: &str) -> Option<OAuthGrant> {
    serde_json::from_str::<OAuthGrant>(encoded)
        .ok()
        .filter(|grant| grant.resource == resource)
}

/// Normalizes a server URL into the identifier sign-ins are stored under:
/// lowercase scheme and host, no fragment, no lone trailing slash.
///
/// # Errors
///
/// Returns an error for invalid URLs and anything but HTTPS (or HTTP on a
/// loopback host, for local development).
pub fn canonical_resource(server_url: &str) -> Result<String> {
    let mut url = Url::parse(server_url).context("MCP server URL is invalid")?;
    ensure_secure(&url)?;
    url.set_fragment(None);
    let mut text = url.to_string();
    if url.path() == "/" && url.query().is_none() {
        text.pop();
    }
    Ok(text)
}

fn ensure_secure(url: &Url) -> Result<()> {
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
        || !url.username().is_empty()
        || url.password().is_some()
    {
        bail!("MCP authorization URLs must use HTTPS");
    }
    Ok(())
}

fn now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

/// Supplies a valid access token for one server, refreshing it when it is
/// about to expire or the server rejects it.
pub struct OAuthBearer {
    store: Arc<dyn OAuthTokenStore>,
    client: Client,
    grant: Mutex<OAuthGrant>,
}

impl OAuthBearer {
    /// Loads the stored sign-in for `server_url`.
    ///
    /// # Errors
    ///
    /// Returns [`SIGN_IN_REQUIRED`] when there is no sign-in, or an error when
    /// the credential store is unavailable.
    pub fn load(server_url: &str, store: Arc<dyn OAuthTokenStore>) -> Result<Self> {
        let resource = canonical_resource(server_url)?;
        let grant = store.load(&resource)?.context(SIGN_IN_REQUIRED)?;
        Ok(Self {
            store,
            client: http_client()?,
            grant: Mutex::new(grant),
        })
    }

    /// Returns the current access token, refreshing it first when it expires
    /// within a minute.
    ///
    /// # Errors
    ///
    /// Returns [`SIGN_IN_REQUIRED`] when the token cannot be refreshed.
    pub fn token(&self) -> Result<SecretString> {
        let mut grant = self.lock()?;
        let expiring = grant
            .expires_at
            .is_some_and(|at| now_seconds().saturating_add(REFRESH_MARGIN_SECONDS) >= at);
        if expiring && grant.refresh_token.is_some() {
            self.refresh_grant(&mut grant)?;
        }
        Ok(SecretString::new(grant.access_token.clone()))
    }

    /// Forces a refresh after the server rejected the current token.
    ///
    /// # Errors
    ///
    /// Returns [`SIGN_IN_REQUIRED`] when there is no refresh token or the
    /// authorization server rejects it.
    pub fn refresh(&self) -> Result<SecretString> {
        let mut grant = self.lock()?;
        self.refresh_grant(&mut grant)?;
        Ok(SecretString::new(grant.access_token.clone()))
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, OAuthGrant>> {
        self.grant
            .lock()
            .map_err(|_| anyhow!("MCP sign-in state is unavailable"))
    }

    fn refresh_grant(&self, grant: &mut OAuthGrant) -> Result<()> {
        let refresh_token = grant.refresh_token.clone().context(SIGN_IN_REQUIRED)?;
        let endpoint = Url::parse(&grant.token_endpoint).context(SIGN_IN_REQUIRED)?;
        let client = RegisteredClient {
            id: grant.client_id.clone(),
            secret: grant.client_secret.clone(),
            auth: grant.client_auth,
        };
        let tokens = request_tokens(
            &self.client,
            &endpoint,
            &client,
            vec![
                ("grant_type", "refresh_token".to_owned()),
                ("refresh_token", refresh_token),
                ("resource", grant.resource_indicator.clone()),
            ],
        )?;
        grant.access_token = tokens.access_token;
        if tokens.refresh_token.is_some() {
            grant.refresh_token = tokens.refresh_token;
        }
        grant.expires_at = tokens.expires_at;
        if tokens.scope.is_some() {
            grant.scope = tokens.scope;
        }
        self.store.save(grant)
    }
}

/// What `login` needs to know besides the server URL.
pub struct LoginRequest<'a> {
    pub server_url: &'a str,
    /// Scopes to request; empty uses what the server asks for.
    pub scopes: &'a [String],
    /// Client ID for servers that accept a client ID metadata document.
    pub client_metadata_url: &'a str,
    /// How long to wait for the browser to come back.
    pub timeout: Duration,
}

/// Non-secret summary of a completed sign-in.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LoginOutcome {
    pub issuer: String,
    pub scope: Option<String>,
}

/// Signs in to one MCP server through the user's browser and stores the
/// grant. `open_browser` receives the authorization URL; it should open it
/// and also show it, in case no browser starts.
///
/// # Errors
///
/// Returns an error when discovery, registration, the browser step or the
/// token exchange fails. Errors never include provider responses.
pub fn login(
    request: &LoginRequest<'_>,
    store: &dyn OAuthTokenStore,
    open_browser: &mut dyn FnMut(&str),
) -> Result<LoginOutcome> {
    let resource = canonical_resource(request.server_url)?;
    let server_url = Url::parse(&resource).context("MCP server URL is invalid")?;
    let client = http_client()?;
    let challenge = probe(&client, &server_url)?;
    let protected = protected_resource(&client, &server_url, &resource, &challenge)?;
    let metadata = authorization_server(&client, &protected.authorization_server)?;
    let listener =
        TcpListener::bind(("127.0.0.1", 0)).context("could not open a local sign-in listener")?;
    let port = listener
        .local_addr()
        .context("could not open a local sign-in listener")?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");
    let registered = register(
        &client,
        &metadata,
        &redirect_uri,
        request.client_metadata_url,
    )?;
    let scope = requested_scope(request.scopes, &challenge, &protected);
    let verifier = random_token(48)?;
    let state = random_token(24)?;
    let authorize = authorization_url(&AuthorizationParameters {
        metadata: &metadata,
        client_id: &registered.id,
        redirect_uri: &redirect_uri,
        scope: scope.as_deref(),
        state: &state,
        challenge: &pkce_challenge(&verifier),
        resource: &protected.resource_indicator,
    });
    open_browser(authorize.as_str());
    let callback = wait_for_callback(&listener, Instant::now() + request.timeout)?;
    let code = verified_code(&callback, &state, &metadata)?;
    let tokens = request_tokens(
        &client,
        &metadata.token_endpoint,
        &registered,
        vec![
            ("grant_type", "authorization_code".to_owned()),
            ("code", code),
            ("redirect_uri", redirect_uri),
            ("code_verifier", verifier),
            ("resource", protected.resource_indicator.clone()),
        ],
    )?;
    let grant = OAuthGrant {
        resource,
        resource_indicator: protected.resource_indicator,
        issuer: metadata.issuer.clone(),
        token_endpoint: metadata.token_endpoint.to_string(),
        client_id: registered.id,
        client_secret: registered.secret,
        client_auth: registered.auth,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expires_at: tokens.expires_at,
        scope: tokens.scope.or(scope),
    };
    store.save(&grant)?;
    Ok(LoginOutcome {
        issuer: grant.issuer,
        scope: grant.scope,
    })
}

fn http_client() -> Result<Client> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(HTTP_TIMEOUT)
        .build()
        .context("MCP authorization HTTP client is unavailable")
}

fn read_limited(response: Response) -> Result<Vec<u8>> {
    let mut body = Vec::new();
    response
        .take(u64::try_from(RESPONSE_LIMIT)?.saturating_add(1))
        .read_to_end(&mut body)
        .context("MCP authorization response failed")?;
    if body.len() > RESPONSE_LIMIT {
        bail!("MCP authorization response exceeded the byte limit");
    }
    Ok(body)
}

/// Fetches a metadata document; `None` when this location has none.
fn get_json(client: &Client, url: &Url) -> Result<Option<Value>> {
    ensure_secure(url)?;
    let Ok(response) = client
        .get(url.clone())
        .header(ACCEPT, "application/json")
        .send()
    else {
        return Ok(None);
    };
    if !response.status().is_success() {
        return Ok(None);
    }
    Ok(serde_json::from_slice(&read_limited(response)?).ok())
}

/// Parameters of a `WWW-Authenticate: Bearer` challenge that matter here.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct BearerChallenge {
    pub resource_metadata: Option<String>,
    pub scope: Option<String>,
}

/// Parses the Bearer challenge of a `WWW-Authenticate` header. Parameters
/// after a following scheme are ignored.
pub(crate) fn parse_bearer_challenge(header: &str) -> Option<BearerChallenge> {
    let lower = header.to_ascii_lowercase();
    let start = lower
        .match_indices("bearer")
        .map(|(index, _)| index)
        .find(|&index| {
            let before = lower[..index].chars().next_back();
            let after = lower[index + 6..].chars().next();
            before.is_none_or(|c| c == ',' || c.is_whitespace())
                && after.is_none_or(char::is_whitespace)
        })?;
    let mut rest = &header[start + 6..];
    let mut challenge = BearerChallenge::default();
    loop {
        rest = rest.trim_start_matches(|c: char| c == ',' || c.is_whitespace());
        let Some(equals) = rest.find('=') else { break };
        let key = rest[..equals].trim();
        if key.is_empty() || key.contains(|c: char| c == ',' || c.is_whitespace()) {
            break;
        }
        rest = &rest[equals + 1..];
        let value = if let Some(quoted) = rest.strip_prefix('"') {
            let (text, consumed) = unquote(quoted)?;
            rest = &quoted[consumed..];
            text
        } else {
            let end = rest.find(',').unwrap_or(rest.len());
            let text = rest[..end].trim().to_owned();
            rest = &rest[end..];
            text
        };
        match key.to_ascii_lowercase().as_str() {
            "resource_metadata" => challenge.resource_metadata = Some(value),
            "scope" => challenge.scope = Some(value),
            _ => {}
        }
    }
    Some(challenge)
}

/// Reads a quoted-string body; returns the text and the bytes consumed,
/// including the closing quote.
fn unquote(quoted: &str) -> Option<(String, usize)> {
    let mut text = String::new();
    let mut escaped = false;
    for (index, character) in quoted.char_indices() {
        if escaped {
            text.push(character);
            escaped = false;
        } else if character == '\\' {
            escaped = true;
        } else if character == '"' {
            return Some((text, index + 1));
        } else {
            text.push(character);
        }
    }
    None
}

/// Sends an unauthenticated `initialize` to learn how the server wants
/// clients to sign in.
fn probe(client: &Client, server_url: &Url) -> Result<BearerChallenge> {
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "crumb", "version": env!("CARGO_PKG_VERSION")}
        }
    });
    let response = client
        .post(server_url.clone())
        .header(ACCEPT, "application/json, text/event-stream")
        .header(CONTENT_TYPE, "application/json")
        .header("mcp-protocol-version", PROTOCOL_VERSION)
        .body(body.to_string())
        .send()
        .map_err(|_| anyhow!("MCP server is unreachable"))?;
    if response.status().is_success() {
        bail!("this MCP server does not require sign-in");
    }
    Ok(response
        .headers()
        .get(WWW_AUTHENTICATE)
        .and_then(|value| value.to_str().ok())
        .and_then(parse_bearer_challenge)
        .unwrap_or_default())
}

/// Well-known locations for `name` derived from `url`: the path-inserted
/// form first, then the origin.
fn well_known(url: &Url, name: &str) -> Vec<Url> {
    let origin = url.origin().ascii_serialization();
    let path = url.path().trim_end_matches('/');
    let mut candidates = Vec::new();
    if !path.is_empty() {
        candidates.push(format!("{origin}/.well-known/{name}{path}"));
    }
    candidates.push(format!("{origin}/.well-known/{name}"));
    candidates
        .into_iter()
        .filter_map(|candidate| Url::parse(&candidate).ok())
        .collect()
}

struct ProtectedResource {
    resource_indicator: String,
    authorization_server: Url,
    scopes: Vec<String>,
}

fn protected_resource(
    client: &Client,
    server_url: &Url,
    resource: &str,
    challenge: &BearerChallenge,
) -> Result<ProtectedResource> {
    let mut candidates = Vec::new();
    if let Some(location) = &challenge.resource_metadata {
        candidates.push(Url::parse(location).context("MCP resource metadata URL is invalid")?);
    }
    candidates.extend(well_known(server_url, "oauth-protected-resource"));
    for candidate in candidates {
        if let Some(document) = get_json(client, &candidate)? {
            return parse_protected_resource(&document, server_url, resource);
        }
    }
    bail!("this MCP server does not publish sign-in metadata")
}

fn parse_protected_resource(
    document: &Value,
    server_url: &Url,
    resource: &str,
) -> Result<ProtectedResource> {
    let resource_indicator = match document.get("resource").and_then(Value::as_str) {
        Some(advertised) => {
            let advertised = canonical_resource(advertised)?;
            let same_origin =
                Url::parse(&advertised).is_ok_and(|url| url.origin() == server_url.origin());
            if !same_origin || !resource.starts_with(&advertised) {
                bail!("MCP resource metadata names a different server");
            }
            advertised
        }
        None => resource.to_owned(),
    };
    let authorization_server = document
        .get("authorization_servers")
        .and_then(Value::as_array)
        .and_then(|servers| servers.iter().find_map(Value::as_str))
        .context("MCP resource metadata names no authorization server")?;
    let authorization_server =
        Url::parse(authorization_server).context("MCP authorization server URL is invalid")?;
    ensure_secure(&authorization_server)?;
    Ok(ProtectedResource {
        resource_indicator,
        authorization_server,
        scopes: string_array(document.get("scopes_supported")),
    })
}

fn string_array(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

struct ServerMetadata {
    issuer: String,
    authorization_endpoint: Url,
    token_endpoint: Url,
    registration_endpoint: Option<Url>,
    accepts_client_metadata: bool,
    sends_issuer: bool,
}

fn authorization_server(client: &Client, issuer: &Url) -> Result<ServerMetadata> {
    let origin = issuer.origin().ascii_serialization();
    let path = issuer.path().trim_end_matches('/');
    let mut candidates = vec![
        format!("{origin}/.well-known/oauth-authorization-server{path}"),
        format!("{origin}/.well-known/openid-configuration{path}"),
    ];
    if !path.is_empty() {
        candidates.push(format!("{origin}{path}/.well-known/openid-configuration"));
    }
    for candidate in candidates {
        let Ok(url) = Url::parse(&candidate) else {
            continue;
        };
        if let Some(document) = get_json(client, &url)? {
            return parse_server_metadata(&document, issuer);
        }
    }
    bail!("the MCP authorization server publishes no metadata")
}

fn parse_server_metadata(document: &Value, issuer: &Url) -> Result<ServerMetadata> {
    let advertised = document
        .get("issuer")
        .and_then(Value::as_str)
        .context("MCP authorization server metadata is malformed")?;
    if advertised.trim_end_matches('/') != issuer.as_str().trim_end_matches('/') {
        bail!("MCP authorization server metadata names a different issuer");
    }
    let endpoint = |name: &str| -> Result<Option<Url>> {
        document
            .get(name)
            .and_then(Value::as_str)
            .map(|value| {
                let url = Url::parse(value).context("MCP authorization endpoint is invalid")?;
                ensure_secure(&url)?;
                Ok(url)
            })
            .transpose()
    };
    let supports_s256 = string_array(document.get("code_challenge_methods_supported"))
        .iter()
        .any(|method| method == "S256");
    if !supports_s256 {
        bail!("the MCP authorization server does not support PKCE");
    }
    Ok(ServerMetadata {
        issuer: advertised.to_owned(),
        authorization_endpoint: endpoint("authorization_endpoint")?
            .context("MCP authorization server metadata is malformed")?,
        token_endpoint: endpoint("token_endpoint")?
            .context("MCP authorization server metadata is malformed")?,
        registration_endpoint: endpoint("registration_endpoint")?,
        accepts_client_metadata: document
            .get("client_id_metadata_document_supported")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        sends_issuer: document
            .get("authorization_response_iss_parameter_supported")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

struct RegisteredClient {
    id: String,
    secret: Option<String>,
    auth: ClientAuth,
}

/// Registers Crumb for this sign-in. Dynamic registration is tried first
/// because it binds the exact loopback redirect; a client ID metadata
/// document is the fallback.
fn register(
    client: &Client,
    metadata: &ServerMetadata,
    redirect_uri: &str,
    client_metadata_url: &str,
) -> Result<RegisteredClient> {
    if let Some(endpoint) = &metadata.registration_endpoint
        && let Some(registered) = register_dynamically(client, endpoint, redirect_uri)?
    {
        return Ok(registered);
    }
    if metadata.accepts_client_metadata {
        return Ok(RegisteredClient {
            id: client_metadata_url.to_owned(),
            secret: None,
            auth: ClientAuth::None,
        });
    }
    if metadata.registration_endpoint.is_some() {
        bail!("the MCP authorization server refused to register Crumb");
    }
    bail!("this MCP server needs a pre-registered app, which Crumb does not support yet")
}

fn register_dynamically(
    client: &Client,
    endpoint: &Url,
    redirect_uri: &str,
) -> Result<Option<RegisteredClient>> {
    let body = json!({
        "client_name": "Crumb",
        "client_uri": "https://crumb.elixpo.com",
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
        "software_id": "crumb",
        "software_version": env!("CARGO_PKG_VERSION"),
    });
    let Ok(response) = client
        .post(endpoint.clone())
        .header(ACCEPT, "application/json")
        .json(&body)
        .send()
    else {
        return Ok(None);
    };
    if !response.status().is_success() {
        return Ok(None);
    }
    let document: Value = serde_json::from_slice(&read_limited(response)?)
        .context("MCP client registration response is malformed")?;
    let id = document
        .get("client_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .context("MCP client registration response is malformed")?;
    let secret = document
        .get("client_secret")
        .and_then(Value::as_str)
        .filter(|secret| !secret.is_empty())
        .map(str::to_owned);
    let method = document
        .get("token_endpoint_auth_method")
        .and_then(Value::as_str);
    let auth = match (&secret, method) {
        (None, _) => ClientAuth::None,
        (Some(_), Some("client_secret_basic")) => ClientAuth::ClientSecretBasic,
        (Some(_), _) => ClientAuth::ClientSecretPost,
    };
    Ok(Some(RegisteredClient {
        id: id.to_owned(),
        secret,
        auth,
    }))
}

fn requested_scope(
    configured: &[String],
    challenge: &BearerChallenge,
    protected: &ProtectedResource,
) -> Option<String> {
    if !configured.is_empty() {
        return Some(configured.join(" "));
    }
    if let Some(scope) = challenge.scope.as_ref().filter(|scope| !scope.is_empty()) {
        return Some(scope.clone());
    }
    (!protected.scopes.is_empty()).then(|| protected.scopes.join(" "))
}

fn random_token(bytes: usize) -> Result<String> {
    let mut buffer = vec![0_u8; bytes];
    getrandom::fill(&mut buffer).map_err(|_| anyhow!("secure randomness is unavailable"))?;
    Ok(URL_SAFE_NO_PAD.encode(buffer))
}

fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

struct AuthorizationParameters<'a> {
    metadata: &'a ServerMetadata,
    client_id: &'a str,
    redirect_uri: &'a str,
    scope: Option<&'a str>,
    state: &'a str,
    challenge: &'a str,
    resource: &'a str,
}

fn authorization_url(parameters: &AuthorizationParameters<'_>) -> Url {
    let mut url = parameters.metadata.authorization_endpoint.clone();
    {
        let mut query = url.query_pairs_mut();
        query
            .append_pair("response_type", "code")
            .append_pair("client_id", parameters.client_id)
            .append_pair("redirect_uri", parameters.redirect_uri)
            .append_pair("state", parameters.state)
            .append_pair("code_challenge", parameters.challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("resource", parameters.resource);
        if let Some(scope) = parameters.scope {
            query.append_pair("scope", scope);
        }
    }
    url
}

/// Waits for the browser to return to the loopback redirect and answers it
/// with a short page. Requests for other paths are answered and ignored.
fn wait_for_callback(
    listener: &TcpListener,
    deadline: Instant,
) -> Result<BTreeMap<String, String>> {
    listener
        .set_nonblocking(true)
        .context("the local sign-in listener failed")?;
    loop {
        if Instant::now() >= deadline {
            bail!("MCP sign-in timed out");
        }
        match listener.accept() {
            Ok((mut stream, _)) => {
                if let Some(parameters) = handle_callback(&mut stream) {
                    return Ok(parameters);
                }
            }
            Err(error) if error.kind() == ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(50));
            }
            Err(_) => bail!("the local sign-in listener failed"),
        }
    }
}

fn handle_callback(stream: &mut TcpStream) -> Option<BTreeMap<String, String>> {
    stream.set_nonblocking(false).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
    let target = read_request_target(stream)?;
    let Ok(url) = Url::parse(&format!("http://127.0.0.1{target}")) else {
        respond(stream, "400 Bad Request", FAILED_PAGE);
        return None;
    };
    if url.path() != "/callback" {
        respond(stream, "404 Not Found", FAILED_PAGE);
        return None;
    }
    let parameters: BTreeMap<String, String> = url
        .query_pairs()
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    let page = if parameters.contains_key("code") {
        SIGNED_IN_PAGE
    } else {
        FAILED_PAGE
    };
    respond(stream, "200 OK", page);
    Some(parameters)
}

fn read_request_target(stream: &mut TcpStream) -> Option<String> {
    let mut head = Vec::new();
    let mut chunk = [0_u8; 1024];
    while !head.windows(4).any(|window| window == b"\r\n\r\n") {
        let read = stream.read(&mut chunk).ok()?;
        if read == 0 {
            break;
        }
        head.extend_from_slice(&chunk[..read]);
        if head.len() > REQUEST_HEAD_LIMIT {
            return None;
        }
    }
    let line = std::str::from_utf8(&head).ok()?.lines().next()?;
    let mut parts = line.split(' ');
    let method = parts.next()?;
    let target = parts.next()?;
    (method == "GET" && target.starts_with('/')).then(|| target.to_owned())
}

fn respond(stream: &mut TcpStream, status: &str, body: &str) {
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\n\
         Content-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.flush();
}

/// Checks the browser's answer: no error, the state Crumb sent, and the
/// expected issuer (RFC 9207) when the server reports one.
fn verified_code(
    callback: &BTreeMap<String, String>,
    state: &str,
    metadata: &ServerMetadata,
) -> Result<String> {
    if callback.contains_key("error") {
        bail!("MCP sign-in was declined or failed");
    }
    if callback.get("state").map(String::as_str) != Some(state) {
        bail!("MCP sign-in response is invalid");
    }
    let issuer_matches = callback
        .get("iss")
        .map_or(!metadata.sends_issuer, |issuer| {
            issuer.trim_end_matches('/') == metadata.issuer.trim_end_matches('/')
        });
    if !issuer_matches {
        bail!("MCP sign-in response is invalid");
    }
    callback
        .get("code")
        .filter(|code| !code.is_empty())
        .cloned()
        .context("MCP sign-in response is invalid")
}

struct TokenResponse {
    access_token: String,
    refresh_token: Option<String>,
    expires_at: Option<u64>,
    scope: Option<String>,
}

fn with_client_auth(
    request: RequestBuilder,
    form: &mut Vec<(&'static str, String)>,
    client: &RegisteredClient,
) -> RequestBuilder {
    match (client.auth, &client.secret) {
        (ClientAuth::ClientSecretBasic, Some(secret)) => {
            request.basic_auth(&client.id, Some(secret))
        }
        (ClientAuth::ClientSecretPost, Some(secret)) => {
            form.push(("client_id", client.id.clone()));
            form.push(("client_secret", secret.clone()));
            request
        }
        _ => {
            form.push(("client_id", client.id.clone()));
            request
        }
    }
}

fn request_tokens(
    http: &Client,
    endpoint: &Url,
    client: &RegisteredClient,
    mut form: Vec<(&'static str, String)>,
) -> Result<TokenResponse> {
    ensure_secure(endpoint)?;
    let request = http
        .post(endpoint.clone())
        .header(ACCEPT, "application/json");
    let request = with_client_auth(request, &mut form, client);
    let response = request
        .form(&form)
        .send()
        .map_err(|_| anyhow!("MCP token request failed"))?;
    let status = response.status();
    let body = read_limited(response)?;
    let document: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    if !status.is_success() {
        if document.get("error").and_then(Value::as_str) == Some("invalid_grant") {
            bail!(SIGN_IN_REQUIRED);
        }
        bail!("MCP token request was rejected");
    }
    parse_token_response(&document)
}

fn parse_token_response(document: &Value) -> Result<TokenResponse> {
    let access_token = document
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty())
        .context("MCP token response is malformed")?;
    if let Some(kind) = document.get("token_type").and_then(Value::as_str)
        && !kind.eq_ignore_ascii_case("bearer")
    {
        bail!("MCP token response is malformed");
    }
    let text = |name: &str| {
        document
            .get(name)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    Ok(TokenResponse {
        access_token: access_token.to_owned(),
        refresh_token: text("refresh_token"),
        expires_at: document
            .get("expires_in")
            .and_then(Value::as_u64)
            .map(|seconds| now_seconds().saturating_add(seconds)),
        scope: text("scope"),
    })
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::*;

    #[test]
    fn bearer_challenges_yield_metadata_and_scope() {
        let parsed = parse_bearer_challenge(
            r#"Bearer realm="mcp", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", scope="read write""#,
        )
        .expect("challenge");
        assert_eq!(
            parsed.resource_metadata.as_deref(),
            Some("https://mcp.example.com/.well-known/oauth-protected-resource/mcp")
        );
        assert_eq!(parsed.scope.as_deref(), Some("read write"));

        let unquoted =
            parse_bearer_challenge("bearer error=invalid_token, scope=mcp").expect("challenge");
        assert_eq!(unquoted.scope.as_deref(), Some("mcp"));

        let mixed =
            parse_bearer_challenge(r#"Basic realm="x", Bearer scope="a\"b""#).expect("challenge");
        assert_eq!(mixed.scope.as_deref(), Some("a\"b"));

        assert!(parse_bearer_challenge("Basic realm=\"x\"").is_none());
        assert!(parse_bearer_challenge("Bearerish token=1").is_none());
    }

    #[test]
    fn resources_are_canonical_and_https_only() {
        assert_eq!(
            canonical_resource("HTTPS://MCP.Example.com/").expect("canonical"),
            "https://mcp.example.com"
        );
        assert_eq!(
            canonical_resource("https://mcp.example.com/mcp#x").expect("canonical"),
            "https://mcp.example.com/mcp"
        );
        assert!(canonical_resource("http://mcp.example.com/mcp").is_err());
        assert!(canonical_resource("https://user:secret@mcp.example.com/").is_err());
        assert!(canonical_resource("http://127.0.0.1:9000/mcp").is_ok());
    }

    #[test]
    fn foreign_resource_metadata_is_rejected() {
        let server = Url::parse("https://mcp.example.com/mcp").expect("url");
        let foreign = json!({
            "resource": "https://evil.example.net/mcp",
            "authorization_servers": ["https://auth.example.com"]
        });
        assert!(
            parse_protected_resource(&foreign, &server, "https://mcp.example.com/mcp").is_err()
        );
        let origin = json!({
            "resource": "https://mcp.example.com",
            "authorization_servers": ["https://auth.example.com"]
        });
        let parsed = parse_protected_resource(&origin, &server, "https://mcp.example.com/mcp")
            .expect("an origin-wide resource covers its paths");
        assert_eq!(parsed.resource_indicator, "https://mcp.example.com");
    }

    #[test]
    fn servers_without_pkce_are_refused() {
        let issuer = Url::parse("https://auth.example.com").expect("url");
        let metadata = json!({
            "issuer": "https://auth.example.com",
            "authorization_endpoint": "https://auth.example.com/authorize",
            "token_endpoint": "https://auth.example.com/token"
        });
        let error = parse_server_metadata(&metadata, &issuer)
            .err()
            .expect("PKCE is required");
        assert!(error.to_string().contains("PKCE"));
    }

    #[test]
    fn grants_never_print_tokens() {
        let grant = sample_grant("https://mcp.example.com/mcp", Some(1));
        let printed = format!("{grant:?}");
        assert!(!printed.contains("access-secret"));
        assert!(!printed.contains("refresh-secret"));
    }

    #[test]
    fn stored_grants_for_other_urls_are_ignored() {
        let store = MemoryTokenStore::default();
        store
            .save(&sample_grant("https://mcp.example.com/mcp", None))
            .expect("save");
        assert!(
            store
                .load("https://mcp.example.com/mcp")
                .expect("load")
                .is_some()
        );
        assert!(
            store
                .load("https://mcp.example.com/other")
                .expect("load")
                .is_none()
        );
        assert!(store.delete("https://mcp.example.com/mcp").expect("delete"));
        assert!(!store.delete("https://mcp.example.com/mcp").expect("delete"));
    }

    #[test]
    fn sign_in_runs_discovery_registration_pkce_and_refresh() {
        let fixture = AuthFixture::start(true);
        let store = Arc::new(MemoryTokenStore::default());
        let outcome = login(
            &LoginRequest {
                server_url: &fixture.mcp_url(),
                scopes: &[],
                client_metadata_url: CLIENT_METADATA_URL,
                timeout: Duration::from_secs(10),
            },
            store.as_ref(),
            &mut |authorize| fixture.approve(authorize),
        )
        .expect("sign-in succeeds");
        assert_eq!(outcome.issuer, fixture.origin());
        assert_eq!(outcome.scope.as_deref(), Some("mcp:read"));

        let resource = canonical_resource(&fixture.mcp_url()).expect("canonical");
        let grant = store.load(&resource).expect("load").expect("stored");
        assert_eq!(grant.access_token, "access-1");
        assert_eq!(grant.client_id, "dynamic-client");
        assert_eq!(grant.resource_indicator, resource);

        let bearer =
            OAuthBearer::load(&fixture.mcp_url(), store.clone()).expect("bearer loads grant");
        assert_eq!(bearer.token().expect("token").expose(), "access-1");
        assert_eq!(bearer.refresh().expect("refresh").expose(), "access-2");
        let refreshed = store.load(&resource).expect("load").expect("stored");
        assert_eq!(refreshed.access_token, "access-2");
        assert_eq!(refreshed.refresh_token.as_deref(), Some("refresh-2"));
        assert!(fixture.verifier_matched.load(Ordering::Acquire));
    }

    #[test]
    fn client_metadata_documents_are_used_without_registration() {
        let fixture = AuthFixture::start(false);
        let store = MemoryTokenStore::default();
        login(
            &LoginRequest {
                server_url: &fixture.mcp_url(),
                scopes: &["custom".to_owned()],
                client_metadata_url: CLIENT_METADATA_URL,
                timeout: Duration::from_secs(10),
            },
            &store,
            &mut |authorize| fixture.approve(authorize),
        )
        .expect("sign-in succeeds");
        let grant = store
            .load(&canonical_resource(&fixture.mcp_url()).expect("canonical"))
            .expect("load")
            .expect("stored");
        assert_eq!(grant.client_id, CLIENT_METADATA_URL);
        assert_eq!(grant.scope.as_deref(), Some("custom"));
    }

    #[test]
    fn a_forged_state_is_rejected() {
        let fixture = AuthFixture::start(true);
        let store = MemoryTokenStore::default();
        let error = login(
            &LoginRequest {
                server_url: &fixture.mcp_url(),
                scopes: &[],
                client_metadata_url: CLIENT_METADATA_URL,
                timeout: Duration::from_secs(10),
            },
            &store,
            &mut |authorize| fixture.approve_with_state(authorize, Some("forged")),
        )
        .expect_err("a forged state fails");
        assert!(error.to_string().contains("invalid"));
        assert!(
            store
                .load(&canonical_resource(&fixture.mcp_url()).expect("canonical"))
                .expect("load")
                .is_none()
        );
    }

    fn sample_grant(resource: &str, expires_at: Option<u64>) -> OAuthGrant {
        OAuthGrant {
            resource: resource.to_owned(),
            resource_indicator: resource.to_owned(),
            issuer: "https://auth.example.com".to_owned(),
            token_endpoint: "https://auth.example.com/token".to_owned(),
            client_id: "client".to_owned(),
            client_secret: None,
            client_auth: ClientAuth::None,
            access_token: "access-secret".to_owned(),
            refresh_token: Some("refresh-secret".to_owned()),
            expires_at,
            scope: None,
        }
    }

    /// One loopback server playing the MCP server, its resource metadata and
    /// the authorization server, with or without dynamic registration.
    struct AuthFixture {
        address: String,
        challenge: Arc<Mutex<Option<String>>>,
        verifier_matched: Arc<AtomicBool>,
        stopped: Arc<AtomicBool>,
        worker: Option<thread::JoinHandle<()>>,
    }

    impl AuthFixture {
        fn start(dynamic_registration: bool) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").expect("fixture listener");
            listener.set_nonblocking(true).expect("nonblocking");
            let address = listener.local_addr().expect("address").to_string();
            let challenge = Arc::new(Mutex::new(None));
            let verifier_matched = Arc::new(AtomicBool::new(false));
            let stopped = Arc::new(AtomicBool::new(false));
            let state = FixtureState {
                origin: format!("http://{address}"),
                dynamic_registration,
                challenge: Arc::clone(&challenge),
                verifier_matched: Arc::clone(&verifier_matched),
            };
            let worker_stopped = Arc::clone(&stopped);
            let worker = thread::spawn(move || {
                while !worker_stopped.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((mut stream, _)) => state.serve(&mut stream),
                        Err(error) if error.kind() == ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(2));
                        }
                        Err(_) => break,
                    }
                }
            });
            Self {
                address,
                challenge,
                verifier_matched,
                stopped,
                worker: Some(worker),
            }
        }

        fn origin(&self) -> String {
            format!("http://{}", self.address)
        }

        fn mcp_url(&self) -> String {
            format!("{}/mcp", self.origin())
        }

        fn approve(&self, authorize: &str) {
            self.approve_with_state(authorize, None);
        }

        /// Plays the browser: checks the authorization request, then returns
        /// to the loopback redirect with a code.
        fn approve_with_state(&self, authorize: &str, forged_state: Option<&str>) {
            let url = Url::parse(authorize).expect("authorization URL");
            let query: BTreeMap<String, String> = url
                .query_pairs()
                .map(|(key, value)| (key.into_owned(), value.into_owned()))
                .collect();
            assert_eq!(query["response_type"], "code");
            assert_eq!(query["code_challenge_method"], "S256");
            assert_eq!(query["resource"], self.mcp_url());
            *self.challenge.lock().expect("challenge") = Some(query["code_challenge"].clone());
            let state = forged_state.unwrap_or(&query["state"]).to_owned();
            let redirect = Url::parse(&query["redirect_uri"]).expect("redirect");
            let target = format!("/callback?code=the-code&state={state}");
            let port = redirect.port().expect("loopback port");
            thread::spawn(move || {
                let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("callback");
                write!(stream, "GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
                    .expect("callback request");
                let mut page = String::new();
                let _ = stream.read_to_string(&mut page);
            });
        }
    }

    impl Drop for AuthFixture {
        fn drop(&mut self) {
            self.stopped.store(true, Ordering::Release);
            let _ = TcpStream::connect(&self.address);
            if let Some(worker) = self.worker.take() {
                let _ = worker.join();
            }
        }
    }

    struct FixtureState {
        origin: String,
        dynamic_registration: bool,
        challenge: Arc<Mutex<Option<String>>>,
        verifier_matched: Arc<AtomicBool>,
    }

    impl FixtureState {
        fn serve(&self, stream: &mut TcpStream) {
            stream.set_nonblocking(false).expect("blocking");
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .expect("timeout");
            let Some((line, body)) = read_fixture_request(stream) else {
                return;
            };
            let origin = &self.origin;
            let (status, extra, payload) = match line.as_str() {
                "POST /mcp" => (
                    "401 Unauthorized",
                    format!(
                        "WWW-Authenticate: Bearer resource_metadata=\"{origin}/.well-known/oauth-protected-resource/mcp\", scope=\"mcp:read\"\r\n"
                    ),
                    String::new(),
                ),
                "GET /.well-known/oauth-protected-resource/mcp" => (
                    "200 OK",
                    String::new(),
                    json!({"resource": format!("{origin}/mcp"), "authorization_servers": [origin]})
                        .to_string(),
                ),
                "GET /.well-known/oauth-authorization-server" => {
                    let mut metadata = json!({
                        "issuer": origin,
                        "authorization_endpoint": format!("{origin}/authorize"),
                        "token_endpoint": format!("{origin}/token"),
                        "code_challenge_methods_supported": ["S256"],
                        "client_id_metadata_document_supported": true
                    });
                    if self.dynamic_registration {
                        metadata["registration_endpoint"] = json!(format!("{origin}/register"));
                    }
                    ("200 OK", String::new(), metadata.to_string())
                }
                "POST /register" => (
                    "201 Created",
                    String::new(),
                    json!({"client_id": "dynamic-client"}).to_string(),
                ),
                "POST /token" => ("200 OK", String::new(), self.token(&body)),
                _ => ("404 Not Found", String::new(), String::new()),
            };
            let _ = write!(
                stream,
                "HTTP/1.1 {status}\r\n{extra}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                payload.len()
            );
        }

        fn token(&self, body: &str) -> String {
            let form: BTreeMap<String, String> = url::form_urlencoded::parse(body.as_bytes())
                .map(|(key, value)| (key.into_owned(), value.into_owned()))
                .collect();
            if form.get("grant_type").map(String::as_str) == Some("refresh_token") {
                assert_eq!(form["refresh_token"], "refresh-1");
                return json!({"access_token": "access-2", "token_type": "Bearer", "refresh_token": "refresh-2", "expires_in": 3600}).to_string();
            }
            assert_eq!(form["code"], "the-code");
            assert!(form["resource"].ends_with("/mcp"));
            let expected = self.challenge.lock().expect("challenge").clone();
            if expected.as_deref() == Some(pkce_challenge(&form["code_verifier"]).as_str()) {
                self.verifier_matched.store(true, Ordering::Release);
            }
            json!({"access_token": "access-1", "token_type": "bearer", "refresh_token": "refresh-1", "expires_in": 3600}).to_string()
        }
    }

    /// Returns "METHOD /path" and the body of one request.
    fn read_fixture_request(stream: &mut TcpStream) -> Option<(String, String)> {
        let mut data = Vec::new();
        let mut chunk = [0_u8; 4096];
        let header_end = loop {
            let read = stream.read(&mut chunk).ok()?;
            if read == 0 {
                return None;
            }
            data.extend_from_slice(&chunk[..read]);
            if let Some(index) = data.windows(4).position(|window| window == b"\r\n\r\n") {
                break index + 4;
            }
        };
        let head = String::from_utf8_lossy(&data[..header_end]).into_owned();
        let length = head
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        while data.len() < header_end + length {
            let read = stream.read(&mut chunk).ok()?;
            if read == 0 {
                break;
            }
            data.extend_from_slice(&chunk[..read]);
        }
        let mut words = head.lines().next()?.split(' ');
        let method = words.next()?;
        let path = words.next()?.split('?').next()?;
        let body = String::from_utf8_lossy(&data[header_end..]).into_owned();
        Some((format!("{method} {path}"), body))
    }
}
