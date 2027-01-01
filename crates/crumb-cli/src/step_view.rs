//! Pieces of a step's line shared by the live view and a resumed session,
//! so both show a step the same way.

/// Longest description shown after a step's label, in characters.
const DESCRIPTION_CHARS: usize = 96;
/// Longest outcome, such as `exit 1`, in characters.
const OUTCOME_CHARS: usize = 40;

/// How a call ended, such as `exit 1` or `12 lines`: one short line with
/// secrets redacted.
pub(crate) fn outcome(detail: &str) -> String {
    clip(
        &one_line(&crate::session_resume::redact(detail)),
        OUTCOME_CHARS,
    )
}

/// A finished step's line: `label`, how it ended when the label does not
/// say so already, then what it was for.
pub(crate) fn finished_label(
    label: String,
    outcome: Option<&str>,
    description: Option<&str>,
) -> String {
    let label = match outcome.map(str::trim).filter(|outcome| !outcome.is_empty()) {
        Some(outcome) if !label.contains(outcome) => format!("{label} · {outcome}"),
        _ => label,
    };
    with_description(label, description)
}

/// `label`, followed by what the call was for when the model said so. The
/// description is one line, free of control characters, and clipped.
pub(crate) fn with_description(label: String, description: Option<&str>) -> String {
    let Some(description) = description
        .map(|text| clip(&one_line(text), DESCRIPTION_CHARS))
        .filter(|text| !text.is_empty())
    else {
        return label;
    };
    format!("{label} — {description}")
}

fn one_line(text: &str) -> String {
    text.split(|character: char| character.is_whitespace() || character.is_control())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn clip(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_owned();
    }
    let mut clipped = text
        .chars()
        .take(limit.saturating_sub(1))
        .collect::<String>();
    clipped.push('…');
    clipped
}

#[cfg(test)]
mod tests {
    use super::{DESCRIPTION_CHARS, finished_label, outcome, with_description};

    #[test]
    fn description_follows_the_label_on_one_line() {
        assert_eq!(
            with_description(
                "Ran command · $ ls".to_owned(),
                Some("list\nthe\x1b files ")
            ),
            "Ran command · $ ls — list the files"
        );
        assert_eq!(with_description("Read file".to_owned(), None), "Read file");
        assert_eq!(
            with_description("Read file".to_owned(), Some("  ")),
            "Read file"
        );
    }

    #[test]
    fn long_descriptions_are_clipped() {
        let shown = with_description("Step".to_owned(), Some(&"word ".repeat(60)));
        let description = shown.split(" — ").nth(1).expect("description");
        assert_eq!(description.chars().count(), DESCRIPTION_CHARS);
        assert!(description.ends_with('…'));
    }

    #[test]
    fn the_outcome_is_added_once() {
        assert_eq!(
            finished_label(
                "Command failed · 1s · $ make".to_owned(),
                Some("exit 2"),
                None
            ),
            "Command failed · 1s · $ make · exit 2"
        );
        assert_eq!(
            finished_label("Ran · exit 0".to_owned(), Some("exit 0"), Some("build")),
            "Ran · exit 0 — build"
        );
        assert_eq!(outcome(" exit\n1 "), "exit 1");
    }
}
