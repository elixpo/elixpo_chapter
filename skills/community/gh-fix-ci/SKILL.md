---
name: gh-fix-ci
description: "Use when the user asks to debug or fix failing GitHub pull request checks that run in GitHub Actions. Reads checks and logs with gh, summarizes the failure, drafts a fix plan and implements it only after approval. Checks from other CI providers are reported by URL only."
license: Apache-2.0
---

# Fix Failing GitHub PR Checks

> Imported into Crumb from [openai/skills](https://github.com/openai/skills/tree/49f948faa9258a0c61caceaf225e179651397431/skills/.curated/gh-fix-ci) (`skills/.curated/gh-fix-ci`, commit `49f948faa9258a0c61caceaf225e179651397431`).
> Original work by OpenAI (the upstream LICENSE.txt carries no separate copyright line). Licensed under Apache-2.0 (https://www.apache.org/licenses/LICENSE-2.0); the full text is in `LICENSE` next to this file.
> Modified for Crumb: see "Changes for Crumb" at the end.

## Overview

Use gh to locate failing PR checks, fetch GitHub Actions logs for actionable failures, summarize the failure snippet, then propose a fix plan and implement after explicit approval.
- Draft a concise plan inline (Crumb's `plan-execute` skill can help) and get the user's approval before implementing.
- Run `gh` through `run_shell`. It needs network access, which Crumb asks the user to approve.

Prereq: authenticate with the standard GitHub CLI once (for example, run `gh auth login`), then confirm with `gh auth status` (repo + workflow scopes are typically required).

## Inputs

- `repo`: path inside the repo (default `.`)
- `pr`: PR number or URL (optional; defaults to current branch PR)
- `gh` authentication for the repo host

## Workflow

1. Verify gh authentication.
   - Run `gh auth status` in the repo.
   - If unauthenticated, ask the user to run `gh auth login` (ensuring repo + workflow scopes) before proceeding.
2. Resolve the PR.
   - Prefer the current branch PR: `gh pr view --json number,url`.
   - If the user provides a PR number or URL, use that directly.
3. Inspect failing checks (GitHub Actions only).
   - Use `gh` directly:
     - `gh pr checks <pr> --json name,state,bucket,link,startedAt,completedAt,workflow`
       - If a field is rejected, rerun with the available fields reported by `gh`.
     - For each failing check, extract the run id from `detailsUrl` and run:
       - `gh run view <run_id> --json name,workflowName,conclusion,status,url,event,headBranch,headSha`
       - `gh run view <run_id> --log`
     - If the run log says it is still in progress, fetch job logs directly:
       - `gh api "/repos/<owner>/<repo>/actions/jobs/<job_id>/logs" > "<path>"`
4. Scope non-GitHub Actions checks.
   - If `detailsUrl` is not a GitHub Actions run, label it as external and only report the URL.
   - Do not attempt Buildkite or other providers; keep the workflow lean.
5. Summarize failures for the user.
   - Provide the failing check name, run URL (if any), and a concise log snippet.
   - Call out missing logs explicitly.
6. Create a plan.
   - Draft a concise plan and ask the user to approve it (use `ask_user`).
7. Implement after approval.
   - Apply the approved plan, summarize diffs/tests, and ask about opening a PR.
8. Recheck status.
   - After changes, suggest re-running the relevant tests and `gh pr checks` to confirm.

## Changes for Crumb

This file was modified from the upstream version on 2026-12-23:

- Rewrote the front matter to Crumb's skill format (`name`, `description`, `license`) and dropped the Codex-specific quoting.
- Renamed the title.
- Removed the bundled `scripts/inspect_pr_checks.py` helper and its instructions; the skill now uses the `gh` commands that were the upstream manual fallback.
- Replaced the Codex `create-plan` skill with an inline plan approved through `ask_user`, pointing at Crumb's `plan-execute` skill.
- Named Crumb's `run_shell` tool and noted that `gh` needs approved network access.
