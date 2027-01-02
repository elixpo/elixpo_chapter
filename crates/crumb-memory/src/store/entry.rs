//! Typed memory entries, their Markdown front matter and the one validation
//! path that every write goes through.

use std::collections::BTreeSet;
use std::fmt;

use anyhow::{Context, Result, bail};
use chrono::{DateTime, SecondsFormat, SubsecRound, Utc};
use crumb_core::SecretScanner;
use serde::{Deserialize, Serialize};

use super::project::ProjectId;

/// Longest allowed summary, in characters. Summaries are a single line.
pub const MAX_SUMMARY_CHARS: usize = 120;
/// Longest allowed Markdown body, in bytes.
pub const MAX_BODY_BYTES: usize = 2 * 1024;
/// Upper bound for one entry file on disk, front matter included.
pub(crate) const MAX_ENTRY_FILE_BYTES: u64 = 8 * 1024;
const MAX_TAGS: usize = 16;
const MAX_TAG_BYTES: usize = 64;
const MAX_LINKS: usize = 32;
const MAX_METADATA_BYTES: usize = 128;
/// Longest import source path kept in provenance, in bytes.
pub const MAX_SOURCE_BYTES: usize = 512;

/// What kind of knowledge an entry holds.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd, Hash, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryType {
    /// How the user likes to work.
    Preference,
    /// Feedback that must be followed, with the reason.
    Rule,
    /// A stable truth about the project that is not obvious from the code.
    Fact,
    /// A choice that was made, with its reason and the alternatives.
    Decision,
    /// A named idea that several entries or projects refer to.
    Concept,
    /// A pointer to something outside, such as an issue, doc or URL.
    Reference,
    /// Open work or a question to come back to.
    Thread,
}

impl EntryType {
    /// Every entry type, in display order.
    pub const ALL: [Self; 7] = [
        Self::Preference,
        Self::Rule,
        Self::Fact,
        Self::Decision,
        Self::Concept,
        Self::Reference,
        Self::Thread,
    ];

    /// The lowercase name used in front matter and the index.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Preference => "preference",
            Self::Rule => "rule",
            Self::Fact => "fact",
            Self::Decision => "decision",
            Self::Concept => "concept",
            Self::Reference => "reference",
            Self::Thread => "thread",
        }
    }

    /// Parses a lowercase type name.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.as_str() == value)
    }
}

/// Lifecycle state of an entry.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd, Hash, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryStatus {
    /// Approved and current.
    Active,
    /// Waiting in `proposals/` for the user to accept or reject.
    Proposed,
    /// Replaced by a newer entry; kept for history.
    Superseded,
    /// Retired by an explicit user decision (for example a resolved conflict).
    Retired,
}

impl EntryStatus {
    /// The lowercase name used in front matter and the index.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Proposed => "proposed",
            Self::Superseded => "superseded",
            Self::Retired => "retired",
        }
    }

    /// Parses a lowercase status name.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        [
            Self::Active,
            Self::Proposed,
            Self::Superseded,
            Self::Retired,
        ]
        .into_iter()
        .find(|status| status.as_str() == value)
    }
}

/// Which area of the store an entry belongs to.
///
/// Session scope from the design is not stored on disk in phase 1: session
/// notes are distilled into proposals or dropped when the session ends.
#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd, Hash, Deserialize, Serialize)]
#[serde(into = "String", try_from = "String")]
pub enum EntryScope {
    /// The user's global preferences, visible in every project.
    Global,
    /// One project area, shared by every clone and worktree of a repository.
    Project(ProjectId),
}

impl EntryScope {
    /// Parses `global` or `project:<id>`.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        if value == "global" {
            return Some(Self::Global);
        }
        value
            .strip_prefix("project:")
            .and_then(ProjectId::parse)
            .map(Self::Project)
    }
}

impl From<EntryScope> for String {
    fn from(scope: EntryScope) -> Self {
        scope.to_string()
    }
}

impl TryFrom<String> for EntryScope {
    type Error = String;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(&value).ok_or_else(|| format!("unknown memory scope `{value}`"))
    }
}

impl fmt::Display for EntryScope {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Global => formatter.write_str("global"),
            Self::Project(id) => write!(formatter, "project:{}", id.as_str()),
        }
    }
}

/// Who wrote the entry text.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Writer {
    /// The user, directly.
    User,
    /// An agent (Crumb, a distiller, or another tool over MCP).
    Agent,
}

impl Writer {
    /// `user` or `agent`, as in front matter.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Agent => "agent",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "user" => Some(Self::User),
            "agent" => Some(Self::Agent),
            _ => None,
        }
    }
}

/// The surface the entry came from.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Surface {
    Terminal,
    Vscode,
    Chat,
    Discord,
    /// Imported from the pre-v2.5 `MEMORY.md` stores.
    Legacy,
    /// Imported by `crumb memory import` from another agent's instruction
    /// files (`CLAUDE.md`, `AGENTS.md`, Cursor or Windsurf rules, Claude
    /// Code auto memory). Always a proposal first.
    Import,
    /// Another agent over MCP, with its client name.
    Mcp(String),
}

impl Surface {
    /// The surface as written in front matter, such as `vscode` or
    /// `mcp:<client>`.
    #[must_use]
    pub fn render(&self) -> String {
        match self {
            Self::Terminal => "terminal".to_owned(),
            Self::Vscode => "vscode".to_owned(),
            Self::Chat => "chat".to_owned(),
            Self::Discord => "discord".to_owned(),
            Self::Legacy => "legacy".to_owned(),
            Self::Import => "import".to_owned(),
            Self::Mcp(client) => format!("mcp:{client}"),
        }
    }

    fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "terminal" => Self::Terminal,
            "vscode" => Self::Vscode,
            "chat" => Self::Chat,
            "discord" => Self::Discord,
            "legacy" => Self::Legacy,
            "import" => Self::Import,
            _ => Self::Mcp(value.strip_prefix("mcp:")?.to_owned()),
        })
    }
}

/// Where an entry came from and who approved it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Provenance {
    pub writer: Writer,
    pub surface: Surface,
    /// Session id that produced the entry, if any.
    pub session: Option<String>,
    /// Model that proposed the entry, when an agent wrote it.
    pub model: Option<String>,
    /// Who made the entry active. `None` while it is a proposal.
    pub approved_by: Option<String>,
    /// Set when untrusted content (web, MCP output, Discord) influenced the
    /// entry. Tainted proposals are never auto-accepted.
    pub tainted: bool,
    /// For imported entries: the file the text came from, such as
    /// `CLAUDE.md` or `.cursor/rules/style.mdc`.
    pub source: Option<String>,
}

impl Provenance {
    /// Provenance for an entry the user writes directly from `surface`.
    #[must_use]
    pub fn user(surface: Surface) -> Self {
        Self {
            writer: Writer::User,
            surface,
            session: None,
            model: None,
            approved_by: Some("user".to_owned()),
            tainted: false,
            source: None,
        }
    }

    /// Provenance for an agent proposal from `surface`.
    #[must_use]
    pub fn agent(surface: Surface, session: Option<String>, model: Option<String>) -> Self {
        Self {
            writer: Writer::Agent,
            surface,
            session,
            model,
            approved_by: None,
            tainted: false,
            source: None,
        }
    }
}

/// The caller-supplied part of a new entry. The store assigns the id, status,
/// supersession links and timestamps.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EntryDraft {
    pub entry_type: EntryType,
    pub scope: EntryScope,
    pub summary: String,
    pub body: String,
    pub tags: Vec<String>,
    pub links: Vec<String>,
    pub pinned: bool,
    /// For proposals only: the active entry this proposal corrects.
    pub supersedes: Option<String>,
    pub provenance: Provenance,
}

impl EntryDraft {
    /// A minimal draft with no tags, links or supersession.
    #[must_use]
    pub fn new(
        entry_type: EntryType,
        scope: EntryScope,
        summary: impl Into<String>,
        body: impl Into<String>,
        provenance: Provenance,
    ) -> Self {
        Self {
            entry_type,
            scope,
            summary: summary.into(),
            body: body.into(),
            tags: Vec::new(),
            links: Vec::new(),
            pinned: false,
            supersedes: None,
            provenance,
        }
    }
}

/// One stored memory entry: a Markdown file with front matter.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Entry {
    pub id: String,
    pub entry_type: EntryType,
    pub scope: EntryScope,
    pub status: EntryStatus,
    /// One line, at most [`MAX_SUMMARY_CHARS`] characters.
    pub summary: String,
    /// Markdown, at most [`MAX_BODY_BYTES`] bytes. May be empty.
    pub body: String,
    pub tags: Vec<String>,
    pub links: Vec<String>,
    pub pinned: bool,
    pub supersedes: Option<String>,
    pub superseded_by: Option<String>,
    pub provenance: Provenance,
    pub created: DateTime<Utc>,
    pub updated: DateTime<Utc>,
}

impl Entry {
    pub(crate) fn from_draft(
        id: String,
        draft: EntryDraft,
        status: EntryStatus,
        now: DateTime<Utc>,
    ) -> Self {
        Self {
            id,
            entry_type: draft.entry_type,
            scope: draft.scope,
            status,
            summary: normalize_summary(&draft.summary),
            body: normalize_body(&draft.body),
            tags: draft.tags,
            links: draft.links,
            pinned: draft.pinned,
            supersedes: draft.supersedes,
            superseded_by: None,
            provenance: draft.provenance,
            created: now,
            updated: now,
        }
    }

    /// Renders the entry as a Markdown file with front matter.
    #[must_use]
    pub fn to_markdown(&self) -> String {
        let mut out = String::from("---\n");
        push_field(&mut out, "id", &self.id);
        push_field(&mut out, "type", self.entry_type.as_str());
        push_field(&mut out, "scope", &self.scope.to_string());
        push_field(&mut out, "status", self.status.as_str());
        push_field(&mut out, "summary", &json_string(&self.summary));
        if self.pinned {
            push_field(&mut out, "pinned", "true");
        }
        if !self.tags.is_empty() {
            push_field(&mut out, "tags", &json_list(&self.tags));
        }
        if !self.links.is_empty() {
            push_field(&mut out, "links", &json_list(&self.links));
        }
        if let Some(id) = &self.supersedes {
            push_field(&mut out, "supersedes", id);
        }
        if let Some(id) = &self.superseded_by {
            push_field(&mut out, "superseded_by", id);
        }
        push_field(&mut out, "created", &format_time(self.created));
        push_field(&mut out, "updated", &format_time(self.updated));
        out.push_str("provenance:\n");
        let provenance = &self.provenance;
        push_field(&mut out, "  writer", provenance.writer.as_str());
        // Provenance values are validated to a quote-free character set, so
        // they are written plain, as in the design document.
        push_field(&mut out, "  surface", &provenance.surface.render());
        let optional = [
            ("  session", &provenance.session),
            ("  model", &provenance.model),
            ("  approved_by", &provenance.approved_by),
        ];
        for (key, value) in optional
            .into_iter()
            .filter_map(|(key, value)| Some((key, value.as_deref()?)))
        {
            push_field(&mut out, key, value);
        }
        if provenance.tainted {
            push_field(&mut out, "  tainted", "true");
        }
        if let Some(source) = &provenance.source {
            // Paths may hold spaces or quotes, so this one is JSON-quoted.
            push_field(&mut out, "  source", &json_string(source));
        }
        out.push_str("---\n");
        if !self.body.is_empty() {
            out.push_str(&self.body);
            out.push('\n');
        }
        out
    }

    /// Parses an entry file and runs the full validation path on it.
    ///
    /// # Errors
    ///
    /// Returns an error when the front matter is malformed or the entry fails
    /// validation (including the secret scan).
    pub fn from_markdown(contents: &str) -> Result<Self> {
        let contents = contents.replace("\r\n", "\n");
        let rest = contents
            .strip_prefix("---\n")
            .context("memory entry must start with front matter")?;
        let (header, body) = match rest.find("\n---\n") {
            Some(end) => (&rest[..end], &rest[end + 5..]),
            None => (
                rest.strip_suffix("\n---")
                    .context("memory entry front matter is not closed")?,
                "",
            ),
        };
        let fields = FrontMatter::parse(header)?;
        let entry = fields.build_entry(body)?;
        validate_entry(&entry)?;
        Ok(entry)
    }
}

fn push_field(out: &mut String, key: &str, value: &str) {
    out.push_str(key);
    out.push_str(": ");
    out.push_str(value);
    out.push('\n');
}

fn json_string(value: &str) -> String {
    serde_json::Value::String(value.to_owned()).to_string()
}

fn json_list(values: &[String]) -> String {
    serde_json::Value::from(values.to_vec()).to_string()
}

pub(crate) fn format_time(time: DateTime<Utc>) -> String {
    time.to_rfc3339_opts(SecondsFormat::Secs, true)
}

fn parse_time(value: &str) -> Result<DateTime<Utc>> {
    Ok(DateTime::parse_from_rfc3339(value)
        .context("memory entry timestamp is not RFC 3339")?
        .with_timezone(&Utc))
}

/// The current time truncated to whole seconds, so it survives a round trip.
pub(crate) fn now_utc() -> DateTime<Utc> {
    Utc::now().trunc_subsecs(0)
}

#[derive(Default)]
struct FrontMatter {
    top: Vec<(String, String)>,
    provenance: Vec<(String, String)>,
}

impl FrontMatter {
    fn parse(header: &str) -> Result<Self> {
        let mut fields = Self::default();
        let mut in_provenance = false;
        let mut seen = BTreeSet::new();
        for line in header.lines() {
            if line.trim().is_empty() {
                continue;
            }
            let nested = line.starts_with("  ");
            if !nested {
                in_provenance = false;
            }
            let (key, value) = line
                .trim()
                .split_once(':')
                .context("memory front matter line is not `key: value`")?;
            let (key, value) = (key.trim().to_owned(), value.trim().to_owned());
            if nested && !in_provenance {
                bail!("memory front matter has an unexpected nested field");
            }
            if !nested && key == "provenance" && value.is_empty() {
                in_provenance = true;
                continue;
            }
            let qualified = if nested {
                format!("provenance.{key}")
            } else {
                key.clone()
            };
            if !seen.insert(qualified) {
                bail!("memory front matter repeats `{key}`");
            }
            let target = if nested {
                &mut fields.provenance
            } else {
                &mut fields.top
            };
            target.push((key, value));
        }
        Ok(fields)
    }

    fn top(&self, key: &str) -> Option<&str> {
        lookup(&self.top, key)
    }

    fn required(&self, key: &str) -> Result<&str> {
        self.top(key)
            .with_context(|| format!("memory entry is missing `{key}`"))
    }

    fn build_entry(&self, body: &str) -> Result<Entry> {
        let entry_type = self.required("type")?;
        let scope = self.required("scope")?;
        let status = self.required("status")?;
        Ok(Entry {
            id: self.required("id")?.to_owned(),
            entry_type: EntryType::parse(entry_type).context("unknown memory entry type")?,
            scope: EntryScope::parse(scope).context("unknown memory entry scope")?,
            status: EntryStatus::parse(status).context("unknown memory entry status")?,
            summary: scalar(self.required("summary")?)?,
            body: body.trim_end_matches('\n').to_owned(),
            tags: self.top("tags").map(list).transpose()?.unwrap_or_default(),
            links: self.top("links").map(list).transpose()?.unwrap_or_default(),
            pinned: flag(self.top("pinned"))?,
            supersedes: self.top("supersedes").map(scalar).transpose()?,
            superseded_by: self.top("superseded_by").map(scalar).transpose()?,
            provenance: self.provenance()?,
            created: parse_time(self.required("created")?)?,
            updated: parse_time(self.required("updated")?)?,
        })
    }

    fn provenance(&self) -> Result<Provenance> {
        let get = |key: &str| lookup(&self.provenance, key).map(scalar).transpose();
        let writer = get("writer")?.context("memory provenance is missing `writer`")?;
        let surface = get("surface")?.context("memory provenance is missing `surface`")?;
        Ok(Provenance {
            writer: Writer::parse(&writer).context("unknown memory writer")?,
            surface: Surface::parse(&surface).context("unknown memory surface")?,
            session: get("session")?,
            model: get("model")?,
            approved_by: get("approved_by")?,
            tainted: flag(lookup(&self.provenance, "tainted"))?,
            source: get("source")?,
        })
    }
}

fn lookup<'a>(fields: &'a [(String, String)], key: &str) -> Option<&'a str> {
    fields
        .iter()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.as_str())
}

fn scalar(value: &str) -> Result<String> {
    if value.starts_with('"') {
        return serde_json::from_str(value).context("memory front matter string is malformed");
    }
    Ok(value.to_owned())
}

fn list(value: &str) -> Result<Vec<String>> {
    serde_json::from_str(value).context("memory front matter list is malformed")
}

fn flag(value: Option<&str>) -> Result<bool> {
    match value {
        None | Some("false") => Ok(false),
        Some("true") => Ok(true),
        Some(_) => bail!("memory front matter flag must be `true` or `false`"),
    }
}

/// Collapses whitespace so the summary is one line.
pub(crate) fn normalize_summary(summary: &str) -> String {
    summary.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Normalises line endings and trims blank lines around the body.
pub(crate) fn normalize_body(body: &str) -> String {
    body.replace("\r\n", "\n")
        .trim_matches('\n')
        .trim_end()
        .to_owned()
}

/// Whether `id` is a valid entry (`m_`), proposal (`p_`) or migrated legacy
/// (`mem_`) id.
#[must_use]
pub fn is_valid_entry_id(id: &str) -> bool {
    let hex = |value: &str, len: usize| {
        value.len() == len
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    };
    id.strip_prefix("m_").is_some_and(|rest| hex(rest, 12))
        || id.strip_prefix("p_").is_some_and(|rest| hex(rest, 12))
        || id.strip_prefix("mem_").is_some_and(|rest| hex(rest, 24))
}

pub(crate) fn is_valid_tag(tag: &str) -> bool {
    !tag.is_empty()
        && tag.len() <= MAX_TAG_BYTES
        && tag
            .chars()
            .all(|character| character.is_alphanumeric() || " ._-:/".contains(character))
}

fn is_valid_metadata(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_METADATA_BYTES
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "._-:/@+".contains(character))
}

/// Refuses text that the full secret scanner, or the legacy marker check,
/// flags. The error never echoes the matched text.
///
/// Every write path (user writes, proposals, migration) calls this through
/// [`validate_entry`]; export calls it again on the rendered digest.
///
/// # Errors
///
/// Returns an error naming the kind of match when a secret is found.
pub fn ensure_no_secrets(text: &str) -> Result<()> {
    let mut scanner = SecretScanner::new();
    for line in text.lines() {
        if let Some(found) = scanner.scan_line(line) {
            bail!(
                "memory refused: it may contain a secret ({})",
                found.description
            );
        }
    }
    if crate::looks_sensitive(text) {
        bail!("memory refused: it may contain a credential marker");
    }
    Ok(())
}

/// The single validation path for every entry the store writes or reads.
///
/// Checks the id, the summary (one line, at most 120 characters), the body
/// size, tags, links, supersession, provenance metadata, timestamps, and runs
/// [`ensure_no_secrets`] over all free text.
///
/// # Errors
///
/// Returns an error describing the first problem found.
pub fn validate_entry(entry: &Entry) -> Result<()> {
    if !is_valid_entry_id(&entry.id) {
        bail!("memory entry id is invalid");
    }
    validate_text(entry)?;
    if entry.tags.len() > MAX_TAGS || !entry.tags.iter().all(|tag| is_valid_tag(tag)) {
        bail!("memory entries allow at most {MAX_TAGS} tags of 1-{MAX_TAG_BYTES} safe bytes");
    }
    if entry.links.len() > MAX_LINKS || !entry.links.iter().all(|id| is_valid_entry_id(id)) {
        bail!("memory entry links must be at most {MAX_LINKS} valid entry ids");
    }
    for link in [&entry.supersedes, &entry.superseded_by]
        .into_iter()
        .flatten()
    {
        if !is_valid_entry_id(link) || link == &entry.id {
            bail!("memory entry has invalid supersession metadata");
        }
    }
    if (entry.status == EntryStatus::Superseded) != entry.superseded_by.is_some() {
        bail!("only superseded memory entries name the entry that replaced them");
    }
    validate_provenance(entry)?;
    if entry.updated < entry.created {
        bail!("memory entry update time predates creation");
    }
    let mut scanned = format!("{}\n{}\n", entry.summary, entry.body);
    for value in entry.tags.iter().chain(
        [&entry.provenance.session, &entry.provenance.model]
            .into_iter()
            .flatten(),
    ) {
        scanned.push_str(value);
        scanned.push('\n');
    }
    // A source is a file path: scan each folder name on its own, so a long
    // path with mixed case and digits is not mistaken for one random token.
    if let Some(source) = &entry.provenance.source {
        scanned.push_str(&source.replace(['/', '\\'], " "));
        scanned.push('\n');
    }
    ensure_no_secrets(&scanned)
}

fn validate_text(entry: &Entry) -> Result<()> {
    let summary = &entry.summary;
    if summary.trim().is_empty()
        || summary.trim() != summary
        || summary.chars().any(char::is_control)
        || summary.chars().count() > MAX_SUMMARY_CHARS
    {
        bail!("memory summary must be one line of 1-{MAX_SUMMARY_CHARS} characters");
    }
    if entry.body.len() > MAX_BODY_BYTES {
        bail!("memory body exceeds {MAX_BODY_BYTES} bytes");
    }
    if entry
        .body
        .chars()
        .any(|character| character.is_control() && character != '\n' && character != '\t')
    {
        bail!("memory body contains control characters");
    }
    Ok(())
}

fn validate_provenance(entry: &Entry) -> Result<()> {
    let provenance = &entry.provenance;
    if let Surface::Mcp(client) = &provenance.surface
        && !is_valid_metadata(client)
    {
        bail!("memory provenance has an invalid MCP client name");
    }
    for value in [
        &provenance.session,
        &provenance.model,
        &provenance.approved_by,
    ]
    .into_iter()
    .flatten()
    {
        if !is_valid_metadata(value) {
            bail!("memory provenance metadata must be 1-{MAX_METADATA_BYTES} safe bytes");
        }
    }
    if let Some(source) = &provenance.source
        && (source.trim().is_empty()
            || source.len() > MAX_SOURCE_BYTES
            || source.chars().any(char::is_control))
    {
        bail!("memory provenance source must be one line of 1-{MAX_SOURCE_BYTES} bytes");
    }
    let proposed = entry.status == EntryStatus::Proposed;
    if proposed == provenance.approved_by.is_some() {
        bail!("approved memory names its approver and proposals do not");
    }
    Ok(())
}
