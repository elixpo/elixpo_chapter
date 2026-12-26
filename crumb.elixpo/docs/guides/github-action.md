# Crumb GitHub Action

The Crumb Action answers issue and pull request comments that mention
`@crumb`. It installs a verified Crumb release on the runner, runs one
`crumb exec` turn on the comment, and posts the answer on the same thread.
By default Crumb only reads the code. If you allow it, Crumb can also edit
files, and the Action opens a draft pull request with the changes.

The Action lives in this repository at
[`integrations/github-action`](../../integrations/github-action/action.yml),
so it is used as `elixpo/crumb.elixpo/integrations/github-action@<ref>`.

## Set it up

1. Get a Pollinations API key and add it to your repository as a secret named
   `POLLINATIONS_API_KEY` (Settings → Secrets and variables → Actions).
2. Copy [`docs/examples/github-action-crumb.yml`](../examples/github-action-crumb.yml)
   to `.github/workflows/crumb.yml` in your repository.
3. Pin the `uses:` line to a commit SHA of `elixpo/crumb.elixpo`, or to a
   release tag that contains `integrations/github-action`.
4. Comment `@crumb why does the login test fail on Windows?` on an issue or a
   pull request.

The Action reacts with 👀 when it starts. When it finishes, it replaces that
with 🚀, or with 😕 if something went wrong, and posts the answer. The reply
ends with a footer that links to the workflow run and names the approval mode.
Replies longer than GitHub's comment limit are cut at 60,000 characters. The
full answer is always in the run log.

To start Crumb by labelling an issue instead, set `trigger-label` (the example
uses `crumb`). The issue body is the request.

## Inputs

| Input | Default | What it does |
|---|---|---|
| `pollinations-api-key` | none | The model key. Pass it as `${{ secrets.POLLINATIONS_API_KEY }}`, never as plain text. |
| `github-token` | `github.token` | Used to read the thread, react and reply. |
| `trigger-phrase` | `@crumb` | A comment must contain this to start Crumb. Case is ignored. If you change it, change the `if:` in the workflow as well. |
| `trigger-label` | empty | Adding this label to an issue starts Crumb. Empty turns this off. |
| `allowed-associations` | `OWNER,MEMBER,COLLABORATOR` | Whose comments may start Crumb, by `author_association`. |
| `approvals` | `always-ask` | `always-ask` or `sensitive-only`. `full-access` is refused. |
| `allow-edits` | `false` | Let Crumb edit files and open a draft pull request. |
| `model` | Crumb's default | `<provider>/<model>`, for example `pollinations/openai`. |
| `max-steps` | Crumb's default (60) | Upper limit on model steps for one answer. Needs a Crumb release newer than v1.9.0. |
| `crumb-version` | `latest` | The release tag to install, such as `v1.9.0`. `latest` is the newest published release with an archive for the runner (a prerelease only if there is no full release). Pin a tag for reproducible runs and move it on purpose. |
| `verify-attestation` | `true` | Check the release's build-provenance attestation as well as its SHA-256. |
| `checkout-pr-head` | `true` | On pull requests, check out the pull request's head commit first. |
| `dry-run` | `false` | Check the trigger, install Crumb and print the request, without calling the model or posting. |

Outputs: `triggered`, `status` (`answered`, `failed` or `dry-run`),
`session-id`, `comment-url` and `pull-request-url`.

## Security model

An Action that runs an agent on comments handles untrusted text with a model
key and a GitHub token in reach. These are the rules it follows, and the ones
your workflow should follow too.

**Only trusted people can start it.** The Action reads the comment's
`author_association` and ignores anyone outside `allowed-associations`
(owners, organisation members and collaborators by default). Bots are ignored,
and so are Crumb's own replies, so it can't answer itself in a loop. Labelling
an issue needs triage access, so a label counts as a trusted request. The
issue body may still have been written by anyone, which is one reason the
default mode is read-only.

**Comment text never reaches a shell.** Writing `${{ github.event.comment.body }}`
inside a `run:` script lets anyone who can comment inject shell commands into
your workflow. The Action never does this. Comment bodies, titles and diff
context are read from the event payload with `jq`, written to a file, and
handed to `crumb exec` as one argument. Inputs reach the scripts through
`env:`. Keep the same rule in any steps you add around the Action.

**The key stays secret.** The model key comes only from a repository secret.
The Action masks it again with `::add-mask::`, passes it to Crumb through the
environment, and never prints it. Crumb does not write keys to its config,
sessions or logs, and commands the agent runs get a scrubbed environment
without credential variables. The GitHub token is not passed to Crumb at all.
The example checks out with `persist-credentials: false`, so the token is not
in `.git/config` either. When the Action itself fetches or pushes, it gives
git the token for that one command only.

**Read-only by default.** Crumb runs with `--approvals always-ask`. In CI
nobody can answer an approval, so every privileged action is denied: Crumb can
read and search the code and answer, but it cannot write files, run commands
or call remote MCP tools. `sensitive-only` lets it write files and run
commands that are not sensitive. Use it only when you trust everyone in
`allowed-associations`. The Action refuses `full-access`.

**Edits are opt-in.** With `allow-edits: true`, the Action switches to
`sensitive-only`. If Crumb changed files, the Action commits them (leaving out
`.crumb/`) to a new branch named `crumb/<number>-<run id>`, pushes it and
opens a **draft** pull request. On a pull request from this repository, that
draft targets the pull request's branch; otherwise it targets the default
branch. This needs `contents: write` and `pull-requests: write`, and the
repository setting "Allow GitHub Actions to create and approve pull requests".
Pull requests opened with `GITHUB_TOKEN` don't start other workflows, so run
your CI on the draft by hand or push to it.

**Fork code is read, never run.** On pull requests the Action checks out the
pull request's head so Crumb sees the proposed code. For a pull request from a
fork, it forces `always-ask`, turns edits off, and deletes every `.crumb` and
`.claude` directory from the checkout before Crumb starts, so no hook, MCP
server or provider configured by the fork is loaded and its code is only
ever read. Don't use `pull_request_target` together with a checkout of the
pull request head for this workflow: that runs untrusted code with your
secrets and a write token. `issue_comment` already runs in your repository's
context, and the Action applies the trust check and the read-only rule itself.
Events from forks for `pull_request_review_comment` get no secrets and a
read-only token, so review-comment replies work only on pull requests from
branches in your repository.

**Minimal permissions.** The workflow sets `permissions: {}` at the top and
grants the job only `contents: read`, `issues: write` and
`pull-requests: write`. Add `contents: write` only for `allow-edits`.

## Allow edits

```yaml
    permissions:
      contents: write
      issues: write
      pull-requests: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: elixpo/crumb.elixpo/integrations/github-action@<sha>
        with:
          pollinations-api-key: ${{ secrets.POLLINATIONS_API_KEY }}
          allow-edits: true
          max-steps: 40
```

## Test it in a fork

1. Fork a repository you own, or create a scratch repository, and add the
   workflow and the `POLLINATIONS_API_KEY` secret.
2. Set `dry-run: true` first. Comment `@crumb hello`. The run should pass the
   trust check, install and verify Crumb, and print the request it would send.
   A comment from an account without collaborator access should be skipped
   with a notice.
3. Remove `dry-run` and comment again to get a real answer. Try a comment such
   as `@crumb $(touch /tmp/pwned)` and check that the text arrives in the
   request unchanged and nothing runs.
4. To try edits, enable `allow-edits`, add `contents: write`, turn on "Allow
   GitHub Actions to create and approve pull requests", and ask Crumb for a
   small change.
