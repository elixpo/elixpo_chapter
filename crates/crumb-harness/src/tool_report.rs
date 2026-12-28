//! Short reports about a finished tool call, for event streams.
//!
//! A report never carries tool output. The detail is a fixed word or a
//! number read from a known field, such as `exit 1` or `12 lines`; sources
//! are the links a web tool reports in its structured result.

use crumb_agent::{ToolCallError, ToolCallErrorKind, ToolOutput};
use serde_json::Value;

/// The most sources reported for one tool call.
const MAX_SOURCES: usize = 20;
/// The longest source URL or title reported; longer ones are left out.
const MAX_SOURCE_BYTES: usize = 2048;

/// A page a web tool used, as its title and address.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ToolSource {
    pub title: String,
    pub url: String,
}

/// The detail and sources reported with a finished tool call.
pub(crate) fn finish_report(
    name: &str,
    result: &Result<ToolOutput, ToolCallError>,
) -> (Option<String>, Vec<ToolSource>) {
    match result {
        Ok(output) if output.is_error => (output_detail(name, output), Vec::new()),
        Ok(output) => {
            let sources = web_sources(name, output.structured.as_ref());
            let detail = if name == "web_search" {
                Some(format!("{} sources", sources.len()))
            } else {
                output_detail(name, output)
            };
            (detail, sources)
        }
        Err(error) => (error_detail(error.kind), Vec::new()),
    }
}

fn error_detail(kind: ToolCallErrorKind) -> Option<String> {
    match kind {
        ToolCallErrorKind::Denied => Some("denied".to_owned()),
        ToolCallErrorKind::UnknownTool => Some("unknown tool".to_owned()),
        ToolCallErrorKind::Cancelled => Some("cancelled".to_owned()),
        ToolCallErrorKind::Internal => None,
    }
}

fn output_detail(name: &str, output: &ToolOutput) -> Option<String> {
    match name {
        // Both start their result with `exit: <status>`.
        "run_shell" | "run_command" => {
            exit_status(&output.text).map(|status| format!("exit {status}"))
        }
        "write_file" | "edit_file" if !output.is_error => {
            let change = output.structured.as_ref()?;
            let additions = change.get("additions")?.as_u64()?;
            let deletions = change.get("deletions")?.as_u64()?;
            Some(format!("+{additions} -{deletions}"))
        }
        "read_file" if !output.is_error => read_detail(&output.text),
        _ if output.is_error => Some("failed".to_owned()),
        _ => None,
    }
}

/// `lines 40-80 of 900` for part of a file, `12 lines` for all of it.
fn read_detail(text: &str) -> Option<String> {
    let number = |value: &str| value.parse::<u64>().ok();
    text.lines().take(4).find_map(|line| {
        if let Some(range) = line.strip_prefix("range: ") {
            let (first, rest) = range.split_once('-')?;
            let (last, total) = rest.split_once(" of ")?;
            return Some(format!(
                "lines {}-{} of {}",
                number(first)?,
                number(last)?,
                number(total)?
            ));
        }
        let count = number(line.strip_prefix("lines: ")?)?;
        Some(format!("{count} lines"))
    })
}

/// The status on a shell result's first line: a number, `signal` or
/// `timeout`. Anything else is not reported.
fn exit_status(text: &str) -> Option<&str> {
    let status = text.lines().next()?.strip_prefix("exit: ")?.trim();
    let numeric = status
        .strip_prefix('-')
        .unwrap_or(status)
        .chars()
        .all(|character| character.is_ascii_digit());
    let known = matches!(status, "signal" | "timeout");
    (!status.is_empty() && status.len() <= 12 && (numeric || known)).then_some(status)
}

/// The pages a web tool reports: `web_fetch` its final URL, `web_search`
/// its citations, given as URLs or as `{title, url}` objects.
fn web_sources(name: &str, structured: Option<&Value>) -> Vec<ToolSource> {
    let Some(structured) = structured else {
        return Vec::new();
    };
    let candidates: Vec<(Option<&str>, Option<&str>)> = match name {
        "web_fetch" => vec![(None, structured.get("url").and_then(Value::as_str))],
        "web_search" => structured
            .get("citations")
            .and_then(Value::as_array)
            .map(|citations| {
                citations
                    .iter()
                    .map(|citation| match citation {
                        Value::String(url) => (None, Some(url.as_str())),
                        other => (
                            other.get("title").and_then(Value::as_str),
                            other.get("url").and_then(Value::as_str),
                        ),
                    })
                    .collect()
            })
            .unwrap_or_default(),
        _ => Vec::new(),
    };
    let mut found: Vec<ToolSource> = Vec::new();
    for (title, url) in candidates {
        let Some(url) = url.map(str::trim).filter(|url| is_web_url(url)) else {
            continue;
        };
        if found.len() == MAX_SOURCES || found.iter().any(|source| source.url == url) {
            continue;
        }
        let title = title
            .map(|title| title.split_whitespace().collect::<Vec<_>>().join(" "))
            .filter(|title| !title.is_empty() && title.len() <= MAX_SOURCE_BYTES)
            .unwrap_or_else(|| url_host(url).to_owned());
        found.push(ToolSource {
            title,
            url: url.to_owned(),
        });
    }
    found
}

fn is_web_url(url: &str) -> bool {
    url.len() <= MAX_SOURCE_BYTES
        && (url.starts_with("https://") || url.starts_with("http://"))
        && !url.chars().any(char::is_whitespace)
        && !url_host(url).is_empty()
}

/// The host part of an `http(s)` URL, without user information or port.
fn url_host(url: &str) -> &str {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let host = authority.rsplit('@').next().unwrap_or_default();
    host.split(':').next().unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::{ToolSource, finish_report};
    use crumb_agent::ToolOutput;
    use serde_json::json;

    fn output(text: &str, structured: Option<serde_json::Value>, is_error: bool) -> ToolOutput {
        ToolOutput {
            text: text.to_owned(),
            structured,
            is_error,
        }
    }

    #[test]
    fn details_are_summaries_and_never_tool_output() {
        let secret_output = "exit: 1\nstdout:\nhunter2 leaked line\nstderr:\nboom";
        let (detail, sources) = finish_report("run_shell", &Ok(output(secret_output, None, true)));
        assert_eq!(detail.as_deref(), Some("exit 1"));
        assert_eq!(sources, Vec::<ToolSource>::new());

        let spoofed = "exit: hunter2\nstdout:\n";
        let (detail, _) = finish_report("run_shell", &Ok(output(spoofed, None, false)));
        assert_eq!(detail, None);

        let read = "path: a.rs\noffset_bytes: 0\nlines: 12\n1 | secret";
        let (detail, _) = finish_report("read_file", &Ok(output(read, None, false)));
        assert_eq!(detail.as_deref(), Some("12 lines"));

        let write = output("ok", Some(json!({"additions": 3, "deletions": 1})), false);
        let (detail, _) = finish_report("write_file", &Ok(write));
        assert_eq!(detail.as_deref(), Some("+3 -1"));

        let other = output("anything the tool said", None, false);
        assert_eq!(finish_report("current_time", &Ok(other)).0, None);
        let failed = output("error text from the tool", None, true);
        assert_eq!(
            finish_report("github_issue", &Ok(failed)).0.as_deref(),
            Some("failed")
        );
    }

    #[test]
    fn web_tools_report_their_sources() {
        let search = output(
            "answer",
            Some(json!({"citations": [
                "https://example.com/a?b=1",
                {"title": " Docs\n page ", "url": "https://docs.example.org/x"},
                "https://example.com/a?b=1",
                "javascript:alert(1)",
                "not a url"
            ]})),
            false,
        );
        let (detail, sources) = finish_report("web_search", &Ok(search));
        assert_eq!(detail.as_deref(), Some("2 sources"));
        assert_eq!(
            sources,
            vec![
                ToolSource {
                    title: "example.com".to_owned(),
                    url: "https://example.com/a?b=1".to_owned(),
                },
                ToolSource {
                    title: "Docs page".to_owned(),
                    url: "https://docs.example.org/x".to_owned(),
                },
            ]
        );

        let fetch = output(
            "page text",
            Some(json!({"url": "https://user@example.net:8443/p"})),
            false,
        );
        let (_, sources) = finish_report("web_fetch", &Ok(fetch));
        assert_eq!(sources[0].title, "example.net");
    }
}
