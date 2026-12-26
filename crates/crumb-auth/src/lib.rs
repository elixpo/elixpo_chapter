//! Secure credential storage boundaries for crumb.

use std::error::Error;
use std::fmt;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(feature = "native-keyring")]
use keyring::{Entry, Error as KeyringError};
use zeroize::Zeroizing;

const SERVICE: &str = "crumb.elixpo";
const POLLINATIONS_ACCOUNT: &str = "pollinations-api-key";
/// The crumb.elixpo account sign-in, kept so the terminal can fetch the
/// Pollinations connector later without signing in again.
const ACCOUNT_REFRESH_TOKEN: &str = "account-refresh-token";

pub type AuthResult<T> = Result<T, AuthError>;

/// Set once by [`disable_native_store`]; never cleared in a process.
static NATIVE_STORE_DISABLED: AtomicBool = AtomicBool::new(false);

/// Turns the operating system credential store off for the rest of this
/// process. Every [`OsCredentialStore`] then fails as unavailable without
/// touching the keyring, so callers fall back to environment credentials.
/// Hosted `crumb exec` uses this: a sandbox has no keyring and must never
/// prompt for one.
pub fn disable_native_store() {
    NATIVE_STORE_DISABLED.store(true, Ordering::SeqCst);
}

/// Whether [`disable_native_store`] has been called in this process.
#[must_use]
pub fn native_store_disabled() -> bool {
    NATIVE_STORE_DISABLED.load(Ordering::SeqCst)
}

/// Stable category for authentication and credential-store failures.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AuthErrorKind {
    EmptyCredential,
    StoreUnavailable,
    StoreLocked,
    StoreFailure,
}

/// Redacted authentication error safe to display in the terminal.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AuthError {
    pub kind: AuthErrorKind,
    message: &'static str,
}

impl AuthError {
    const fn new(kind: AuthErrorKind, message: &'static str) -> Self {
        Self { kind, message }
    }
}

impl fmt::Display for AuthError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message)
    }
}

impl Error for AuthError {}

/// Secret text that is redacted in diagnostics and zeroed when dropped.
///
/// # Examples
///
/// ```
/// use crumb_auth::SecretString;
///
/// let key = SecretString::new("example-api-key");
/// assert_eq!(format!("{key:?}"), "SecretString([REDACTED])");
/// ```
pub struct SecretString {
    inner: Zeroizing<String>,
}

impl SecretString {
    /// Wraps secret text for redacted, zeroizing ownership.
    #[must_use]
    pub fn new(value: impl Into<String>) -> Self {
        Self {
            inner: Zeroizing::new(value.into()),
        }
    }

    /// Borrows the unredacted secret text.
    ///
    /// Use only when passing the secret to a provider or credential store. The
    /// returned string is not redacted; never include it in logs or diagnostics.
    #[must_use]
    pub fn expose(&self) -> &str {
        self.inner.as_str()
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("SecretString([REDACTED])")
    }
}

/// Storage contract implemented by OS keychains and deterministic tests.
pub trait CredentialStore: Send + Sync {
    /// Saves or replaces the Pollinations credential.
    ///
    /// # Errors
    ///
    /// Returns a redacted error when secure storage is unavailable or fails.
    fn set(&self, secret: &SecretString) -> AuthResult<()>;

    /// Loads the Pollinations credential if configured.
    ///
    /// # Errors
    ///
    /// Returns a redacted error when secure storage is unavailable or fails.
    fn get(&self) -> AuthResult<Option<SecretString>>;

    /// Deletes only Crumb's Pollinations credential.
    ///
    /// Returns `true` when a stored credential was removed.
    ///
    /// # Errors
    ///
    /// Returns a redacted error when secure storage is unavailable or fails.
    fn delete(&self) -> AuthResult<bool>;
}

/// Platform credential store selected by the keyring backend.
pub struct OsCredentialStore {
    #[cfg(feature = "native-keyring")]
    entry: Entry,
}

impl OsCredentialStore {
    /// Connects to the native credential-store entry without reading a secret.
    ///
    /// # Errors
    ///
    /// Returns a redacted error if the platform has no usable secure store.
    pub fn new() -> AuthResult<Self> {
        Self::named(SERVICE, POLLINATIONS_ACCOUNT)
    }

    /// Connects to the entry holding the crumb.elixpo account sign-in.
    ///
    /// # Errors
    ///
    /// Returns a redacted error if the platform has no usable secure store.
    pub fn account() -> AuthResult<Self> {
        Self::named(SERVICE, ACCOUNT_REFRESH_TOKEN)
    }

    /// Connects to an explicitly named native credential-store entry.
    ///
    /// Names are non-secret configuration; credential values remain behind
    /// the same redacted, zeroizing [`CredentialStore`] boundary.
    ///
    /// # Errors
    ///
    /// Returns a redacted error if the platform has no usable secure store.
    pub fn named(service: &str, account: &str) -> AuthResult<Self> {
        if native_store_disabled() {
            return Err(AuthError::new(
                AuthErrorKind::StoreUnavailable,
                "the credential store is off in hosted mode; use an environment credential",
            ));
        }
        #[cfg(feature = "native-keyring")]
        {
            let entry = Entry::new(service, account).map_err(|error| map_keyring_error(&error))?;
            Ok(Self { entry })
        }
        #[cfg(not(feature = "native-keyring"))]
        {
            let _ = (service, account);
            Err(AuthError::new(
                AuthErrorKind::StoreUnavailable,
                "this build does not include native credential-store support; use an environment credential",
            ))
        }
    }
}

impl CredentialStore for OsCredentialStore {
    fn set(&self, secret: &SecretString) -> AuthResult<()> {
        #[cfg(feature = "native-keyring")]
        {
            self.entry
                .set_password(secret.expose())
                .map_err(|error| map_keyring_error(&error))
        }
        #[cfg(not(feature = "native-keyring"))]
        {
            let _ = secret;
            Err(native_keyring_unavailable())
        }
    }

    fn get(&self) -> AuthResult<Option<SecretString>> {
        #[cfg(feature = "native-keyring")]
        {
            match self.entry.get_password() {
                Ok(secret) => Ok(Some(SecretString::new(secret))),
                Err(KeyringError::NoEntry) => Ok(None),
                Err(error) => Err(map_keyring_error(&error)),
            }
        }
        #[cfg(not(feature = "native-keyring"))]
        {
            Err(native_keyring_unavailable())
        }
    }

    fn delete(&self) -> AuthResult<bool> {
        #[cfg(feature = "native-keyring")]
        {
            match self.entry.delete_credential() {
                Ok(()) => Ok(true),
                Err(KeyringError::NoEntry) => Ok(false),
                Err(error) => Err(map_keyring_error(&error)),
            }
        }
        #[cfg(not(feature = "native-keyring"))]
        {
            Err(native_keyring_unavailable())
        }
    }
}

/// Credential source selected for the current process.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CredentialSource {
    Environment,
    Keyring,
}

/// Redacted credential configuration state.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CredentialStatus {
    pub configured: bool,
    pub source: Option<CredentialSource>,
}

/// Resolves credential status with an optional process-scoped override.
///
/// # Errors
///
/// Returns a redacted error when keyring access fails.
pub fn credential_status(
    store: &dyn CredentialStore,
    environment_value: Option<&str>,
) -> AuthResult<CredentialStatus> {
    if environment_value.is_some_and(|value| !value.trim().is_empty()) {
        return Ok(CredentialStatus {
            configured: true,
            source: Some(CredentialSource::Environment),
        });
    }
    let configured = store.get()?.is_some();
    Ok(CredentialStatus {
        configured,
        source: configured.then_some(CredentialSource::Keyring),
    })
}

/// Stores a non-empty credential in secure storage.
///
/// # Errors
///
/// Returns an error for empty input or secure-store failure.
pub fn login(store: &dyn CredentialStore, secret: &SecretString) -> AuthResult<()> {
    if secret.expose().trim().is_empty() {
        return Err(AuthError::new(
            AuthErrorKind::EmptyCredential,
            "Pollinations API key is empty",
        ));
    }
    store.set(secret)
}

/// In-memory credential store for deterministic tests.
#[derive(Debug, Default)]
pub struct MemoryCredentialStore {
    secret: Mutex<Option<String>>,
}

impl CredentialStore for MemoryCredentialStore {
    fn set(&self, secret: &SecretString) -> AuthResult<()> {
        let mut stored = self.lock()?;
        secret
            .expose()
            .clone_into(stored.get_or_insert_with(String::new));
        Ok(())
    }

    fn get(&self) -> AuthResult<Option<SecretString>> {
        Ok(self
            .lock()?
            .as_ref()
            .map(|value| SecretString::new(value.clone())))
    }

    fn delete(&self) -> AuthResult<bool> {
        Ok(self.lock()?.take().is_some())
    }
}

impl MemoryCredentialStore {
    fn lock(&self) -> AuthResult<std::sync::MutexGuard<'_, Option<String>>> {
        self.secret.lock().map_err(|_| {
            AuthError::new(
                AuthErrorKind::StoreFailure,
                "credential store operation failed",
            )
        })
    }
}

#[cfg(feature = "native-keyring")]
fn map_keyring_error(error: &KeyringError) -> AuthError {
    match error {
        KeyringError::NoDefaultStore | KeyringError::NotSupportedByStore(_) => AuthError::new(
            AuthErrorKind::StoreUnavailable,
            "secure credential store is unavailable",
        ),
        KeyringError::NoStorageAccess(_) => AuthError::new(
            AuthErrorKind::StoreLocked,
            "secure credential store is locked or inaccessible",
        ),
        _ => AuthError::new(
            AuthErrorKind::StoreFailure,
            "secure credential store operation failed",
        ),
    }
}

#[cfg(not(feature = "native-keyring"))]
fn native_keyring_unavailable() -> AuthError {
    AuthError::new(
        AuthErrorKind::StoreUnavailable,
        "this build does not include native credential-store support; use an environment credential",
    )
}

#[cfg(test)]
mod tests {
    use super::{
        AuthErrorKind, CredentialSource, CredentialStore, MemoryCredentialStore, SecretString,
        credential_status, login,
    };

    #[test]
    fn a_disabled_native_store_fails_closed_without_touching_the_keyring() {
        super::disable_native_store();
        assert!(super::native_store_disabled());
        for store in [
            super::OsCredentialStore::new(),
            super::OsCredentialStore::account(),
            super::OsCredentialStore::named("crumb.elixpo", "fixture"),
        ] {
            let error = store.err().expect("the keyring is off");
            assert_eq!(error.kind, AuthErrorKind::StoreUnavailable);
        }
    }

    #[test]
    fn memory_store_round_trips_and_deletes_secret() {
        let store = MemoryCredentialStore::default();
        let secret = SecretString::new("sk_fixture");

        login(&store, &secret).expect("login should succeed");
        assert_eq!(
            store
                .get()
                .expect("read should succeed")
                .expect("secret should exist")
                .expose(),
            "sk_fixture"
        );
        assert!(store.delete().expect("delete should succeed"));
        assert!(store.get().expect("read should succeed").is_none());
    }

    #[test]
    fn environment_override_wins_without_reading_secret_value() {
        let store = MemoryCredentialStore::default();
        login(&store, &SecretString::new("sk_stored")).expect("login should succeed");

        let status = credential_status(&store, Some("sk_process")).expect("status should load");

        assert!(status.configured);
        assert_eq!(status.source, Some(CredentialSource::Environment));
    }

    #[test]
    fn debug_output_never_contains_secret() {
        let secret = SecretString::new("sk_top_secret");

        let debug = format!("{secret:?}");

        assert!(debug.contains("[REDACTED]"));
        assert!(!debug.contains("sk_top_secret"));
    }

    #[test]
    fn login_rejects_empty_and_whitespace_only_secrets() {
        let store = MemoryCredentialStore::default();

        for blank in ["", " ", "\t", "\r\n", "  \t\n\r "] {
            let error =
                login(&store, &SecretString::new(blank)).expect_err("blank login must fail");

            assert_eq!(error.kind, AuthErrorKind::EmptyCredential);
        }
        assert!(store.get().expect("read should succeed").is_none());
    }

    #[test]
    fn rejected_login_keeps_previous_secret() {
        let store = MemoryCredentialStore::default();
        login(&store, &SecretString::new("sk_fixture")).expect("login should succeed");

        let error = login(&store, &SecretString::new(" \t\r\n "))
            .expect_err("whitespace-only login must fail");

        assert_eq!(error.kind, AuthErrorKind::EmptyCredential);
        assert_eq!(
            store
                .get()
                .expect("read should succeed")
                .expect("secret should exist")
                .expose(),
            "sk_fixture"
        );
    }

    #[test]
    fn whitespace_only_environment_value_is_ignored() {
        let stored = MemoryCredentialStore::default();
        login(&stored, &SecretString::new("sk_fixture")).expect("login should succeed");
        let empty = MemoryCredentialStore::default();

        for blank in ["", " ", "  \t\n\r "] {
            let with_secret = credential_status(&stored, Some(blank)).expect("status should load");
            let without_secret =
                credential_status(&empty, Some(blank)).expect("status should load");

            assert!(with_secret.configured);
            assert_eq!(with_secret.source, Some(CredentialSource::Keyring));
            assert!(!without_secret.configured);
            assert_eq!(without_secret.source, None);
        }
    }
}
