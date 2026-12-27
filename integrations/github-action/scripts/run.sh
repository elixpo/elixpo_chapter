#!/usr/bin/env bash
# Prepares the checkout and runs one `crumb exec` turn on the request file.
#
# Environment: REQUEST_FILE, NUMBER, IS_PR, APPROVALS, ALLOW_EDITS, MODEL,
# MAX_STEPS, CHECKOUT_PR_HEAD, DRY_RUN, GH_TOKEN, POLLINATIONS_API_KEY.
# Outputs: status (answered, failed or dry-run), approvals, allow-edits,
# base-branch, response-file, session-id.
set -euo pipefail

state="${RUNNER_TEMP:-/tmp}/crumb-action"
response="$state/response.md"
: >"$response"

approvals=${APPROVALS:-always-ask}
allow_edits=${ALLOW_EDITS:-false}
case "$approvals" in
  always-ask | sensitive-only) ;;
  full-access)
    echo "::error::The action does not run Crumb with full-access approvals; use sensitive-only with allow-edits."
    exit 1
    ;;
  *)
    echo "::error::approvals must be always-ask or sensitive-only, not $approvals"
    exit 1
    ;;
esac
if [ "$allow_edits" = true ]; then
  # Writing files needs a mode that allows workspace writes.
  approvals=sensitive-only
fi

notes="$state/notes.md"
: >"$notes"
base_branch=$(gh api "repos/$GITHUB_REPOSITORY" --jq .default_branch)

# git commands that talk to GitHub get the token from the environment for that
# one command; it is never written to .git/config, where the agent could read it.
github_git() {
  local header
  header="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 | tr -d '\n')"
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.https://github.com/.extraheader" \
    GIT_CONFIG_VALUE_0="$header" git "$@"
}

fork=false
if [ "$IS_PR" = true ]; then
  pr=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$NUMBER")
  head_repo=$(jq -r '.head.repo.full_name // ""' <<<"$pr")
  if [ "$head_repo" != "$GITHUB_REPOSITORY" ]; then
    fork=true
    # A fork's code is untrusted: Crumb may read it but never runs commands
    # or writes while it is checked out.
    approvals=always-ask
    if [ "$allow_edits" = true ]; then
      echo "This pull request comes from a fork, so Crumb answered read-only and made no changes." >>"$notes"
    fi
    allow_edits=false
  elif [ "${CHECKOUT_PR_HEAD:-true}" = true ]; then
    base_branch=$(jq -r '.head.ref' <<<"$pr")
  fi
  if [ "${CHECKOUT_PR_HEAD:-true}" = true ]; then
    if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      github_git fetch --no-tags --depth=1 origin "pull/$NUMBER/head"
      git checkout --quiet --detach FETCH_HEAD
      echo "Checked out pull request #$NUMBER at $(git rev-parse HEAD)"
    else
      echo "::warning::The workspace is not a git checkout; add actions/checkout before the Crumb action."
    fi
  fi
fi
if [ "$fork" = true ]; then
  # Workspace config can start processes (hooks, MCP servers, checks) and pick
  # where the API key is sent, so none of the fork's is left to load.
  find . \( -iname .crumb -o -iname .claude \) -prune -exec rm -rf {} +
fi

{
  echo "approvals=$approvals"
  echo "allow-edits=$allow_edits"
  echo "base-branch=$base_branch"
  echo "response-file=$response"
  echo "notes-file=$notes"
} >>"$GITHUB_OUTPUT"

if [ "${DRY_RUN:-false}" = true ]; then
  echo "Dry run: Crumb would run with --approvals $approvals."
  bash "$(dirname "$0")/log-file.sh" "Request" "$REQUEST_FILE"
  echo "status=dry-run" >>"$GITHUB_OUTPUT"
  exit 0
fi

if [ -z "${POLLINATIONS_API_KEY:-}" ]; then
  echo "::error::pollinations-api-key is empty; pass it from a repository secret."
  exit 1
fi

args=(exec --json --approvals "$approvals")
if [ -n "${MODEL:-}" ]; then
  args+=(--model "$MODEL")
fi
if [ -n "${MAX_STEPS:-}" ]; then
  args+=(--max-steps "$MAX_STEPS")
fi
if [ "$allow_edits" = true ]; then
  printf '\nYou may edit files in this checkout. The workflow commits your changes to a new branch and opens a draft pull request; do not commit or push yourself.\n' >>"$REQUEST_FILE"
else
  printf '\nYou can read the code but cannot edit files or run commands here. Do not claim to have changed anything.\n' >>"$REQUEST_FILE"
fi

# The request is read from a file into one argument; a shell never parses it.
request=$(cat "$REQUEST_FILE")
# The GitHub token is not passed to Crumb.
# Only this repository's own code may use its project settings.
trusted=()
if [ "$fork" = false ]; then
  trusted=("CRUMB_TRUSTED_WORKSPACE=$(git rev-parse --show-toplevel 2>/dev/null || pwd)")
fi
set +e
env -u GH_TOKEN -u GITHUB_TOKEN -u CRUMB_TRUSTED_WORKSPACE ${trusted[@]+"${trusted[@]}"} \
  crumb "${args[@]}" -- "$request" \
  >"$state/result.json" 2>"$state/stderr.log"
code=$?
set -e
if [ "$code" -ne 0 ]; then
  bash "$(dirname "$0")/log-file.sh" "crumb exec stderr" "$state/stderr.log"
  echo "Crumb could not finish this request (exit code $code). The workflow run log has the details." >"$response"
  echo "status=failed" >>"$GITHUB_OUTPUT"
  exit 0
fi

jq -r '.response // ""' "$state/result.json" >"$response"
session_id=$(jq -r '.session_id // ""' "$state/result.json")
if [ ! -s "$response" ]; then
  echo "Crumb finished without an answer ($(jq -r '.finish_reason // "unknown"' "$state/result.json"))." >"$response"
fi
{
  echo "status=answered"
  echo "session-id=$session_id"
} >>"$GITHUB_OUTPUT"
