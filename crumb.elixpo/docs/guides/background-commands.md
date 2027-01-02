# Long-running commands and background jobs

A command the agent runs with `run_shell` blocks its turn until it ends. A
build, a test suite or a dev server can take minutes, so such a command can
move to the background instead: it keeps running as a background job, and
the agent's turn carries on. Nothing is restarted. The same process, its
whole process group and its output carry on under the job.

The agent can also start a job directly with `start_background`, check on it
with `check_background` and stop it with `stop_background`.

## When a command moves to the background

- **Automatically**, once it has run for `background.auto_after_seconds`
  (120 seconds by default):

  ```json
  {
    "background": {
      "auto_after_seconds": 120
    }
  }
  ```

  `0` turns the automatic move off; commands then stay in the foreground
  until they end or reach their time limit
  (`limits.max_shell_command_seconds`). Only you set this, in
  `.crumb/agent.json`. For one command the model may ask for a shorter time,
  or none, with the `run_shell` argument `background_after_seconds`; it
  cannot lengthen your setting or turn the move on when you turned it off.
- **Sooner for commands that obviously keep running**: a long `sleep` (10
  seconds or more), dev servers (`npm run dev`, `vite`, `next dev`,
  `python -m http.server`), `cargo watch`, `watch` and `tail -f` move after
  5 seconds. This only shortens the wait; `0` still keeps them in the
  foreground. The agent is also told to start such commands with
  `start_background` in the first place.
- **When you ask**:
  - In the terminal, press **Ctrl+B** while the agent waits on a command,
    also while that command still waits for approval or auto-mode review:
    it then moves the moment it starts. With no command running, Ctrl+B
    backgrounds the whole turn. `/background` always backgrounds the whole
    turn; when that turn ends, its reply shows above your prompt, and the
    agent can read it with `check_background` and `turn`.
  - In `/running` (also `/jobs` and `/agents` in an interactive terminal),
    choose the command and press **b**.
  - In VS Code, use **Move to background** on the running command's card in
    the chat, in the agents board, in Agents and tasks, or in the Running
    view.
  - Other editors can call the ACP method `_crumb/background` (see below).

The agent's `run_shell` call then returns at once with a result such as:

```
Still running after 2m 00s; moved to background because it passed the 120s
limit for foreground commands as job 3. Use check_background 3 for output or
stop_background 3 to stop it.
```

When a job ends while you are at the prompt, its status line shows above
the prompt right away; during a turn it shows in the turn.

The job's log starts with what the command printed so far. Up to 16 jobs run
at once; when that many are running the command stays in the foreground and
its result says why.

## Safety

A moved command keeps the sandbox, network rules and environment it started
with, and it was approved like any `run_shell` command. Moving it never
widens what it may do. Output goes to a log in the session folder
(`.crumb/sessions/crumb/<session>/jobs/`), and what the agent and you see of it has
secrets redacted. Jobs still running when Crumb exits are stopped with it.

## Stopping a job and how it ended

You can stop a job from `/running` (**s**), from VS Code (**Stop**) or with the
ACP method `_crumb/stop`; the agent stops one with `stop_background`. Each job
records who stopped it, how it ended (`exit 0`, `exit 3`, `signal 9`), how
long it ran and its last few lines of output.

You see one status line for each job that ends:

```
Background job 3 · cargo build --release · failed (exit 101) after 1m 10s · last: error: could not compile `crumb-cli`
Background job 2 · npm run dev · stopped by Crumb after 4m 02s (signal 9) · last: ready on :3000
```

In the terminal it shows while a turn runs or before the next one; a job you
stopped yourself shows its final status right where you stopped it. The
agent's next turn lists every job with the same details, and a job you
stopped is marked as stopped by the user, so the agent does not take it for
a success.

## ACP

`crumb acp` advertises the methods under
`agentCapabilities._meta["com.elixpo.crumb/running"].methods`:

| Method | Params | Does |
| --- | --- | --- |
| `_crumb/running` | `{}` | The running view: `{"items": [...], "active": n}`. A foreground `run_shell` command is an item with id `shell:<session>:<n>`, kind `command` and `backgroundable: true`. |
| `_crumb/background` | `{"id"}` | Moves that command to the background. Only items of the connection's own sessions. |
| `_crumb/stop` | `{"id"}` | Stops an item. A stopped command's `activity` then reads like `stopped by you (signal 9) · last: ready`. |
| `_crumb/running_output` | `{"id"}` | An item's output, secrets redacted. |
