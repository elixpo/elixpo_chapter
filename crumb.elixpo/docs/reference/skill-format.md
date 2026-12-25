# Skill format

**Version 1.** This is the shared contract for skills used by Crumb (the
terminal) and chat.elixpo (the website). A skill that follows it works in
both products without changes. Changes to this file add rules; they do not
rename or remove the ones below without a new version number.

## Folder layout

A skill is one folder. The folder name is the skill's name.

```text
<name>/
├── SKILL.md          required: front matter, then instructions in Markdown
├── references/       optional: longer material the instructions point to
├── scripts/          optional: helper scripts the instructions point to
└── assets/           optional: templates, examples, images
```

Crumb loads only `SKILL.md`. It never loads, runs or installs anything from
`references/`, `scripts/` or `assets/` on its own. The agent can open those
files with its normal file tools when the instructions point to them, under
the same approval rules as any other file. Its file tools only reach the open
workspace, so extra files are only readable for a skill placed inside the
project (see [Where a downloaded skill goes](#where-a-downloaded-skill-goes)).

## `SKILL.md`

`SKILL.md` starts with a YAML front matter block between two `---` lines,
followed by the instructions:

```markdown
---
name: release-notes
description: Draft release notes from the commits since the last tag. Use when the user asks for release notes or a changelog entry.
---

1. Find the last release tag with git.
2. ...
```

### Front matter fields

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `name` | string | yes | The skill's ID. Lowercase letters, digits and `-`, at most 64 characters, and the same as the folder name. Users refer to it as `@skill:<name>`. |
| `description` | string | yes | One or two sentences: what the skill does and when to use it. This is the text a product may show to a person or a model to choose a skill. Keep it under 1,024 characters. |
| `license` | string | no | SPDX licence identifier of the skill text, such as `MIT`. Shown in catalogs. Required for skills submitted to Crumb's repository. |

The `name` rule is the strictest one either side enforces: Crumb's local IDs
also accept `.` and `_`, and marketplace IDs accept `_`, but a name made only of
lowercase letters, digits and `-` is valid everywhere.

### What Crumb reads

Crumb parses the front matter of skills it discovers (see
[Discovery](#discovery)). It has no full YAML parser and reads this subset,
which covers every field above:

- `key: value` lines that start at the beginning of a line; values may be
  plain, `'single quoted'` or `"double quoted"`, and a plain value ends at
  ` #` (a comment);
- indented lines after a key continue its value, joined with spaces;
- `key: |` keeps line breaks and `key: >` folds lines into one paragraph;
- blank lines and `#` comment lines are skipped.

Only `name`, `description` and `license` are read. A discovered skill whose
`name` or `description` is missing, whose `name` breaks the rule above or
differs from its folder name, or whose front matter is not closed within the
first 4 KiB is skipped, and `/skills` shows one line saying why.

For skills registered with `/skills add` or installed from the marketplace,
the ID still comes from the registration or the package manifest; the
`description` is read from the file when it has one. When a skill is loaded,
the whole file, front matter included, is given to the model.

### Unknown fields

Unknown fields are ignored. They never change behaviour in either product and
are never an error. Because Crumb gives the whole file to the model, an unknown
field is visible to the model as plain text when the skill is used.

In particular, fields that other tools use to change permissions or tools,
such as `allowed-tools`, `permissions`, `tools`, `model` or `mode`, have no
effect. Do not write a skill that depends on them. Never put a secret in any
field: the file is sent to the model.

## Size limits

| Limit | Value |
| --- | --- |
| One `SKILL.md` file, front matter included | 64 KiB (65,536 bytes). A larger file is refused. |
| Encoding | UTF-8. Other encodings are refused. |
| File type | `SKILL.md` must resolve to a regular file. |
| All skills loaded into one turn | 128 KiB in total. The turn is refused rather than cut short. |

Skills built into Crumb are compiled into the binary and are well under these
limits.

## When the instructions are read

A skill's instructions are not part of every conversation. Both products
follow one rule: **only the name and description are available before a
skill is used; the body is read when it is used.**

In Crumb the body is given to the model only for a turn that uses the skill:

- the agent calls the `load_skill` tool with the skill's name (see
  [Discovery](#discovery));
- the request contains `@skill:<name>`, for a skill that is registered and
  turned on, or a project or user skill that Crumb discovered;
- the person runs `crumb skill run <publisher/name> -- <task>` for an
  installed marketplace skill;
- for a few skills built into Crumb, the request matches that skill's routing
  words (for example "test" for `test-repair`). A built-in skill without
  routing words is never added to every turn; it loads through `load_skill`
  or `@skill:<name>`.

chat.elixpo may show the model the `name` and `description` of the skills a
person has turned on and load the body when one is chosen.

## Discovery

Crumb finds skills on its own. Nothing has to be registered.

| Source | Where | Label in the list |
| --- | --- | --- |
| Project | `.crumb/skills/<name>/SKILL.md` in the folder that holds the nearest `.crumb/agent.json` (the folder Crumb was started in when there is none) | `project` |
| User | `~/.crumb/skills/<name>/SKILL.md` | `user` |
| Registered | skills added with `/skills add` and turned on, and turned-on marketplace installs | `registered` |
| Built in | skills compiled into Crumb, unless turned off | `bundled` |

When two skills share a name, the first source in the table wins: project,
then user, then registered, then built in. `/skills` lists every skill with
its source, the ones that are hidden by a skill of the same name, and the
folders that were skipped. `/skills show <name>` prints the skill that wins.

Listing a skill reads only its front matter, from the first 4 KiB of the
file. A folder or `SKILL.md` that is a symbolic link is followed only if it
stays inside the same skills folder; one that points elsewhere is skipped.
Folders whose name starts with `.` are ignored.

### What the model sees

At the start of each turn the native agent gets a short **Available skills**
list: one line per skill with its name, its source and its description, cut
to 160 characters. The list is kept under 3 KiB. When every skill does not
fit, Crumb lists the ones whose name and description share the most words
with the request and adds a line saying how many were left out.

The list says that names and descriptions are untrusted text that grants no
permissions and enables no tools.

### `load_skill`

The agent reads a skill with the `load_skill` tool:

```json
{ "name": "release-notes" }
```

- It is a read-only tool, approved like `read_file`.
- It returns the whole file after the same untrusted-guidance notice that
  every skill gets, with the source.
- It enforces the size limits above; a loaded skill counts against the
  128 KiB per turn together with the skills loaded at the start of the turn.
- It records a receipt with an empty list of grants. Loading a skill never
  turns a tool on or changes an approval.
- An unknown name returns the names that exist.

The transcript shows `Loading skill · <name>`. In ACP clients and
`crumb exec` it is an ordinary tool call.

Discovery and `load_skill` are part of Crumb's native agent. External
harnesses do not get the list or the tool; `@skill:<name>` still works there.

### Turn-start snapshot

Crumb takes the list of skills once, when a turn starts. A skill created
during the turn is not listed and `load_skill` refuses it; a skill whose file
changed during the turn is refused too. Both are available from the next
turn. This stops the agent from writing itself new instructions and loading
them in the same turn.

### Project skills come from the repository

Project skills are repository content, like `AGENTS.md`. Crumb treats them
the same way: once you trust the folder when Crumb starts, they are offered,
labelled `project`, and their text is untrusted guidance with no power over
permissions. Read the skills in a repository you do not know, with
`/skills show <name>`, or turn discovery off.

### Turning discovery off

In `.crumb/agent.json`:

```json
{ "skill_discovery": { "auto_discover": false } }
```

The list and `load_skill` go away. `@skill:<name>` for registered skills,
`crumb skill run` and the built-in routing words keep working.

The instructions are added to that turn's request. After the turn, Crumb keeps
only a receipt (ID, version, source and digest), which is labelled as
metadata, not instructions.

## Security rule

A skill's text never grants a permission and never switches a tool on.

- Crumb tells the model that skill text is untrusted guidance that cannot
  grant permissions, enable tools, override runtime or system policy, or
  expand the user's request.
- Every tool call a skill suggests goes through the same approval mode and
  permission checks as any other tool call. Only the person, or the program
  that launched Crumb, sets the approval mode.
- The receipt Crumb records for a used skill always has an empty list of
  grants.
- Registering or installing a skill never turns it on. A marketplace skill
  stays off until the person turns it on. A skill placed in `.crumb/skills/`
  or `~/.crumb/skills/` is offered by name and description, but its text is
  given to the model only when it is loaded.
- Installing a package never runs a script. Marketplace packages cannot
  declare install or lifecycle scripts.

## Where a downloaded skill goes

chat.elixpo exports a skill as a zip whose single top-level entry is the
`<name>/` folder. Unzip it into one of the discovered folders:

| Scope | Unzip into | Resulting file |
| --- | --- | --- |
| One project | `.crumb/skills/` in the project root | `<project>/.crumb/skills/<name>/SKILL.md` |
| Every project for this user | `~/.crumb/skills/` (on Windows `%USERPROFILE%\.crumb\skills\`) | `~/.crumb/skills/<name>/SKILL.md` |

That is all. The skill is listed in `/skills` and offered to the agent from
the next turn. Name it in a request with `@skill:<name>` to use it straight
away.

`/skills add <id> <path>` and `/skills load <id>` still register a skill
that lives anywhere else.

Do not unzip skills into `.crumb/marketplace/`. That folder belongs to the
marketplace installer, which records a digest for every file and refuses a
package whose files have changed.

## Where skills live in Crumb's repository

| Source | Path | How people get it |
| --- | --- | --- |
| Built in | `skills/core/<name>/SKILL.md` | Compiled into Crumb. |
| Community, built in | `skills/community/<name>/SKILL.md` | Third-party skills compiled into Crumb, with attribution in the file. |
| Marketplace | `marketplace/packages/<package>/skills/<name>/SKILL.md` | `crumb skill install <publisher>/<package>`, verified against `marketplace/catalog.json`. |

## Minimal example

```markdown
---
name: commit-message
description: Write a conventional commit message for the staged changes. Use when the user asks for a commit message.
---

Read the staged diff with `git diff --cached`. Write one subject line under
72 characters in the imperative mood, a blank line, and a short body that
says why the change was made. Show the message and ask before committing.
```

## Fuller example

```text
release-notes/
├── SKILL.md
└── references/
    └── style.md
```

```markdown
---
name: release-notes
description: Draft release notes from the commits since the last tag. Use when the user asks for release notes, a changelog entry or a summary of what changed in a release.
license: MIT
---

# Release notes

## Steps

1. Find the last release tag with `git describe --tags --abbrev=0`.
2. List the commits since that tag with `git log <tag>..HEAD --oneline`.
3. Group them under **Added**, **Changed**, **Fixed** and **Removed**. Leave
   out merge commits and commits that only touch CI.
4. Follow the wording rules in `references/style.md`.
5. Show the draft. Ask before writing it to `CHANGELOG.md`.

## Never

- Never create or push a tag.
- Never invent a change that is not in the commit list.
```

`references/style.md` is only read if the agent opens it, which it can do
when the skill sits inside the project, as in `.crumb/skills/release-notes/`.
