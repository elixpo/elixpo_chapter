# Terminal input and accessibility

Crumb keeps native shell programs in their PTY and uses Reedline only for its
own top-level input. Full-screen applications therefore retain their native key
handling, alternate-screen behavior, and resize events.

Interactive Crumb sessions run full screen, in the alternate screen, where
Crumb owns the whole viewport and restores the caller's scrollback on exit.
Set `CRUMB_INLINE=1` (or `CRUMB_FULLSCREEN=0`) to run inline instead, in the
terminal's normal scrollback, so the terminal's own scrolling, search and text
selection work as usual. Screen-reader mode always runs inline.

`/agents` opens the agent map as a dialog, idle or while helpers are working:
pick a helper or background job and press Enter for its details, Esc to close.

## Editing shortcuts

- `Enter` submits the current command or natural-language request.
- `Alt+Enter` or `Shift+Enter` inserts a newline.
- `Ctrl+G` opens the current buffer in `$VISUAL`, then `$EDITOR`.
- `PageUp` and `PageDown` scroll the fullscreen conversation half a screen;
  the mouse wheel scrolls three lines. `Ctrl+Home` and `Ctrl+End` jump to
  the oldest and the latest output; clicking the `↓ N new below` marker
  also returns to the latest output.
- `Ctrl+O` expands or collapses the latest tool output; clicking a tool
  output row toggles that one. Long lines wrap to the window and reflow
  when it is resized.
- `F9` hands the mouse to the terminal so text can be selected and copied
  with the terminal's own selection; `F9` again brings back the wheel and
  clicks. The footer says when selection is on.
- `Tab` opens the width-bounded `/` or `@` suggestion menu.
- `Ctrl+R` searches command history.
- `Ctrl+C` cancels the current input or active agent turn.
- During an agent turn, `Esc` clears a follow-up being typed; with nothing
  typed it cancels the turn like `Ctrl+C`. Pressing either again returns to
  the prompt at once.
- While a turn runs, the follow-up line edits like the prompt: `Left`,
  `Right`, `Home`, `End`, `Ctrl+A`, `Ctrl+E`, word moves with `Ctrl` or
  `Alt` and the arrows, `Ctrl+W`, `Ctrl+K`, `Ctrl+U`, `Up` and `Down` for
  follow-ups sent earlier, and `Shift+Enter`, `Alt+Enter` or `Ctrl+J` for a
  new line (shown as `↵`). Pasted text, new lines included, goes into the
  follow-up instead of sending it.
- Pasting at the prompt inserts the text whole; a large paste becomes an
  attachment.
- `Esc` twice within half a second on an empty composer opens `/rewind`
  (see [rewind.md](rewind.md)). A single `Esc` still closes menus.

Multiline input is passed unchanged to deterministic routing. Native shell
syntax remains owned by Bash, Zsh, or PowerShell.

## Vim editing

The composer uses Emacs-style keys by default. `/vim` toggles Vim editing
(`/vim on` and `/vim off` set it explicitly). The change applies from the next
prompt without a restart and is saved as `"editing_mode": "vi"` in
`~/.crumb/settings.json`, shared by every workspace.

In Vim editing the composer starts each session in insert mode; `Esc` enters
normal mode and `i` or `a` returns to insert mode. The composer status shows
`INSERT`, `NORMAL` or `VISUAL`. Every Crumb shortcut above (the `/`, `@` and
`?` menus, `Tab`, the new-line chords, `Ctrl+G`, `Ctrl+O`, `F9`, `PageUp` and `PageDown`)
works in insert mode. Normal mode keeps the ones that do not type text, such
as `Tab`, `Ctrl+G`, `Ctrl+O` and transcript scrolling, and leaves the rest of the keys
to Vim's own commands.

## Accessibility environment

- `NO_COLOR=1` removes ANSI color.
- `CRUMB_REDUCED_MOTION=1` disables animated activity indicators.
- `CRUMB_PLAIN=1` uses stable plain output and a single-line prompt.
- `CRUMB_SCREEN_READER=1` implies plain and reduced-motion modes, disables
  startup art, and replaces decorative agent markers with spoken labels.

## Shell completion installation

The generators write only to standard output so installation remains owned by
the user:

```bash
# Bash
crumb completions bash > ~/.local/share/bash-completion/completions/crumb

# Zsh (choose a directory already present in $fpath)
crumb completions zsh > ~/.zfunc/_crumb

# Fish
crumb completions fish > ~/.config/fish/completions/crumb.fish

# PowerShell, current session
crumb completions powershell | Out-String | Invoke-Expression
```

Restart the shell after installing a persistent script. The generated scripts
complete authentication, MCP serving, checkpoint export, and completion
generation without starting the interactive terminal.
