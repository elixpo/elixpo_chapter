# Session files

**Version 1, draft until chat.elixpo confirms it.** Fields may still change
before then. After that, version 1 only gains optional fields; anything that
removes or changes the meaning of a field gets a new version.

A session file holds one agent session as a single JSON document, so it can
move between machines: `crumb session export <id>` writes one and
`crumb session import <file>` reads one (see the
[command-line reference](cli.md#crumb-session-export-import)). chat.elixpo is
meant to produce and read the same file, so a task started on the website can
continue in a terminal.

The file is UTF-8 JSON. Crumb writes it pretty-printed and readable only by its
owner (mode `0600` on Unix).

## Example

```json
{
  "format": "crumb-session",
  "version": 1,
  "crumb_version": "1.9.0",
  "exported_at_ms": 1766487000000,
  "session": {
    "id": "crumb-4121-1766400000000",
    "label": "fix the release build",
    "created_at_ms": 1766400000000,
    "updated_at_ms": 1766401200000,
    "mode": "auto",
    "model": {
      "provider": "pollinations",
      "model": "openai",
      "reasoning_effort": "medium"
    },
    "turns": 1,
    "workspace": {
      "name": "crumb.elixpo",
      "git_branch": "fix/release-build",
      "git_commit": "c34f28b9d1e0a7b6f5c4d3e2f1a0b9c8d7e6f5a4",
      "git_remote": "https://github.com/elixpo/crumb.elixpo.git"
    }
  },
  "conversation": {
    "turns": [
      {
        "user": "The release build fails on Windows. Fix it.",
        "assistant": "The path in ./scripts/package.ps1 used a forward slash. I changed it and the build passes."
      }
    ],
    "action_facts": ["edited scripts/package.ps1"],
    "artifact_references": [],
    "summary": "Earlier: the user set up the release workflow."
  },
  "journal": [
    {"type": "model_selected", "at_ms": 1766400000100, "provider": "pollinations", "model": "openai", "reasoning_effort": "medium"},
    {"type": "turn_started", "at_ms": 1766400000200, "request_bytes": 44, "request_digest": "5d41402abc4b2a76b9719d911017c592..."},
    {"type": "tool_requested", "at_ms": 1766400001000, "name": "edit_file", "risk": "write_workspace", "arguments_digest": "9b74c9897bac770ffc029102a200c5de..."},
    {"type": "tool_finished", "at_ms": 1766400002000, "name": "edit_file", "success": true, "output_bytes": 120},
    {"type": "turn_finished", "at_ms": 1766401200000, "status": "complete", "steps": 3, "tool_calls": 1}
  ],
  "tasks": [
    {"content": "Fix the Windows path", "status": "completed"},
    {"content": "Run the release build", "status": "in_progress"}
  ]
}
```

Digests are shortened here; real ones are 64 hexadecimal characters.

## Top level

| Field | Type | Required | Meaning |
|---|---|---|---|
| `format` | string | yes | Always `"crumb-session"`. |
| `version` | integer | yes | Always `1` for this format. Crumb refuses any other value. |
| `crumb_version` | string | no | The Crumb version that wrote the file. Informational. |
| `exported_at_ms` | integer | no | When the file was written, in Unix milliseconds. |
| `session` | object | yes | What the session is. See below. |
| `conversation` | object | no | The saved conversation. Without it, a resumed session knows only the journal. |
| `journal` | array | no | Journal events, in order. |
| `tasks` | array | no | The agent's task list. |

Readers ignore fields they do not know.

## `session`

| Field | Type | Required | Meaning |
|---|---|---|---|
| `id` | string | yes | The session's id where it was exported. Import gives the session a new id unless `--keep-id` is passed. With `--keep-id` it must be 1-64 ASCII letters, digits, `-` or `_`. |
| `label` | string | no | The session's name. Import keeps it if it is 1-80 printable characters. |
| `created_at_ms` | integer | no | When the session started, in Unix milliseconds. |
| `updated_at_ms` | integer | no | When the session last changed. |
| `mode` | string | no | `auto`, `negotiate` or `plan` when exported. Informational: import uses the importing folder's own mode setting. |
| `model` | object | no | The last model used: `provider`, `model` and optional `reasoning_effort`. Informational. |
| `models` | object | no | The provider and model chosen for each role (`pack`, `routes`, `reasoning_effort`). Names only, no endpoints or credentials. Informational: import does not apply it. |
| `turns` | integer | no | Finished turns. Informational; import counts turns from the journal. |
| `workspace` | object | no | `name` (the folder's name, not its path), and `git_branch` and `git_commit` when the folder is a git checkout on a branch. Optional `git_remote`: the repository's HTTPS clone URL, with no user name or password, at most 512 characters. Export writes it only when the folder's `origin` is an `https://` URL, and removes any user name, password or query first; SSH remotes are never exported. Import drops a `git_remote` that breaks these rules and says so, and teleport warns when it names another repository than the folder's `origin`. |

## `conversation`

The same shape Crumb keeps in a session's `conversation.json`.

| Field | Type | Meaning |
|---|---|---|
| `turns` | array of `{ "user": string, "assistant": string }` | Completed exchanges, oldest first. Required when `conversation` is present. |
| `action_facts` | array of strings | Short records of what the agent did, such as files it edited. |
| `artifact_references` | array of strings | References to things the agent produced. |
| `summary` | string | A model-written summary of turns removed by compaction. |

## `journal`

Each entry is one event from the session's `events.jsonl`, tagged by `type`.
The vocabulary never holds prompts, tool arguments, tool output or secrets:
only sizes, SHA-256 digests, names and outcomes.

| `type` | Other fields |
|---|---|
| `turn_started` | `at_ms`, `request_bytes`, `request_digest` |
| `memory_retrieved` | `at_ms`, `record_ids`, `conflict_topics`, `omitted` |
| `tool_requested` | `at_ms`, `name`, `risk` (`read_only`, `write_workspace`, `process_execution`, `network_access`, `peer_communication`, `system_mutation`, `credential_sensitive`, `destructive` or `outward_write`), `arguments_digest` |
| `tool_finished` | `at_ms`, `name`, `success`, `output_bytes` |
| `turn_finished` | `at_ms`, `status` (`complete`, `cancelled`, `failed` or `limit_reached`), `steps`, `tool_calls` |
| `model_selected` | `at_ms`, `provider`, `model`, `reasoning_effort` |
| `mode_changed` | `at_ms`, `mode` |

Export leaves out `session_started`, which holds the machine's absolute
workspace path. Import writes its own start event for the importing folder,
and skips `session_started`, `mode_changed`, and any event it does not
recognise, then reports how many it skipped. When the journal has no
`turn_finished` event, import adds one `turn_started` and `turn_finished` pair
per conversation turn, so the session lists with the right number of turns. A
producer without a journal, such as chat.elixpo, can therefore send only the
conversation.

## `tasks`

Each task is `{ "content": string, "status": string, "note": string }`.
`status` is `pending`, `in_progress`, `completed` or `blocked`; `note` is
optional and says why a task is blocked. Open tasks are offered to the agent
when the session is resumed.

## What an export leaves out

- Secrets. Export reads only what Crumb already stores redacted (the journal,
  `conversation.json` and `tasks.json`), and runs every piece of text through
  the secret redaction again, so a line holding a key or token becomes
  `[sensitive output redacted]`.
- Machine paths. The workspace's absolute path becomes `.` and the home folder
  becomes `~` wherever they appear in text. Other absolute paths the
  conversation mentions are kept as written.
- Machine state: settings, permissions, keyring entries, sign-ins, hooks, MCP
  servers, attachments, checkpoints, background jobs, and the marker for an
  interrupted turn.

## Limits on import

A file is untrusted data. Import only writes a new folder under
`.crumb/sessions/crumb/`, and it cannot change permissions, settings, hooks or
tools. It refuses the whole file when:

- the file is larger than 32 MiB;
- `format` or `version` is wrong, or the document does not match this format;
- the conversation has more than 2,000 turns, a turn's text is over 1 MiB,
  `action_facts` or `artifact_references` has more than 256 entries or an
  entry over 16 KiB, the summary is over 16 KiB, or the conversation as a
  whole is over 4 MiB (the most Crumb resumes);
- the journal has more than 100,000 events or an event over 4 KiB;
- there are more than 40 tasks, or a task's content or note is over 300
  characters;
- `session.id` or another `session` string is over 256 bytes.

The text is redacted again before it is written. When you resume, the
conversation becomes the agent's context, like a conversation you had there.
