//! Token usage per session, provider and model.
//!
//! Kept beside the event journal, not in it, so older releases can still read
//! sessions written by newer ones.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

use crate::session::SessionId;

const FILE: &str = "usage.jsonl";
const MAX_RECORDS: usize = 100_000;

/// Tokens a provider reported for a session's requests.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct UsageTotals {
    /// User turns only; the token counts include side requests too.
    pub turns: u64,
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub output_tokens: u64,
}

#[derive(Deserialize, Serialize)]
struct UsageRecord {
    provider: String,
    model: String,
    input_tokens: u64,
    cached_input_tokens: u64,
    output_tokens: u64,
    /// A helper, compaction or memory request rather than a user turn.
    #[serde(default)]
    side: bool,
}

fn usage_path(root: &Path, id: &str) -> Result<PathBuf> {
    let id = SessionId::new(id)?;
    let directory = root.join(id.as_str());
    if !directory.is_dir() {
        bail!("session {} does not exist", id.as_str());
    }
    Ok(directory.join(FILE))
}

/// Adds one turn's reported tokens to a session.
///
/// # Errors
///
/// Returns an error when the session is missing or the record cannot be saved.
pub fn record_usage(
    root: &Path,
    id: &str,
    (provider, model): (&str, &str),
    (input_tokens, cached_input_tokens, output_tokens): (u64, u64, u64),
) -> Result<()> {
    append_record(
        root,
        id,
        &UsageRecord {
            provider: provider.to_owned(),
            model: model.to_owned(),
            input_tokens,
            cached_input_tokens,
            output_tokens,
            side: false,
        },
    )
}

/// Adds the tokens of a request made beside a turn, which is not counted as one.
///
/// # Errors
///
/// Returns an error when the session is missing or the record cannot be saved.
pub fn record_side_usage(
    root: &Path,
    id: &str,
    (provider, model): (&str, &str),
    (input_tokens, cached_input_tokens, output_tokens): (u64, u64, u64),
) -> Result<()> {
    append_record(
        root,
        id,
        &UsageRecord {
            provider: provider.to_owned(),
            model: model.to_owned(),
            input_tokens,
            cached_input_tokens,
            output_tokens,
            side: true,
        },
    )
}

fn append_record(root: &Path, id: &str, record: &UsageRecord) -> Result<()> {
    let path = usage_path(root, id)?;
    let mut line = serde_json::to_vec(record).context("failed to serialize token usage")?;
    line.push(b'\n');
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .and_then(|mut file| file.write_all(&line))
        .with_context(|| format!("failed to save token usage {}", path.display()))
}

/// Totals per `(provider, model)`. A damaged line is skipped.
///
/// # Errors
///
/// Returns an error when the session is missing or the file cannot be read.
pub fn session_usage(root: &Path, id: &str) -> Result<BTreeMap<(String, String), UsageTotals>> {
    let path = usage_path(root, id)?;
    let mut totals = BTreeMap::<(String, String), UsageTotals>::new();
    if !fs::exists(&path)? {
        return Ok(totals);
    }
    let file = File::open(&path).with_context(|| format!("failed to read {}", path.display()))?;
    for line in BufReader::new(file).split(b'\n').take(MAX_RECORDS) {
        let Ok(record) = serde_json::from_slice::<UsageRecord>(&line?) else {
            continue;
        };
        let total = totals.entry((record.provider, record.model)).or_default();
        total.turns = total.turns.saturating_add(u64::from(!record.side));
        total.input_tokens = total.input_tokens.saturating_add(record.input_tokens);
        total.cached_input_tokens = total
            .cached_input_tokens
            .saturating_add(record.cached_input_tokens);
        total.output_tokens = total.output_tokens.saturating_add(record.output_tokens);
    }
    Ok(totals)
}

#[cfg(test)]
mod tests {
    use super::{record_side_usage, record_usage, session_usage};

    #[test]
    fn side_requests_add_tokens_but_not_turns() {
        let root = tempfile::tempdir().expect("temp dir");
        std::fs::create_dir(root.path().join("one")).expect("session folder");
        record_usage(root.path(), "one", ("p", "a"), (10, 4, 2)).expect("record");
        record_side_usage(root.path(), "one", ("p", "a"), (5, 1, 1)).expect("record");
        record_side_usage(root.path(), "one", ("p", "helper"), (3, 0, 1)).expect("record");

        let usage = session_usage(root.path(), "one").expect("usage");
        let a = usage[&("p".to_owned(), "a".to_owned())];
        assert_eq!((a.turns, a.input_tokens, a.output_tokens), (1, 15, 3));
        let helper = usage[&("p".to_owned(), "helper".to_owned())];
        assert_eq!((helper.turns, helper.input_tokens), (0, 3));
    }

    #[test]
    fn usage_adds_up_per_model_and_skips_damaged_lines() {
        let root = tempfile::tempdir().expect("temp dir");
        std::fs::create_dir(root.path().join("one")).expect("session folder");
        record_usage(root.path(), "one", ("p", "a"), (10, 4, 2)).expect("record");
        record_usage(root.path(), "one", ("p", "a"), (5, 0, 1)).expect("record");
        record_usage(root.path(), "one", ("p", "b"), (1, 1, 1)).expect("record");
        let file = root.path().join("one/usage.jsonl");
        let mut text = std::fs::read_to_string(&file).expect("read");
        text.push_str("{broken\n");
        std::fs::write(&file, text).expect("write");

        let usage = session_usage(root.path(), "one").expect("usage");
        let a = usage[&("p".to_owned(), "a".to_owned())];
        assert_eq!(
            (
                a.turns,
                a.input_tokens,
                a.cached_input_tokens,
                a.output_tokens
            ),
            (2, 15, 4, 3)
        );
        assert_eq!(usage.len(), 2);
        assert!(record_usage(root.path(), "missing", ("p", "a"), (1, 0, 0)).is_err());
    }
}
