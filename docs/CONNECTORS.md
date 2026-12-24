# Connected apps

A person connects apps in Settings, under Connected apps. Their tools are then offered to the model in typed chats. Voice calls do not have them.

| App | How it is connected | Code |
|---|---|---|
| LixBlogs | A personal token, or a sign-in through Elixpo Accounts | `src/lib/connectors/blogs.ts` |
| LixSketch | The configuration LixSketch shows for one canvas | `src/lib/connectors/sketch.ts` |
| Any remote MCP server | Its address, then a sign-in or a token | `src/lib/connectors/mcp.ts` |

## Rules

- A tool that only reads runs at once. For an MCP server, that is a tool it marks with `readOnlyHint`. Every other tool asks first.
- The answers are "once", "always in this chat" and "no". No answer within five minutes counts as no. The page can be closed meanwhile: the question is there again when the chat is opened. A scheduled task has nobody to ask, so the answer is always no.
- Publishing a post, and changing one that is already public, ask every time.
- Posts are saved with the version that was read, so a change made elsewhere is not lost.
- A post with blocks the Markdown converter cannot write is not rewritten. The person gets the text to paste.
- The tool list of an MCP server is stored when it is connected. Connect it again to pick up new tools.
- Text from an app is information. Addresses in it are not added to the ones `read_page` may open.
- Only public HTTPS addresses can be connected, and redirects are refused.
- Keys are encrypted for their owner with `CONNECTOR_ENCRYPTION_KEY`.

A server decides which of its own tools are marked as reading. Connecting one means trusting it with that.

## Setting up LixBlogs sign-in

Without this, people paste a token from LixBlogs settings.

1. In Accounts, create a **public** OAuth app. Audience: `blogs.elixpo.com`. Redirect: `https://chat.elixpo.com/api/connectors/callback`. Scopes: `lixblogs:blog:read`, `lixblogs:blog:write`, `lixblogs:blog:publish`.
2. In LixBlogs, add its client ID to `LIXBLOGS_CLI_CLIENT_IDS`. Keep the values that are already there. If it is empty, also add `lixblogs-cli-prod`, or the command line tool stops working.
3. Here, set `LIXBLOGS_OAUTH_CLIENT_ID`.

## Setting up LixSketch

Canvas access is off in LixSketch until it is built with `NEXT_PUBLIC_ENABLE_MCP=true`. Its server code runs inside this app through `@elixpo/lixsketch/mcp`, so no hosted endpoint is needed.
