//! Using a chat.elixpo plan from Crumb.
//!
//! `crumb chat login` signs in with the device flow (RFC 8628) against
//! `https://chat.elixpo.com/api/crumb/v1`. The token is kept in the OS
//! keyring, or in an owner-only file under `~/.crumb/chat-elixpo` where there
//! is no keyring, in its own entry apart from the crumb.elixpo sign-in.
//!
//! The token goes to the chat.elixpo origin and nowhere else.
//! [`ChatOrigin::allows`] is the one check: every request that carries the
//! token, every redirect it would follow, the `chat/` model provider and
//! teleport downloads all go through it.

mod catalogue;
mod provider;
mod sessions;
#[cfg(test)]
mod tests;

pub(crate) use catalogue::{apply_provider, strip_provider};
pub(crate) use provider::native_provider;
pub(crate) use sessions::{chat_session_id, fetch_export_by_id};

use std::ffi::OsString;
use std::fs;
use std::io::{self, ErrorKind, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use crumb_auth::{CredentialStore, OsCredentialStore, SecretString};
use reqwest::blocking::{Client, RequestBuilder, Response};
use reqwest::header::{ACCEPT, RETRY_AFTER};
use reqwest::{Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

/// The only origin the chat.elixpo token is sent to.
pub(crate) const CHAT_ORIGIN: &str = "https://chat.elixpo.com";
/// Where the Crumb API lives on that origin.
const API_PREFIX: &str = "/api/crumb/v1";
/// The provider id in `/model`, as in `chat/balanced`.
pub(crate) const PROVIDER_ID: &str = "chat";

const KEYRING_SERVICE: &str = "crumb.elixpo";
const KEYRING_ACCOUNT: &str = "chat-elixpo-token";
const TOKEN_FILE: &str = "token";
const ACCOUNT_FILE: &str = "account.json";
const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
const TOKEN_PREFIX: &str = "crumb_";
const MAX_DEVICE_NAME_CHARS: usize = 60;
const MAX_REDIRECTS: usize = 5;
const MAX_MESSAGE_CHARS: usize = 300;
const MAX_ERROR_BODY: u64 = 64 * 1024;

pub(crate) const USAGE: &str =
    "usage: crumb chat login [--device-name <name>] | status | models | sessions | logout";
pub(crate) const SIGN_IN_AGAIN: &str =
    "your chat.elixpo sign-in has expired or was revoked; run `crumb chat login` again";
const NOT_SIGNED_IN: &str = "you are not signed in to chat.elixpo; run `crumb chat login`";
pub(crate) const NEEDS_SIGN_IN_FOR_MODELS: &str = "the chat/ models need your chat.elixpo \
     sign-in; run `crumb chat login`, or choose another model with /model";

/// Why a route's provider is missing. A `chat/` route outlives its sign-in.
pub(crate) fn missing_provider(provider: &str) -> &'static str {
    if provider == PROVIDER_ID {
        NEEDS_SIGN_IN_FOR_MODELS
    } else {
        "native Harness provider is not configured"
    }
}

/// The origin the chat.elixpo token may be sent to.
#[derive(Clone, Debug)]
pub(crate) struct ChatOrigin {
    base: Url,
}

impl ChatOrigin {
    /// `https://chat.elixpo.com`, the only origin outside tests.
    pub(crate) fn production() -> Self {
        Self {
            base: Url::parse(CHAT_ORIGIN).expect("the chat.elixpo origin is a valid URL"),
        }
    }

    /// A local stand-in server for tests. Only `http://127.0.0.1` is taken.
    #[cfg(test)]
    pub(crate) fn loopback_for_tests(origin: &str) -> Self {
        let base = Url::parse(origin).expect("test origin is a URL");
        assert!(
            base.scheme() == "http" && base.host_str() == Some("127.0.0.1"),
            "only a loopback origin may stand in for chat.elixpo"
        );
        Self { base }
    }

    /// Whether `url` has exactly this origin: the same scheme, host and port.
    /// This is the one check for where the token may go.
    pub(crate) fn allows(&self, url: &Url) -> bool {
        let origin = url.origin();
        origin.is_tuple() && origin == self.base.origin()
    }

    fn serialized(&self) -> String {
        self.base.origin().ascii_serialization()
    }

    /// `<origin>/api/crumb/v1<path>`.
    fn api(&self, path: &str) -> Result<Url> {
        Ok(self.base.join(&format!("{API_PREFIX}{path}"))?)
    }

    /// The API base, as a provider `base_url`.
    pub(crate) fn api_base(&self) -> String {
        format!("{}{API_PREFIX}", self.serialized())
    }
}

/// An HTTP client for the chat.elixpo API. Redirects are followed only
/// within the origin; any other redirect comes back as the answer, so the
/// token never leaves.
pub(crate) struct ChatApi {
    origin: ChatOrigin,
    client: Client,
}

impl ChatApi {
    pub(crate) fn new(origin: ChatOrigin) -> Result<Self> {
        let allowed = origin.clone();
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_mins(1))
            .redirect(reqwest::redirect::Policy::custom(move |attempt| {
                if attempt.previous().len() >= MAX_REDIRECTS {
                    attempt.error("too many redirects")
                } else if allowed.allows(attempt.url()) {
                    attempt.follow()
                } else {
                    attempt.stop()
                }
            }))
            .build()
            .context("failed to prepare the chat.elixpo client")?;
        Ok(Self { origin, client })
    }

    pub(crate) fn production() -> Result<Self> {
        Self::new(ChatOrigin::production())
    }

    /// A request that carries no token.
    fn anonymous(&self, method: Method, path: &str) -> Result<RequestBuilder> {
        Ok(self
            .client
            .request(method, self.origin.api(path)?)
            .header(ACCEPT, "application/json"))
    }

    /// A request that carries the token, checked against the origin.
    fn authorized(
        &self,
        method: Method,
        path: &str,
        token: &SecretString,
    ) -> Result<RequestBuilder> {
        let url = self.origin.api(path)?;
        if !self.origin.allows(&url) {
            bail!(
                "Crumb sends the chat.elixpo token only to {}",
                self.origin.serialized()
            );
        }
        Ok(self
            .client
            .request(method, url)
            .header(ACCEPT, "application/json")
            .bearer_auth(token.expose()))
    }
}

/// Sends a request; errors never include the URL.
fn send(request: RequestBuilder) -> Result<Response> {
    request
        .send()
        .map_err(|error| anyhow!("could not reach chat.elixpo: {}", error.without_url()))
}

/// The token for `url` when it is on the chat.elixpo origin, else `None`.
pub(crate) fn token_for_url(
    origin: &ChatOrigin,
    store: &TokenStore,
    url: &Url,
) -> Option<SecretString> {
    if !origin.allows(url) {
        return None;
    }
    store.load().ok().flatten()
}

/// Where the chat.elixpo token and its cached catalogue are kept.
pub(crate) struct TokenStore {
    keyring: Option<Box<dyn CredentialStore>>,
    dir: PathBuf,
}

/// Where a saved token went.
#[derive(Debug, Eq, PartialEq)]
pub(crate) enum StoredIn {
    Keyring,
    File(PathBuf),
}

impl TokenStore {
    pub(crate) fn new(keyring: Option<Box<dyn CredentialStore>>, dir: PathBuf) -> Self {
        Self { keyring, dir }
    }

    /// The OS keyring entry, with `~/.crumb/chat-elixpo` as the fallback.
    pub(crate) fn default_store() -> Result<Self> {
        let dir = state_dir().context("the home folder is unavailable")?;
        let keyring = OsCredentialStore::named(KEYRING_SERVICE, KEYRING_ACCOUNT)
            .ok()
            .map(|store| Box::new(store) as Box<dyn CredentialStore>);
        Ok(Self::new(keyring, dir))
    }

    pub(crate) fn dir(&self) -> &Path {
        &self.dir
    }

    fn token_path(&self) -> PathBuf {
        self.dir.join(TOKEN_FILE)
    }

    /// The saved token: the keyring first, then the owner-only file.
    pub(crate) fn load(&self) -> Result<Option<SecretString>> {
        if let Some(keyring) = &self.keyring
            && let Ok(Some(token)) = keyring.get()
            && !token.expose().trim().is_empty()
        {
            return Ok(Some(token));
        }
        Ok(read_private(&self.token_path())?
            .map(|token| token.trim().to_owned())
            .filter(|token| !token.is_empty())
            .map(SecretString::new))
    }

    /// Saves to the keyring, or to an owner-only file when it refuses.
    pub(crate) fn save(&self, token: &SecretString) -> Result<StoredIn> {
        if let Some(keyring) = &self.keyring
            && keyring.set(token).is_ok()
        {
            // No older copy may stay behind in the file.
            remove_file(&self.token_path())?;
            return Ok(StoredIn::Keyring);
        }
        write_private(&self.dir, TOKEN_FILE, token.expose().as_bytes())?;
        Ok(StoredIn::File(self.token_path()))
    }

    /// Where the token is now, for `crumb chat status`.
    fn location(&self) -> String {
        if self
            .keyring
            .as_ref()
            .is_some_and(|keyring| matches!(keyring.get(), Ok(Some(_))))
        {
            "the OS keyring".to_owned()
        } else {
            self.token_path().display().to_string()
        }
    }

    /// Deletes the token from both places, with the cached catalogue and
    /// plan. Returns whether a token was there.
    pub(crate) fn forget(&self) -> Result<bool> {
        let keyring = self
            .keyring
            .as_ref()
            .is_some_and(|keyring| keyring.delete().unwrap_or(false));
        let file = remove_file(&self.token_path())?;
        for name in [ACCOUNT_FILE, catalogue::CATALOGUE_FILE] {
            let _ = remove_file(&self.dir.join(name));
        }
        Ok(keyring || file)
    }
}

/// `~/.crumb/chat-elixpo`. Tests never use the real home folder.
pub(crate) fn state_dir() -> Option<PathBuf> {
    if cfg!(test) {
        return None;
    }
    directories::BaseDirs::new().map(|dirs| dirs.home_dir().join(".crumb").join("chat-elixpo"))
}

/// Reads an owner-only file; one that others can read is refused.
fn read_private(path: &Path) -> Result<Option<String>> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => bail!("the chat.elixpo sign-in storage is unavailable"),
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(path)
            .map_err(|_| anyhow!("the chat.elixpo sign-in storage is unavailable"))?
            .permissions()
            .mode();
        if mode & 0o077 != 0 {
            bail!(
                "{} is readable by others; delete it and run `crumb chat login` again",
                path.display()
            );
        }
    }
    Ok(Some(text))
}

/// Writes `dir/name` readable by its owner only, through a partial file
/// and a rename so a reader never sees half of it.
fn write_private(dir: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    let unavailable = |_| anyhow!("the chat.elixpo sign-in storage is unavailable");
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir).map_err(unavailable)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(unavailable)?;
    }
    let path = dir.join(name);
    let partial = dir.join(format!("{name}.partial"));
    remove_file(&partial)?;
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&partial).map_err(unavailable)?;
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(unavailable)?;
    fs::rename(&partial, &path).map_err(unavailable)
}

fn remove_file(path: &Path) -> Result<bool> {
    match fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(_) => bail!("could not delete {}", path.display()),
    }
}

/// Text from the server, without control characters and at most 300
/// characters long.
pub(crate) fn clean(text: &str) -> String {
    text.chars()
        .filter(|character| !character.is_control() && !is_bidi_control(*character))
        .take(MAX_MESSAGE_CHARS)
        .collect()
}

/// Marks that reorder text on screen, so a name could pose as another.
fn is_bidi_control(character: char) -> bool {
    matches!(
        character,
        '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
    )
}

#[derive(Deserialize)]
struct ErrorBody {
    error: ErrorDetail,
}

#[derive(Deserialize)]
struct ErrorDetail {
    #[serde(default)]
    message: String,
}

/// A failed answer from the chat.elixpo API.
pub(crate) struct Failure {
    status: StatusCode,
    retry_after: Option<u64>,
    message: String,
}

impl Failure {
    fn read(response: Response) -> Self {
        let status = response.status();
        let retry_after = response
            .headers()
            .get(RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse().ok());
        let body =
            crate::session_teleport::read_capped(response, MAX_ERROR_BODY).unwrap_or_default();
        let message = serde_json::from_slice::<ErrorBody>(&body)
            .ok()
            .map_or_else(String::new, |body| clean(&body.error.message));
        Self {
            status,
            retry_after,
            message,
        }
    }

    /// The message for any status without its own.
    fn describe(&self) -> String {
        if self.status.is_redirection() {
            return "chat.elixpo pointed Crumb at another site; Crumb did not follow it, so \
                    your sign-in was not sent there"
                .to_owned();
        }
        if self.message.is_empty() {
            format!("chat.elixpo answered HTTP {}", self.status.as_u16())
        } else {
            format!(
                "chat.elixpo answered HTTP {}: {}",
                self.status.as_u16(),
                self.message
            )
        }
    }
}

/// A signed-in GET whose answer is JSON. A 401 deletes the token.
fn get_json<T: serde::de::DeserializeOwned>(
    api: &ChatApi,
    store: &TokenStore,
    path: &str,
) -> Result<T> {
    let token = store.load()?.context(NOT_SIGNED_IN)?;
    let response = send(api.authorized(Method::GET, path, &token)?)?;
    if response.status() == StatusCode::UNAUTHORIZED {
        return Err(signed_out(store));
    }
    if !response.status().is_success() {
        bail!("{}", Failure::read(response).describe());
    }
    response
        .json::<T>()
        .context("chat.elixpo returned an answer Crumb does not understand")
}

/// Deletes a token chat.elixpo no longer accepts, and says so.
fn signed_out(store: &TokenStore) -> anyhow::Error {
    let _ = store.forget();
    anyhow!(SIGN_IN_AGAIN)
}

#[derive(Serialize)]
struct AuthorizeRequest<'a> {
    client_name: &'static str,
    device_name: &'a str,
}

#[derive(Deserialize)]
struct Challenge {
    device_code: String,
    user_code: String,
    verification_uri: String,
    #[serde(default)]
    verification_uri_complete: Option<String>,
    expires_in: u64,
    #[serde(default)]
    interval: Option<u64>,
}

#[derive(Default, Deserialize)]
struct TokenReply {
    #[serde(default)]
    access_token: Option<String>,
    #[serde(default)]
    token_type: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

/// `Crumb on Linux`, `Crumb on macOS`, …; never the host name.
pub(crate) fn default_device_name() -> String {
    let os = match std::env::consts::OS {
        "linux" => "Linux",
        "macos" => "macOS",
        "windows" => "Windows",
        "freebsd" => "FreeBSD",
        other => other,
    };
    format!("Crumb on {os}")
}

/// The label chat.elixpo shows for this sign-in, at most 60 characters.
fn device_name(explicit: Option<&str>) -> String {
    let name = explicit
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map_or_else(default_device_name, str::to_owned);
    name.chars()
        .filter(|character| !character.is_control() && !is_bidi_control(*character))
        .take(MAX_DEVICE_NAME_CHARS)
        .collect()
}

/// What `login` writes to, how it opens a link, and how it waits.
pub(crate) struct LoginIo<'a> {
    pub(crate) writer: &'a mut dyn Write,
    /// Offers to open the link; `true` when a browser was started.
    pub(crate) open: &'a mut dyn FnMut(&str, &mut dyn Write) -> Result<bool>,
    pub(crate) sleep: &'a mut dyn FnMut(Duration),
}

/// `crumb chat login`: the device flow, then the account and the model list.
pub(crate) fn login(
    api: &ChatApi,
    store: &TokenStore,
    device: Option<&str>,
    io: &mut LoginIo<'_>,
) -> Result<()> {
    let response = send(api.anonymous(Method::POST, "/device/authorize")?.json(
        &AuthorizeRequest {
            client_name: "Crumb",
            device_name: &device_name(device),
        },
    ))?;
    if !response.status().is_success() {
        bail!(
            "chat.elixpo did not start the sign-in: {}",
            Failure::read(response).describe()
        );
    }
    let challenge = response
        .json::<Challenge>()
        .context("chat.elixpo returned an invalid sign-in challenge")?;
    writeln!(
        io.writer,
        "Sign in to chat.elixpo to use your plan in Crumb:"
    )?;
    writeln!(
        io.writer,
        "  1. Go to {}",
        clean(&challenge.verification_uri)
    )?;
    writeln!(
        io.writer,
        "  2. Enter the code {}",
        clean(&challenge.user_code)
    )?;
    let link = challenge
        .verification_uri_complete
        .as_deref()
        .filter(|link| openable(api, link));
    if let Some(link) = link
        && !(io.open)(link, &mut *io.writer)?
    {
        writeln!(io.writer, "  Or open {}", clean(link))?;
    }
    let token = poll(api, &challenge, io)?;
    let stored = store.save(&token)?;
    match stored {
        StoredIn::Keyring => writeln!(io.writer, "◆ Signed in. The token is in the OS keyring.")?,
        StoredIn::File(path) => writeln!(
            io.writer,
            "◆ Signed in. The token is in {} (readable only by you).",
            path.display()
        )?,
    }
    match refresh_account(api, store) {
        Ok(account) => writeln!(io.writer, "  {}", account.summary())?,
        Err(error) => writeln!(io.writer, "  Could not read your plan yet: {error}")?,
    }
    match catalogue::refresh(api, store) {
        Ok(entries) => writeln!(
            io.writer,
            "  {} chat.elixpo models. Choose one with `/model use chat/<id>`; Pollinations \
             stays your default.",
            entries.len()
        )?,
        Err(error) => writeln!(
            io.writer,
            "  Could not load the model list yet ({error}); run `crumb chat models` later."
        )?,
    }
    Ok(())
}

/// Only an `https://` link, or one on the API's own origin, is opened.
fn openable(api: &ChatApi, link: &str) -> bool {
    Url::parse(link).is_ok_and(|url| url.scheme() == "https" || api.origin.allows(&url))
}

/// Polls `/device/token` at the server's interval until the person
/// approves, declines, or the code expires.
fn poll(api: &ChatApi, challenge: &Challenge, io: &mut LoginIo<'_>) -> Result<SecretString> {
    let mut interval = Duration::from_secs(challenge.interval.unwrap_or(5).max(1));
    let limit = Duration::from_secs(challenge.expires_in.max(1));
    let mut waited = Duration::ZERO;
    writeln!(
        io.writer,
        "Waiting for you to approve Crumb in the browser…"
    )?;
    io.writer.flush()?;
    while waited < limit {
        (io.sleep)(interval);
        waited += interval;
        let response = send(api.anonymous(Method::POST, "/device/token")?.json(
            &serde_json::json!({
                "grant_type": DEVICE_GRANT,
                "device_code": challenge.device_code,
            }),
        ))?;
        let status = response.status();
        let body = crate::session_teleport::read_capped(response, MAX_ERROR_BODY)?;
        let reply = serde_json::from_slice::<TokenReply>(&body).unwrap_or_default();
        if status.is_success() {
            return issued_token(reply);
        }
        match reply.error.as_deref() {
            Some("authorization_pending") => {}
            Some("slow_down") => interval += Duration::from_secs(5),
            Some("access_denied") => bail!(
                "the sign-in was declined in the browser; run `crumb chat login` to try again"
            ),
            Some("expired_token") => bail!(
                "the sign-in code expired before it was approved; run `crumb chat login` again"
            ),
            _ => bail!("chat.elixpo sign-in failed (HTTP {})", status.as_u16()),
        }
    }
    bail!("the sign-in code expired before it was approved; run `crumb chat login` again")
}

/// The token from a successful poll; anything but a `crumb_` bearer token
/// is refused.
fn issued_token(reply: TokenReply) -> Result<SecretString> {
    if reply
        .token_type
        .as_deref()
        .is_some_and(|kind| !kind.eq_ignore_ascii_case("bearer"))
    {
        bail!("chat.elixpo issued a token type Crumb does not use");
    }
    let token = reply
        .access_token
        .filter(|token| {
            token.len() > TOKEN_PREFIX.len()
                && token.starts_with(TOKEN_PREFIX)
                && token.chars().all(|character| character.is_ascii_graphic())
        })
        .context("chat.elixpo issued a token Crumb does not recognise")?;
    Ok(SecretString::new(token))
}

#[derive(Deserialize)]
struct Me {
    #[serde(default)]
    user: Option<MeUser>,
    #[serde(default)]
    plan: Value,
    #[serde(default)]
    credits: Option<Credits>,
}

#[derive(Deserialize)]
struct MeUser {
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
struct Credits {
    #[serde(default)]
    daily: Value,
    #[serde(default)]
    extra: Value,
}

/// The account `/me` describes.
pub(crate) struct Account {
    name: Option<String>,
    plan: Option<String>,
    daily: Option<String>,
    extra: Option<String>,
}

impl Account {
    fn summary(&self) -> String {
        let mut line = format!(
            "Signed in as {}",
            self.name.as_deref().unwrap_or("your chat.elixpo account")
        );
        if let Some(plan) = &self.plan {
            line.push_str(" · ");
            line.push_str(plan);
            line.push_str(" plan");
        }
        line
    }

    fn credits(&self) -> String {
        format!(
            "Credits: {} daily, {} extra",
            self.daily.as_deref().unwrap_or("?"),
            self.extra.as_deref().unwrap_or("?")
        )
    }
}

/// A number or string from `/me` as plain text; an object by its `name`.
fn plain(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(clean(text)),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        Value::Object(fields) => fields.get("name").and_then(plain),
        Value::Null | Value::Array(_) => None,
    }
}

#[derive(Deserialize, Serialize)]
struct CachedAccount {
    plan: Option<String>,
}

/// Reads `/me` and keeps the plan name for the out-of-credits message.
pub(crate) fn refresh_account(api: &ChatApi, store: &TokenStore) -> Result<Account> {
    let me = get_json::<Me>(api, store, "/me")?;
    let account = Account {
        name: me
            .user
            .and_then(|user| user.name)
            .map(|name| clean(&name))
            .filter(|name| !name.is_empty()),
        plan: plain(&me.plan).filter(|plan| !plan.is_empty()),
        daily: me
            .credits
            .as_ref()
            .and_then(|credits| plain(&credits.daily)),
        extra: me
            .credits
            .as_ref()
            .and_then(|credits| plain(&credits.extra)),
    };
    let cached = serde_json::to_vec(&CachedAccount {
        plan: account.plan.clone(),
    })?;
    let _ = write_private(store.dir(), ACCOUNT_FILE, &cached);
    Ok(account)
}

/// The plan name saved by the last `/me`, if any.
pub(crate) fn cached_plan(dir: &Path) -> Option<String> {
    let text = read_private(&dir.join(ACCOUNT_FILE)).ok()??;
    serde_json::from_str::<CachedAccount>(&text).ok()?.plan
}

/// `crumb chat status`.
pub(crate) fn status(api: &ChatApi, store: &TokenStore, writer: &mut dyn Write) -> Result<()> {
    if store.load()?.is_none() {
        writeln!(
            writer,
            "◇ Not signed in to chat.elixpo. Run `crumb chat login`."
        )?;
        return Ok(());
    }
    let account = refresh_account(api, store)?;
    writeln!(writer, "◆ chat.elixpo · {}", account.summary())?;
    writeln!(writer, "  {}", account.credits())?;
    writeln!(writer, "  Token kept in {}", store.location())?;
    let models = catalogue::cached_count(store.dir());
    writeln!(
        writer,
        "  {models} models cached for `/model use chat/<id>`; refresh with `crumb chat models`"
    )?;
    Ok(())
}

/// `crumb chat logout`: ends the token on chat.elixpo, then deletes it here
/// even when chat.elixpo could not be reached.
pub(crate) fn logout(api: &ChatApi, store: &TokenStore, writer: &mut dyn Write) -> Result<()> {
    let token = store.load().ok().flatten();
    let remote = token.as_ref().map(|token| end_remotely(api, token));
    let removed = store.forget()?;
    match remote {
        Some(Ok(())) => writeln!(
            writer,
            "◆ Signed out of chat.elixpo. The token is ended there and deleted here."
        )?,
        Some(Err(error)) => writeln!(
            writer,
            "◆ Deleted the chat.elixpo token from this computer. chat.elixpo could not end it \
             ({error}); remove it in chat.elixpo Settings, under Account, or let it end after \
             90 days."
        )?,
        None if removed => writeln!(writer, "◆ Deleted the chat.elixpo token.")?,
        None => writeln!(writer, "◇ You were not signed in to chat.elixpo.")?,
    }
    Ok(())
}

fn end_remotely(api: &ChatApi, token: &SecretString) -> Result<()> {
    let response = send(api.authorized(Method::DELETE, "/device", token)?)?;
    // A token chat.elixpo no longer knows is already ended.
    if response.status().is_success() || response.status() == StatusCode::UNAUTHORIZED {
        return Ok(());
    }
    bail!("{}", Failure::read(response).describe())
}

/// `crumb chat …`.
#[derive(Debug, Eq, PartialEq)]
pub(crate) enum ChatCommand {
    Login { device_name: Option<String> },
    Status,
    Models,
    Sessions,
    Logout,
}

/// Parses `crumb chat …`; `None` for any other command.
pub(crate) fn parse(arguments: &[OsString]) -> Result<Option<ChatCommand>> {
    let Some((group, rest)) = arguments.split_first() else {
        return Ok(None);
    };
    if group != "chat" {
        return Ok(None);
    }
    let rest = rest
        .iter()
        .map(|argument| {
            argument
                .to_str()
                .context("chat arguments must be valid UTF-8")
        })
        .collect::<Result<Vec<_>>>()?;
    let command = match rest.as_slice() {
        ["login"] => ChatCommand::Login { device_name: None },
        ["login", "--device-name", name] => ChatCommand::Login {
            device_name: Some((*name).to_owned()),
        },
        ["login", flag] => ChatCommand::Login {
            device_name: Some(
                flag.strip_prefix("--device-name=")
                    .context(USAGE)?
                    .to_owned(),
            ),
        },
        ["status"] => ChatCommand::Status,
        ["models"] => ChatCommand::Models,
        ["sessions"] => ChatCommand::Sessions,
        ["logout"] => ChatCommand::Logout,
        _ => bail!("{USAGE}"),
    };
    Ok(Some(command))
}

/// Runs `crumb chat …` against chat.elixpo.
pub(crate) fn run(command: &ChatCommand, writer: &mut dyn Write) -> Result<()> {
    let api = ChatApi::production()?;
    let store = TokenStore::default_store()?;
    match command {
        ChatCommand::Login { device_name } => {
            let mut io = LoginIo {
                writer,
                open: &mut offer_to_open,
                sleep: &mut std::thread::sleep,
            };
            login(&api, &store, device_name.as_deref(), &mut io)
        }
        ChatCommand::Status => status(&api, &store, writer),
        ChatCommand::Models => catalogue::list(&api, &store, writer),
        ChatCommand::Sessions => sessions::list(&api, &store, writer),
        ChatCommand::Logout => logout(&api, &store, writer),
    }
}

/// Asks before opening the sign-in page; without a terminal to ask on,
/// only prints it.
fn offer_to_open(link: &str, writer: &mut dyn Write) -> Result<bool> {
    if !io::stdin().is_terminal() {
        return Ok(false);
    }
    write!(writer, "  Open it in your browser now? [Y/n] ")?;
    writer.flush()?;
    let mut answer = String::new();
    io::stdin().read_line(&mut answer)?;
    if matches!(answer.trim().to_ascii_lowercase().as_str(), "n" | "no") {
        return Ok(false);
    }
    Ok(crate::device_auth::open_browser(link))
}
