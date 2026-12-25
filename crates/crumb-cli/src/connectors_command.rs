//! `crumb connectors detect [--open] [--json]`: find the coding agents
//! installed on this machine and print the Crumb setup recommended for each.
//!
//! Detection only asks the file system whether an executable exists on `PATH`
//! and whether an agent's config folder exists. It never runs an executable,
//! never reads a file and never sends anything anywhere. `--open` passes only
//! the detected agent ids to the connectors page, in the URL fragment, which
//! browsers do not send to the server.
//!
//! The recommendations live in `crumb.elixpo/lib/agent-recommendations.json`,
//! which the connectors page imports too, so both always say the same thing.

use std::ffi::{OsStr, OsString};
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

pub(crate) const USAGE: &str = "usage: crumb connectors detect [--open] [--json]";

/// The recommendations shared with the website.
const CATALOG: &str = include_str!("../../../crumb.elixpo/lib/agent-recommendations.json");

/// The connectors page. `/connectors` redirects here; linking to it directly
/// keeps the fragment out of any redirect.
const CONNECT_PAGE: &str = "https://crumb.elixpo.com/connect";

#[derive(Debug, Deserialize)]
struct Catalog {
    agents: Vec<Agent>,
}

#[derive(Debug, Deserialize)]
struct Agent {
    id: String,
    name: String,
    docs: String,
    detect: Detection,
    #[serde(default)]
    note: Option<String>,
    recommendations: Vec<Recommendation>,
}

#[derive(Debug, Deserialize)]
struct Detection {
    executables: Vec<String>,
    folders: Vec<String>,
}

#[derive(Debug, Deserialize, Serialize)]
struct Recommendation {
    kind: String,
    title: String,
    summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    availability: Option<String>,
    snippet: Snippet,
    docs: String,
}

#[derive(Debug, Deserialize, Serialize)]
struct Snippet {
    language: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    file: Option<String>,
    text: String,
}

/// What `crumb connectors detect` was asked to do.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct DetectCommand {
    open: bool,
    json: bool,
}

/// One agent found on this machine, and the signals that found it: executable
/// names and config folders exactly as the catalog writes them (`~/.codex`),
/// never resolved paths.
struct Found<'a> {
    agent: &'a Agent,
    signals: Vec<String>,
}

#[derive(Serialize)]
struct JsonAgent<'a> {
    id: &'a str,
    name: &'a str,
    found: &'a [String],
    docs: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<&'a str>,
    recommendations: &'a [Recommendation],
}

#[derive(Serialize)]
struct JsonReport<'a> {
    detected: Vec<JsonAgent<'a>>,
    page: String,
}

/// Parses `connectors detect [--open] [--json]`; `None` when the command line
/// is not a `connectors` command.
pub(crate) fn parse(arguments: &[OsString]) -> Result<Option<DetectCommand>> {
    if arguments.first().is_none_or(|group| group != "connectors") {
        return Ok(None);
    }
    if arguments.get(1).is_none_or(|action| action != "detect") {
        bail!(USAGE);
    }
    let mut command = DetectCommand::default();
    for argument in &arguments[2..] {
        match argument.to_str() {
            Some("--open") => command.open = true,
            Some("--json") => command.json = true,
            _ => bail!(USAGE),
        }
    }
    Ok(Some(command))
}

/// Runs the detection against this process's `PATH` and home folder.
pub(crate) fn run(command: DetectCommand, writer: &mut dyn Write) -> Result<()> {
    let catalog = catalog()?;
    let path = std::env::var_os("PATH");
    let home = directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf());
    let found = detect(
        &catalog.agents,
        path.as_deref(),
        home.as_deref(),
        &path_extensions(),
    );
    let ids = found
        .iter()
        .map(|found| found.agent.id.as_str())
        .collect::<Vec<_>>();
    let page = page_url(&ids);
    if command.json {
        write_json(&found, &page, writer)?;
    } else {
        write_text(&found, writer)?;
    }
    if command.open {
        let opened = crate::device_auth::open_browser(&page);
        if !command.json {
            if opened {
                writeln!(writer, "Opened {page}")?;
            } else {
                writeln!(writer, "Open this page in your browser: {page}")?;
            }
        }
    } else if !command.json && !found.is_empty() {
        writeln!(
            writer,
            "See these on the connectors page: crumb connectors detect --open"
        )?;
    }
    Ok(())
}

fn catalog() -> Result<Catalog> {
    serde_json::from_str(CATALOG).context("the built-in agent recommendations are invalid")
}

/// The connectors page with the detected agent ids in the fragment. Nothing
/// but ids goes in it; with none, the page opens on the full list.
fn page_url(ids: &[&str]) -> String {
    if ids.is_empty() {
        format!("{CONNECT_PAGE}#your-agents")
    } else {
        format!("{CONNECT_PAGE}#detected={}", ids.join(","))
    }
}

/// File extensions an executable may have on `PATH`: none on Unix, and
/// `PATHEXT` (or its usual default) on Windows.
fn path_extensions() -> Vec<String> {
    let mut extensions = vec![String::new()];
    if cfg!(windows) {
        let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
        extensions.extend(
            pathext
                .split(';')
                .filter(|extension| !extension.is_empty())
                .map(str::to_ascii_lowercase),
        );
    }
    extensions
}

/// Finds the catalog's agents from `path` (a `PATH` value) and `home`. Only
/// file-system metadata is consulted: nothing is opened, read or run.
fn detect<'a>(
    agents: &'a [Agent],
    path: Option<&OsStr>,
    home: Option<&Path>,
    extensions: &[String],
) -> Vec<Found<'a>> {
    let directories = path
        .map(|path| std::env::split_paths(path).collect::<Vec<_>>())
        .unwrap_or_default();
    agents
        .iter()
        .filter_map(|agent| {
            let mut signals = agent
                .detect
                .executables
                .iter()
                .filter(|name| on_path(name, &directories, extensions))
                .map(|name| format!("{name} on PATH"))
                .collect::<Vec<_>>();
            signals.extend(
                agent
                    .detect
                    .folders
                    .iter()
                    .filter(|folder| home.is_some_and(|home| folder_exists(home, folder)))
                    .cloned(),
            );
            (!signals.is_empty()).then_some(Found { agent, signals })
        })
        .collect()
}

fn on_path(name: &str, directories: &[PathBuf], extensions: &[String]) -> bool {
    directories.iter().any(|directory| {
        extensions
            .iter()
            .any(|extension| directory.join(format!("{name}{extension}")).is_file())
    })
}

fn folder_exists(home: &Path, folder: &str) -> bool {
    folder
        .strip_prefix("~/")
        .is_some_and(|relative| home.join(relative).is_dir())
}

fn write_json(found: &[Found<'_>], page: &str, writer: &mut dyn Write) -> Result<()> {
    let report = JsonReport {
        detected: found
            .iter()
            .map(|found| JsonAgent {
                id: &found.agent.id,
                name: &found.agent.name,
                found: &found.signals,
                docs: &found.agent.docs,
                note: found.agent.note.as_deref(),
                recommendations: &found.agent.recommendations,
            })
            .collect(),
        page: page.to_owned(),
    };
    serde_json::to_writer_pretty(&mut *writer, &report)?;
    writeln!(writer)?;
    Ok(())
}

fn write_text(found: &[Found<'_>], writer: &mut dyn Write) -> Result<()> {
    if found.is_empty() {
        writeln!(
            writer,
            "No supported coding agents found on PATH or in their config folders."
        )?;
        writeln!(writer, "Every supported agent: {}", page_url(&[]))?;
        return Ok(());
    }
    let noun = if found.len() == 1 { "agent" } else { "agents" };
    writeln!(
        writer,
        "Found {} coding {noun} on this machine. Nothing was uploaded.",
        found.len()
    )?;
    for entry in found {
        writeln!(writer)?;
        writeln!(
            writer,
            "{} ({})",
            entry.agent.name,
            entry.signals.join(", ")
        )?;
        if let Some(note) = &entry.agent.note {
            writeln!(writer, "  {note}")?;
        }
        for recommendation in &entry.agent.recommendations {
            write_recommendation(recommendation, writer)?;
        }
    }
    writeln!(writer)?;
    Ok(())
}

fn write_recommendation(recommendation: &Recommendation, writer: &mut dyn Write) -> Result<()> {
    writeln!(writer)?;
    match &recommendation.availability {
        Some(availability) => writeln!(writer, "  {} ({availability})", recommendation.title)?,
        None => writeln!(writer, "  {}", recommendation.title)?,
    }
    writeln!(writer, "    {}", recommendation.summary)?;
    let snippet = &recommendation.snippet;
    match (&snippet.file, snippet.language.as_str()) {
        (Some(file), _) => writeln!(writer, "    Add to {file}:")?,
        (None, "claude") => writeln!(writer, "    Run inside Claude Code:")?,
        (None, _) => writeln!(writer, "    Run:")?,
    }
    for line in snippet.text.lines() {
        writeln!(writer, "      {line}")?;
    }
    writeln!(writer, "    Docs: {}", recommendation.docs)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::ffi::OsString;
    use std::fs;

    use super::{DetectCommand, catalog, detect, page_url, parse, write_json, write_text};

    fn arguments(words: &[&str]) -> Vec<OsString> {
        words.iter().map(OsString::from).collect()
    }

    #[test]
    fn parses_detect_and_its_flags() {
        assert_eq!(parse(&arguments(&["mcp", "list"])).expect("parses"), None);
        assert_eq!(
            parse(&arguments(&["connectors", "detect"])).expect("parses"),
            Some(DetectCommand::default())
        );
        assert_eq!(
            parse(&arguments(&["connectors", "detect", "--json", "--open"])).expect("parses"),
            Some(DetectCommand {
                open: true,
                json: true
            })
        );
        assert!(parse(&arguments(&["connectors"])).is_err());
        assert!(parse(&arguments(&["connectors", "detect", "--upload"])).is_err());
    }

    #[test]
    fn catalog_is_valid_and_ids_are_fragment_safe() {
        let catalog = catalog().expect("catalog parses");
        let mut ids = BTreeSet::new();
        for agent in &catalog.agents {
            assert!(ids.insert(agent.id.as_str()), "duplicate id {}", agent.id);
            assert!(
                agent.id.chars().all(|c| c.is_ascii_lowercase() || c == '-'),
                "id {} is not fragment-safe",
                agent.id
            );
            assert!(agent.docs.starts_with("https://"));
            assert!(agent.detect.folders.iter().all(|f| f.starts_with("~/")));
            assert!(agent.note.is_some() || !agent.recommendations.is_empty());
            for recommendation in &agent.recommendations {
                assert_ne!(recommendation.snippet.text.trim(), "");
                assert!(recommendation.docs.starts_with("https://"));
            }
        }
        for expected in [
            "claude",
            "codex",
            "gemini",
            "opencode",
            "cursor-agent",
            "aider",
            "zed",
        ] {
            assert!(ids.contains(expected), "missing {expected}");
        }
    }

    #[test]
    fn detects_agents_from_a_fake_path_and_home() {
        let catalog = catalog().expect("catalog parses");
        let root = tempfile::tempdir().expect("tempdir");
        let bin = root.path().join("bin");
        let home = root.path().join("home");
        fs::create_dir_all(&bin).expect("bin");
        fs::create_dir_all(home.join(".claude")).expect("claude folder");
        fs::create_dir_all(home.join(".config/opencode")).expect("opencode folder");
        fs::write(bin.join("codex"), "").expect("codex");
        fs::write(bin.join("claude"), "").expect("claude");
        // A directory named like an executable is not an executable.
        fs::create_dir_all(bin.join("gemini")).expect("gemini directory");
        // A file named like a config folder is not a config folder.
        fs::write(home.join(".gemini"), "").expect("gemini file");

        let path = std::env::join_paths([&bin]).expect("PATH");
        let found = detect(&catalog.agents, Some(&path), Some(&home), &[String::new()]);
        let summary = found
            .iter()
            .map(|found| (found.agent.id.as_str(), found.signals.join(", ")))
            .collect::<Vec<_>>();
        assert_eq!(
            summary,
            [
                ("claude", "claude on PATH, ~/.claude".to_owned()),
                ("codex", "codex on PATH".to_owned()),
                ("opencode", "~/.config/opencode".to_owned()),
            ]
        );

        let mut text = Vec::new();
        write_text(&found, &mut text).expect("text");
        let text = String::from_utf8(text).expect("utf-8");
        assert!(text.starts_with("Found 3 coding agents on this machine."));
        assert!(text.contains("claude mcp add --scope user crumb-memory -- crumb memory serve"));
        assert!(!text.contains(&*root.path().to_string_lossy()));

        let mut json = Vec::new();
        write_json(&found, &page_url(&["claude"]), &mut json).expect("json");
        let json: serde_json::Value = serde_json::from_slice(&json).expect("valid JSON");
        assert_eq!(json["detected"][1]["id"], "codex");
        assert!(!json.to_string().contains(&*root.path().to_string_lossy()));
    }

    #[test]
    fn finds_nothing_without_path_or_home() {
        let catalog = catalog().expect("catalog parses");
        assert!(detect(&catalog.agents, None, None, &[String::new()]).is_empty());
        let mut text = Vec::new();
        write_text(&[], &mut text).expect("text");
        assert!(
            String::from_utf8(text)
                .expect("utf-8")
                .starts_with("No supported")
        );
    }

    /// Detection must work from metadata alone: an executable nobody may read
    /// or run, and a config folder nobody may list, are still found.
    #[cfg(unix)]
    #[test]
    fn detection_never_reads_or_runs_anything() {
        use std::os::unix::fs::PermissionsExt;

        let catalog = catalog().expect("catalog parses");
        let root = tempfile::tempdir().expect("tempdir");
        let bin = root.path().join("bin");
        let home = root.path().join("home");
        let folder = home.join(".codex");
        fs::create_dir_all(&bin).expect("bin");
        fs::create_dir_all(&folder).expect("codex folder");
        fs::write(folder.join("config.toml"), "secret = true").expect("config");
        fs::write(bin.join("aider"), "#!/bin/sh\nexit 1\n").expect("aider");
        fs::set_permissions(bin.join("aider"), fs::Permissions::from_mode(0o000)).expect("chmod");
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o000)).expect("chmod");

        let path = std::env::join_paths([&bin]).expect("PATH");
        let found = detect(&catalog.agents, Some(&path), Some(&home), &[String::new()]);
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o755)).expect("restore");
        let ids = found
            .iter()
            .map(|found| found.agent.id.as_str())
            .collect::<Vec<_>>();
        assert_eq!(ids, ["codex", "aider"]);
    }

    #[test]
    fn page_url_carries_only_ids_in_the_fragment() {
        assert_eq!(
            page_url(&["claude", "codex"]),
            "https://crumb.elixpo.com/connect#detected=claude,codex"
        );
        assert_eq!(
            page_url(&[]),
            "https://crumb.elixpo.com/connect#your-agents"
        );
        let url = url::Url::parse(&page_url(&["claude", "cursor-agent"])).expect("URL");
        assert_eq!(url.query(), None);
        assert_eq!(url.path(), "/connect");
        assert_eq!(url.fragment(), Some("detected=claude,cursor-agent"));
    }
}
