#!/usr/bin/env bash
# Opens a draft pull request with Crumb's edits, when edits are allowed, and
# posts Crumb's answer on the thread.
#
# Environment: STATUS, NUMBER, IS_PR, COMMENT_KIND, COMMENT_ID, AUTHOR,
# ALLOW_EDITS, APPROVALS, BASE_BRANCH, RESPONSE_FILE, NOTES_FILE, GH_TOKEN.
# Outputs: comment-url, pull-request-url.
set -euo pipefail

state="${RUNNER_TEMP:-/tmp}/crumb-action"
run_url="${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}"
body="$state/reply.md"
# GitHub rejects comments over 65,536 characters; leave room for the footer.
limit=60000

github_git() {
  local header
  header="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 | tr -d '\n')"
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.https://github.com/.extraheader" \
    GIT_CONFIG_VALUE_0="$header" git "$@"
}

pull_request_url=
if [ "$STATUS" = answered ] && [ "$ALLOW_EDITS" = true ] \
  && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  # Crumb keeps its sessions under .crumb/; they never go into the commit.
  git add --all -- . ':(exclude).crumb'
  if ! git diff --cached --quiet; then
    branch="crumb/${NUMBER}-${GITHUB_RUN_ID}"
    git switch --quiet -c "$branch"
    git -c user.name="github-actions[bot]" \
      -c user.email="41898282+github-actions[bot]@users.noreply.github.com" \
      commit --quiet -m "Crumb: changes requested in #${NUMBER}" \
      -m "Requested by @${AUTHOR}. Run: ${run_url}"
    github_git push --quiet origin "HEAD:refs/heads/$branch"
    printf 'Changes Crumb made for #%s, requested by @%s.\n\nRun: %s\n\nReview every change before you merge it.\n' \
      "$NUMBER" "$AUTHOR" "$run_url" >"$state/pr-body.md"
    pull_request_url=$(gh pr create --repo "$GITHUB_REPOSITORY" --draft \
      --base "$BASE_BRANCH" --head "$branch" \
      --title "Crumb: changes for #${NUMBER}" --body-file "$state/pr-body.md")
    echo "pull-request-url=$pull_request_url" >>"$GITHUB_OUTPUT"
  fi
fi

{
  jq -Rrs --argjson limit "$limit" \
    'if length > $limit then .[0:$limit] + "\n\n_(Answer truncated to fit a GitHub comment; the full text is in the run log.)_" else . end' \
    "$RESPONSE_FILE"
  if [ -s "${NOTES_FILE:-/dev/null}" ]; then
    printf '\n\n'
    cat "$NOTES_FILE"
  fi
  if [ -n "$pull_request_url" ]; then
    printf '\n\nDraft pull request with the changes: %s\n' "$pull_request_url"
  fi
  # shellcheck disable=SC2016 # the backticks are Markdown
  printf '\n\n---\n<sub>Crumb answered @%s in [workflow run %s](%s) with `--approvals %s`.</sub>\n<!-- crumb-action -->\n' \
    "$AUTHOR" "$GITHUB_RUN_ID" "$run_url" "$APPROVALS"
} >"$body"

if [ "$STATUS" = answered ]; then
  bash "$(dirname "$0")/log-file.sh" "Crumb's answer" "$RESPONSE_FILE"
fi

payload=$(jq -Rs '{body: .}' "$body")
if [ "$COMMENT_KIND" = review ]; then
  endpoint="repos/$GITHUB_REPOSITORY/pulls/$NUMBER/comments/$COMMENT_ID/replies"
else
  endpoint="repos/$GITHUB_REPOSITORY/issues/$NUMBER/comments"
fi
comment_url=$(gh api -X POST "$endpoint" --input - --jq .html_url <<<"$payload")
echo "comment-url=$comment_url" >>"$GITHUB_OUTPUT"
echo "Posted $comment_url"
