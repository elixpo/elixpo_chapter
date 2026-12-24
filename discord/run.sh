#!/usr/bin/env bash
# Full clean-up and setup of the Elixpo Discord, with live output (FINAL=1, DRY_RUN=0).
# Keeps one copy of every planned channel (the one with the most messages from people, else the oldest),
# deletes the other copies and anything not in the plan, then applies names, categories, permissions,
# posts and onboarding. Safe to run again: it picks up from whatever state the server is in.
# For a dry run, use: python3 setup_discord.py
# Token: $DISCORD_BOT_TOKEN or ~/.config/elixpo-discord/bot-token (chmod 600). Never printed, never committed.
set -euo pipefail
cd "$(dirname "$0")"
if [ -z "${DISCORD_BOT_TOKEN:-}" ] && [ ! -s ~/.config/elixpo-discord/bot-token ]; then
  echo "No token: set DISCORD_BOT_TOKEN or save it to ~/.config/elixpo-discord/bot-token (see README.md)."; exit 1
fi
if pgrep -f 'python3 .*setup_discord.py' >/dev/null; then
  echo "Another setup_discord.py run is still going (pgrep -af setup_discord.py). Stop it first."; exit 1
fi
mkdir -p ~/.config/elixpo-discord
LOG=~/.config/elixpo-discord/last-run.log
echo "Started $(date '+%H:%M:%S'); live log also in $LOG"
FINAL=1 DRY_RUN=0 PYTHONUNBUFFERED=1 python3 -u setup_discord.py "$@" 2>&1 | while IFS= read -r line; do
  printf '%s %s\n' "$(date '+%H:%M:%S')" "$line"
done | tee "$LOG"
echo "Finished $(date '+%H:%M:%S')"
