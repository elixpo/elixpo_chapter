# Use your chat.elixpo plan in Crumb

If you have a chat.elixpo account, Crumb can use the models of your plan and
charge them to your chat.elixpo credits. It can also pick up a code session
you started on chat.elixpo and continue it in your terminal.

This is optional. Pollinations stays Crumb's default, and nothing changes
until you sign in and choose a `chat/` model.

## Sign in

```sh
crumb chat login
```

Crumb prints a link and a code:

```text
Sign in to chat.elixpo to use your plan in Crumb:
  1. Go to https://chat.elixpo.com/device
  2. Enter the code WDJB-MJHT
  Open it in your browser now? [Y/n]
```

Open the page, check that it shows the same code, and approve. Crumb waits
until you do. If you decline, or the code expires after 10 minutes, run the
command again.

chat.elixpo lists the terminal as "Crumb on Linux" (or macOS, Windows). To
name it yourself, for example with the computer's name:

```sh
crumb chat login --device-name "work laptop"
```

Check your sign-in, plan and credits:

```sh
crumb chat status
```

A sign-in lasts 90 days. When it ends, or you sign the terminal out on
chat.elixpo, Crumb deletes it and asks you to run `crumb chat login` again.

## Choose a chat.elixpo model

After sign-in, the models of your plan appear in `/model` under the `chat/`
provider: the packs `chat/quick`, `chat/balanced`, `chat/deep` and
`chat/code`, and the named models your plan includes. chat.elixpo lists only
models that can use tools, which the agent needs.

```text
/model use chat/balanced
```

To go back to Pollinations, choose a Pollinations model or pack again
(`/pack use balanced`). To refresh the list, for example after changing plan:

```sh
crumb chat models
```

The `chat/` models run on chat.elixpo's servers. They are a remote,
connected provider, not a model on your computer.

## Credits

Each request is charged to your chat.elixpo credits, the daily ones first.
When they run out, Crumb says so and names your plan; daily credits renew
each day. Some models need a higher plan, and Crumb tells you when you pick
one. chat.elixpo may shorten the longest answer a request can get to what
your credits cover.

Some keys issued for sandboxes have their own spending limit; Crumb says
when it is reached. If the model provider behind chat.elixpo fails, Crumb
says so and you can simply try again; it does not sign you out.

chat.elixpo allows 120 requests a minute per sign-in. Crumb waits and retries
when it is told to slow down, for up to a minute. A single request can be at most 4 MiB; if a
long session goes over, run `/compact` or start a new session.

## Continue a chat.elixpo session

List your code sessions on chat.elixpo:

```sh
crumb chat sessions
```

Then, in the folder where you want to work (usually a checkout of the same
repository):

```sh
crumb --teleport <session id>
```

Crumb downloads the session, adds it to this folder under a new id, shows
its summary and continues it. If the session was on another git branch,
Crumb offers to fetch and switch to it and only does so after you answer
`y`. Later, `crumb --resume <new id>` opens it again.

What comes across: your requests and the answer text (known kinds of keys
removed), the repository, branch and commit, and the list of changed files.
What does not: tool output, keys, and changes that were not pushed. The
summary says when changes exist only on the website; push them there first
if you need them here. Very long sessions keep their newest turns.

If a name is both a session id and a file in the current folder, the file
wins. You can still pass a session file or an `https://` link:
`crumb --teleport ./session.json`.

| Message | What to do |
|---|---|
| not found, or it is not yours | Check the id with `crumb chat sessions` |
| a turn is still running on the web | Wait for it to finish, or stop it on chat.elixpo |
| chat.elixpo allows 30 every 10 minutes | Wait the time Crumb shows (up to 10 minutes); Crumb does not wait for you |
| needs sign-in to chat.elixpo | Run `crumb chat login` |

## Sign out

```sh
crumb chat logout
```

Crumb ends the sign-in on chat.elixpo and deletes it from this computer. If
chat.elixpo cannot be reached, the token is still deleted here; remove the
terminal in chat.elixpo Settings, under Account, or let it end after 90 days.

## Privacy

- **What is sent to chat.elixpo:** the device label, your requests to a
  `chat/` model (the conversation, the tools the agent may use, and the
  results of those tools), and the session ids you teleport. Requests to
  Pollinations or other providers never go to chat.elixpo.
- **Where the token lives:** in your operating system's keyring, or, where
  there is none, in `~/.crumb/chat-elixpo/token`, readable only by you. It is
  separate from your crumb.elixpo sign-in.
- **Who gets the token:** only `https://chat.elixpo.com`. Crumb checks the
  exact origin before every request and does not follow a redirect to any
  other site with it.
- **What never has it:** logs, sessions, the model's context, and the
  commands the agent runs. Agent commands cannot read
  `~/.crumb/chat-elixpo`, and a command that names it asks you first.
- **Cached on your computer:** your plan name and the model list, in
  `~/.crumb/chat-elixpo`. Signing out deletes them.
