//! A small, conservative list of commands that obviously run for a long
//! time or never end on their own: long sleeps, dev servers, watchers and
//! followed logs. A `run_shell` command matching one moves to the
//! background after [`LONG_RUNNING_AFTER`] instead of the configured
//! threshold. The list only shortens the wait: it never moves a command
//! when the user turned the automatic move off, and the command keeps the
//! sandbox and approval it ran with.

use std::time::Duration;

/// How long a known long-running command stays in the foreground.
pub(crate) const LONG_RUNNING_AFTER: Duration = Duration::from_secs(5);

/// The shortest `sleep` that counts as long running, in seconds.
const LONG_SLEEP_SECONDS: f64 = 10.0;

/// `<runner> <script>` pairs that start a dev server or a watcher.
const SCRIPT_RUNNERS: [&str; 4] = ["npm", "pnpm", "yarn", "bun"];
const SERVER_SCRIPTS: [&str; 4] = ["dev", "start", "serve", "watch"];

/// Whether `command` is one of the known long-running shapes. Each part of
/// a `&&`, `||`, `;` or `|` chain is checked on its own.
pub(crate) fn looks_long_running(command: &str) -> bool {
    command
        .split(['&', '|', ';', '\n'])
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .any(part_is_long_running)
}

fn part_is_long_running(part: &str) -> bool {
    let words: Vec<&str> = part
        .split_whitespace()
        .skip_while(|word| is_assignment(word))
        .collect();
    let Some((&first, rest)) = words.split_first() else {
        return false;
    };
    let program = first.rsplit('/').next().unwrap_or(first);
    match program {
        "sleep" => rest
            .iter()
            .any(|value| sleep_seconds(value) >= LONG_SLEEP_SECONDS),
        "tail" => rest
            .iter()
            .any(|flag| matches!(*flag, "-f" | "-F" | "--follow") || flag.starts_with("--follow=")),
        "watch" | "vite" | "nodemon" => rest.first().is_none_or(|word| *word != "build"),
        "cargo" => rest.first().is_some_and(|word| *word == "watch"),
        "next" | "nuxt" | "astro" => rest.first().is_some_and(|word| *word == "dev"),
        "npx" => part_is_long_running(&rest.join(" ")),
        "python" | "python3" => rest
            .windows(2)
            .any(|pair| pair[0] == "-m" && pair[1] == "http.server"),
        runner if SCRIPT_RUNNERS.contains(&runner) => {
            let script = match rest {
                // `npm run dev` names the script second, `yarn dev` first.
                ["run", script, ..] | [script, ..] => Some(*script),
                [] => None,
            };
            script.is_some_and(|script| SERVER_SCRIPTS.contains(&script))
        }
        _ => false,
    }
}

/// `NAME=value` before a command.
fn is_assignment(word: &str) -> bool {
    word.split_once('=').is_some_and(|(name, _)| {
        !name.is_empty()
            && name
                .chars()
                .all(|character| character.is_ascii_alphanumeric() || character == '_')
    })
}

/// A `sleep` operand in seconds (`40`, `1.5m`, `2h`); 0 when it is not one.
fn sleep_seconds(value: &str) -> f64 {
    let (number, scale) = match value.chars().last() {
        Some('s') => (&value[..value.len() - 1], 1.0),
        Some('m') => (&value[..value.len() - 1], 60.0),
        Some('h') => (&value[..value.len() - 1], 3600.0),
        Some('d') => (&value[..value.len() - 1], 86_400.0),
        _ => (value, 1.0),
    };
    number
        .parse::<f64>()
        .ok()
        .filter(|seconds| seconds.is_finite())
        .map_or(0.0, |seconds| seconds * scale)
}

#[cfg(test)]
mod tests {
    use super::looks_long_running;

    #[test]
    fn long_sleeps_servers_and_watchers_are_long_running() {
        for command in [
            "sleep 40 && echo done",
            "sleep 2m",
            "echo start; sleep 15",
            "npm run dev",
            "PORT=3000 pnpm dev",
            "yarn start",
            "cargo watch -x test",
            "python3 -m http.server 8000",
            "npx vite",
            "next dev",
            "tail -f server.log",
            "watch -n 1 date",
            "./node_modules/.bin/vite --port 5173",
        ] {
            assert!(looks_long_running(command), "{command}");
        }
    }

    #[test]
    fn short_and_bounded_commands_are_not() {
        for command in [
            "sleep 2 && curl localhost:3000",
            "cargo build",
            "npm run build",
            "npm test",
            "vite build",
            "tail -n 50 server.log",
            "python3 -m pytest",
            "echo watch",
            "git status",
            "sleep",
        ] {
            assert!(!looks_long_running(command), "{command}");
        }
    }
}
