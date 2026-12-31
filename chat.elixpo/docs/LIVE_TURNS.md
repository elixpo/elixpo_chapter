# Turns, versions and tasks

## A turn runs by itself

1. `POST /api/chat` checks the request, saves the message and adds a `runs` row (`prepareTurn`). An index allows one running turn for each chat; a second message gets 409 `running`.
2. `src/lib/chat/rooms.ts` starts it. In production a Durable Object named after the run (`worker/turn-room.ts`) calls `POST /api/runs/<id>/start` on the app inside the same Worker and reads the answer to its end. `next dev` and the tests do the same in the process. Both use `LiveTurn` in `src/lib/chat/live.ts`, and the browser cannot tell them apart.
3. Events are numbered lines. `GET /api/runs/<id>/events?from=<n>` gives the ones from `n` on, then the new ones. The page joins again by itself when the connection drops.
4. `POST /api/runs/<id>/stop` stops it. Closing the page does not.

`/api/runs/<id>/start` has no session. It accepts the id of a prepared run once, and the id is not given to the browser before that.

**When the work dies** (a deploy, a crash): events are written to the object's storage every 2 seconds. The next alarm, reader or message finds the run, marks it failed and keeps the text (`src/lib/chat/lost.ts`). The turn is not started again, because its tools may already have changed something. Code sessions do go on: [CODE_SESSIONS.md](CODE_SESSIONS.md).

**Limits:** an alarm every 20 seconds keeps the object in memory. A finished turn can be read for 5 minutes, then the object empties itself; the answer is in D1.

## Versions

- `messages.parent_id` is the message before it. An edit or a second answer gets the same parent as the first.
- `hidden = 0` marks the versions being shown. Reading, sharing, searching and the model's history use only those.
- `parent_id` is NULL in chats from before this. Such a message follows the row before it.
- A branch is a new chat with copies of the messages and artifacts. Files are shared with the first chat.

## Temporary chats

- Not listed, searchable or shareable. No memory, no title call, no scheduled tasks.
- Files made in it, and files uploaded for it, are marked `temporary` and stay out of the library. Files picked from the library are kept.
- The page deletes the chat when it is left. `/api/cron/tasks` deletes the rest a day after their last message.
- The usage ledger keeps what the calls cost, without their content.

## Scheduled tasks

- Made on `/tasks`, or in a chat with `create_task`, which always asks first.
- A schedule is a kind of repeat, a time and an IANA zone (`src/lib/tasks/schedule.ts`). A time the clocks skip runs that much later. A time that comes twice runs the first time.
- The cron line `*/5 * * * *` calls `/api/cron/tasks`. A task is claimed with one update that fits only the row as it was read, so it cannot run twice.
- Each run is an ordinary chat. Nobody is there, so a tool that has to ask is refused.
- A run ends with an answer near its credit limit. Pictures, sound and video over the limit are refused.
- After 3 failures in a row a task is paused with the reason. After a plan gets smaller, the oldest tasks stay active.
- The email is optional: set `MAILS_TASK_URL` ([mail/README.md](mail/README.md)).

`npm run dev` has no cron. Call it by hand:

```bash
curl -X POST -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/tasks
```
