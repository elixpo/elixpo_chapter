//! Splits a session's token cost into uncached input, cached input and
//! output, from the provider's `pricing` rates.
//!
//! Rates are per million tokens, in whatever unit the provider bills (Pollen,
//! dollars and so on), set with
//! `/config provider pricing set <id> <metric> <value>`:
//!
//! - `input`: uncached input tokens;
//! - `cached_input`: input tokens served from the prompt cache (defaults to
//!   `input` when unset);
//! - `output`: output tokens.
//!
//! OpenAI-compatible usage does not report cache writes separately, so they
//! are billed here as uncached input.

use std::collections::BTreeMap;
use std::fmt::Write as _;

const PER: f64 = 1_000_000.0;

/// The session's cost by kind of token, in the provider's pricing unit.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct CostSplit {
    pub(crate) uncached_input: f64,
    pub(crate) cached_input: f64,
    pub(crate) output: f64,
    /// What the cached input would have cost at the uncached rate, minus
    /// what it cost.
    pub(crate) cache_savings: f64,
}

impl CostSplit {
    pub(crate) fn total(self) -> f64 {
        self.uncached_input + self.cached_input + self.output
    }
}

fn rate(pricing: &BTreeMap<String, String>, metric: &str) -> Option<f64> {
    pricing
        .get(metric)?
        .parse::<f64>()
        .ok()
        .filter(|rate| rate.is_finite() && *rate >= 0.0)
}

/// A token count as a float. Sessions stay far below `u32::MAX` tokens; a
/// larger count is clamped rather than cast with precision loss.
fn tokens(count: u64) -> f64 {
    f64::from(u32::try_from(count).unwrap_or(u32::MAX))
}

/// Prices the session's tokens. `None` unless both `input` and `output`
/// rates are set. `cached` is clamped to `input`.
pub(crate) fn split(
    pricing: &BTreeMap<String, String>,
    input: u64,
    cached: u64,
    output: u64,
) -> Option<CostSplit> {
    let input_rate = rate(pricing, "input")?;
    let output_rate = rate(pricing, "output")?;
    let cached_rate = rate(pricing, "cached_input").unwrap_or(input_rate);
    let cached = cached.min(input);
    let cached_tokens = tokens(cached);
    Some(CostSplit {
        uncached_input: tokens(input - cached) * input_rate / PER,
        cached_input: cached_tokens * cached_rate / PER,
        output: tokens(output) * output_rate / PER,
        cache_savings: cached_tokens * (input_rate - cached_rate) / PER,
    })
}

/// The `/cost` line for a split, or a hint to set the rates.
pub(crate) fn line(split: Option<CostSplit>, provider: &str) -> String {
    let Some(split) = split else {
        return format!(
            "  cost      set input and output rates per million tokens to see it: /config provider pricing set {provider} input <rate>"
        );
    };
    let mut line = format!(
        "  cost      {} uncached input · {} cached input · {} output · {} total",
        amount(split.uncached_input),
        amount(split.cached_input),
        amount(split.output),
        amount(split.total())
    );
    if split.cache_savings > 0.0 {
        let _ = write!(line, " · cache saved {}", amount(split.cache_savings));
    }
    line
}

/// Four significant decimals for small amounts, two for larger ones.
fn amount(value: f64) -> String {
    if value >= 1.0 {
        format!("{value:.2}")
    } else {
        format!("{value:.4}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pricing(entries: &[(&str, &str)]) -> BTreeMap<String, String> {
        entries
            .iter()
            .map(|(metric, value)| ((*metric).to_owned(), (*value).to_owned()))
            .collect()
    }

    #[test]
    fn splits_cost_by_kind_of_token() {
        let rates = pricing(&[("input", "3"), ("cached_input", "0.3"), ("output", "15")]);
        let split = split(&rates, 1_000_000, 800_000, 100_000).unwrap();
        assert!((split.uncached_input - 0.6).abs() < 1e-9);
        assert!((split.cached_input - 0.24).abs() < 1e-9);
        assert!((split.output - 1.5).abs() < 1e-9);
        assert!((split.cache_savings - 2.16).abs() < 1e-9);
        assert!((split.total() - 2.34).abs() < 1e-9);
    }

    #[test]
    fn cached_rate_defaults_to_the_input_rate() {
        let rates = pricing(&[("input", "2"), ("output", "8")]);
        let split = split(&rates, 500_000, 250_000, 0).unwrap();
        assert!((split.cached_input - 0.5).abs() < 1e-9);
        assert!(split.cache_savings.abs() < 1e-12);
    }

    #[test]
    fn needs_input_and_output_rates() {
        assert!(split(&pricing(&[("input", "2")]), 1, 0, 1).is_none());
        assert!(split(&pricing(&[("output", "2")]), 1, 0, 1).is_none());
        assert!(split(&BTreeMap::new(), 1, 0, 1).is_none());
    }

    #[test]
    fn clamps_cached_tokens_to_input() {
        let rates = pricing(&[("input", "1"), ("cached_input", "0.1"), ("output", "1")]);
        let split = split(&rates, 100, 500, 0).unwrap();
        assert!(split.uncached_input.abs() < 1e-12);
        assert!((split.cached_input - 0.000_01).abs() < 1e-12);
    }

    #[test]
    fn line_shows_savings_or_a_hint() {
        let rates = pricing(&[("input", "3"), ("cached_input", "0.3"), ("output", "15")]);
        assert_eq!(
            line(split(&rates, 1_000_000, 800_000, 100_000), "pollinations"),
            "  cost      0.6000 uncached input · 0.2400 cached input · 1.50 output · 2.34 total · cache saved 2.16"
        );
        assert!(line(None, "pollinations").contains("pricing set pollinations input"));
    }
}
