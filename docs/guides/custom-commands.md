# Custom slash commands

Custom commands turn a reusable prompt into a `/` command. Each command is a
Markdown file. Its body is a prompt template that Crumb sends to the agent, the
same as a request you typed with the `:` prefix.

## Where command files live

| Scope   | Folder                               | Shown as  |
| ------- | ------------------------------------ | --------- |
| Project | `.crumb/commands/` in the workspace  | `project` |
| User    | `~/.crumb/commands/`                 | `user`    |

Crumb uses the nearest `.crumb/commands/` folder at or above the current
directory as the project folder. Every `*.md` file below a commands folder is a
command, up to four subfolders deep:

| File                              | Command        |
| --------------------------------- | -------------- |
| `.crumb/commands/explain.md`      | `/explain`     |
| `.crumb/commands/git/commit.md`   | `/git:commit`  |
| `~/.crumb/commands/standup.md`    | `/standup`     |

File and folder names may use ASCII letters, digits, `-` and `_`. Crumb skips
other names, and files larger than 64 KiB, and lists a notice for each one in
`/help`.

## File format

```markdown
---
description: Explain a file for a new contributor
argument-hint: <path> [focus]
---
Explain @file:$1 for someone new to this codebase.
Focus on: $2

Full request: $ARGUMENTS
```

The frontmatter between the `---` lines is optional. Crumb reads two keys from
it:

- `description` is shown in the `/` completion menu and in `/help`.
- `argument-hint` is shown next to the command name.

Crumb ignores any other keys.

## Arguments

- `$ARGUMENTS` becomes all of the text after the command name.
- `$1` to `$9` become the first nine whitespace-separated arguments. A missing
  argument becomes empty text.
- Crumb substitutes in one pass, so `$` sequences inside your arguments are not
  expanded again. `$10` is `$1` followed by `0`.
- If the template has no placeholders, Crumb appends the arguments to the end of
  the prompt as a new paragraph. Typed text is never dropped.

`@` references in the template, such as `@file:$1` or `@diff`, resolve like
they do in a typed request.

## Precedence

1. Built-in commands always win. If a custom command has the same name as a
   built-in, such as `/review` or `/help`, Crumb skips it. `/help` shows a
   one-line notice for each skipped command.
2. A project command replaces a user command with the same name.

## Behaviour and safety

- A command file is a template only. Crumb never runs shell commands from it.
  Any tool use happens through the agent, with the usual mode and permission
  checks.
- Crumb reads command files when you open the `/` completion menu, run `/help`,
  or run a command name that isn't built in. Edits take effect right away and
  you don't need to restart. Startup never reads these folders.
- History records the command you typed, such as `/explain src/main.rs`, rather
  than the expanded prompt.

## In your editor

`crumb acp` offers your custom commands to the editor as `/` commands when a
session opens or resumes, with their description and argument hint. Sending
one, such as `/explain src/main.rs`, expands it the same way as in the
terminal. The editor's list is not refreshed when you add a command during a
session; open a new session to see it. Built-in terminal commands such as
`/vim` are not offered. Unlike in the terminal, `@` references in a template,
such as `@file:` or `@diff`, are not replaced with their contents; attach files
in the editor instead.
