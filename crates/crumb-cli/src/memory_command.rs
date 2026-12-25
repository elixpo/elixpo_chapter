//! `crumb memory export [--target agents|claude] [--dry-run]`: writes the
//! project's active rules, decisions and facts from the unified memory store
//! into a fenced section of `AGENTS.md` or `CLAUDE.md`, so agents without
//! MCP support see them too. Only that section is ever rewritten.

use std::ffi::OsString;
use std::io::Write;
use std::path::Path;

use anyhow::{Result, bail};
use crumb_memory::store::{EntryStore, ExportTarget};

pub(crate) const USAGE: &str = "usage: crumb memory export [--target agents|claude] [--dry-run]";

/// A parsed `crumb memory` command line.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MemoryCommand {
    Export { target: ExportTarget, dry_run: bool },
}

/// Parses `crumb memory ...`; `None` when the command is something else.
pub(crate) fn parse(arguments: &[OsString]) -> Result<Option<MemoryCommand>> {
    let Some((command, rest)) = arguments.split_first() else {
        return Ok(None);
    };
    if command != "memory" {
        return Ok(None);
    }
    let Some((action, flags)) = rest.split_first() else {
        bail!("{USAGE}");
    };
    if action != "export" {
        bail!("{USAGE}");
    }
    let mut target = None;
    let mut dry_run = false;
    let mut flags = flags.iter();
    while let Some(flag) = flags.next() {
        match flag.to_str() {
            Some("--dry-run") if !dry_run => dry_run = true,
            Some("--target") if target.is_none() => {
                let value = flags.next().and_then(|value| value.to_str());
                match value.and_then(ExportTarget::parse) {
                    Some(parsed) => target = Some(parsed),
                    None => bail!("unknown export target; {USAGE}"),
                }
            }
            _ => bail!("{USAGE}"),
        }
    }
    Ok(Some(MemoryCommand::Export {
        target: target.unwrap_or_default(),
        dry_run,
    }))
}

/// Runs a parsed `crumb memory` command for the project at `cwd`.
pub(crate) fn run(command: MemoryCommand, cwd: &Path, writer: &mut dyn Write) -> Result<()> {
    let MemoryCommand::Export { target, dry_run } = command;
    export(&EntryStore::discover()?, cwd, target, dry_run, writer)
}

fn export(
    store: &EntryStore,
    cwd: &Path,
    target: ExportTarget,
    dry_run: bool,
    writer: &mut dyn Write,
) -> Result<()> {
    let plan = store.plan_export(cwd, target)?;
    let shown = plan.path.display();
    if plan.broken > 0 {
        writeln!(
            writer,
            "notice: {} memory entries could not be read and were skipped.",
            plan.broken
        )?;
    }
    let digest = &plan.digest;
    if digest.refused > 0 {
        writeln!(
            writer,
            "notice: {} entries were left out because they may contain a secret or comment markers.",
            digest.refused
        )?;
    }
    if digest.omitted > 0 {
        writeln!(
            writer,
            "notice: {} entries did not fit in the 4 KiB section and were left out.",
            digest.omitted
        )?;
    }
    if !plan.changed() {
        if digest.included == 0 {
            writeln!(writer, "No active project memory to export.")?;
        } else {
            writeln!(writer, "{shown} is already up to date.")?;
        }
        return Ok(());
    }
    if dry_run {
        write!(writer, "{}", plan.diff())?;
        writeln!(writer, "Dry run: {shown} was not changed.")?;
        return Ok(());
    }
    plan.write()?;
    writeln!(
        writer,
        "Exported {} memory entries to {shown}.",
        digest.included
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;
    use std::fs;

    use crumb_memory::store::{
        EntryDraft, EntryScope, EntryStore, EntryType, ExportTarget, ProjectId, Provenance, Surface,
    };

    use super::{MemoryCommand, USAGE, export, parse};

    fn arguments(values: &[&str]) -> Vec<OsString> {
        values.iter().map(OsString::from).collect()
    }

    #[test]
    fn parses_export_flags() {
        assert_eq!(parse(&arguments(&["mcp", "list"])).expect("other"), None);
        assert_eq!(
            parse(&arguments(&["memory", "export"])).expect("default"),
            Some(MemoryCommand::Export {
                target: ExportTarget::Agents,
                dry_run: false
            })
        );
        assert_eq!(
            parse(&arguments(&[
                "memory",
                "export",
                "--dry-run",
                "--target",
                "claude"
            ]))
            .expect("flags"),
            Some(MemoryCommand::Export {
                target: ExportTarget::Claude,
                dry_run: true
            })
        );
        for bad in [
            &["memory"][..],
            &["memory", "show"],
            &["memory", "export", "--target"],
            &["memory", "export", "--target", "cursor"],
            &["memory", "export", "--dry-run", "--dry-run"],
            &["memory", "export", "extra"],
        ] {
            let error = parse(&arguments(bad)).expect_err("rejected");
            assert!(error.to_string().contains(USAGE));
        }
    }

    #[test]
    fn dry_run_prints_a_diff_and_export_writes_the_file() {
        let directory = tempfile::tempdir().expect("tempdir");
        let store = EntryStore::new(directory.path().join("memory"));
        let workspace = directory.path().join("workspace");
        fs::create_dir_all(&workspace).expect("workspace");
        store
            .create(EntryDraft::new(
                EntryType::Rule,
                EntryScope::Project(ProjectId::for_workspace(&workspace)),
                "Run the full checks before merging",
                "",
                Provenance::user(Surface::Terminal),
            ))
            .expect("entry");

        let mut output = Vec::new();
        export(&store, &workspace, ExportTarget::Agents, true, &mut output).expect("dry run");
        let shown = String::from_utf8(output).expect("utf-8");
        assert!(shown.contains("+- Rule: Run the full checks before merging"));
        assert!(!workspace.join("AGENTS.md").exists());

        let mut output = Vec::new();
        export(&store, &workspace, ExportTarget::Agents, false, &mut output).expect("export");
        let written = fs::read_to_string(workspace.join("AGENTS.md")).expect("written");
        assert!(written.contains("- Rule: Run the full checks before merging"));

        let mut output = Vec::new();
        export(&store, &workspace, ExportTarget::Agents, false, &mut output).expect("again");
        assert!(
            String::from_utf8(output)
                .expect("utf-8")
                .contains("already up to date")
        );
    }
}
