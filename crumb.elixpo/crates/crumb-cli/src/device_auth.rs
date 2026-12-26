use std::io::{IsTerminal, Write};
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use crumb_auth::{CredentialStore, SecretString};
use reqwest::StatusCode;
use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use url::Url;

const DEFAULT_CRUMB_ORIGIN: &str = "https://crumb.elixpo.com";
const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";

#[derive(Deserialize)]
struct TerminalConfig {
    accounts_origin: String,
    client_id: String,
    audience: String,
    scopes: Vec<String>,
}

#[derive(Serialize)]
struct DeviceRequest<'a> {
    client_id: &'a str,
    audience: &'a str,
    scope: String,
}

#[derive(Deserialize)]
struct AuthorizationChallenge {
    device_code: String,
    user_code: String,
    verification_uri: String,
    verification_uri_complete: Option<String>,
    expires_in: u64,
    interval: u64,
}

#[derive(Deserialize)]
struct DeviceToken {
    access_token: Option<String>,
    refresh_token: Option<String>,
    error: Option<String>,
}

/// Tokens from a finished Accounts sign-in.
struct AccountTokens {
    access_token: String,
    refresh_token: Option<String>,
}

#[derive(Deserialize)]
struct ConnectorResponse {
    access_token: String,
}

/// Whether the signed-in account has Pollinations connected.
pub(crate) enum Connector {
    /// Pollinations is connected; this is the terminal's token for it.
    Connected(SecretString),
    /// The account is signed in, but Pollinations isn't connected yet.
    NotConnected,
}

/// Where to connect Pollinations, for messages.
pub(crate) fn connect_page() -> String {
    std::env::var("CRUMB_ACCOUNT_URL")
        .ok()
        .and_then(|value| trusted_origin(&value, "CRUMB_ACCOUNT_URL").ok())
        .map_or_else(
            || format!("{DEFAULT_CRUMB_ORIGIN}/connect"),
            |url| format!("{}/connect", url.origin().ascii_serialization()),
        )
}

fn crumb_origin() -> Result<Url> {
    trusted_origin(
        &std::env::var("CRUMB_ACCOUNT_URL").unwrap_or_else(|_| DEFAULT_CRUMB_ORIGIN.to_owned()),
        "CRUMB_ACCOUNT_URL",
    )
}

fn http_client() -> Result<Client> {
    Ok(Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .build()?)
}

fn terminal_config(client: &Client, crumb: &Url) -> Result<TerminalConfig> {
    client
        .get(crumb.join("/api/terminal/config")?)
        .send()
        .context("Crumb device configuration is unavailable")?
        .error_for_status()
        .context("Crumb device flow is not configured")?
        .json::<TerminalConfig>()
        .context("Crumb returned invalid device configuration")
}

/// Signs in to a crumb.elixpo account in the browser. The account sign-in is
/// kept in `account_store`, so Pollinations can be picked up later even if it
/// isn't connected yet.
///
/// # Errors
///
/// Returns an error when Accounts rejects or times out the device grant, or
/// Crumb returns an invalid connector.
pub(crate) fn connect(
    writer: &mut dyn Write,
    account_store: &dyn CredentialStore,
) -> Result<Connector> {
    let crumb = crumb_origin()?;
    let client = http_client()?;
    let config = terminal_config(&client, &crumb)?;
    let accounts = trusted_origin(&config.accounts_origin, "Accounts origin")?;
    let device = client
        .post(accounts.join("/api/auth/device/authorize")?)
        .json(&DeviceRequest {
            client_id: &config.client_id,
            audience: &config.audience,
            scope: config.scopes.join(" "),
        })
        .send()
        .context("could not start Accounts device authorization")?
        .error_for_status()
        .context("Accounts rejected the Crumb CLI registration")?
        .json::<AuthorizationChallenge>()
        .context("Accounts returned an invalid device challenge")?;

    let verification_url = device
        .verification_uri_complete
        .as_deref()
        .unwrap_or(&device.verification_uri);
    writeln!(
        writer,
        "Sign in to your crumb.elixpo account in your browser:"
    )?;
    writeln!(writer, "  {verification_url}")?;
    writeln!(writer, "  Device code: {}", device.user_code)?;
    if !open_browser(verification_url) {
        writeln!(writer, "Open the link above to continue.")?;
    }
    let tokens = poll_accounts(&client, &accounts, &config.client_id, &device, writer);
    // Leave the progress line before any further output.
    if std::io::stdout().is_terminal() {
        writeln!(writer)?;
    }
    let tokens = tokens?;
    if let Some(refresh_token) = tokens
        .refresh_token
        .filter(|token| !token.trim().is_empty())
    {
        store_refresh_token(account_store, &SecretString::new(refresh_token))
            .context("could not save the crumb.elixpo sign-in in the OS credential store")?;
    }
    exchange(&client, &crumb, &tokens.access_token)
}

/// Uses the saved account sign-in to fetch the Pollinations connector, without
/// asking the user to sign in again. Returns `None` when no account is signed
/// in on this computer.
///
/// # Errors
///
/// Returns an error when the network or Accounts fails, or the saved sign-in
/// has expired or been revoked.
pub(crate) fn refresh_connector(account_store: &dyn CredentialStore) -> Result<Option<Connector>> {
    let crumb = crumb_origin()?;
    let client = http_client()?;
    let Some(access_token) = refresh_access_token(&client, &crumb, account_store)? else {
        return Ok(None);
    };
    exchange(&client, &crumb, access_token.expose()).map(Some)
}

/// A fresh accounts.elixpo access token from the saved sign-in, for the
/// Discord relay, which takes the same token `/api/terminal/exchange` does.
/// `None` when no account is signed in on this computer. The token is never
/// stored.
///
/// # Errors
///
/// Returns an error when the network or Accounts fails, or the saved sign-in
/// has expired or been revoked.
pub(crate) fn account_access_token(
    account_store: &dyn CredentialStore,
) -> Result<Option<SecretString>> {
    let crumb = crumb_origin()?;
    let client = http_client()?;
    refresh_access_token(&client, &crumb, account_store)
}

/// Trades the saved refresh token for an access token, keeping the rotated
/// refresh token. `None` when no account is signed in. Single-flight across
/// threads and processes, see [`single_flight_refresh`].
fn refresh_access_token(
    client: &Client,
    crumb: &Url,
    account_store: &dyn CredentialStore,
) -> Result<Option<SecretString>> {
    // The configuration is fetched outside the lock: it holds no secret and
    // the lock should cover only the rotation.
    let mut config = None;
    single_flight_refresh(
        refresh_lock_path().as_deref(),
        account_store,
        |refresh_token| {
            if config.is_none() {
                config = Some(terminal_config(client, crumb)?);
            }
            let config = config.as_ref().context("no terminal configuration")?;
            redeem_refresh_token(client, config, refresh_token)
        },
    )
}

/// What Accounts answers to a refresh: the access token, and the rotated
/// refresh token when it sends one.
struct Refreshed {
    access_token: SecretString,
    next_refresh_token: Option<SecretString>,
}

/// One `refresh_token` grant at Accounts. Does not touch the store.
fn redeem_refresh_token(
    client: &Client,
    config: &TerminalConfig,
    refresh_token: &SecretString,
) -> Result<Refreshed> {
    let accounts = trusted_origin(&config.accounts_origin, "Accounts origin")?;
    let response = client
        .post(accounts.join("/api/auth/token")?)
        .form(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token.expose()),
            ("client_id", config.client_id.as_str()),
        ])
        .send()
        .context("could not reach Accounts to refresh the sign-in")?;
    let status = response.status();
    let payload = response
        .json::<DeviceToken>()
        .context("Accounts returned an invalid refresh response")?;
    if !status.is_success() {
        bail!("your crumb.elixpo sign-in has expired; run `/auth login` again");
    }
    let access_token = payload
        .access_token
        .filter(|token| !token.trim().is_empty())
        .context("Accounts returned an empty access token")?;
    Ok(Refreshed {
        access_token: SecretString::new(access_token),
        next_refresh_token: payload
            .refresh_token
            .filter(|token| !token.trim().is_empty())
            .map(SecretString::new),
    })
}

/// Serialises every change to the saved sign-in within this process.
static REFRESH: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// `~/.crumb/account-refresh.lock`: serialises the same across processes.
fn refresh_lock_path() -> Option<std::path::PathBuf> {
    Some(
        directories::BaseDirs::new()?
            .home_dir()
            .join(".crumb")
            .join("account-refresh.lock"),
    )
}

/// Holds an OS advisory lock on `path` until dropped (released by the OS if
/// the process dies). `None` when the file cannot be opened or locked, or
/// the platform has no file locks: the in-process lock still applies.
fn lock_file(path: &std::path::Path) -> Option<std::fs::File> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).ok()?;
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .ok()?;
    // Bounded by the holder's HTTP timeout (30 s).
    file.lock().ok()?;
    Some(file)
}

/// Refresh tokens rotate, so two Crumb processes (the shell's Pollinations
/// refresh and the Discord relay, say) refreshing at once would race: the
/// loser presents a token the winner already used, Accounts refuses it, and
/// the user is signed out. Every refresh therefore runs one at a time:
///
/// - an in-process mutex ([`REFRESH`]) for threads of this process;
/// - an OS file lock on `lock_path` for other processes;
/// - the saved refresh token is read only once both are held, so a token
///   another process already rotated is never sent; the rotated one is used;
/// - if Accounts still refuses and the saved token changed meanwhile (an
///   older Crumb without this lock rotated it), it is tried once more with
///   the new one.
///
/// `redeem` is the network call; it never touches the store.
fn single_flight_refresh(
    lock_path: Option<&std::path::Path>,
    account_store: &dyn CredentialStore,
    redeem: impl FnMut(&SecretString) -> Result<Refreshed>,
) -> Result<Option<SecretString>> {
    let _in_process = REFRESH
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    refresh_under_file_lock(lock_path, account_store, redeem)
}

/// [`single_flight_refresh`] without the in-process mutex: the part that
/// keeps separate processes apart.
fn refresh_under_file_lock(
    lock_path: Option<&std::path::Path>,
    account_store: &dyn CredentialStore,
    mut redeem: impl FnMut(&SecretString) -> Result<Refreshed>,
) -> Result<Option<SecretString>> {
    let _across_processes = lock_path.and_then(lock_file);
    let Some(refresh_token) = account_store.get()? else {
        return Ok(None);
    };
    let refreshed = match redeem(&refresh_token) {
        Ok(refreshed) => refreshed,
        Err(error) => match account_store.get()? {
            Some(latest) if latest.expose() != refresh_token.expose() => redeem(&latest)?,
            _ => return Err(error),
        },
    };
    if let Some(next) = &refreshed.next_refresh_token {
        account_store.set(next)?;
    }
    Ok(Some(refreshed.access_token))
}

/// Saves a new refresh token from a finished sign-in, under the same locks
/// as [`single_flight_refresh`].
fn store_refresh_token(account_store: &dyn CredentialStore, token: &SecretString) -> Result<()> {
    let _in_process = REFRESH
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let _across_processes = refresh_lock_path().as_deref().and_then(lock_file);
    account_store.set(token)?;
    Ok(())
}

/// Asks Crumb for the account's Pollinations connector.
fn exchange(client: &Client, crumb: &Url, access_token: &str) -> Result<Connector> {
    let response = client
        .post(crumb.join("/api/terminal/exchange")?)
        .bearer_auth(access_token)
        .send()
        .context("could not reach crumb.elixpo to fetch the Pollinations connection")?;
    if response.status() == StatusCode::CONFLICT {
        return Ok(Connector::NotConnected);
    }
    let connector = response
        .error_for_status()
        .context("crumb.elixpo rejected the sign-in")?
        .json::<ConnectorResponse>()
        .context("crumb.elixpo returned an invalid Pollinations connection")?;
    if connector.access_token.trim().is_empty() {
        bail!("crumb.elixpo returned an empty Pollinations connection");
    }
    Ok(Connector::Connected(SecretString::new(
        connector.access_token,
    )))
}

fn poll_accounts(
    client: &Client,
    accounts: &Url,
    client_id: &str,
    device: &AuthorizationChallenge,
    writer: &mut dyn Write,
) -> Result<AccountTokens> {
    let started = Instant::now();
    let deadline = started + Duration::from_secs(device.expires_in);
    let mut interval = Duration::from_secs(device.interval.max(1));
    let mut frame = 0_usize;
    // Redraw only on a terminal; logs and pipes get one plain line.
    let animate = std::io::stdout().is_terminal();
    if !animate {
        writeln!(writer, "Waiting for crumb.elixpo account approval…")?;
        writer.flush()?;
    }
    while Instant::now() < deadline {
        // Wait out the polling interval in short steps so the progress line
        // keeps moving.
        let poll_at = Instant::now() + interval;
        while Instant::now() < poll_at {
            if animate {
                write_waiting(writer, frame, started.elapsed())?;
            }
            frame = frame.wrapping_add(1);
            thread::sleep(PROGRESS_TICK.min(poll_at.saturating_duration_since(Instant::now())));
        }
        let response = client
            .post(accounts.join("/api/auth/token")?)
            .form(&[
                ("grant_type", DEVICE_GRANT),
                ("device_code", device.device_code.as_str()),
                ("client_id", client_id),
            ])
            .send()
            .context("Accounts device polling failed")?;
        let status = response.status();
        let payload = response
            .json::<DeviceToken>()
            .context("Accounts returned an invalid device response")?;
        if status.is_success() {
            let access_token = payload
                .access_token
                .filter(|token| !token.trim().is_empty())
                .context("Accounts returned an empty access token")?;
            return Ok(AccountTokens {
                access_token,
                refresh_token: payload.refresh_token,
            });
        }
        match payload.error.as_deref() {
            Some("authorization_pending") => {}
            Some("slow_down") => interval += Duration::from_secs(5),
            Some("access_denied") => bail!("Accounts device authorization was denied"),
            Some("expired_token") => bail!("Accounts device authorization expired"),
            _ => bail!("Accounts device authorization failed"),
        }
    }
    bail!("Accounts device authorization timed out")
}

/// How often the waiting line is redrawn.
const PROGRESS_TICK: Duration = Duration::from_millis(200);
const PROGRESS_FRAMES: [&str; 4] = ["◐", "◓", "◑", "◒"];

/// Rewrites the waiting line in place. A leading carriage return makes a
/// plain terminal overwrite the line; the fullscreen view replaces it.
fn write_waiting(writer: &mut dyn Write, frame: usize, elapsed: Duration) -> Result<()> {
    // One write, so the carriage return and its text arrive together.
    writer.write_all(waiting_line(frame, elapsed).as_bytes())?;
    writer.flush()?;
    Ok(())
}

fn waiting_line(frame: usize, elapsed: Duration) -> String {
    format!(
        "\rWaiting for crumb.elixpo account approval… {} {}s\x1b[K",
        PROGRESS_FRAMES[frame % PROGRESS_FRAMES.len()],
        elapsed.as_secs()
    )
}

fn trusted_origin(value: &str, label: &str) -> Result<Url> {
    let url = Url::parse(value).with_context(|| format!("{label} is invalid"))?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1"));
    if url.scheme() != "https" && !(local && url.scheme() == "http") {
        bail!("{label} must use HTTPS unless it is localhost");
    }
    Ok(url)
}

/// Opens `url` in the default browser. The browser's own output (GTK
/// warnings and the like) must not reach Crumb's screen, so its standard
/// streams are discarded, and the launcher is reaped in the background.
pub(crate) fn open_browser(url: &str) -> bool {
    // A hosted run has no one at a browser, and must never start one.
    if crate::hosted::active() {
        return false;
    }
    #[cfg(target_os = "linux")]
    let mut command = Command::new("xdg-open");
    #[cfg(target_os = "linux")]
    command.arg(url);
    #[cfg(target_os = "macos")]
    let mut command = Command::new("open");
    #[cfg(target_os = "macos")]
    command.arg(url);
    #[cfg(target_os = "windows")]
    let mut command = Command::new("cmd");
    #[cfg(target_os = "windows")]
    command.args(["/C", "start", "", url]);
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    return false;
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    {
        use std::process::Stdio;
        match command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(mut child) => {
                thread::spawn(move || {
                    let _ = child.wait();
                });
                true
            }
            Err(_) => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{trusted_origin, waiting_line};
    use std::time::Duration;

    #[test]
    fn the_waiting_line_redraws_itself_with_a_spinner_and_elapsed_time() {
        let first = waiting_line(0, Duration::from_secs(3));
        let next = waiting_line(1, Duration::from_millis(4_200));
        assert!(first.starts_with('\r') && first.ends_with("\x1b[K"));
        assert!(first.contains("approval… ◐ 3s"));
        assert!(next.contains("approval… ◓ 4s"));
    }

    #[test]
    fn without_a_saved_sign_in_nothing_is_fetched() {
        // No account in the store: report "not signed in" without any network call.
        let store = crumb_auth::MemoryCredentialStore::default();
        assert!(matches!(super::refresh_connector(&store), Ok(None)));
    }

    /// A fake Accounts: each refresh token works once and rotates, and a
    /// reused one is refused, as with real refresh-token rotation.
    struct RotatingAccounts {
        valid: std::sync::Mutex<(String, u32)>,
    }

    impl RotatingAccounts {
        /// `first` is the token Accounts accepts now; `refresh-N` means N
        /// rotations already happened, so the next one issued is `refresh-N+1`.
        fn new(first: &str) -> Self {
            let issued = first
                .rsplit_once('-')
                .and_then(|(_, count)| count.parse().ok())
                .unwrap_or(0);
            Self {
                valid: std::sync::Mutex::new((first.to_owned(), issued)),
            }
        }

        fn redeem(&self, token: &crumb_auth::SecretString) -> anyhow::Result<super::Refreshed> {
            let mut valid = self.valid.lock().expect("accounts");
            // Widen the window in which an unguarded second refresher would
            // read the same token.
            std::thread::sleep(Duration::from_millis(30));
            if token.expose() != valid.0 {
                anyhow::bail!("refresh token reused");
            }
            valid.1 += 1;
            valid.0 = format!("refresh-{}", valid.1);
            Ok(super::Refreshed {
                access_token: crumb_auth::SecretString::new(format!("access-{}", valid.1)),
                next_refresh_token: Some(crumb_auth::SecretString::new(valid.0.clone())),
            })
        }

        fn current(&self) -> String {
            self.valid.lock().expect("accounts").0.clone()
        }
    }

    fn two_refreshers(
        refresh: impl Fn(
            &std::path::Path,
            &dyn crumb_auth::CredentialStore,
            &RotatingAccounts,
        ) -> anyhow::Result<Option<crumb_auth::SecretString>>
        + Send
        + Sync,
    ) {
        use crumb_auth::CredentialStore as _;
        let directory = tempfile::tempdir().expect("directory");
        let lock = directory.path().join("account-refresh.lock");
        let store = crumb_auth::MemoryCredentialStore::default();
        store
            .set(&crumb_auth::SecretString::new("refresh-0"))
            .expect("saved sign-in");
        let accounts = RotatingAccounts::new("refresh-0");
        let results: Vec<String> = std::thread::scope(|scope| {
            let workers: Vec<_> = (0..2)
                .map(|_| scope.spawn(|| refresh(&lock, &store, &accounts)))
                .collect();
            workers
                .into_iter()
                .map(|worker| {
                    worker
                        .join()
                        .expect("thread")
                        .expect("both refreshers succeed")
                        .expect("signed in")
                        .expose()
                        .to_owned()
                })
                .collect()
        });
        let mut results = results;
        results.sort();
        assert_eq!(results, ["access-1", "access-2"]);
        let saved = store.get().expect("store").expect("still signed in");
        assert_eq!(saved.expose(), accounts.current());
        assert_eq!(saved.expose(), "refresh-2");
    }

    #[test]
    fn two_refreshers_in_one_process_take_turns() {
        two_refreshers(|lock, store, accounts| {
            super::single_flight_refresh(Some(lock), store, |token| accounts.redeem(token))
        });
    }

    #[test]
    fn two_refreshers_in_separate_processes_take_turns_through_the_lock_file() {
        // Skips the in-process mutex, as two processes would.
        two_refreshers(|lock, store, accounts| {
            super::refresh_under_file_lock(Some(lock), store, |token| accounts.redeem(token))
        });
    }

    #[test]
    fn a_token_rotated_by_an_unlocked_process_is_picked_up() {
        use crumb_auth::CredentialStore as _;
        let store = crumb_auth::MemoryCredentialStore::default();
        store
            .set(&crumb_auth::SecretString::new("refresh-0"))
            .expect("saved sign-in");
        // An older Crumb already used refresh-0 and saved refresh-1, but
        // after this process read the store.
        let accounts = RotatingAccounts::new("refresh-1");
        let mut first = true;
        let access = super::refresh_under_file_lock(None, &store, |token| {
            if first {
                first = false;
                store
                    .set(&crumb_auth::SecretString::new("refresh-1"))
                    .expect("other process saves");
            }
            accounts.redeem(token)
        })
        .expect("retried with the rotated token")
        .expect("signed in");
        assert_eq!(access.expose(), "access-2");
        assert_eq!(
            store.get().expect("store").expect("saved").expose(),
            "refresh-2"
        );
    }

    #[test]
    fn device_origins_require_https_except_for_local_development() {
        assert!(trusted_origin("https://accounts.elixpo.com", "origin").is_ok());
        assert!(trusted_origin("http://localhost:3000", "origin").is_ok());
        assert!(trusted_origin("http://accounts.example", "origin").is_err());
    }
}
