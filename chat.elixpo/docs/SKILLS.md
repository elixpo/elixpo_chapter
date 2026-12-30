# Skills

A skill is a `SKILL.md` file, with other text files next to it if it needs them. It is the format Crumb uses. The code is in `src/lib/skills/`.

- The model sees only the name and description of the skills that are switched on. It loads the rest when a task fits, or when a person picks one with `/`.
- Built-in skills live in `skills/<name>/`. They are off until a person switches them on. After a change, run `npm run skills:build`.
- People can write a skill, upload a `SKILL.md` or a zip, or import a public GitHub folder. Imports only talk to GitHub. An imported skill stays off until its owner has seen it and switched it on.
- A skill holds instructions, not permissions. Actions that need approval still ask.
- The agent can save a skill after asking. It cannot in a scheduled task or a temporary chat.
- `SKILL.md` can be 64 KB, the same limit as in Crumb.
- "Export" gives a zip for Crumb. Unpack it in a project, then run `/skills add <name> skills/local/<name>` and `/skills load <name>`.

GitHub allows 60 requests an hour from one address without a key, so imports can fail for a while when many people import at once.
