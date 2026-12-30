//! The research loop spec: a Markdown file whose front matter sets the
//! loop's rules and whose body is the human's instructions to the agent.
//!
//! # Front matter subset
//!
//! Crumb has no YAML parser, so the front matter is a small subset of YAML:
//!
//! - the file starts with a `---` line and the front matter ends at the next
//!   `---` line;
//! - each field is a `key: value` line that starts at the beginning of the
//!   line;
//! - a value is plain, `'single quoted'` (write `''` for a quote) or
//!   `"double quoted"` (`\"` and `\\` are the only escapes); a plain value
//!   ends at ` #`, which starts a comment;
//! - a list is either `[a, b]` on the key's line, or the key alone followed
//!   by indented `- item` lines;
//! - blank lines and lines starting with `#` are skipped;
//! - an unknown or repeated key is an error, so a typo never loosens a rule.
//!
//! Quote a `metric` regex in single quotes so its backslashes stay as they
//! are. The skill discovery parser in PR #655 reads a similar subset but has
//! no lists and ignores unknown keys, so it is not reused here.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use regex::{Regex, RegexBuilder};

/// Experiments when the spec sets no `max_experiments`.
pub(crate) const DEFAULT_MAX_EXPERIMENTS: u32 = 100;
/// Experiment wall time when the spec sets no `timeout`.
pub(crate) const DEFAULT_TIMEOUT: Duration = Duration::from_mins(10);
/// The largest spec file read.
const MAX_SPEC_BYTES: usize = 64 * 1024;

const KEYS: &[&str] = &[
    "editable",
    "run",
    "metric",
    "goal",
    "timeout",
    "max_experiments",
    "max_hours",
    "stop_after_no_improvement",
    "branch",
    "network",
    "require_network_off",
];

/// Whether a lower or a higher metric is better.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Goal {
    Minimize,
    Maximize,
}

impl Goal {
    /// Whether `candidate` is strictly better than `best`.
    pub(crate) fn improves(self, candidate: f64, best: f64) -> bool {
        match self {
            Self::Minimize => candidate < best,
            Self::Maximize => candidate > best,
        }
    }

    pub(crate) const fn describe(self) -> &'static str {
        match self {
            Self::Minimize => "lower is better",
            Self::Maximize => "higher is better",
        }
    }
}

/// A parsed, validated loop spec. It is read once when the loop starts.
#[derive(Clone, Debug)]
pub(crate) struct ResearchSpec {
    /// Workspace-relative globs of the only files the agent may change.
    pub editable: Vec<String>,
    /// The experiment command.
    pub run: String,
    /// The metric regex; its one capture group is the number.
    pub metric: Regex,
    /// A short name for the metric, taken from the start of the regex.
    pub metric_name: String,
    pub goal: Goal,
    /// Wall time for one experiment.
    pub timeout: Duration,
    pub max_experiments: u32,
    pub max_duration: Option<Duration>,
    pub stop_after_no_improvement: Option<u32>,
    pub branch: String,
    /// Whether the experiment command may use the network.
    pub network: bool,
    /// Refuse to start when this machine cannot block the network for the
    /// experiment command (instead of running it with a warning).
    pub require_network_off: bool,
    /// The body: the human's instructions to the agent.
    pub instructions: String,
}

impl ResearchSpec {
    /// Reads and parses a spec file.
    ///
    /// # Errors
    ///
    /// Returns an error when the file cannot be read or is not a valid spec.
    pub(crate) fn load(path: &Path, today: &str) -> Result<(Self, Vec<u8>)> {
        let bytes =
            std::fs::read(path).with_context(|| format!("cannot read `{}`", path.display()))?;
        if bytes.len() > MAX_SPEC_BYTES {
            bail!("`{}` is larger than 64 KiB", path.display());
        }
        let text = std::str::from_utf8(&bytes)
            .with_context(|| format!("`{}` is not UTF-8", path.display()))?;
        let spec = Self::parse(text, today)
            .with_context(|| format!("`{}` is not a valid research spec", path.display()))?;
        Ok((spec, bytes))
    }

    /// Parses a spec; `today` (`YYYY-MM-DD`) names the default branch.
    ///
    /// # Errors
    ///
    /// Returns an error naming the first problem found.
    pub(crate) fn parse(text: &str, today: &str) -> Result<Self> {
        let (fields, body) = front_matter(text)?;
        let editable = match fields.get("editable") {
            Some(Value::List(items)) if !items.is_empty() => items.clone(),
            Some(Value::Scalar(item)) if !item.is_empty() => vec![item.clone()],
            _ => bail!("`editable` must list at least one file or glob"),
        };
        crumb_tools::EditableScope::new(&editable)?;
        let run = required_scalar(&fields, "run")?;
        let metric_source = required_scalar(&fields, "metric")?;
        let metric = RegexBuilder::new(&metric_source)
            .multi_line(true)
            .build()
            .with_context(|| format!("`metric` is not a valid regex: {metric_source}"))?;
        if metric.captures_len() != 2 {
            bail!("`metric` must have exactly one capture group, around the number");
        }
        let goal = match required_scalar(&fields, "goal")?.as_str() {
            "minimize" | "minimise" => Goal::Minimize,
            "maximize" | "maximise" => Goal::Maximize,
            other => bail!("`goal` must be minimize or maximize, not `{other}`"),
        };
        let timeout = optional_scalar(&fields, "timeout")?
            .map(|value| parse_duration(&value))
            .transpose()?
            .unwrap_or(DEFAULT_TIMEOUT);
        let max_experiments = optional_count(&fields, "max_experiments")?;
        let max_duration = optional_scalar(&fields, "max_hours")?
            .map(|value| parse_hours(&value))
            .transpose()?;
        let branch =
            optional_scalar(&fields, "branch")?.unwrap_or_else(|| format!("research/{today}"));
        validate_branch(&branch)?;
        let network = optional_flag(&fields, "network")?;
        let require_network_off = optional_flag(&fields, "require_network_off")?;
        if require_network_off && network {
            bail!("`require_network_off: true` needs `network: false`");
        }
        Ok(Self {
            editable,
            run,
            metric_name: metric_name(&metric_source),
            metric,
            goal,
            timeout,
            max_experiments: max_experiments.unwrap_or(DEFAULT_MAX_EXPERIMENTS),
            max_duration,
            stop_after_no_improvement: optional_count(&fields, "stop_after_no_improvement")?,
            branch,
            network,
            require_network_off,
            instructions: body.trim().to_owned(),
        })
    }

    /// The metric in `output`: the capture of the last match, as a finite
    /// number. Scripts print progress first and the final result last.
    pub(crate) fn extract_metric(&self, output: &str) -> Option<f64> {
        self.metric
            .captures_iter(output)
            .filter_map(|captures| captures.get(1))
            .filter_map(|number| number.as_str().trim().parse::<f64>().ok())
            .filter(|number| number.is_finite())
            .last()
    }
}

/// An optional `true`/`false` field; missing means false.
fn optional_flag(fields: &BTreeMap<String, Value>, key: &str) -> Result<bool> {
    Ok(match optional_scalar(fields, key)?.as_deref() {
        None | Some("false" | "no" | "off") => false,
        Some("true" | "yes" | "on") => true,
        Some(other) => bail!("`{key}` must be true or false, not `{other}`"),
    })
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum Value {
    Scalar(String),
    List(Vec<String>),
}

/// Splits the front matter into fields and returns the body after it.
fn front_matter(text: &str) -> Result<(BTreeMap<String, Value>, &str)> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = text.split_inclusive('\n');
    if lines.next().map(str::trim_end) != Some("---") {
        bail!("the file must start with a `---` front matter line");
    }
    let mut fields = BTreeMap::new();
    let mut open_list: Option<String> = None;
    let mut consumed = text.find('\n').map_or(text.len(), |end| end + 1);
    for line in lines {
        consumed += line.len();
        let trimmed = line.trim_end();
        if trimmed == "---" {
            return Ok((fields, &text[consumed..]));
        }
        let content = trimmed.trim_start();
        if content.is_empty() || content.starts_with('#') {
            continue;
        }
        if trimmed.starts_with([' ', '\t']) {
            let (Some(key), Some(item)) = (open_list.as_ref(), content.strip_prefix('-')) else {
                bail!("unexpected indented line `{content}`");
            };
            if let Some(Value::List(items)) = fields.get_mut(key) {
                items.push(scalar(item.trim())?);
            }
            continue;
        }
        open_list = None;
        let (key, value) = trimmed
            .split_once(':')
            .with_context(|| format!("expected `key: value`, found `{trimmed}`"))?;
        let key = key.trim();
        if !KEYS.contains(&key) {
            bail!(
                "unknown field `{key}`; known fields are {}",
                KEYS.join(", ")
            );
        }
        let value = value.trim();
        let parsed = if value.is_empty() {
            open_list = Some(key.to_owned());
            Value::List(Vec::new())
        } else if let Some(inner) = value.strip_prefix('[').and_then(|v| v.strip_suffix(']')) {
            Value::List(
                inner
                    .split(',')
                    .map(str::trim)
                    .filter(|item| !item.is_empty())
                    .map(scalar)
                    .collect::<Result<_>>()?,
            )
        } else {
            Value::Scalar(scalar(value)?)
        };
        if fields.insert(key.to_owned(), parsed).is_some() {
            bail!("field `{key}` is set twice");
        }
    }
    bail!("the front matter has no closing `---` line")
}

/// One value: quoted, or plain up to a ` #` comment.
fn scalar(value: &str) -> Result<String> {
    if let Some(inner) = value.strip_prefix('\'') {
        let inner = inner
            .strip_suffix('\'')
            .with_context(|| format!("unterminated quote in `{value}`"))?;
        return Ok(inner.replace("''", "'"));
    }
    if let Some(inner) = value.strip_prefix('"') {
        let inner = inner
            .strip_suffix('"')
            .with_context(|| format!("unterminated quote in `{value}`"))?;
        let mut unescaped = String::with_capacity(inner.len());
        let mut characters = inner.chars();
        while let Some(character) = characters.next() {
            if character == '\\' {
                match characters.next() {
                    Some(escaped @ ('"' | '\\')) => unescaped.push(escaped),
                    _ => bail!("only \\\" and \\\\ escapes are supported in `{value}`"),
                }
            } else {
                unescaped.push(character);
            }
        }
        return Ok(unescaped);
    }
    let plain = value.find(" #").map_or(value, |comment| &value[..comment]);
    Ok(plain.trim().to_owned())
}

fn required_scalar(fields: &BTreeMap<String, Value>, key: &str) -> Result<String> {
    optional_scalar(fields, key)?.with_context(|| format!("`{key}` is required"))
}

fn optional_scalar(fields: &BTreeMap<String, Value>, key: &str) -> Result<Option<String>> {
    match fields.get(key) {
        None => Ok(None),
        Some(Value::Scalar(value)) if !value.is_empty() => Ok(Some(value.clone())),
        Some(_) => bail!("`{key}` must be a single non-empty value"),
    }
}

fn optional_count(fields: &BTreeMap<String, Value>, key: &str) -> Result<Option<u32>> {
    optional_scalar(fields, key)?
        .map(|value| match value.parse::<u32>() {
            Ok(count) if count > 0 => Ok(count),
            _ => bail!("`{key}` must be a positive whole number, not `{value}`"),
        })
        .transpose()
}

/// `300`, `300s`, `5m`, `1h` or `1h30m`.
pub(crate) fn parse_duration(value: &str) -> Result<Duration> {
    let mut seconds = 0_u64;
    let mut number = String::new();
    for character in value.trim().chars() {
        if character.is_ascii_digit() {
            number.push(character);
            continue;
        }
        let unit = match character {
            's' => 1,
            'm' => 60,
            'h' => 3_600,
            _ => bail!("`timeout` must look like 300, 300s, 5m or 1h, not `{value}`"),
        };
        let amount = number
            .parse::<u64>()
            .with_context(|| format!("`timeout` must look like 300, 5m or 1h, not `{value}`"))?;
        seconds = seconds.saturating_add(amount.saturating_mul(unit));
        number.clear();
    }
    if !number.is_empty() {
        seconds = seconds.saturating_add(number.parse::<u64>().context("bad timeout")?);
    }
    if seconds == 0 {
        bail!("`timeout` must be longer than zero");
    }
    Ok(Duration::from_secs(seconds))
}

fn parse_hours(value: &str) -> Result<Duration> {
    match value.parse::<f64>() {
        Ok(hours) if hours.is_finite() && hours > 0.0 && hours <= 24.0 * 365.0 => {
            Ok(Duration::from_secs_f64(hours * 3_600.0))
        }
        _ => bail!("`max_hours` must be a positive number of hours, not `{value}`"),
    }
}

fn validate_branch(branch: &str) -> Result<()> {
    let valid = !branch.is_empty()
        && !branch.starts_with(['-', '/', '.'])
        && !branch.ends_with(['/', '.'])
        && !branch.as_bytes().ends_with(b".lock")
        && !branch.contains("..")
        && !branch.contains("//")
        && branch
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'-' | b'_' | b'.'));
    if !valid {
        bail!("`branch` `{branch}` is not a valid branch name");
    }
    if matches!(branch, "main" | "master" | "trunk" | "develop") {
        bail!("`branch` must be a dedicated research branch, not `{branch}`");
    }
    Ok(())
}

/// `val_bpb` for `val_bpb:\s*([0-9.]+)`; `metric` when the regex does not
/// start with a name.
fn metric_name(source: &str) -> String {
    let name = source
        .trim_start_matches('^')
        .chars()
        .take_while(|character| character.is_ascii_alphanumeric() || *character == '_')
        .collect::<String>();
    if name.is_empty() {
        "metric".to_owned()
    } else {
        name
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::{Goal, ResearchSpec, parse_duration};

    const VALID: &str = "---
# Tune the learning rate.
editable:
  - train.py
  - 'configs/*.toml'
run: uv run train.py  # the experiment
metric: 'val_bpb:\\s*([0-9.]+)'
goal: minimize
timeout: 5m
max_experiments: 40
max_hours: 7.5
stop_after_no_improvement: 12
network: false
require_network_off: true
---

Try one idea at a time.
";

    #[test]
    fn a_full_spec_parses() {
        let spec = ResearchSpec::parse(VALID, "2026-12-23").expect("valid");
        assert_eq!(spec.editable, ["train.py", "configs/*.toml"]);
        assert_eq!(spec.run, "uv run train.py");
        assert_eq!(spec.metric.as_str(), "val_bpb:\\s*([0-9.]+)");
        assert_eq!(spec.metric_name, "val_bpb");
        assert_eq!(spec.goal, Goal::Minimize);
        assert_eq!(spec.timeout, Duration::from_secs(300));
        assert_eq!(spec.max_experiments, 40);
        assert_eq!(spec.max_duration, Some(Duration::from_mins(450)));
        assert_eq!(spec.stop_after_no_improvement, Some(12));
        assert_eq!(spec.branch, "research/2026-12-23");
        assert!(!spec.network);
        assert!(spec.require_network_off);
        assert_eq!(spec.instructions, "Try one idea at a time.");
    }

    #[test]
    fn defaults_fill_the_optional_fields() {
        let spec = ResearchSpec::parse(
            "---\neditable: [bench.rs]\nrun: cargo bench\nmetric: \"time: ([0-9.]+)\"\ngoal: maximize\nnetwork: true\nbranch: research/speed\n---\n",
            "2026-12-23",
        )
        .expect("valid");
        assert_eq!(spec.editable, ["bench.rs"]);
        assert_eq!(spec.timeout, super::DEFAULT_TIMEOUT);
        assert_eq!(spec.max_experiments, super::DEFAULT_MAX_EXPERIMENTS);
        assert_eq!(spec.max_duration, None);
        assert_eq!(spec.stop_after_no_improvement, None);
        assert_eq!(spec.branch, "research/speed");
        assert_eq!(spec.metric_name, "time");
        assert!(spec.network);
        assert!(!spec.require_network_off);
        assert_eq!(spec.instructions, "");
    }

    #[test]
    fn invalid_specs_name_the_problem() {
        let base = "editable: [train.py]\nrun: python train.py\nmetric: 'loss=([0-9.]+)'\ngoal: minimize\n";
        let cases = [
            (
                "no front matter",
                "editable: [x]\n".to_owned(),
                "must start",
            ),
            ("unclosed", format!("---\n{base}"), "no closing"),
            (
                "unknown key",
                format!("---\n{base}budget: 3\n---\n"),
                "unknown field `budget`",
            ),
            (
                "repeated key",
                format!("---\n{base}goal: maximize\n---\n"),
                "set twice",
            ),
            (
                "no capture group",
                "---\neditable: [a]\nrun: x\nmetric: 'loss'\ngoal: minimize\n---\n".to_owned(),
                "exactly one capture group",
            ),
            (
                "two capture groups",
                "---\neditable: [a]\nrun: x\nmetric: '(a)(b)'\ngoal: minimize\n---\n".to_owned(),
                "exactly one capture group",
            ),
            (
                "bad goal",
                "---\neditable: [a]\nrun: x\nmetric: '(1)'\ngoal: lower\n---\n".to_owned(),
                "minimize or maximize",
            ),
            (
                "missing run",
                "---\neditable: [a]\nmetric: '(1)'\ngoal: minimize\n---\n".to_owned(),
                "`run` is required",
            ),
            (
                "empty editable",
                "---\neditable:\nrun: x\nmetric: '(1)'\ngoal: minimize\n---\n".to_owned(),
                "at least one",
            ),
            (
                "escaping editable",
                "---\neditable: [../x]\nrun: x\nmetric: '(1)'\ngoal: minimize\n---\n".to_owned(),
                "workspace-relative",
            ),
            (
                "zero budget",
                format!("---\n{base}max_experiments: 0\n---\n"),
                "positive",
            ),
            (
                "bad timeout",
                format!("---\n{base}timeout: soon\n---\n"),
                "timeout",
            ),
            (
                "main branch",
                format!("---\n{base}branch: main\n---\n"),
                "dedicated",
            ),
            (
                "bad branch",
                format!("---\n{base}branch: a..b\n---\n"),
                "not a valid",
            ),
            (
                "bad network",
                format!("---\n{base}network: maybe\n---\n"),
                "true or false",
            ),
            (
                "bad require_network_off",
                format!("---\n{base}require_network_off: maybe\n---\n"),
                "`require_network_off` must be true or false",
            ),
            (
                "network required off but allowed",
                format!("---\n{base}network: true\nrequire_network_off: true\n---\n"),
                "needs `network: false`",
            ),
        ];
        for (name, text, expected) in cases {
            let error = ResearchSpec::parse(&text, "2026-12-23")
                .expect_err(name)
                .to_string();
            assert!(error.contains(expected), "{name}: {error}");
        }
    }

    #[test]
    fn the_metric_is_the_last_finite_match() {
        let spec = ResearchSpec::parse(VALID, "2026-12-23").expect("valid");
        let output = "step 10 val_bpb: 1.20\nstep 20 val_bpb: 1.10\nfinal val_bpb: 0.9973\n";
        assert_eq!(spec.extract_metric(output), Some(0.9973));
        assert_eq!(
            spec.extract_metric("val_bpb: nan\nval_bpb: 1.5\nval_bpb: ."),
            Some(1.5)
        );
        assert_eq!(spec.extract_metric("no metric here"), None);
        assert_eq!(spec.extract_metric(""), None);
        let anchored = ResearchSpec::parse(
            "---\neditable: [a]\nrun: x\nmetric: '^val_bpb:\\s+([0-9.]+)'\ngoal: minimize\n---\n",
            "2026-12-23",
        )
        .expect("valid");
        assert_eq!(
            anchored.extract_metric("step 1\nval_bpb:          0.997900\npeak_vram_mb: 1\n"),
            Some(0.9979)
        );
    }

    #[test]
    fn durations_accept_plain_seconds_and_units() {
        assert_eq!(parse_duration("300").unwrap(), Duration::from_secs(300));
        assert_eq!(parse_duration("45s").unwrap(), Duration::from_secs(45));
        assert_eq!(parse_duration("5m").unwrap(), Duration::from_secs(300));
        assert_eq!(parse_duration("1h30m").unwrap(), Duration::from_mins(90));
        assert!(parse_duration("0").is_err());
        assert!(parse_duration("5 minutes").is_err());
    }

    #[test]
    fn goals_compare_strictly() {
        assert!(Goal::Minimize.improves(0.9, 1.0));
        assert!(!Goal::Minimize.improves(1.0, 1.0));
        assert!(Goal::Maximize.improves(2.0, 1.0));
        assert!(!Goal::Maximize.improves(0.5, 1.0));
    }
}
