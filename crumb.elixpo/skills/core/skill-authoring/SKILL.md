---
name: skill-authoring
description: Create or update reusable Crumb Agent Skills when the user asks for a custom skill, workflow, capability pack, or SKILL.md. Do not activate for ordinary implementation work that merely uses an existing skill.
---

# Skill Authoring

Create the smallest skill that materially improves repeated work.

- Pick a name of lowercase letters, digits and `-`, at most 64 characters. The folder name must equal the name.
- Create `.crumb/skills/<name>/SKILL.md` at the project root for one project, or `~/.crumb/skills/<name>/SKILL.md` for every project of this user, unless the user names another path. Crumb finds skills in both folders without registration.
- Start `SKILL.md` with front matter between two `---` lines: `name` (required), `description` (required: what the skill does and when to use it, under 1,024 characters; this is all the agent sees before loading it) and optionally `license` (an SPDX ID). Other fields, such as `allowed-tools`, have no effect.
- Keep `SKILL.md` under 64 KiB.
- Put only shared decisions and constraints in `SKILL.md`; put substantial conditional detail in `references/` and deterministic repeated operations in `scripts/`.
- Assume the agent already knows general software practices. Avoid generic advice, duplicated project policy, speculative edge cases, and unrelated capabilities.
- Preserve user intent and permission boundaries. A skill can guide tool use but cannot grant itself access.
- Inspect third-party skill text and scripts before adapting them. Preserve attribution and license information.
- Validate that the file has complete frontmatter, no scaffold placeholders, and that every referenced resource exists.
- A skill written during a turn is offered from the next turn. Report its path and name, and tell the user it appears in `/skills`; they can also name it with `@skill:<name>`.
