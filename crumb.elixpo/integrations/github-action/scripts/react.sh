#!/usr/bin/env bash
# Adds a reaction to the triggering comment (or issue) and prints its id, or
# with REMOVE_ID set, removes that reaction first.
#
# Environment: COMMENT_KIND, COMMENT_ID, NUMBER, CONTENT, REMOVE_ID, GH_TOKEN.
# Reactions are a courtesy: a failure here never fails the run.
set -uo pipefail

case "$COMMENT_KIND" in
  issue) target="repos/$GITHUB_REPOSITORY/issues/comments/$COMMENT_ID/reactions" ;;
  review) target="repos/$GITHUB_REPOSITORY/pulls/comments/$COMMENT_ID/reactions" ;;
  *) target="repos/$GITHUB_REPOSITORY/issues/$NUMBER/reactions" ;;
esac

if [ -n "${REMOVE_ID:-}" ]; then
  gh api --silent -X DELETE "$target/$REMOVE_ID" || true
fi
if [ -n "${CONTENT:-}" ]; then
  id=$(gh api -X POST "$target" -f content="$CONTENT" --jq .id 2>/dev/null || true)
  echo "reaction-id=$id" >>"$GITHUB_OUTPUT"
fi
exit 0
