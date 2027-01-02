---
name: github-actions-authoring
description: Write or modify GitHub Actions workflows under .github/workflows/ — triggers, matrix builds, caching, concurrency groups, least-privilege permissions, and SHA-pinned actions. Use when setting up CI or editing a workflow file. Do not use for auditing an existing workflow's security (that is github-actions-hardening) or for inspecting issues, pull requests, and check results (that is the core github-workflow skill).
license: MIT
---

# GitHub Actions authoring

Write workflows that are correct first and fast second. Read the repository
before writing YAML: the language toolchain, the test command that already
works locally, existing workflows, and any `dependabot.yml`. A workflow that
invents commands the project does not use fails on its first run.

This skill is for *authoring*. For a security review of an existing workflow
(injection sinks, privileged triggers, token scope), use
`github-actions-hardening`. For reading issues, pull requests, branches, and
check results, use the core `github-workflow` skill.

## 1. Choose triggers deliberately

- `pull_request` for checks that must pass before merge. It runs the merge
  commit, with a read-only token and no secrets for fork pull requests.
- `push` on the default branch for post-merge verification and anything that
  publishes.
- `workflow_dispatch` for manual runs; add typed `inputs` instead of asking
  people to edit the file.
- `schedule` only for work that must happen without a human (nightly,
  dependency audits). Cron is UTC; say so in a comment.
- Path filters (`paths:`) save minutes but can leave a required check
  forever "expected" on pull requests that do not touch those paths. If the
  check is required by branch protection, do not path-filter it, or add a
  companion job with the same name that always succeeds.

Quote the `on:` key (`"on":`) only if a YAML 1.1 parser in the toolchain
reads bare `on` as boolean `true`; GitHub itself accepts both.

## 2. Least-privilege permissions, always

Every generated workflow carries an explicit `permissions:` block. Start
from deny-all and grant per job:

```yaml
permissions: {}

jobs:
  test:
    permissions:
      contents: read
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@<full-sha> # v4.x.y
        with:
          persist-credentials: false
```

- Grant `write` scopes only to the job that uses them
  (`pull-requests: write` for the commenting job, `packages: write` for the
  publishing job, `id-token: write` only for OIDC cloud login).
- Never emit `permissions: write-all`.
- Remember fork `pull_request` runs get no secrets and a read-only token by
  design. Do not "fix" that by switching to `pull_request_target` — that
  hands a write token to outside contributors. If a privileged follow-up is
  genuinely needed, split it into a separate `workflow_run` workflow that
  treats the first run's artifacts as data, never as code to execute.

## 3. Pin every action to a commit SHA

Tags and branches are mutable; a repointed tag runs new code with your token.

```yaml
- uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
```

- Pin to the full 40-character SHA and keep the human version in a trailing
  comment. Resolve the SHA from the action's release page or
  `git ls-remote https://github.com/<owner>/<repo> refs/tags/<tag>`; never
  invent or abbreviate one.
- Prefer first-party `actions/*` actions. Justify each third-party action;
  a short `run:` step you can read beats an opaque action you cannot.
- Add Dependabot for the `github-actions` ecosystem so pins get reviewed
  update pull requests instead of going stale:

```yaml
# .github/dependabot.yml
version: 2
updates:
  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
```

## 4. Matrix builds without the explosion

Use a matrix when the same steps must run across versions or operating
systems, and keep it as small as the support promise allows:

```yaml
strategy:
  fail-fast: false
  matrix:
    os: [ubuntu-latest, macos-latest]
    python: ["3.11", "3.12"]
    exclude:
      - os: macos-latest
        python: "3.11"
    include:
      - os: ubuntu-latest
        python: "3.13"
        experimental: true
```

- `fail-fast: false` when you want every leg's result, not just the first
  failure. Keep the default `true` when minutes matter more.
- Quote version strings (`"3.10"` is not the number 3.1).
- Mark experimental legs `continue-on-error: ${{ matrix.experimental }}`
  with a default of `false` in the matrix, so a preview toolchain cannot
  block merges.
- Name jobs with the matrix values (`name: test (${{ matrix.os }},
  ${{ matrix.python }})`) so required-check names stay stable and readable.
- A matrix multiplies cost. Test the oldest and newest supported versions,
  not every release in between, unless the project promises otherwise.

## 5. Caching with keys you can explain

Cache dependencies and build outputs, never secrets or credentials. Every
cache key must answer: what invalidates this?

```yaml
- uses: actions/cache@<full-sha> # v4.x.y
  with:
    path: ~/.cache/pip
    key: ${{ runner.os }}-pip-${{ hashFiles('requirements.txt') }}
    restore-keys: |
      ${{ runner.os }}-pip-
```

- Key on the lockfile hash (`hashFiles('**/package-lock.json')`,
  `hashFiles('Cargo.lock')`) plus OS and toolchain version. When the
  lockfile changes, the key changes and the cache rebuilds.
- `restore-keys` is a prefix fallback: a partial hit is faster than cold,
  but the job must still work — and install — correctly from a stale cache.
  Never let correctness depend on a cache hit.
- Prefer the setup action's built-in cache (`actions/setup-node` with
  `cache: npm`, `actions/setup-python` with `cache: pip`) before hand-rolling
  `actions/cache`; it already keys on the right files.
- Caches are scoped per branch with fallback to the default branch, and a
  cache saved by an untrusted run is untrusted data. Do not restore
  executable build output into a privileged job.
- Explain each key in the pull request or a comment: what it contains, what
  changes it, and what a restore-key hit means.

## 6. Concurrency groups

Cancel superseded runs on pull requests; never cancel a deploy halfway.

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}
```

- Group by workflow plus ref so pushes to different branches do not cancel
  each other. For pull requests, `github.head_ref` groups per source branch.
- `cancel-in-progress: true` is for checks whose only value is the latest
  result. Publishing, release, and migration jobs use `false` so runs queue
  instead of dying mid-write.
- A job-level `concurrency` group can serialize just the deploy job while
  tests still run in parallel.

## 7. Secrets and untrusted input

- Reference secrets only in the job and step that need them, through `env:`
  or action inputs. Never `echo` a secret, never enable `set -x` around
  one, and never write one to an artifact, cache, or `$GITHUB_OUTPUT`.
- Prefer OIDC (`id-token: write` plus the cloud provider's auth action) over
  long-lived cloud keys stored as repository secrets.
- `${{ }}` is pasted into `run:` scripts before the shell sees them. Pass
  anything a contributor can influence (issue or pull-request titles, branch
  names, commit messages) through `env:` and quote the shell variable:

```yaml
- env:
    PR_TITLE: ${{ github.event.pull_request.title }}
  run: 'echo "Reviewing: $PR_TITLE"'
```

## 8. Validate before calling it done

1. Parse the YAML locally (any YAML parser) to catch indentation errors.
2. Run `actionlint` on the workflow if it is available; it catches unknown
   keys, bad expressions, and shell issues inside `run:` blocks. If it is
   not installed, say so instead of claiming the workflow was linted.
3. Check every `uses:` is SHA-pinned with a version comment, every job has
   the permissions it needs and no more, and no secret is echoed.
4. Confirm the commands in `run:` steps are the project's real commands —
   the same ones that pass locally — with working directories that exist.
5. After pushing, watch the first run to completion and read the failing
   step's log before changing anything. A green badge from a run that
   skipped the job proves nothing; check the job actually executed.

## Worked example

"Set up CI" for a Python package that supports 3.11 and 3.12:

```yaml
name: CI

"on":
  pull_request:
  push:
    branches: [main]

permissions: {}

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}

jobs:
  test:
    name: test (py${{ matrix.python }})
    permissions:
      contents: read
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        python: ["3.11", "3.12"]
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
        with:
          persist-credentials: false
      - uses: actions/setup-python@a26af69be951a213d495a4c3e4e4022e16d87065 # v5.6.0
        with:
          python-version: ${{ matrix.python }}
          cache: pip
          cache-dependency-path: requirements.txt
      - run: pip install -r requirements.txt
      - run: python -m pytest
```

Why it looks like this: deny-all permissions with `contents: read` on the
one job; both actions SHA-pinned with version comments; superseded pull
request runs cancel, `main` runs do not; the pip cache keys on
`requirements.txt` through setup-python's built-in cache, so editing
dependencies invalidates it; the matrix covers exactly the supported
versions and reports both legs even if one fails.
