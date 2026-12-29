# API automation

The LixBlogs API lets scripts, CI jobs, and external tools perform the same content operations as the CLI. Create a personal access token in **Settings → API**, then send it as a bearer credential to the versioned API at `https://blogs.elixpo.com/api/v1`.

## Create a token

Choose a descriptive name, an expiry, an account boundary, and only the scopes the automation needs. A token can represent either:

- your personal LixBlogs account; or
- one organization in which you are currently a member.

The complete token is displayed once. LixBlogs stores a SHA-256 digest, not the token itself. Put the value in a secret manager rather than a repository, log, URL, or browser bundle.

Each user can keep up to 10 active tokens across personal and organization boundaries. Expired and revoked tokens do not count toward this limit.

```bash
export LIXBLOGS_TOKEN="lix_pat_..."
curl --fail-with-body https://blogs.elixpo.com/api/v1/me \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN"
```

Token scopes do not increase the creator's permissions. Every request is also checked against the current account, organization membership, collaborator role, plan limits, and resource boundary. Removing a user from an organization immediately makes that organization's tokens unusable.

## Common scopes

| Scope | Allows |
| --- | --- |
| `lixblogs:profile:read` | Read the authenticated profile |
| `lixblogs:profile:write` | Update the authenticated profile |
| `lixblogs:blog:read` | List blogs, read content, and inspect history |
| `lixblogs:blog:write` | Create and revise drafts, including their secret-author setting |
| `lixblogs:blog:publish` | Publish, unlist, or unpublish blogs |
| `lixblogs:blog:delete` | Move owned blogs to trash and restore them |
| `lixblogs:blog:delete:permanent` | Permanently delete a trashed blog (requires `lixblogs:blog:delete`) |
| `lixblogs:media:read` | Read tracked media metadata |
| `lixblogs:media:write` | Upload, generate, attach, or remove media |
| `lixblogs:collaboration:read` | Read collaborators and invitations |
| `lixblogs:collaboration:write` | Manage collaborators within the granted boundary |
| `lixblogs:organizations:read` | Read an authorized organization, its members, and its collections |
| `lixblogs:organizations:write` | Reserved for organization-management routes (no v1 route currently checks it) |
| `lixblogs:analytics:read` | Read aggregate creator analytics |
| `lixblogs:notifications:read` | Read and update notifications |
| `lixblogs:integrations:cloudinary:read` | Read Cloudinary connection status |
| `lixblogs:integrations:cloudinary:disconnect` | Disconnect a Cloudinary connection |

## Profile

`GET /api/v1/me` (scope: `lixblogs:profile:read`) returns the authenticated profile.

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/me \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN"
```

`PATCH /api/v1/me` (scope: `lixblogs:profile:write`) updates the profile. The current handler accepts only `designation` (string or `null`).

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/me \
  -X PATCH \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"designation":"Developer Advocate"}'
```

## Create a draft

Mutating requests that may be retried require a unique `Idempotency-Key`. Reusing a key with the same request returns the original result; reusing it with different input is rejected.

`POST /api/v1/blogs` (scope: `lixblogs:blog:write`) creates a draft. `Idempotency-Key` is required.

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/blogs \
  -X POST \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: draft-$(date +%s)" \
  --data '{
    "title": "Automated, but reviewed",
    "subtitle": "A draft created through the API",
    "tags": ["automation", "publishing"],
    "publishedAs": "personal",
    "content": [{"id":"intro","type":"paragraph","content":[{"type":"text","text":"Start with a draft, review it, and publish explicitly.","styles":{}}]}]
  }'
```

For an organization token, use `"publishedAs":"org:ORG_ID"`. A personal token cannot cross into an organization, and an organization token cannot access personal resources or another organization.

## List blogs and history

`GET /api/v1/blogs` (scope: `lixblogs:blog:read`) lists blogs you can access. Query params: `status` (`all`, `draft`, `published`, `unlisted`, `trashed`; default `all`), `limit` (1-100), `cursor` (opaque). Organization tokens are limited to that org's blogs.

```bash
curl --fail-with-body "https://blogs.elixpo.com/api/v1/blogs?status=draft&limit=20" \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN"
```

`GET /api/v1/blogs/{id}/versions` (scope: `lixblogs:blog:read`) lists saved versions for a blog you can edit (up to 50). Pass `?version=VERSION_ID` to fetch one version including its content.

```bash
curl --fail-with-body "https://blogs.elixpo.com/api/v1/blogs/BLOG_ID/versions?version=VERSION_ID" \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN"
```

`POST /api/v1/blogs/{id}/versions` (scope: `lixblogs:blog:write`) restores a version into the blog content. It requires `If-Match` and a JSON body with `versionId`.

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/blogs/BLOG_ID/versions \
  -X POST \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN" \
  -H 'If-Match: "LATEST_ETAG"' \
  -H "Content-Type: application/json" \
  --data '{"versionId":"VERSION_ID"}'
```

## Draft preview links

`GET /api/v1/blogs/{id}/preview-links` (scope: `lixblogs:blog:read`) lists guest preview links for a non-trashed story you can edit (primary author, accepted editor/admin co-author, or org `admin`/`maintain`/`write` member). Each item contains `id`, `tokenPrefix`, `status` (`active`, `expired`, or `revoked`), `expiresAt`, `revokedAt`, `viewCount`, `lastViewedAt`, and `createdAt`. Token hashes and full tokens are never returned for existing links.

```bash
curl --fail-with-body "https://blogs.elixpo.com/api/v1/blogs/BLOG_ID/preview-links" \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN"
```

`POST /api/v1/blogs/{id}/preview-links` (scope: `lixblogs:blog:write`) creates a preview link. It requires `If-Match` (the story's latest ETag or `"*"`) and accepts an optional `expiresInHours` integer from `1` to `720` (default `72`). At most `25` active links can exist per story (`409` when exceeded). The response `201` includes the raw `token`, relative `path` (`/preview/{token}`), and absolute `url` **only this once** — only a SHA-256 hash is stored. Anyone with that URL can view the saved draft read-only without an account until it expires or is revoked; secret stories stay anonymous and `noindex` metadata prevents indexing.

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/blogs/BLOG_ID/preview-links \
  -X POST \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN" \
  -H 'If-Match: "LATEST_ETAG"' \
  -H "Content-Type: application/json" \
  --data '{"expiresInHours":72}'
```

`DELETE /api/v1/blogs/{id}/preview-links/{linkId}` (scope: `lixblogs:blog:write`) revokes a preview link belonging to that story. It requires `If-Match` and is idempotent for already-revoked links (`404` if the link ID belongs to another story or does not exist).

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/blogs/BLOG_ID/preview-links/LINK_ID \
  -X DELETE \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN" \
  -H 'If-Match: "LATEST_ETAG"'
```

## Read, revise, and publish safely

Blog responses include an `ETag`. Send the latest value with `If-Match` when changing content or publication state. If another editor changed the blog first, the API returns `412` with the current ETag rather than overwriting their work.

`GET /api/v1/blogs/{id}` (scope: `lixblogs:blog:read`) returns one blog you can access (author, accepted collaborator, or org member for org-published posts), including its `content`, tags, and `etag`.

```bash
curl -i https://blogs.elixpo.com/api/v1/blogs/BLOG_ID \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN"
```

`PATCH /api/v1/blogs/{id}` (scope: `lixblogs:blog:write`) updates a draft or post. It requires `If-Match`.

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/blogs/BLOG_ID \
  -X PATCH \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN" \
  -H 'If-Match: "ETAG_FROM_READ"' \
  -H "Content-Type: application/json" \
  --data '{"tags":["automation","api"]}'
```

`DELETE /api/v1/blogs/{id}` (scope: `lixblogs:blog:delete`) moves an owned blog to trash and requires `If-Match`. Permanent deletion also requires the `lixblogs:blog:delete:permanent` scope and an `X-Confirm-Permanent-Delete: BLOG_ID` header.

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/blogs/BLOG_ID \
  -X DELETE \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN" \
  -H 'If-Match: "LATEST_ETAG"'
```

`POST /api/v1/blogs/{id}/publish` (scope: `lixblogs:blog:publish`) publishes or unlists a post. It requires `Idempotency-Key` and `If-Match`; the body `status` must be `published` or `unlisted`. Publishing sets `moderation_status` to `Pending` so the content moderation queue scores the current text. A post hidden for moderation review (`status` `under_review`) returns `409` with error `moderation_hold` until a maintainer restores it.

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/blogs/BLOG_ID/publish \
  -X POST \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN" \
  -H 'If-Match: "LATEST_ETAG"' \
  -H "Idempotency-Key: publish-BLOG_ID-1" \
  -H "Content-Type: application/json" \
  --data '{"status":"published"}'
```

`POST /api/v1/blogs/{id}/unpublish` (scope: `lixblogs:blog:publish`) returns a post to draft. It requires `If-Match`. A post hidden for moderation review returns `409` with error `moderation_hold`.

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/blogs/BLOG_ID/unpublish \
  -X POST \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN" \
  -H 'If-Match: "LATEST_ETAG"'
```

`POST /api/v1/blogs/{id}/restore` (scope: `lixblogs:blog:delete`) restores a trashed, owned blog to its pre-delete status, including `under_review` (or `draft` when that status is not restorable). It requires `If-Match`.

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/blogs/BLOG_ID/restore \
  -X POST \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN" \
  -H 'If-Match: "LATEST_ETAG"'
```

Publishing is always a separate operation. Creating or editing a draft never makes it public implicitly.

Set `"secret":true` while creating or revising a draft to publish without the
author's identity. This uses `lixblogs:blog:write`; it does not require a broader
identity scope. Secret mode is anonymous publishing, not access control: the
short-ID story URL remains public, while author routes, profiles, recommendations,
digests, sitemap entries, and search author qualifiers cannot connect it to its
writer. The setting is locked after the story is first published.

## Media, comments, and collaboration

The API also exposes the workflows used by the CLI. Media continues through the normal optimization, storage quota, provider selection, ownership, and deletion pipeline. Provider credentials are never returned to API clients.

`POST /api/v1/media/upload` (scope: `lixblogs:media:write`) uploads a cover or inline image (`multipart/form-data` with `file` and optional `blogId`). The handler also accepts browser sessions and enforces ownership/idempotency.

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/media/upload \
  -X POST \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN" \
  -F "file=@cover.png" \
  -F "blogId=BLOG_ID"
```

`POST /api/v1/media/generate` (scope: `lixblogs:media:write`) generates an image using the creator's connected Pollinations account (JSON body; same handler as the web flow).

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/media/generate \
  -X POST \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"prompt":"a calm sunrise over a writing desk","blogId":"BLOG_ID"}'
```

`DELETE /api/v1/media/{id}` (scope: `lixblogs:media:write`) deletes one of your tracked media assets.

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/media/MEDIA_ID \
  -X DELETE \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN"
```

`GET /api/v1/blogs/{id}/comments` (scope: `lixblogs:blog:read`) lists comments for a published/unlisted blog. `POST /api/v1/blogs/{id}/comments` (scope: `lixblogs:blog:write`) creates a comment or reply (`content`, optional `parentId`). `DELETE /api/v1/blogs/{id}/comments/{commentId}` (scope: `lixblogs:blog:write`) deletes a comment you own (or any comment on your blog).

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/blogs/BLOG_ID/comments \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN"

curl --fail-with-body https://blogs.elixpo.com/api/v1/blogs/BLOG_ID/comments \
  -X POST \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"content":"Great post!"}'

curl --fail-with-body https://blogs.elixpo.com/api/v1/blogs/BLOG_ID/comments/COMMENT_ID \
  -X DELETE \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN"
```

`GET|POST|PATCH|DELETE /api/v1/blogs/{id}/collaborators` manage blog collaborators (`GET` requires `lixblogs:collaboration:read`; mutations require `lixblogs:collaboration:write`). `POST` invites a user (`user` as username/id, `role`), `PATCH` changes role, `DELETE` removes a collaborator (or the current user when `user` is omitted).

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/blogs/BLOG_ID/collaborators \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN"

curl --fail-with-body https://blogs.elixpo.com/api/v1/blogs/BLOG_ID/collaborators \
  -X POST \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"user":"octocat","role":"editor"}'
```

`GET /api/v1/collaboration/invitations` (scope: `lixblogs:collaboration:read`) lists your pending invitations. `POST /api/v1/collaboration/invitations` (scope: `lixblogs:collaboration:write`) accepts or declines one (`blogId`, `action`: `accept` or `decline`).

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/collaboration/invitations \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN"

curl --fail-with-body https://blogs.elixpo.com/api/v1/collaboration/invitations \
  -X POST \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"blogId":"BLOG_ID","action":"accept"}'
```

`GET /api/v1/analytics` (scope: `lixblogs:analytics:read`; add `lixblogs:organizations:read` for org scope) returns aggregate creator metrics. Use `scope=personal` or `scope=org:ORG_ID`, plus `dimension` and range params.

```bash
curl --fail-with-body "https://blogs.elixpo.com/api/v1/analytics?scope=personal&dimension=overview" \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN"
```

## Notifications

`GET /api/v1/notifications` (scope: `lixblogs:notifications:read`) lists notifications. Query params: `limit` (1-50, default 30), `cursor` (opaque), `unread=true`.

```bash
curl --fail-with-body "https://blogs.elixpo.com/api/v1/notifications?unread=true&limit=20" \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN"
```

`POST /api/v1/notifications` (scope: `lixblogs:notifications:read`) marks notifications read. Send `{"all":true}` or `{"id":"NOTIFICATION_ID","read":true}` (set `read` to `false` to mark unread).

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/notifications \
  -X POST \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"all":true}'
```

## Organizations

`GET /api/v1/orgs` (scope: `lixblogs:organizations:read`) lists organizations you own or belong to (organization tokens are limited to their own org).

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/orgs \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN"
```

`GET /api/v1/orgs/{id}` (scope: `lixblogs:organizations:read`) returns one organization by id or slug (membership required).

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/orgs/ORG_ID \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN"
```

`GET /api/v1/orgs/{id}/members` (scope: `lixblogs:organizations:read`) lists organization members.

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/orgs/ORG_ID/members \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN"
```

`GET /api/v1/orgs/{id}/collections` (scope: `lixblogs:organizations:read`) lists collections owned by the organization.

```bash
curl --fail-with-body https://blogs.elixpo.com/api/v1/orgs/ORG_ID/collections \
  -H "Authorization: Bearer $LIXBLOGS_TOKEN"
```

## Curated collections

Personal tokens can automate collection curation with the existing blog scopes:

- `GET|POST /api/v1/collections` lists or creates collections;
- `GET|PATCH|DELETE /api/v1/collections/{id}` reads, edits, or deletes one collection; and
- `GET|POST|DELETE /api/v1/collections/{id}/entries` lists, adds, or removes referenced public blogs.

Reads require `lixblogs:blog:read`; mutations require `lixblogs:blog:write`. An entry stores the blog reference, ordering, category, and optional curator note. The response resolves the original author, canonical URL, and author-selected license from the source blog. Organization-scoped tokens cannot manage personal collections.

Adding a post fails when it is not public, is secret, has been deleted, or its author has disabled third-party curation. Authors may remove their own work from another user's collection through the signed-in web interface.

## Writing contests

Contest automation uses the existing blog scopes:

- `GET|POST /api/v1/contests` discovers or creates contests;
- `GET|PATCH|DELETE /api/v1/contests/{id}` inspects or manages a contest; deletion is limited to organizer-owned private drafts;
- `GET|POST|DELETE /api/v1/contests/{id}/submissions` lists, submits, or withdraws entries;
- `GET|POST|DELETE /api/v1/contests/{id}/members` manages moderator and judge roles; and
- `POST /api/v1/contests/{id}/results` assigns and finalizes placements.

Submission reads and discovery require `lixblogs:blog:read`; creation, roles, and entries require `lixblogs:blog:write`; final results require `lixblogs:blog:publish`. Snapshot content is returned only with `?snapshot=true` and only to the organizer or an assigned judge. A submitted blog remains owned by its author and the API stores an immutable judging snapshot.

## Responses and operational safety

Successful responses use the stable `data` envelope. Errors include a machine-readable `code`, message, and request ID. Pagination uses opaque cursors. Rate-limit headers report the active window; automation should honor `429` and `Retry-After` rather than retrying immediately.

Use a separate token per workflow. Rotate a token by creating its replacement, updating the consuming secret, confirming the new credential works, and revoking the old token in **Settings → API**. Revocation takes effect on the next request because PAT authentication reads the token record for every request rather than caching authorization. API audit records identify the token used without recording its secret.

For interactive or multi-user applications, use the Accounts OAuth flow instead of asking users to paste personal access tokens. For local agent workflows, the [LixBlogs CLI](/docs/cli) remains the simplest interface and preserves the same scopes, ETags, idempotency, and confirmation rules.
