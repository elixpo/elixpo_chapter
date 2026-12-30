//! Research loops: unattended experiment loops in the style of
//! karpathy/autoresearch. The agent changes only the files a spec allows,
//! the loop runs a fixed experiment command, reads one metric, and keeps the
//! change as a commit when the metric improves or restores the files when it
//! does not. See `docs/guides/research-loop.md`.

mod command;
mod git;
mod policy;
mod report;
mod run_loop;
mod spec;
mod status;
#[cfg(test)]
mod tests;

pub(crate) use command::{USAGE, handle_slash, parse, run};
pub(crate) use policy::ResearchPolicy;
