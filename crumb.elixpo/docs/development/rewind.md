# Rewind

`/rewind`, or `Esc` pressed twice within about 500 ms on an empty composer
while Crumb is idle, goes back to before an earlier message of the current
agent session.

1. Pick a previous message (newest first). Each row says how many files
   Crumb's write tools changed since then.
2. Choose what to restore:
   - **Restore conversation and code**
   - **Conversation only**
   - **Code only**
   - **Cancel**

Restoring the conversation removes that message and everything after it from
the agent's history, in memory and in the session's `conversation.json`, and
puts the message back in the composer to edit and resend. Action facts those
turns added are dropped too.

Restoring code reverts files changed by agent turns at or after that message,
newest turn first.

## What is tracked

Before `write_file` or `edit_file` changes a file during a native agent turn,
the file's previous content (or the fact that it did not exist) is saved in
`.crumb/sessions/crumb/<session>/rewind/t-<seq>/`, owner-only (0600 files,
0700 folders). Only the first change to a file in a turn is saved. A session
keeps its newest 200 turns.

Not tracked, and never undone:

- Side effects of shell commands (`run_shell`, builds, `git`, scripts).
- Edits by external coding CLIs, process harnesses, or helper agents working
  in their own worktrees.

Recorded as not restorable, without copying their content:

- Files matching the credential filters (`.env*`, `.npmrc`, keys, ...).
- Binary files and files over 1 MB.

## Safety

- A file is restored only if it still holds exactly what the agent wrote. A
  file changed afterwards (by you or anything else) is left alone and listed.
- A file the agent created is moved into the turn's `removed/` folder, not
  deleted.
- A restored file is not restored again by a later rewind.

## Relation to `/review`

`/review reject <id>` (alias `rewind`) undoes a single write-tool edit using
the workspace checkpoints in `.crumb/checkpoints`, as part of reviewing edits.
`/rewind` works per conversation turn and per session. Both check file digests
before writing, so neither overwrites a change made after the edit it undoes.
