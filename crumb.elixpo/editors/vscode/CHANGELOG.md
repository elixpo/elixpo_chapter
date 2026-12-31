# Changelog

All notable changes to the Crumb extension for VS Code. Its major and minor
version match the Crumb release it is built for; each entry states the minimum
Crumb version it needs.

## Unreleased

- Step rows in the style of Claude Code: a status dot, a short statement and
  lines changed; commands in a read-only block with a copy button; long
  output folded.
- Queued messages wait in a dashed box until Crumb picks them up.
- Helper reports show as chips that open to the whole report.
- Helper agents show as rows with their activity and a Prompt block with
  their brief.
- The message box takes a next-prompt suggestion from Crumb
  (`_meta["com.elixpo.crumb/nextPrompt"]`); Esc clears it.
- The message box shows focus, and a moving border while Crumb works.
- An agent map with the main agent and its helpers as a tree.
- After a crash or an unexpected exit the chat reopens on the session that
  was active, with its conversation and a Continue banner; a dying
  `crumb acp` is restarted (3 tries) on the same session, and the next
  message goes to that session when recovery did not run.
  `crumb.recoverAfterCrash` turns it off.
- `crumb.chat.showSteps`: `collapsed` folds a finished turn's steps into one
  line above the answer.
- Background sub-agents: rows for `_crumb/agent_started`, report pills with
  changed files for `_crumb/agent_report`, both on the agent map; turns
  Crumb starts after reports open under "Continued after reports", can be
  stopped, and keep the message queue working. Needs a Crumb with
  delegation; older ones ignore the opt-in.

## 2.9.2 - 2026-12-28

Needs Crumb 2.9.2 or later.

- Redesigned chat with sign-in, a side bar, a new composer and
  customizations.
- Slash commands, redo, screenshots, question cards, MCP resources, a model
  catalog, a context report and message rewind.
- White icons on dark themes, larger controls and text, roomier lines and
  commands in orange.
- The task list starts minimized.

## 2.9.0 - 2026-12-27

- Tells Crumb that the open folder is trusted, so Crumb 2.9 keeps using the
  project's settings.

## 2.8.0 - 2026-12-26

- Version aligned with Crumb 2.8.0; no extension changes.

## 2.7.0 - 2026-12-26

- In a multi-root workspace you choose the folder Crumb works in; **Crumb:
  Select Workspace Folder** changes it.

## 2.6.2 - 2026-12-26

- The extension now uses the same panda icon as the Crumb website.

## 2.6.1 - 2026-12-26

- Published as `elixpo.crumb-agent` ("Crumb Agent"), because the name
  `crumb` is taken on the Marketplace. `vscode://` session links use the new
  ID, so `crumb session open --vscode` needs a Crumb release newer than
  2.6.0.

## 2.6.0 - 2026-12-26

First release. Needs Crumb 2.6.0 or later.

- Chat with Crumb's agent from a view in the activity bar. The extension
  starts `crumb acp` and talks to it over the Agent Client Protocol.
- Replies stream in as Markdown, with reasoning and tool calls as
  collapsible blocks.
- Crumb's permission requests appear as approval cards in the chat; edits
  can be reviewed in VS Code's diff editor and accepted or rejected there.
- Attach a selection or a file to a message, or pick one with `@`.
- Pickers for the permission mode, model and reasoning effort.
- The agent's task list and Crumb's slash commands in the chat.
- Resume earlier sessions, continue a session in the terminal, and open a
  session from a `vscode://elixpo.crumb/session` link.
- Checkpoints view to rewind files Crumb edited, and a Running view for
  helper agents, background commands and jobs.
- Ask about Selection: an inline ask that proposes an edit to the selected
  lines.
- Commands: New Session, Resume Session, Stop the Current Turn, Cycle Mode,
  Sign In, Show Log, Add Selection, Add File, Show Tasks, Ask about
  Selection and Continue in Terminal.
- `crumb.path` setting for a `crumb` executable outside `PATH`.
- Needs a trusted workspace; stays off in Restricted Mode.
