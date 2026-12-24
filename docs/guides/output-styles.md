# Output styles

An output style changes how the agent writes its replies: how long they are,
how much it explains, how it formats them. It never changes what the agent can
do. Tools, permissions, approvals and the model stay exactly as they were.

## Choosing a style

- `/style` lists the styles and marks the current one.
- `/style <name>` switches, from your next request on.
- `/style default` goes back to Crumb's usual replies.

Crumb saves the choice as `"output_style"` in `~/.crumb/settings.json`, so it
applies in every folder and survives restarts. If Crumb cannot write that
file, the choice still applies until you exit.

Built-in styles:

| Style         | What it does                                                    |
| ------------- | --------------------------------------------------------------- |
| `default`     | Crumb's usual replies. Adds nothing to the prompt.              |
| `concise`     | Short, direct answers. No preambles, recaps or closing summaries. |
| `explanatory` | Explains its choices and the trade-offs as it works.            |

## Writing a custom style

A custom style is a Markdown file. The body is the instructions; Crumb adds it
to the agent's system prompt under an "Output style" heading.

| Scope   | Folder                             |
| ------- | ---------------------------------- |
| Project | `.crumb/styles/` in the workspace  |
| User    | `~/.crumb/styles/`                 |

Crumb uses the nearest `.crumb/styles/` folder at or above the current
directory as the project folder.

```markdown
---
name: review-notes
description: Terse bullet points with file references
---
Answer in short bullet points. Cite code as path:line.
Put any command the user should run in its own code block.
```

- The front matter is optional. Crumb reads only `name` and `description`.
  It ignores every other key, such as `tools` or `model`, and `/style`
  shows a notice when it does.
- Without `name`, the file name is the style name: `review-notes.md` is
  `review-notes`. Names use ASCII letters, digits, `-` and `_`, up to 32
  characters, and match without regard to case.
- Keep the body about tone and format. It is sent with every request, and
  files over 16 KiB are skipped.

## Precedence

1. A project style replaces a user style with the same name.
2. A user or project style replaces a built-in style with the same name.
   `default` is reserved and cannot be replaced.

Crumb skips a file whose front matter is not closed with `---`, whose body is
empty, whose name is invalid, or that is too large, and `/style` lists a
notice for each. In a project folder, Crumb does not follow symbolic links.

## Behaviour and safety

- A style is guidance for the model, not configuration. The harness tells
  the model that a style grants no permissions and cannot change tools,
  approvals or the model.
- Styles apply to Crumb's native agent. Helper agents, which report to the
  main agent rather than to you, do not get the style.
- If the saved style is not available in the current folder, for example a
  project style from another repository, replies use `default` and `/style`
  says so.
