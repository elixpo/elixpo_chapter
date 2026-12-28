//! The loop's records: one `results.tsv` row per experiment and a Markdown
//! summary at the end.

use std::fmt::Write as _;
use std::io::Write as _;
use std::path::Path;

use anyhow::{Context, Result};

use super::spec::{Goal, ResearchSpec};

/// The first line of `results.tsv`.
pub(crate) const TSV_HEADER: &str = "experiment\ttime\tmetric\tstatus\tdescription\tcommit";
/// The longest description kept in a row.
const MAX_DESCRIPTION_CHARS: usize = 160;
/// Sparkline levels, lowest first.
const SPARK_LEVELS: &[u8] = b"_.-:=+*#";

/// What happened to one experiment.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Outcome {
    Baseline,
    Kept,
    Discarded,
}

impl Outcome {
    pub(crate) const fn label(self) -> &'static str {
        match self {
            Self::Baseline => "baseline",
            Self::Kept => "kept",
            Self::Discarded => "discarded",
        }
    }
}

/// One row of `results.tsv`.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ResultRow {
    pub experiment: u32,
    /// Local time, `YYYY-MM-DDTHH:MM:SS`.
    pub time: String,
    pub metric: Option<f64>,
    pub outcome: Outcome,
    pub description: String,
    /// Short commit id for the baseline and kept rows.
    pub commit: Option<String>,
}

impl ResultRow {
    /// The row as one TSV line, without the newline. Tabs and line breaks in
    /// the description become spaces.
    pub(crate) fn tsv(&self) -> String {
        format!(
            "{}\t{}\t{}\t{}\t{}\t{}",
            self.experiment,
            self.time,
            self.metric
                .map_or_else(|| "-".to_owned(), |number| number.to_string()),
            self.outcome.label(),
            one_line(&self.description),
            self.commit.as_deref().unwrap_or("-")
        )
    }
}

/// `text` on one line, without tabs, at most [`MAX_DESCRIPTION_CHARS`].
pub(crate) fn one_line(text: &str) -> String {
    let joined = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if joined.chars().count() <= MAX_DESCRIPTION_CHARS {
        return joined;
    }
    let mut cut = joined
        .chars()
        .take(MAX_DESCRIPTION_CHARS - 1)
        .collect::<String>();
    cut.push('…');
    cut
}

/// Creates `results.tsv` with its header, or keeps the existing file, and
/// returns the next experiment number.
pub(crate) fn open_results(path: &Path) -> Result<u32> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("cannot create `{}`", parent.display()))?;
    }
    let Ok(existing) = std::fs::read_to_string(path) else {
        std::fs::write(path, format!("{TSV_HEADER}\n"))
            .with_context(|| format!("cannot create `{}`", path.display()))?;
        return Ok(0);
    };
    Ok(existing
        .lines()
        .skip(1)
        .filter_map(|line| line.split('\t').next()?.parse::<u32>().ok())
        .max()
        .map_or(0, |last| last + 1))
}

/// Appends one row.
pub(crate) fn append_row(path: &Path, row: &ResultRow) -> Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(path)
        .with_context(|| format!("cannot open `{}`", path.display()))?;
    writeln!(file, "{}", row.tsv()).with_context(|| format!("cannot write `{}`", path.display()))
}

/// A one-line ASCII chart of `values`, lowest as `_`, highest as `#`.
pub(crate) fn sparkline(values: &[f64]) -> String {
    let (low, high) = values
        .iter()
        .fold((f64::INFINITY, f64::NEG_INFINITY), |(low, high), value| {
            (low.min(*value), high.max(*value))
        });
    let top = SPARK_LEVELS.len() - 1;
    values
        .iter()
        .map(|value| {
            let level = if high > low {
                // In range 0..=top by construction; the cast cannot truncate.
                #[allow(
                    clippy::cast_possible_truncation,
                    clippy::cast_precision_loss,
                    clippy::cast_sign_loss
                )]
                let level = (((value - low) / (high - low)) * top as f64).round() as usize;
                level.min(top)
            } else {
                top / 2
            };
            char::from(SPARK_LEVELS[level])
        })
        .collect()
}

/// The best metric after each row, starting from the baseline.
fn best_so_far(rows: &[ResultRow], goal: Goal) -> Vec<f64> {
    let mut best: Option<f64> = None;
    rows.iter()
        .filter_map(|row| {
            let metric = row.metric?;
            if row.outcome != Outcome::Discarded
                && best.is_none_or(|current| goal.improves(metric, current))
            {
                best = Some(metric);
            }
            best
        })
        .collect()
}

/// The end-of-loop summary.
pub(crate) fn summary(
    spec: &ResearchSpec,
    rows: &[ResultRow],
    stop_reason: &str,
    notes: &[String],
) -> String {
    let name = &spec.metric_name;
    let mut text = format!("# Research loop on `{}`\n\n", spec.branch);
    let baseline = rows
        .iter()
        .find(|row| row.outcome == Outcome::Baseline)
        .and_then(|row| row.metric);
    let best = best_so_far(rows, spec.goal).last().copied();
    let experiments = rows
        .iter()
        .filter(|row| row.outcome != Outcome::Baseline)
        .count();
    let kept = rows
        .iter()
        .filter(|row| row.outcome == Outcome::Kept)
        .collect::<Vec<_>>();
    let show =
        |value: Option<f64>| value.map_or_else(|| "-".to_owned(), |number| number.to_string());
    let _ = writeln!(text, "- Goal: {name}, {}", spec.goal.describe());
    let _ = writeln!(text, "- Baseline: {}", show(baseline));
    let _ = writeln!(text, "- Best: {}", show(best));
    let _ = writeln!(
        text,
        "- Experiments: {experiments} ({} kept, {} discarded)",
        kept.len(),
        experiments - kept.len()
    );
    let _ = writeln!(text, "- Stopped: {stop_reason}");
    let _ = writeln!(text, "\n## Kept changes\n");
    if kept.is_empty() {
        text.push_str("No change improved the metric.\n");
    } else {
        let _ = writeln!(text, "| # | {name} | Change | Commit |\n|---|---|---|---|");
        for row in kept {
            let _ = writeln!(
                text,
                "| {} | {} | {} | `{}` |",
                row.experiment,
                show(row.metric),
                row.description.replace('|', "\\|"),
                row.commit.as_deref().unwrap_or("-")
            );
        }
    }
    let measured = rows.iter().filter_map(|row| row.metric).collect::<Vec<_>>();
    let _ = writeln!(text, "\n## Progress\n\n```text");
    let _ = writeln!(text, "every run  {}", sparkline(&measured));
    let _ = writeln!(
        text,
        "best so far {}",
        sparkline(&best_so_far(rows, spec.goal))
    );
    let _ = writeln!(text, "```\n\n`_` is the lowest {name}, `#` the highest.");
    if !notes.is_empty() {
        text.push_str("\n## Notes\n\n");
        for note in notes {
            let _ = writeln!(text, "- {note}");
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::{Outcome, ResultRow, TSV_HEADER, append_row, open_results, sparkline, summary};
    use crate::research::spec::ResearchSpec;

    fn row(experiment: u32, metric: Option<f64>, outcome: Outcome, text: &str) -> ResultRow {
        ResultRow {
            experiment,
            time: "2026-12-23T01:02:03".to_owned(),
            metric,
            outcome,
            description: text.to_owned(),
            commit: (outcome != Outcome::Discarded).then(|| format!("c{experiment}")),
        }
    }

    #[test]
    fn rows_are_tab_separated_and_single_line() {
        assert_eq!(
            TSV_HEADER,
            "experiment\ttime\tmetric\tstatus\tdescription\tcommit"
        );
        assert_eq!(
            row(
                3,
                Some(0.9871),
                Outcome::Kept,
                "warmup\t200 steps\nnew line"
            )
            .tsv(),
            "3\t2026-12-23T01:02:03\t0.9871\tkept\twarmup 200 steps new line\tc3"
        );
        assert_eq!(
            row(4, None, Outcome::Discarded, "error: timed out").tsv(),
            "4\t2026-12-23T01:02:03\t-\tdiscarded\terror: timed out\t-"
        );
        let long = "x".repeat(500);
        let line = row(5, None, Outcome::Discarded, &long).tsv();
        assert!(line.chars().count() < 220);
    }

    #[test]
    fn results_files_continue_their_numbering() {
        let folder = tempfile::tempdir().expect("folder");
        let path = folder.path().join("research/b/results.tsv");
        assert_eq!(open_results(&path).expect("created"), 0);
        append_row(&path, &row(0, Some(1.0), Outcome::Baseline, "baseline")).expect("row");
        append_row(&path, &row(1, Some(1.1), Outcome::Discarded, "worse")).expect("row");
        assert_eq!(open_results(&path).expect("reopened"), 2);
        let text = std::fs::read_to_string(&path).expect("text");
        assert_eq!(text.lines().count(), 3);
        assert!(text.starts_with(TSV_HEADER));
    }

    #[test]
    fn sparklines_scale_between_the_extremes() {
        assert_eq!(sparkline(&[1.0, 2.0, 3.0]), "_=#");
        assert_eq!(sparkline(&[3.0, 3.0]), "::");
        assert_eq!(sparkline(&[]), "");
    }

    #[test]
    fn the_summary_lists_kept_changes_and_progress() {
        let spec = ResearchSpec::parse(
            "---\neditable: [train.py]\nrun: x\nmetric: 'val_bpb: ([0-9.]+)'\ngoal: minimize\nbranch: research/t\n---\n",
            "2026-12-23",
        )
        .expect("spec");
        let rows = [
            row(0, Some(1.0), Outcome::Baseline, "baseline"),
            row(1, Some(0.9), Outcome::Kept, "lower lr"),
            row(2, Some(0.95), Outcome::Discarded, "bigger batch"),
            row(3, None, Outcome::Discarded, "error: exit 1"),
        ];
        let text = summary(
            &spec,
            &rows,
            "max_experiments reached",
            &["a note".to_owned()],
        );
        assert!(text.contains("- Baseline: 1"), "{text}");
        assert!(text.contains("- Best: 0.9"), "{text}");
        assert!(
            text.contains("- Experiments: 3 (1 kept, 2 discarded)"),
            "{text}"
        );
        assert!(text.contains("| 1 | 0.9 | lower lr | `c1` |"), "{text}");
        assert!(text.contains("every run  #_"), "{text}");
        assert!(text.contains("best so far #_"), "{text}");
        assert!(text.contains("- a note"), "{text}");
    }
}
