//! `screenshot`: a PNG of a web page or workspace file, taken with a
//! headless browser already on the machine, so the agent can look at what it
//! built and check it.
//!
//! The picture is saved under `.crumb/screenshots/` and attached to the tool
//! result, so a model that accepts images (the vision route) sees it in the
//! same turn. Loopback pages (a local dev server) and workspace files are
//! always reachable; any other host follows `permissions.network`: refused
//! when it is `none`, and only listed hosts when it is `allowlist`. The tool
//! counts as network access, so it asks before it runs under the approval
//! policy like `web_fetch`. A picture of the whole screen is refused unless
//! the user turned it on with `screenshots.screen`.
//!
//! No browser is bundled: Chromium, Chrome, Edge, Brave and Firefox are
//! looked for on `PATH` (and in their usual install folders on macOS and
//! Windows), or `screenshots.browser` names one. Without one the tool says so.

use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use crumb_agent::network::{is_allowed, normalize_request_host};
use crumb_agent::{
    CancellationToken, NetworkMode, NetworkPermissions, RiskClass, ToolDescriptor, ToolHandler,
    ToolHost, ToolOutput, ToolTransport,
};
use serde_json::{Value, json};
use url::Url;

/// The tool's name, also used to attach its picture to the model input.
pub const SCREENSHOT: &str = "screenshot";
/// Folder under the workspace where pictures are saved.
pub const SCREENSHOT_DIR: &str = ".crumb/screenshots";
const MAX_URL_BYTES: usize = 2048;
const DEFAULT_WIDTH: u64 = 1280;
const DEFAULT_HEIGHT: u64 = 800;
const MIN_SIDE: u64 = 200;
const MAX_WIDTH: u64 = 3840;
const MAX_HEIGHT: u64 = 2160;
/// Pictures larger than this are not sent to the model.
const MAX_PICTURE_BYTES: u64 = 8 * 1024 * 1024;
const PNG_MAGIC: &[u8] = b"\x89PNG\r\n\x1a\n";

/// Browsers looked for on `PATH`, Chromium-based first.
const BROWSERS: [&str; 9] = [
    "chromium",
    "chromium-browser",
    "google-chrome",
    "google-chrome-stable",
    "chrome",
    "microsoft-edge",
    "brave-browser",
    "msedge",
    "firefox",
];

const NO_BROWSER: &str = "no headless browser found: install Chromium, Chrome, Edge or Firefox, or set `\"screenshots\": {\"browser\": \"/path/to/browser\"}` in .crumb/agent.json";

/// Where `screenshot` saves pictures and what it may reach.
#[derive(Clone, Debug)]
pub struct ScreenshotConfig {
    /// Workspace root; `path` arguments and `file:` URLs must stay inside it.
    pub workspace: PathBuf,
    /// The user's `permissions.network`, applied to non-loopback hosts.
    pub network: NetworkPermissions,
    /// `screenshots.browser`: the browser to use instead of looking for one.
    pub browser: Option<PathBuf>,
    /// `screenshots.screen`: whether the whole screen may be captured.
    pub allow_screen: bool,
    /// How long the browser may take before it is stopped.
    pub timeout: Duration,
}

/// Registers the `screenshot` tool.
///
/// # Errors
///
/// Returns an error when the timeout is zero or the name is taken.
pub fn register_screenshot_tool(host: &mut ToolHost, config: ScreenshotConfig) -> Result<()> {
    if config.timeout.is_zero() {
        bail!("screenshot timeout must be positive");
    }
    host.register(
        ToolDescriptor {
            name: SCREENSHOT.to_owned(),
            description: "Take a PNG screenshot of a web page (a local dev server such as http://localhost:3000, or an allowed host) or of a workspace HTML/SVG file with a headless browser, and look at it. Use it to check UI or web work you changed. Give `url` or `path`, not both. `target: \"screen\"` captures the whole screen, only when the user enabled it. Saved under .crumb/screenshots/.".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "url": {"type": "string", "minLength": 1, "maxLength": MAX_URL_BYTES},
                    "path": {"type": "string", "minLength": 1, "description": "Workspace-relative file to open"},
                    "target": {"type": "string", "enum": ["page", "screen"]},
                    "width": {"type": "integer", "minimum": MIN_SIDE, "maximum": MAX_WIDTH},
                    "height": {"type": "integer", "minimum": MIN_SIDE, "maximum": MAX_HEIGHT}
                },
                "additionalProperties": false
            }),
            risk: RiskClass::NetworkAccess,
            transport: ToolTransport::Native,
        },
        Arc::new(Screenshot { config }),
    )
}

/// What one call captures, after its arguments were checked.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Capture {
    Page {
        url: String,
        width: u64,
        height: u64,
    },
    Screen,
}

/// Checks `screenshot` arguments against the workspace, the network setting
/// and the screen setting.
///
/// # Errors
///
/// Returns why the arguments cannot be captured, worded for the model.
pub fn plan_capture(arguments: &Value, config: &ScreenshotConfig) -> Result<Capture, String> {
    let text = |key: &str| {
        arguments
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };
    match text("target") {
        Some("screen") => return plan_screen(text("url").or(text("path")), config),
        None | Some("page") => {}
        Some(other) => return Err(format!("unknown target `{other}`; use `page` or `screen`")),
    }
    let width = side(arguments, "width", DEFAULT_WIDTH, MAX_WIDTH)?;
    let height = side(arguments, "height", DEFAULT_HEIGHT, MAX_HEIGHT)?;
    let url = match (text("url"), text("path")) {
        (Some(_), Some(_)) => return Err("give `url` or `path`, not both".to_owned()),
        (None, None) => return Err("give a `url` or a workspace `path`".to_owned()),
        (None, Some(path)) => workspace_file_url(&config.workspace, Path::new(path))?,
        (Some(url), None) => checked_url(url, config)?,
    };
    Ok(Capture::Page { url, width, height })
}

fn plan_screen(target: Option<&str>, config: &ScreenshotConfig) -> Result<Capture, String> {
    if target.is_some() {
        return Err("`target: \"screen\"` takes no `url` or `path`".to_owned());
    }
    if !config.allow_screen {
        return Err("screen capture is off; the user can turn it on with `\"screenshots\": {\"screen\": true}` in .crumb/agent.json".to_owned());
    }
    Ok(Capture::Screen)
}

fn side(arguments: &Value, key: &str, default: u64, max: u64) -> Result<u64, String> {
    match arguments.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(value) => value
            .as_u64()
            .filter(|side| (MIN_SIDE..=max).contains(side))
            .ok_or_else(|| format!("`{key}` must be a whole number from {MIN_SIDE} to {max}")),
    }
}

fn checked_url(url: &str, config: &ScreenshotConfig) -> Result<String, String> {
    if url.len() > MAX_URL_BYTES {
        return Err("the URL is too long".to_owned());
    }
    let parsed = Url::parse(url).map_err(|error| format!("the URL is invalid: {error}"))?;
    match parsed.scheme() {
        "file" => {
            let path = parsed
                .to_file_path()
                .map_err(|()| "the file URL has no local path".to_owned())?;
            workspace_file_url(&config.workspace, &path)
        }
        "http" | "https" => {
            if !parsed.username().is_empty() || parsed.password().is_some() {
                return Err("URLs with credentials are not allowed".to_owned());
            }
            let host = normalize_request_host(parsed.host_str().unwrap_or_default());
            if host.is_empty() {
                return Err("the URL has no host".to_owned());
            }
            if !is_loopback_host(&host) {
                let port = parsed.port_or_known_default().unwrap_or(443);
                network_allows(&config.network, &host, port)?;
            }
            Ok(parsed.into())
        }
        other => Err(format!(
            "`{other}:` URLs are not supported; use http, https or file"
        )),
    }
}

/// Local dev servers: `localhost`, `*.localhost` and loopback addresses.
fn is_loopback_host(host: &str) -> bool {
    host == "localhost"
        || host.ends_with(".localhost")
        || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

fn network_allows(network: &NetworkPermissions, host: &str, port: u16) -> Result<(), String> {
    match network.mode {
        NetworkMode::Any => Ok(()),
        NetworkMode::None => Err(format!(
            "`{host}` is not reachable: permissions.network is `none`; only local pages and workspace files can be captured"
        )),
        NetworkMode::Allowlist => {
            let rules = network
                .rules()
                .map_err(|error| format!("permissions.network is invalid: {error}"))?;
            if is_allowed(&rules, host, port) {
                Ok(())
            } else {
                Err(format!(
                    "`{host}:{port}` is not in permissions.network.allow; ask the user to add it"
                ))
            }
        }
    }
}

fn workspace_file_url(workspace: &Path, path: &Path) -> Result<String, String> {
    let root = workspace
        .canonicalize()
        .map_err(|error| format!("the workspace cannot be read: {error}"))?;
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        root.join(path)
    };
    let resolved = joined
        .canonicalize()
        .map_err(|_| format!("`{}` does not exist", path.display()))?;
    if !resolved.starts_with(&root) {
        return Err(format!("`{}` is outside the workspace", path.display()));
    }
    if !resolved.is_file() {
        return Err(format!("`{}` is not a file", path.display()));
    }
    Url::from_file_path(&resolved)
        .map(Into::into)
        .map_err(|()| format!("`{}` cannot be opened as a URL", path.display()))
}

struct Screenshot {
    config: ScreenshotConfig,
}

impl ToolHandler for Screenshot {
    fn call(&self, arguments: &Value, cancellation: &CancellationToken) -> Result<ToolOutput> {
        let capture = match plan_capture(arguments, &self.config) {
            Ok(capture) => capture,
            Err(reason) => return Ok(ToolOutput::error(reason)),
        };
        let folder = self.config.workspace.join(SCREENSHOT_DIR);
        let output = folder.join(picture_name());
        let (mut command, what, profile) = match &capture {
            Capture::Page { url, width, height } => {
                let Some(browser) = find_browser(self.config.browser.as_deref()) else {
                    return Ok(ToolOutput::error(NO_BROWSER));
                };
                let profile = tempfile::tempdir().context("no temporary browser profile")?;
                let command =
                    browser_command(&browser, url, (*width, *height), &output, profile.path());
                (command, format!("{url} at {width}x{height}"), Some(profile))
            }
            Capture::Screen => {
                let Some(command) = screen_command(&output) else {
                    return Ok(ToolOutput::error(
                        "no screen capture program found (grim, gnome-screenshot, import, scrot or screencapture)",
                    ));
                };
                (command, "the screen".to_owned(), None)
            }
        };
        fs::create_dir_all(&folder).context("the screenshot folder cannot be created")?;
        let ran = run_bounded(&mut command, self.config.timeout, cancellation);
        // The temporary browser profile is removed once the browser exited.
        drop(profile);
        if let Err(reason) = ran {
            return Ok(ToolOutput::error(reason));
        }
        picture_output(&output, &self.config.workspace, &what)
    }
}

fn picture_name() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis());
    format!("screenshot-{millis}.png")
}

/// The saved picture as the tool result, with the image attached.
fn picture_output(output: &Path, workspace: &Path, what: &str) -> Result<ToolOutput> {
    let Ok(metadata) = fs::metadata(output) else {
        return Ok(ToolOutput::error(
            "the capture finished without saving a screenshot",
        ));
    };
    if metadata.len() > MAX_PICTURE_BYTES {
        return Ok(ToolOutput::error(format!(
            "the screenshot is larger than {MAX_PICTURE_BYTES} bytes; use a smaller width or height"
        )));
    }
    let data = fs::read(output).context("the screenshot cannot be read")?;
    if !data.starts_with(PNG_MAGIC) {
        return Ok(ToolOutput::error("the capture did not save a PNG picture"));
    }
    let shown = output
        .strip_prefix(workspace)
        .unwrap_or(output)
        .to_string_lossy()
        .replace('\\', "/");
    Ok(ToolOutput {
        text: format!("screenshot: {shown}\nattached below: {what}"),
        structured: Some(json!({
            "path": shown,
            "images": [{"media_type": "image/png", "data": BASE64.encode(&data)}],
        })),
        is_error: false,
    })
}

/// The configured browser, or the first known one on this machine.
#[must_use]
pub fn find_browser(configured: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = configured {
        return path.is_file().then(|| path.to_path_buf());
    }
    BROWSERS
        .iter()
        .find_map(|name| on_path(name))
        .or_else(|| install_folders().into_iter().find(|path| path.is_file()))
}

fn install_folders() -> Vec<PathBuf> {
    if cfg!(target_os = "macos") {
        [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Firefox.app/Contents/MacOS/firefox",
        ]
        .into_iter()
        .map(PathBuf::from)
        .collect()
    } else if cfg!(windows) {
        ["ProgramFiles", "ProgramFiles(x86)"]
            .into_iter()
            .filter_map(std::env::var_os)
            .flat_map(|root| {
                let root = PathBuf::from(root);
                [
                    root.join("Google/Chrome/Application/chrome.exe"),
                    root.join("Microsoft/Edge/Application/msedge.exe"),
                    root.join("Mozilla Firefox/firefox.exe"),
                ]
            })
            .collect()
    } else {
        Vec::new()
    }
}

fn on_path(program: &str) -> Option<PathBuf> {
    let paths = std::env::var_os("PATH")?;
    std::env::split_paths(&paths).find_map(|dir| {
        let candidate = dir.join(program);
        if candidate.is_file() {
            return Some(candidate);
        }
        let exe = candidate.with_extension("exe");
        (cfg!(windows) && exe.is_file()).then_some(exe)
    })
}

fn is_firefox(browser: &Path) -> bool {
    browser.file_stem().is_some_and(|stem| {
        stem.to_string_lossy()
            .to_ascii_lowercase()
            .contains("firefox")
    })
}

/// The headless browser command that saves `url` to `output`.
#[must_use]
pub fn browser_command(
    browser: &Path,
    url: &str,
    (width, height): (u64, u64),
    output: &Path,
    profile: &Path,
) -> Command {
    let mut command = Command::new(browser);
    if is_firefox(browser) {
        command
            .arg("--headless")
            .arg("--no-remote")
            .arg("--profile")
            .arg(profile)
            .arg(format!("--window-size={width},{height}"))
            .arg("--screenshot")
            .arg(output);
    } else {
        command
            .arg("--headless=new")
            .arg("--disable-gpu")
            .arg("--hide-scrollbars")
            .arg("--no-first-run")
            .arg("--no-default-browser-check")
            .arg("--virtual-time-budget=5000")
            .arg(format!("--user-data-dir={}", profile.display()))
            .arg(format!("--window-size={width},{height}"))
            .arg(format!("--screenshot={}", output.display()));
    }
    command.arg(url);
    command
}

/// A program that saves the whole screen to `output`, when one is installed.
fn screen_command(output: &Path) -> Option<Command> {
    let candidates: [(&str, &[&str]); 5] = [
        ("screencapture", &["-x"]),
        ("grim", &[]),
        ("gnome-screenshot", &["-f"]),
        ("import", &["-window", "root"]),
        ("scrot", &["--overwrite"]),
    ];
    candidates.into_iter().find_map(|(name, args)| {
        let mut command = Command::new(on_path(name)?);
        command.args(args).arg(output);
        Some(command)
    })
}

/// Runs `command` without input or output, stopping it at `timeout` or on
/// cancellation. The error is worded for the model.
fn run_bounded(
    command: &mut Command,
    timeout: Duration,
    cancellation: &CancellationToken,
) -> Result<(), String> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("the capture program could not start: {error}"))?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => return Err(format!("the capture program failed ({status})")),
            Ok(None) => {}
            Err(error) => return Err(format!("the capture program was lost: {error}")),
        }
        if cancellation.is_cancelled() || started.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Err(if cancellation.is_cancelled() {
                "screenshot cancelled".to_owned()
            } else {
                format!("the capture took longer than {}s", timeout.as_secs())
            });
        }
        thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(workspace: &Path) -> ScreenshotConfig {
        ScreenshotConfig {
            workspace: workspace.to_path_buf(),
            network: NetworkPermissions::default(),
            browser: None,
            allow_screen: false,
            timeout: Duration::from_secs(5),
        }
    }

    fn page(url: &str) -> Capture {
        Capture::Page {
            url: url.to_owned(),
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
        }
    }

    fn args_of(command: &Command) -> Vec<String> {
        command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn local_pages_are_always_allowed() {
        let root = tempfile::tempdir().expect("tempdir");
        let mut config = config(root.path());
        config.network.mode = NetworkMode::None;
        for url in [
            "http://localhost:3000/",
            "http://127.0.0.1:8080/app",
            "http://[::1]:5173/",
            "http://web.localhost/",
        ] {
            assert_eq!(plan_capture(&json!({"url": url}), &config), Ok(page(url)));
        }
    }

    #[test]
    fn remote_pages_follow_the_network_setting() {
        let root = tempfile::tempdir().expect("tempdir");
        let mut config = config(root.path());
        let remote = json!({"url": "https://example.com/"});
        assert_eq!(
            plan_capture(&remote, &config),
            Ok(page("https://example.com/"))
        );
        config.network.mode = NetworkMode::None;
        let refused = plan_capture(&remote, &config).expect_err("network off");
        assert!(refused.contains("`none`"), "{refused}");
        config.network.mode = NetworkMode::Allowlist;
        config.network.allow = vec!["docs.rs".to_owned()];
        let refused = plan_capture(&remote, &config).expect_err("not listed");
        assert!(
            refused.contains("not in permissions.network.allow"),
            "{refused}"
        );
        config.network.allow.push("example.com".to_owned());
        assert_eq!(
            plan_capture(&remote, &config),
            Ok(page("https://example.com/"))
        );
    }

    #[test]
    fn bad_arguments_are_explained() {
        let root = tempfile::tempdir().expect("tempdir");
        let config = config(root.path());
        let cases = [
            (json!({}), "give a `url`"),
            (
                json!({"url": "http://localhost", "path": "a.html"}),
                "not both",
            ),
            (json!({"url": "ftp://localhost/x"}), "not supported"),
            (json!({"url": "javascript:alert(1)"}), "not supported"),
            (json!({"url": "http://user:pw@localhost/"}), "credentials"),
            (json!({"url": "http://localhost", "width": 10}), "`width`"),
            (
                json!({"url": "http://localhost", "height": 99_999}),
                "`height`",
            ),
            (json!({"path": "missing.html"}), "does not exist"),
            (json!({"target": "window"}), "unknown target"),
            (
                json!({"target": "screen", "url": "http://localhost"}),
                "no `url`",
            ),
        ];
        for (arguments, expected) in cases {
            let error = plan_capture(&arguments, &config).expect_err("refused");
            assert!(error.contains(expected), "{arguments}: {error}");
        }
    }

    #[test]
    fn files_must_stay_in_the_workspace() {
        let outer = tempfile::tempdir().expect("tempdir");
        let root = outer.path().join("project");
        fs::create_dir_all(&root).expect("workspace");
        fs::write(root.join("index.html"), "<h1>hi</h1>").expect("page");
        fs::write(outer.path().join("secret.html"), "x").expect("outside");
        let config = config(&root);
        let inside = plan_capture(&json!({"path": "index.html"}), &config).expect("inside");
        assert!(
            matches!(&inside, Capture::Page { url, .. } if url.starts_with("file://") && url.ends_with("index.html")),
            "{inside:?}"
        );
        let outside = plan_capture(&json!({"path": "../secret.html"}), &config)
            .expect_err("outside the workspace");
        assert!(outside.contains("outside the workspace"), "{outside}");
        let secret = outer
            .path()
            .join("secret.html")
            .canonicalize()
            .expect("canonical");
        let url = Url::from_file_path(secret).expect("file url");
        let outside = plan_capture(&json!({"url": url.as_str()}), &config)
            .expect_err("file URL outside the workspace");
        assert!(outside.contains("outside the workspace"), "{outside}");
    }

    #[test]
    fn the_screen_needs_the_users_setting() {
        let root = tempfile::tempdir().expect("tempdir");
        let mut config = config(root.path());
        let screen = json!({"target": "screen"});
        let refused = plan_capture(&screen, &config).expect_err("screen off");
        assert!(refused.contains("screen capture is off"), "{refused}");
        config.allow_screen = true;
        assert_eq!(plan_capture(&screen, &config), Ok(Capture::Screen));
    }

    #[test]
    fn a_missing_browser_is_reported_to_the_model() {
        let root = tempfile::tempdir().expect("tempdir");
        let mut config = config(root.path());
        config.browser = Some(root.path().join("no-such-browser"));
        assert_eq!(find_browser(config.browser.as_deref()), None);
        let output = Screenshot { config }
            .call(
                &json!({"url": "http://localhost:3000"}),
                &CancellationToken::default(),
            )
            .expect("tool answers");
        assert!(output.is_error);
        assert!(
            output.text.starts_with("no headless browser found"),
            "{}",
            output.text
        );
    }

    #[test]
    fn browser_commands_save_to_the_requested_file() {
        let chrome = browser_command(
            Path::new("/usr/bin/chromium"),
            "http://localhost:3000/",
            (800, 600),
            Path::new("/w/.crumb/screenshots/a.png"),
            Path::new("/tmp/profile"),
        );
        let args = args_of(&chrome);
        assert!(args.contains(&"--headless=new".to_owned()), "{args:?}");
        assert!(
            args.contains(&"--window-size=800,600".to_owned()),
            "{args:?}"
        );
        assert!(
            args.contains(&"--screenshot=/w/.crumb/screenshots/a.png".to_owned()),
            "{args:?}"
        );
        assert_eq!(
            args.last().map(String::as_str),
            Some("http://localhost:3000/")
        );

        let firefox = browser_command(
            Path::new("/usr/bin/firefox"),
            "http://localhost:3000/",
            (800, 600),
            Path::new("/w/a.png"),
            Path::new("/tmp/profile"),
        );
        let args = args_of(&firefox);
        assert!(args.contains(&"--screenshot".to_owned()), "{args:?}");
        assert!(args.contains(&"--no-remote".to_owned()), "{args:?}");
    }

    #[test]
    fn saved_pictures_are_attached_for_the_model() {
        let root = tempfile::tempdir().expect("tempdir");
        let folder = root.path().join(SCREENSHOT_DIR);
        fs::create_dir_all(&folder).expect("folder");
        let png = folder.join("shot.png");
        fs::write(&png, [PNG_MAGIC, b"rest".as_slice()].concat()).expect("png");
        let output = picture_output(&png, root.path(), "the page").expect("output");
        assert!(!output.is_error);
        assert!(
            output
                .text
                .starts_with("screenshot: .crumb/screenshots/shot.png"),
            "{}",
            output.text
        );
        let structured = output.structured.expect("structured");
        assert_eq!(structured["images"][0]["media_type"], "image/png");

        fs::write(&png, b"not a png").expect("junk");
        let junk = picture_output(&png, root.path(), "the page").expect("output");
        assert!(junk.is_error);
    }
}
