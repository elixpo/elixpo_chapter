//! Project ids: every clone and worktree of one repository maps to one id.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

const PROJECT_ID_HEX: usize = 16;
const MAX_GIT_FILE_BYTES: u64 = 256 * 1024;

/// Stable id of one project area: 16 lowercase hex characters.
#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd, Hash)]
pub struct ProjectId(String);

impl ProjectId {
    /// Accepts an id previously produced by this module.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        (value.len() == PROJECT_ID_HEX
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
        .then(|| Self(value.to_owned()))
    }

    /// The id as stored in paths and front matter.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Derives the project id for a working directory.
    ///
    /// In order of preference:
    /// 1. the normalised URL of the `origin` remote (or the first remote by
    ///    name), so clones and worktrees of one repository share an id;
    /// 2. the canonical path of the repository's common git directory, which
    ///    every worktree of a remote-less repository shares;
    /// 3. the canonical path of `workspace` when it is not in a git repository.
    ///
    /// This reads `.git` files directly and never runs `git` or touches the
    /// network.
    #[must_use]
    pub fn for_workspace(workspace: &Path) -> Self {
        if let Some(common_dir) = find_git_common_dir(workspace) {
            if let Some(url) = read_remote_url(&common_dir.join("config"))
                && let Some(id) = Self::from_remote_url(&url)
            {
                return id;
            }
            return Self::hashed("gitdir", &canonical_string(&common_dir));
        }
        Self::hashed("path", &canonical_string(workspace))
    }

    /// Derives the id from a remote URL, or `None` when it cannot be
    /// normalised.
    #[must_use]
    pub fn from_remote_url(url: &str) -> Option<Self> {
        normalize_remote_url(url).map(|normalized| Self::hashed("remote", &normalized))
    }

    fn hashed(kind: &str, value: &str) -> Self {
        let digest = Sha256::digest(format!("crumb-memory-project-v1\0{kind}\0{value}").as_bytes());
        Self(format!("{digest:x}")[..PROJECT_ID_HEX].to_owned())
    }
}

/// Normalises a git remote URL so that https, ssh and scp-style spellings of
/// one repository compare equal: `host/owner/repo`, lowercased, without
/// scheme, credentials, port, trailing slash or `.git` suffix.
///
/// Credentials embedded in the URL are dropped and never reach the id.
#[must_use]
pub fn normalize_remote_url(url: &str) -> Option<String> {
    let url = url.trim();
    if url.is_empty() {
        return None;
    }
    let (host, path) = if let Some((_, rest)) = url.split_once("://") {
        let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
        let host = authority
            .rsplit_once('@')
            .map_or(authority, |(_, host)| host);
        let host = host.split_once(':').map_or(host, |(host, _)| host);
        (host, path)
    } else if let Some((authority, path)) = url.split_once(':')
        && !authority.contains('/')
        && authority.len() > 1
    {
        let host = authority
            .rsplit_once('@')
            .map_or(authority, |(_, host)| host);
        (host, path)
    } else {
        ("local", url)
    };
    let path = path.trim_matches('/');
    let path = path
        .strip_suffix(".git")
        .unwrap_or(path)
        .trim_end_matches('/');
    if host.is_empty() || path.is_empty() {
        return None;
    }
    Some(format!("{host}/{path}").to_lowercase())
}

/// The folder of the git checkout that holds `workspace`: the nearest
/// ancestor with a `.git` entry. For a linked worktree this is the worktree
/// itself, where its own CLAUDE.md or AGENTS.md lives.
#[must_use]
pub fn git_checkout_root(workspace: &Path) -> Option<PathBuf> {
    workspace
        .ancestors()
        .find(|directory| directory.join(".git").exists())
        .map(Path::to_path_buf)
}

/// The main working tree of the repository that holds `workspace`, shared
/// by all its linked worktrees: the parent of the common `.git` directory.
/// `None` outside git, or for a bare repository.
#[must_use]
pub fn git_main_root(workspace: &Path) -> Option<PathBuf> {
    let common = find_git_common_dir(workspace)?;
    let common = fs::canonicalize(&common).unwrap_or(common);
    if common.file_name()? != ".git" {
        return None;
    }
    common.parent().map(Path::to_path_buf)
}

/// Finds the shared git directory for `workspace`, following worktree
/// `.git` files and their `commondir`.
fn find_git_common_dir(workspace: &Path) -> Option<PathBuf> {
    for ancestor in workspace.ancestors() {
        let dot_git = ancestor.join(".git");
        let Ok(metadata) = fs::metadata(&dot_git) else {
            continue;
        };
        let git_dir = if metadata.is_dir() {
            dot_git
        } else if metadata.is_file() {
            let pointer = read_small(&dot_git)?;
            let target = pointer.trim().strip_prefix("gitdir:")?.trim();
            ancestor.join(target)
        } else {
            return None;
        };
        let common = read_small(&git_dir.join("commondir"))
            .map_or_else(|| git_dir.clone(), |relative| git_dir.join(relative.trim()));
        return Some(common);
    }
    None
}

/// Reads the `origin` remote URL, or the first remote's by name.
fn read_remote_url(config: &Path) -> Option<String> {
    let contents = read_small(config)?;
    let mut remotes = BTreeMap::<String, String>::new();
    let mut current: Option<String> = None;
    for line in contents.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            current = line
                .strip_prefix("[remote \"")
                .and_then(|rest| rest.strip_suffix("\"]"))
                .map(str::to_owned);
            continue;
        }
        let Some(name) = &current else { continue };
        if let Some((key, value)) = line.split_once('=')
            && key.trim().eq_ignore_ascii_case("url")
        {
            remotes
                .entry(name.clone())
                .or_insert_with(|| value.trim().trim_matches('"').to_owned());
        }
    }
    remotes
        .remove("origin")
        .or_else(|| remotes.into_values().next())
}

fn read_small(path: &Path) -> Option<String> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_GIT_FILE_BYTES {
        return None;
    }
    fs::read_to_string(path).ok()
}

fn canonical_string(path: &Path) -> String {
    fs::canonicalize(path)
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .into_owned()
}
