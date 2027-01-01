# How Crumb finishes work

Crumb's native agent works like a careful engineer: when it changes something
it checks the change before it answers, and when a request could mean several
different things it asks before it builds the wrong one. There is no mode to
turn on; this is how every native turn works.

## Asking when the request is unclear

When the answer would change what Crumb builds, it asks one focused question
with two to four concrete options (the `ask_user` tool: a picker in the
terminal and in editors that support it) and then gets on with the work. It
does not ask about things it can find out itself by reading the code,
searching or running a command, and it does not ask when the request is clear.

## Checking its own work

After a turn changes files, Crumb:

1. runs the narrowest relevant checks the project already has: tests, a build
   or type-check, or a linter, found in `Cargo.toml`, `package.json` scripts,
   the `Makefile` or `pyproject.toml`;
2. for web or UI work, takes a screenshot of the page and looks at it (see
   below);
3. looks up facts or APIs it is unsure about with `web_search`, following your
   network settings.

On top of the checks the model runs, Crumb runs the project's fast check
itself before the turn ends (`cargo check`, `tsc --noEmit`, `go vet`,
`ruff check`, an `npm run typecheck`/`check`/`lint` script or `make check`,
or `checks.command` from `.crumb/agent.json`). A failure goes back to the
model to fix, and the check runs again. If it still fails on the last
allowed run, the model writes its answer without further tool calls and says
what fails. Crumb never reports failing work as done.

Approvals and errors always show in full. Between steps the agent works
without commentary; the answer ends with one short wrap-up: what changed,
what was checked and the result, and anything left.

## Screenshots

The `screenshot` tool takes a PNG of a web page or a workspace HTML or SVG
file with a headless browser already on your machine (Chromium, Chrome, Edge,
Brave or Firefox), saves it under `.crumb/screenshots/`, and shows it to the
model in the same turn. The model must take images (the vision route of your
model pack) to see it.

- Pages on `localhost` and loopback addresses, such as a dev server, and
  files inside the workspace can always be captured.
- Other hosts follow `permissions.network`: refused when it is `none`, and
  only listed hosts when it is `allowlist`.
- The tool counts as network access, so it asks before it runs unless you
  allowed it (`/permissions allow-network screenshot`).
- No browser found: the tool says so and the model reports it.

```json
{
  "screenshots": {
    "browser": "/usr/bin/chromium",
    "screen": false
  }
}
```

`browser` picks the browser instead of looking for one. `screen: true` lets
the agent capture the whole screen (with `screencapture`, `grim`,
`gnome-screenshot`, `import` or `scrot`); it is off by default and a model
cannot turn it on. In a folder you have not trusted, both settings are
ignored.

## The record

Each native turn appends one JSON line to `verification.jsonl` in its session
folder (`.crumb/sessions/crumb/<session>/`), when saving sessions is on:

```json
{"status":"passed","checks":[{"command":"cargo check","ok":true},{"command":"cargo test -p app","ok":true}],"screenshots":[".crumb/screenshots/screenshot-1767139200000.png"],"at_ms":1767139200000}
```

- `status` is `passed` when every check's last run passed, `failed` when one
  still failed at the end, and `skipped` when no check ran (usually because
  nothing changed).
- `checks` holds Crumb's automatic check and the test, build, lint and
  type-check commands the agent ran. Output is not kept.
- `screenshots` lists the pictures taken.

`crumb acp` sends the same object, without `at_ms`, in the `session/prompt`
result's `_meta["com.elixpo.crumb/verification"]`, so editors and evals can
show or measure it.
