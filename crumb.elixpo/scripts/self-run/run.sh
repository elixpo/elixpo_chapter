#!/usr/bin/env bash
# Runs Crumb on a throwaway clone of this repository, in a container whose only
# way out is a proxy that allows the hosts in ./allowlist.
#
#   run.sh build                      build the images from this checkout
#   run.sh check                      prove the network limits hold
#   run.sh <name> <task-file> <model> run one task, e.g. model pollinations/openai/gpt-5.3-codex
#
# Results land in $SELFRUN_HOME/<name> (default ~/crumb-selfrun): run.jsonl and
# change.patch. Do not run git or cargo inside its work/ folder on the host; the
# agent could have left hooks or build scripts there. Apply the patch elsewhere.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
RUN_USER="$(id -u):$(id -g)"
export RUN_USER

compose() { docker compose -f "$here/compose.yml" "$@"; }
# shellcheck disable=SC2329 # called by the EXIT trap
stop() { compose down --remove-orphans >/dev/null 2>&1 || true; }

case "${1:-}" in
  build)
    compose build
    exit
    ;;
  check)
    RUN_DIR=$(mktemp -d)
    export RUN_DIR
    mkdir "$RUN_DIR/work" "$RUN_DIR/cargo"
    trap 'stop; rm -rf -- "$RUN_DIR"' EXIT
    # shellcheck disable=SC2016 # expands inside the container
    compose run --rm -T agent bash -c '
      fail=0
      get() { curl -sS -o /dev/null -m 15 --retry 5 --retry-connrefused "$@" 2>/dev/null; }
      if get https://gen.pollinations.ai/v1/models; then echo "ok   listed host reachable"; else echo "FAIL listed host unreachable"; fail=1; fi
      if get https://example.com; then echo "FAIL unlisted host reachable"; fail=1; else echo "ok   unlisted host refused"; fi
      if curl -sS -o /dev/null -m 5 --noproxy "*" https://1.1.1.1 2>/dev/null; then echo "FAIL direct route out"; fail=1; else echo "ok   no direct route out"; fi
      exit "$fail"
    ' </dev/null
    exit
    ;;
esac

if [[ $# -ne 3 || ! $1 =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ || ! -f $2 ]]; then
  echo "usage: run.sh build | check | <name> <task-file> <provider/model>" >&2
  exit 2
fi
name=$1 task=$(<"$2") model=$3
: "${POLLINATIONS_API_KEY:?export a key with a small budget first}"

RUN_DIR="${SELFRUN_HOME:-$HOME/crumb-selfrun}/$name"
export RUN_DIR
if [[ -e $RUN_DIR ]]; then
  echo "$RUN_DIR exists; pick another name" >&2
  exit 1
fi

repo=$(git -C "$here" rev-parse --path-format=absolute --git-common-dir)
git -C "$here" fetch -q origin main
base=$(git -C "$here" rev-parse origin/main)
mkdir -p "$RUN_DIR/cargo"
git clone -q --no-hardlinks "$repo" "$RUN_DIR/work"
git -C "$RUN_DIR/work" switch -q -c "selfrun/$name" "$base"
printf '%s\nbase %s\nmodel %s\n' "$name" "$base" "$model" >"$RUN_DIR/meta.txt"
trap stop EXIT

# Fetched up front because Crumb's own sandbox keeps the registry read-only.
compose run --rm -T agent cargo fetch --locked </dev/null

status=0
compose run --rm -T agent crumb exec --stream-json --approvals full-access \
  --trust-workspace-config \
  --max-seconds 3600 --model "$model" -- "$task" </dev/null >"$RUN_DIR/run.jsonl" || status=$?

# shellcheck disable=SC2016 # expands inside the container
compose run --rm -T agent bash -c \
  'git add -A && git diff --cached --binary "$1" -- . ":(exclude).crumb"' _ "$base" \
  </dev/null >"$RUN_DIR/change.patch"

echo "crumb exit $status; patch: $RUN_DIR/change.patch ($(wc -l <"$RUN_DIR/change.patch") lines)"
exit "$status"
