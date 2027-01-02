#!/usr/bin/env bash
# ./biome.sh ci     checks formatting and lint
# ./biome.sh        applies the safe fixes
set -euo pipefail
cd "$(dirname "$0")"
case "${1:-write}" in
  ci) npx biome ci . ;;
  write) npx biome check --write . ;;
  *) echo "usage: ./biome.sh [ci|write]" >&2; exit 2 ;;
esac
