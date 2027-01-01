# Crumb for VS Code

Chat with [Crumb](https://crumb.elixpo.com)'s coding agent from the VS Code
sidebar. The extension is a thin client: it starts the `crumb` CLI that is
already installed on your machine (`crumb acp`) and talks to it over the
Agent Client Protocol. The agent keeps Crumb's own permissions, tools, memory
and sessions, so it behaves the same in VS Code as in your terminal.

<!--
Screenshot placeholder: add media/screenshot.png (the chat view with a reply,
a tool call and an approval) before the first Marketplace release, and link
it here with an absolute https://raw.githubusercontent.com/... URL. The
Marketplace does not show relative or SVG images in a README.
-->

## Requirements

- **Crumb 2.10.1 or later**, installed and on your `PATH`, or the `crumb.path`
  setting pointing at the executable. See
  [crumb.elixpo.com](https://crumb.elixpo.com) for install options. Check
  with `crumb --version`.
- **A crumb.elixpo account** for Pollinations models. Run **Crumb: Sign In**
  from the Command Palette, or `crumb auth login` in a terminal.
- **A trusted workspace.** Crumb's agent reads, edits and runs code, so the
  extension stays off in Restricted Mode.

This extension also works in VS Code forks that install from Open VSX, such
as VSCodium, Cursor and Windsurf.

## Setup

1. Install Crumb and check that `crumb --version` works in a terminal.
2. Install this extension.
3. Open the Crumb view in the activity bar.
4. If Crumb asks you to sign in, run **Crumb: Sign In**.

## Features

- **Chat in the sidebar.** Type a message and press Enter to send it;
  Shift+Enter adds a new line.
- **Streaming replies.** The answer streams in as Markdown. Crumb's
  reasoning and each tool call appear as collapsible blocks.
- **You approve changes.** Crumb asks before it edits files or runs
  commands, with an approval card in the chat (see [Approvals](#approvals)).
- **Steps at a glance.** Each tool call is one row: a status dot (pulsing
  while it runs, green when done, red when it failed, hollow when stopped),
  a short name and what it acts on, such as `Bash  cargo fmt --all`,
  `Edit  src/x.rs  +12 −3` or `Read  README.md`. A command also shows in a
  read-only block with a **Copy** button that copies it exactly; output of
  more than a few lines stays folded behind **Output · N lines**.
- **Messages while Crumb works.** Enter steers the running turn, Alt+Enter
  queues the message for after it. A queued message waits above the message
  box in a dashed box, with **Send now** and a remove button, until Crumb
  picks it up; then it shows as a normal message. A steering message stays
  dashed until Crumb's next step reads it.
- **Agent map.** The agent button beside the memory map lists the main agent
  (its model and the tokens in its context) and its helper agents as a tree:
  running ones first, finished ones under **N earlier agents**, each with its
  status, time and tokens. The chevron opens a helper's transcript.
- **Helper agents.** Each helper a step starts shows as a row: a status
  dot, `Agent`, its title and what it is doing now, then its brief in a
  **Prompt** block (two lines, then **N more lines** to expand), with its
  model, tokens and time when Crumb sends them. Crumb can name them in
  `_meta["com.elixpo.crumb/agents"]` on the tool call (each entry with
  `title`, `brief`, `status`, `activity`, `tokens`, `model`, `elapsedMs`);
  the chat also reads `spawn_agents`' own input and the Running data.
- **Helper reports.** When helpers finish, each report shows under the
  delegating step as a chip, `Report from "<helper>": <first line> ›`.
  Click it for the whole report, again to fold it. The raw team report
  stays under **Output**.
- **Background sub-agents.** With a Crumb that delegates work
  (`agentCapabilities._meta["com.elixpo.crumb/delegation"]`), each
  sub-agent it starts (`_crumb/agent_started`) shows as a helper row in the
  running turn, or on its own while Crumb is idle, and joins the agent map.
  Its report (`_crumb/agent_report`) turns the row done or failed and shows
  as a `Report from "<title>"` pill with the whole report and links to the
  files it changed. The extension opts in to turns Crumb starts itself
  after reports (`clientCapabilities._meta["com.elixpo.crumb/delegation"]`):
  such a turn opens under **Continued after reports**, streams like any
  other, and Stop cancels it. Messages sent meanwhile steer it or wait in
  the queue as usual.
- **Next prompt.** After a turn, the empty message box may suggest what to
  send next. Tab takes it, typing replaces it and Esc clears it. Crumb can
  send the suggestion as `_meta["com.elixpo.crumb/nextPrompt"]` (a short
  string) on the `session/prompt` response or on the turn's last
  `agent_message_chunk`; without one the extension falls back to a local
  guess (no model call), or the usual placeholder. Set
  `CRUMB_SUGGESTIONS=off` to turn suggestions off.
- The message box's border takes the theme's focus colour while you type
  in it, and moves slowly while Crumb works (a still accent border when the
  system asks for reduced motion).
- **Stop a turn.** Press **Stop**, or Esc in the message box.
- **New sessions.** The `+` in the view title starts a fresh conversation.
- **Logs.** **Crumb: Show Log** shows what `crumb acp` wrote to stderr.
- Once a session starts, the composer footer shows the pickers Crumb offers:
  the permission mode (default, accept edits, plan), the model or model pack,
  and the reasoning effort when the model has levels. Model and effort
  belong to the session, as `/model use` does in the terminal; resuming a
  session restores them. Shift+Tab in the message box, or **Crumb: Cycle
  Mode**, moves to the next mode.
- **Resume Session** (the history button in the view title, or
  **Crumb: Resume Session**) lists this workspace's sessions, newest first,
  and continues the one you pick, showing its earlier messages again. A
  session started in the terminal can be resumed here, and a
  session from the editor continues in the terminal with
  `crumb --resume <session-id>` or the `/sessions` picker.
- **Continue in Terminal** (the terminal button in the view title, or
  **Crumb: Continue in Terminal**) closes the session here and opens an
  integrated terminal in the session's folder running
  `crumb --resume <session-id>`.
- In the terminal, `crumb session open --vscode <session-id>` or
  `/session vscode` opens a session here through a link such as
  `vscode://elixpo.crumb-agent/session?id=<session-id>&cwd=<folder>`. The
  extension checks that the id is a Crumb session id and that the folder holds
  that session. If the folder is not open in this window, it asks before it
  opens it, here or in a new window, and then continues the session there.
- When a turn ends while the Crumb view is hidden, a notification says so;
  **Show** opens the chat.
- When Crumb works from a plan, its tasks show above the message box with
  a mark for each one (to do, in progress, done) and an "N of M done"
  count. Click the header to fold the list. **Crumb: Show Tasks** opens it.
  A new session clears it.
- When Crumb offers slash commands, typing `/` at the start of a message
  opens a list of them. ↑ and ↓ move, Enter or Tab fills in the command,
  and Esc closes the list. If a command takes input, a hint shows what to
  type next. Without commands from Crumb, `/` is plain text.
- **Checkpoints** lists each turn where Crumb edited files in the current
  session, newest first. **Rewind to Here** opens a diff of what would
  change, then asks before putting those files back as they were before
  that turn. If you changed one of them since, Crumb says so and only
  replaces your change after a second confirmation, keeping a copy in the
  session folder. The conversation is not changed. The view appears when
  your `crumb` supports rewind (it advertises `com.elixpo.crumb/rewind`).
- File references in replies and tool output, such as `src/main.rs`,
  `src/main.rs:42` or `src/main.rs:42:7`, are links. Click one to open the
  file at that line. Relative paths are looked up in the workspace; paths
  that do not exist do nothing. Code blocks are left as they are.

## Multi-root workspaces

With more than one folder open, Crumb asks which folder to work in the first
time you send a message or resume a session, listing the active editor's
folder first. The choice is remembered for that workspace; if you dismiss the
list, the active editor's folder is used (else the first) and Crumb asks again
next time. **Crumb: Select Workspace Folder** changes it, closing a session
that belongs to another folder. An inline ask runs in the selected file's
folder. With one folder nothing is asked.

## Memory

When your `crumb` supports it, a **Memory** view lists the proposals waiting
for review and the active memory for this project, including global memory.
Accept, edit or reject a proposal, or forget an entry. These are the same
choices as `/memory` in the terminal. The view appears once a session starts
and reloads after each turn.

## Attach context

Attached items show as chips above the message box and go with your next
message. Click × on a chip to drop it.

- **Add Selection to Crumb** (Ctrl+Alt+K, Cmd+Alt+K on macOS, or the editor
  context menu) attaches the selected text with its file and line range.
- **Add File to Crumb** in the explorer, editor tab and editor context menus
  attaches a whole file.
- Type `@` at the start of a word in the message box to pick `@selection` or
  a workspace file. The list skips `files.exclude` and `search.exclude`
  matches and shows at most 5,000 files.

Selections and text files up to 200 KB are sent with their contents, read
when you send, so unsaved changes are included. Larger or binary files are
sent as a link, and Crumb reads them with its own tools if it needs to.
Crumb does not attach `.env*`, `*.pem`, `*.key` or `id_*` files.

## Approvals

Crumb asks before it edits files or runs commands. Each request appears as
a card in the chat with the tool's name, its kind, and the command it runs
or the files it changes. The buttons use the terminal's wording:

- **Allow once** (`y`) runs this call only.
- **Always allow** (`a`) runs it and saves the permission for this project
  in Crumb's own settings. Crumb offers it only for tools it can remember.
- **Deny** (`n` or Esc) rejects the call.

The card never takes keyboard focus by itself, so typing in the message
box cannot answer it. Click a button, or click the card (or Tab to it) to
use the keys. Once answered, it shows the outcome, for example "Tool
allowed once". Stopping the turn, starting a new session or closing the
view expires any card that is still waiting ("Request expired"), and Crumb
treats that as a denial.
If the chat is hidden when a request arrives, a notification with a
**Show** button opens it.

### Reviewing edits

For a file edit, the card has **Review diff** next to each file. It opens
VS Code's diff editor with the current file on the left and Crumb's
proposed text on the right. Both sides are read-only and kept in memory;
nothing is written to disk until you approve. The diff editor's title bar
has **Accept Edit** (allow once) and **Reject Edit** (deny), which answer
the same request as the card. The diff editors close when the request is
answered.

Crumb applies the edit itself after you approve it; the extension never
writes files. After an edit runs, its tool block in the chat has a
**View diff** link that shows the file before and after the change.

Crumb leaves the diff out for binary, very large or sensitive files. The
card then lists the file without **Review diff**.

## Running

When Crumb supports it (`crumb acp` advertises `com.elixpo.crumb/running`),
a **Running** view under the chat lists what the agent has running: helper
agents, background commands and local agent jobs, with each one's status,
current step, time and tokens. It updates as they change.

- Click an item, or its output button, to open its transcript or output as
  a read-only document.
- The stop button stops it after you confirm.
- An item waiting for your approval has a bell button that brings the chat
  forward, where the approval is.
- The status bar counts what is running. When the Crumb views are hidden,
  a notification says when something needs approval or finishes.

## After a crash

The extension remembers which session the chat had open, and whether a turn
was running, for each workspace. When the window comes back after an
unexpected exit (the extension host crashed, VS Code was killed, or the
window reloaded while Crumb was working), the chat opens on its own,
reconnects to that session and shows its conversation, with a banner:
**Recovered your session after an unexpected exit · Continue · New chat**.
Nothing is sent until you act:

- **Continue** after an interrupted turn asks Crumb to check `git status`,
  `git diff` and the files it was changing before carrying on, so done work
  is not redone. Typing `continue` or `resume` does the same.
- Any other message goes to the recovered session too.
- **New chat** starts over.

If `crumb acp` dies while the window stays open, the extension restarts it
(up to 3 tries, waiting 1, 3 and 9 seconds) and reopens the same session:
**Crumb restarted · session restored**. If the automatic recovery does not
run or fails, the next message you send reopens the session first. A
session older than a day, or from a folder no longer open, is not
recovered; a window closed normally while idle starts a fresh chat. Turn
this off with `crumb.recoverAfterCrash`.

To try it in the Extension Development Host: send a long request, then run
**Developer: Reload Window** or **Developer: Restart Extension Host**, or
kill the agent with `pkill -f "crumb acp"`.

## Ask about a selection

Select code in an editor and run **Crumb: Ask about Selection**
(Ctrl+Shift+Alt+K, or Cmd+Shift+Alt+K on macOS), or right-click and choose
**Crumb → Ask about Selection**. An input box opens at the top of the
window (VS Code has no stable API for an input inside the editor). Type
what you want, such as "add error handling" or "why does this loop twice?",
and press Enter.

- Crumb gets your text, the selected lines as context (a `file://…#L10-20`
  resource), and an instruction to change only that range, or to answer
  without editing if you asked a question.
- The ask runs in a **session of its own** on the same `crumb acp` process
  as the chat. It does not add to the chat's conversation, and the session
  is closed when the turn ends. Crumb runs one turn at a time, so the
  command waits for the chat to be idle, and the chat waits for the ask.
- When Crumb proposes an edit, the diff editor opens with the current file
  on the left and the proposed text on the right, whether or not the chat
  is open. **Accept Edit** in its title bar answers Crumb's approval with
  allow once; **Reject Edit** answers deny. These are the same commands
  and the same approval flow as [Reviewing edits](#reviewing-edits).
- An inline ask only edits the selected file. If Crumb proposes an edit
  to any other file, the extension denies it without opening a diff, and
  the result notification lists the files that were left untouched.
- If Crumb answers with text only, a notification shows the answer with
  **Show in Chat**, which copies it into the chat view for reading. It is
  still not part of the chat's session.
- Requests other than file edits (a command, for example) appear as a
  card in the chat, as usual.

To cancel, press Esc in the input box while Crumb works, press **Cancel**
on the progress notification, or close the diff editor. Each sends
`session/cancel`, and a waiting approval is answered as cancelled.

Nothing changes without your approval. Crumb applies an accepted edit
through its normal edit tool; the extension never writes the file. Files
that are not on disk, and secret files such as `.env` files and keys, are
not sent.

## Commands

| Command | What it does |
| --- | --- |
| Crumb: New Session | Start a fresh conversation. |
| Crumb: Stop the Current Turn | Cancel the reply in progress. |
| Crumb: Sign In | Run `crumb auth login` in a terminal. |
| Crumb: Show Log | Open the extension's output channel. |
| Crumb: Resume Session | Continue an earlier session of this workspace. |
| Crumb: Cycle Mode | Switch to the next permission mode (also Shift+Tab). |
| Crumb: Select Workspace Folder | Choose the folder Crumb works in (multi-root workspaces). |
| Crumb: Add Selection to Crumb | Attach the selected text to the next message. |
| Crumb: Add File to Crumb | Attach a file to the next message. |
| Crumb: Show Tasks | Show the agent's task list. |
| Crumb: Accept Edit / Reject Edit | Answer an edit request from its diff editor. |
| Crumb: Refresh Checkpoints | Reload the Checkpoints view. |
| Crumb: Refresh Running | Reload the Running view. |
| Crumb: Ask about Selection | Ask Crumb to change or explain the selected code. |
| Crumb: Continue in Terminal | Close the session here and continue it with `crumb --resume`. |

### Discord drafts

If your Crumb runs a Discord bot (`crumb discord setup`), a **Discord** view
appears in the Crumb sidebar once Crumb has started. It lists the replies
Crumb drafted on Discord, with a count badge. Click one to see the server,
channel, who asked and the full text, then **Approve**, **Edit** or
**Reject** it. These are the same choices as `/discord approve` in the
terminal. Posts never ping anyone. A new draft shows a notification while
the view is hidden. **Crumb: Show Discord Drafts** starts Crumb and opens
the view.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `crumb.path` | empty | Path to the `crumb` executable. Empty uses `crumb` from `PATH`. |
| `crumb.recoverAfterCrash` | `true` | After an unexpected exit, reopen the chat on the session that was active, and restart `crumb acp` if it dies. See [After a crash](#after-a-crash). |
| `crumb.chat.showSteps` | `all` | `collapsed` folds a finished turn's steps into one line, `N steps · +A −R lines`, above its answer; click it to expand. |

## Privacy

- The extension collects no telemetry and makes no network requests of its
  own.
- It runs your local `crumb` binary. Whatever Crumb sends to a model
  provider follows your Crumb configuration, exactly as in the terminal.
- Credentials stay in Crumb's own store. The extension never reads or
  stores them.

## Feedback

Report bugs and ask questions at
[github.com/elixpo/crumb.elixpo/issues](https://github.com/elixpo/crumb.elixpo/issues).

## Build from source

```sh
cd editors/vscode
npm ci
npm run compile
npx vsce package
```

Install the `.vsix` with **Extensions: Install from VSIX…**. To try changes,
open `editors/vscode` in VS Code and press F5.

## License

MIT
