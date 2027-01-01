//! Experiment switches for how shell output is compressed before the model
//! sees it, for evaluations that compare compression strategies.
//!
//! The switches are read once per process from the environment that started
//! Crumb. Nothing a tool call or the model does can set or change them: the
//! agent shell cannot change its parent's environment, and these variables are
//! removed from what agent commands inherit.
//!
//! With no switch set, Crumb behaves exactly as it does without this module.

use std::path::PathBuf;
use std::sync::OnceLock;

use anyhow::{Context, Result, bail};

/// Picks the compression condition: `none`, `truncate`, `rtk`, `summary`,
/// `diagnostic`, or `default` (the same as unset).
pub const COMPRESSION_VARIABLE: &str = "CRUMB_EVAL_COMPRESSION";
/// `false` (or `0`, `no`, `off`) withholds every way back to the raw output
/// of a shell command. Unset means `true`.
pub const RECOVERABLE_VARIABLE: &str = "CRUMB_EVAL_RECOVERABLE";
/// The byte budget of the `truncate` condition, and the size above which the
/// `summary` condition summarizes.
pub const TRUNCATE_BYTES_VARIABLE: &str = "CRUMB_EVAL_TRUNCATE_BYTES";
/// A JSON Lines file that gets one record per tool call, with the text the
/// model was shown. Keep it outside the agent's workspace.
pub const OBSERVATION_LOG_VARIABLE: &str = "CRUMB_EVAL_OBSERVATION_LOG";
/// Every experiment variable starts with this; agent commands never see them.
pub const EVAL_VARIABLE_PREFIX: &str = "CRUMB_EVAL_";

/// The same head and tail room a default shell result gets: 12 KiB less the
/// 2 KiB kept for problem lines from the cut middle.
pub const DEFAULT_TRUNCATE_BYTES: usize = 10 * 1024;

/// Marker the `truncate` condition puts where it cut the middle. It says
/// nothing about how to get the cut part back.
pub const TRUNCATION_MARKER: &str = "\n[... middle of the output cut ...]\n";

/// How shell output is reduced before the model sees it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Compression {
    /// Redaction only, within the hard safety caps.
    None,
    /// Plain head and tail to a fixed byte budget.
    Truncate,
    /// RTK's own command rewrite (`rtk rewrite`), nothing else.
    Rtk,
    /// A model-written summary of long output.
    Summary,
    /// Crumb's diagnostics-preserving filter without RTK.
    Diagnostic,
}

impl Compression {
    /// Every condition, in the order the study lists them.
    pub const ALL: [Self; 5] = [
        Self::None,
        Self::Truncate,
        Self::Rtk,
        Self::Summary,
        Self::Diagnostic,
    ];

    /// Parses a condition name, ignoring case and surrounding spaces.
    ///
    /// # Errors
    ///
    /// Returns an error naming the accepted values for anything else.
    pub fn parse(value: &str) -> Result<Self> {
        let value = value.trim();
        Self::ALL
            .into_iter()
            .find(|condition| condition.name().eq_ignore_ascii_case(value))
            .with_context(|| {
                format!(
                    "unknown {COMPRESSION_VARIABLE} value `{value}`; use none, truncate, rtk, summary, diagnostic or default"
                )
            })
    }

    /// The condition's name as it is set and logged.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Truncate => "truncate",
            Self::Rtk => "rtk",
            Self::Summary => "summary",
            Self::Diagnostic => "diagnostic",
        }
    }
}

/// The experiment switches in effect for this process.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ObservationPolicy {
    /// `None` keeps today's behaviour: RTK rewrite, Crumb's filter with the
    /// guarded RTK pipe, and the harness's shell result shaping.
    pub compression: Option<Compression>,
    /// Whether the agent may get raw output back (RTK tee and recall files,
    /// `rtk bypass`, the raw tails of `diagnose_last_failure`).
    pub recoverable: bool,
    pub truncate_bytes: usize,
    pub log: Option<PathBuf>,
}

impl Default for ObservationPolicy {
    fn default() -> Self {
        Self {
            compression: None,
            recoverable: true,
            truncate_bytes: DEFAULT_TRUNCATE_BYTES,
            log: None,
        }
    }
}

impl ObservationPolicy {
    /// The policy from this process's environment, read on first use.
    ///
    /// # Errors
    ///
    /// Returns the parse error when a variable holds an unknown value, so a
    /// misspelt condition never silently runs as the default.
    pub fn current() -> Result<&'static Self> {
        static POLICY: OnceLock<Result<ObservationPolicy, String>> = OnceLock::new();
        POLICY
            .get_or_init(|| {
                Self::from_lookup(|name| std::env::var(name).ok())
                    .map_err(|error| format!("{error:#}"))
            })
            .as_ref()
            .map_err(|error| anyhow::anyhow!("{error}"))
    }

    /// The policy, or the default when the environment holds an invalid
    /// value (tool registration reports that error instead).
    #[must_use]
    pub fn current_or_default() -> &'static Self {
        static DEFAULT: OnceLock<ObservationPolicy> = OnceLock::new();
        Self::current().unwrap_or_else(|_| DEFAULT.get_or_init(Self::default))
    }

    /// Builds the policy from `lookup`, which returns a variable's value.
    ///
    /// # Errors
    ///
    /// Returns an error for an unknown condition, a recoverable value that is
    /// not a boolean, or a truncation budget that is not a positive integer.
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self> {
        let set = |name: &str| lookup(name).filter(|value| !value.trim().is_empty());
        let compression = set(COMPRESSION_VARIABLE)
            .filter(|value| !value.trim().eq_ignore_ascii_case("default"))
            .map(|value| Compression::parse(&value))
            .transpose()?;
        let recoverable = match set(RECOVERABLE_VARIABLE) {
            None => true,
            Some(value) => parse_switch(&value)
                .with_context(|| format!("{RECOVERABLE_VARIABLE} must be true or false"))?,
        };
        let truncate_bytes = match set(TRUNCATE_BYTES_VARIABLE) {
            None => DEFAULT_TRUNCATE_BYTES,
            Some(value) => value
                .trim()
                .parse::<usize>()
                .ok()
                .filter(|bytes| *bytes > 0)
                .with_context(|| {
                    format!("{TRUNCATE_BYTES_VARIABLE} must be a positive number of bytes")
                })?,
        };
        Ok(Self {
            compression,
            recoverable,
            truncate_bytes,
            log: set(OBSERVATION_LOG_VARIABLE).map(PathBuf::from),
        })
    }

    /// The condition's name for logs: `default` when none is set.
    #[must_use]
    pub fn label(&self) -> &'static str {
        self.compression.map_or("default", Compression::name)
    }

    /// Whether commands go through `rtk rewrite` before they run: by default
    /// and in the `rtk` condition only.
    #[must_use]
    pub const fn rewrites_commands(&self) -> bool {
        matches!(self.compression, None | Some(Compression::Rtk))
    }

    /// Whether the harness shapes shell results as it does by default
    /// (middle cut plus problem lines from the cut part). The other
    /// conditions get a plain head and tail at the hard cap, so no
    /// diagnostics are added back to what the condition removed.
    #[must_use]
    pub const fn keeps_default_shell_shaping(&self) -> bool {
        matches!(self.compression, None | Some(Compression::Diagnostic))
    }
}

fn parse_switch(value: &str) -> Result<bool> {
    match value.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Ok(true),
        "0" | "false" | "no" | "off" => Ok(false),
        other => bail!("not a boolean: `{other}`"),
    }
}

/// Keeps the head and tail of `text` within `budget` bytes, with
/// [`TRUNCATION_MARKER`] where the middle was cut. Text within the budget is
/// returned unchanged; cuts fall on character boundaries.
#[must_use]
pub fn head_tail(text: &str, budget: usize) -> String {
    if text.len() <= budget {
        return text.to_owned();
    }
    if budget <= TRUNCATION_MARKER.len() {
        return text[..floor_boundary(text, budget)].to_owned();
    }
    let room = budget - TRUNCATION_MARKER.len();
    let head_end = floor_boundary(text, room.div_ceil(2));
    let mut tail_start = text.len() - room / 2;
    while !text.is_char_boundary(tail_start) {
        tail_start += 1;
    }
    format!(
        "{}{TRUNCATION_MARKER}{}",
        &text[..head_end],
        &text[tail_start..]
    )
}

fn floor_boundary(text: &str, mut index: usize) -> usize {
    index = index.min(text.len());
    while !text.is_char_boundary(index) {
        index -= 1;
    }
    index
}

/// A rough token count for byte sizes in logs: four bytes per token. Score
/// with a real tokenizer from the logged text when precision matters.
#[must_use]
pub const fn estimated_tokens(bytes: usize) -> usize {
    bytes.div_ceil(4)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn policy(pairs: &[(&str, &str)]) -> Result<ObservationPolicy> {
        let values: HashMap<String, String> = pairs
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect();
        ObservationPolicy::from_lookup(|name| values.get(name).cloned())
    }

    #[test]
    fn nothing_set_is_todays_behaviour() {
        let policy = policy(&[]).expect("empty environment parses");
        assert_eq!(policy, ObservationPolicy::default());
        assert_eq!(policy.label(), "default");
        assert!(policy.rewrites_commands());
        assert!(policy.keeps_default_shell_shaping());
        assert!(policy.recoverable);
    }

    #[test]
    fn every_condition_parses_by_name_and_case() {
        for condition in Compression::ALL {
            assert_eq!(Compression::parse(condition.name()).ok(), Some(condition));
            let shouted = format!(" {} ", condition.name().to_ascii_uppercase());
            assert_eq!(Compression::parse(&shouted).ok(), Some(condition));
        }
        assert!(Compression::parse("gzip").is_err());
        let set = policy(&[(COMPRESSION_VARIABLE, "Truncate")]).expect("valid condition");
        assert_eq!(set.compression, Some(Compression::Truncate));
        assert_eq!(set.label(), "truncate");
        let default = policy(&[(COMPRESSION_VARIABLE, "default")]).expect("default parses");
        assert_eq!(default.compression, None);
        assert!(policy(&[(COMPRESSION_VARIABLE, "gzip")]).is_err());
    }

    #[test]
    fn only_default_and_rtk_rewrite_commands() {
        let rewriting = [None, Some(Compression::Rtk)];
        for compression in [None].into_iter().chain(Compression::ALL.map(Some)) {
            let policy = ObservationPolicy {
                compression,
                ..ObservationPolicy::default()
            };
            assert_eq!(policy.rewrites_commands(), rewriting.contains(&compression));
            assert_eq!(
                policy.keeps_default_shell_shaping(),
                matches!(compression, None | Some(Compression::Diagnostic))
            );
        }
    }

    #[test]
    fn recoverable_and_budget_switches_parse() {
        for (value, expected) in [
            ("false", false),
            ("0", false),
            ("OFF", false),
            ("yes", true),
        ] {
            let parsed = policy(&[(RECOVERABLE_VARIABLE, value)]).expect("boolean parses");
            assert_eq!(parsed.recoverable, expected, "{value}");
        }
        assert!(policy(&[(RECOVERABLE_VARIABLE, "maybe")]).is_err());
        let budget = policy(&[(TRUNCATE_BYTES_VARIABLE, "2048")]).expect("budget parses");
        assert_eq!(budget.truncate_bytes, 2048);
        assert!(policy(&[(TRUNCATE_BYTES_VARIABLE, "0")]).is_err());
        assert!(policy(&[(TRUNCATE_BYTES_VARIABLE, "lots")]).is_err());
        let logged = policy(&[(OBSERVATION_LOG_VARIABLE, "/tmp/observations.jsonl")])
            .expect("log path parses");
        assert_eq!(
            logged.log.as_deref(),
            Some(std::path::Path::new("/tmp/observations.jsonl"))
        );
    }

    #[test]
    fn head_tail_keeps_both_ends_within_the_budget() {
        let text = format!("{}{}{}", "h".repeat(100), "m".repeat(1000), "t".repeat(100));
        let cut = head_tail(&text, 200);
        assert!(cut.len() <= 200);
        assert!(cut.starts_with('h'));
        assert!(cut.ends_with('t'));
        assert!(cut.contains(TRUNCATION_MARKER));
        // The marker's own "middle" has an m; none of the cut text may.
        assert!(!cut.replace(TRUNCATION_MARKER, "").contains('m'));
        assert_eq!(head_tail("short", 200), "short");
        assert_eq!(head_tail(&text, 10), "h".repeat(10));
    }

    #[test]
    fn head_tail_cuts_on_character_boundaries() {
        let text = "é".repeat(500);
        for budget in [TRUNCATION_MARKER.len() + 1, 61, 100, 333] {
            let cut = head_tail(&text, budget);
            assert!(cut.len() <= budget, "{budget}");
        }
        assert_eq!(estimated_tokens(0), 0);
        assert_eq!(estimated_tokens(9), 3);
    }
}
