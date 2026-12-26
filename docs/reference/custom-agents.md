# Custom agents

Crumb's agent can hand work to helper agents with the `spawn_agents` tool.
Custom agents let you describe your own helper types in Markdown, so the
agent can pick, for example, a `reviewer` that follows your review checklist
with a fixed set of tools.

## Where definitions live

| Folder | Scope |
| --- | --- |
| `.crumb/agents/*.md` in the workspace | this project |
| `~/.crumb/agents/*.md` | every project for your user |

A project definition replaces a user definition with the same name (names
are compared without regard to case); within one folder, the file that
sorts last wins and the other is listed as skipped. Files are read when
an agent turn starts and when you run `/agents defined`; when neither
folder exists this costs nothing beyond two failed directory reads.

## File format

```markdown
---
name: reviewer
description: Reviews a change for correctness bugs and missing tests
tools: read_file, search_code, glob, list_directory
model: openai-large
---
You are a careful code reviewer. Read the changed files, look for logic
errors, unhandled cases and missing tests, and report each finding with
the file and line.
```

| Field | Required | Meaning |
| --- | --- | --- |
| `name` | no | Agent type name; defaults to the file name without `.md`. 1-29 letters, digits, `-` or `_`. |
| `description` | yes | One line, at most 300 bytes. Shown to the model so it knows when to pick this type. |
| `tools` | no | Allowlist of tool names: `a, b`, `[a, b]`, or a YAML block list of `- a` lines. Without it the helper keeps every tool it would otherwise get. |
| `model` | no | Model name for this helper, on the same provider as the parent turn. Without it the helper uses the parent's model. |

The body after the closing `---` is the helper's instructions. It is added
to the helper's system prompt; the parent's task for the helper is still
sent as the helper's assignment. Other frontmatter keys are ignored, so
files shared with other tools still load.

## How the agent uses them

Defined types are listed in the `spawn_agents` tool description, and a task
object may set `"agent": "<name>"`. A typed task needs only `task`; its name
defaults to the type name (`reviewer`, `reviewer-2`, ...) and its logo to the
usual one. A single typed task may run alone; generic teams still need two
to four tasks.

## Permissions

The `tools` allowlist only narrows. A helper first gets the tools it would
get without a type: read-only tools for a `read` team, or the parent's tools
minus parent-only ones (`spawn_agents`, `ask_user`, task list, background
jobs and peer tools) for a `write` team. The allowlist then removes tools
from that set; it never adds one. Every action still goes through the
parent's approvals, and read teams still cannot write.

An allowlisted name the parent does not have is ignored, and the team
report and progress line carry a warning about it.

## Listing and errors

`/agents defined` lists each type with its description, tools and model.
A file that cannot be used (no frontmatter, no `description`, an invalid
name or model, an empty body, larger than 64 KiB, or a duplicate name in
the same folder) is skipped and shown there as a one-line warning, and
the start-of-turn `/agents` hint includes the skipped count; it never
stops Crumb or the agent. `/agents` points to this list when no helpers
have run yet. At most 64 files are read from each folder.
