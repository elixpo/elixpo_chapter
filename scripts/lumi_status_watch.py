#!/usr/bin/env python3
"""Lumi's status watcher: posts Elixpo service health changes to Discord.

Reads the public feed at https://status.elixpo.com/api/status, compares each
product's health with the previous run (kept in a small JSON state file), and
posts one message per change. A change must be seen on two runs in a row
before it is posted, so one noisy reading does not page anyone.

Lumi posts them herself with DISCORD_BOT_TOKEN, so the server shows one bot:

- #status gets a short line per change (LUMI_STATUS_CHANNEL overrides the channel).
- #infra-alerts gets the same change with error counts (LUMI_ALERTS_CHANNEL).

Without the bot token, the old LUMI_STATUS_WEBHOOK and LUMI_ALERTS_WEBHOOK still
work, so the feed never goes quiet during the switch.

Optional LUMI_EMOJIS: a JSON object of custom emoji codes, for example
{"status_ok": "<:status_ok:123>"}; plain emoji are used otherwise.
The first run only records the current state and posts nothing.
Standard library only.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

FEED = os.environ.get("STATUS_FEED", "https://status.elixpo.com/api/status")
STATE = Path(os.environ.get("STATE_FILE", ".lumi-state/status.json"))
UA = "elixpo-lumi-status-watch (+https://github.com/elixpo/status.elixpo)"
DISCORD_API = "https://discord.com/api/v10"
STATUS_CHANNEL = "1582126800463593636"  # #status in the Elixpo server
ALERTS_CHANNEL = "1582126805949882418"  # #infra-alerts

# health -> (emoji name, fallback, colour, words)
LOOK = {
    "operational": ("status_ok", "🟢", 0x2EA043, "is back to normal"),
    "degraded": ("status_warn", "🟡", 0xD9A21B, "is degraded"),
    "outage": ("status_down", "🔴", 0xDA3633, "is down"),
    "idle": ("status_info", "⚪", 0x4F7BD9, "has no traffic"),
}


def get_json(url: str) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as res:
        return json.load(res)


def post(target: str, payload: dict, token: str = "") -> None:
    """Posts as Lumi when `token` is set (`target` is a channel id), else to the webhook URL `target`."""
    body = json.dumps({"allowed_mentions": {"parse": []}, **payload}).encode()
    headers = {"Content-Type": "application/json", "User-Agent": UA}
    if token:
        target = f"{DISCORD_API}/channels/{target}/messages"
        headers["Authorization"] = f"Bot {token}"
    req = urllib.request.Request(target, data=body, method="POST", headers=headers)
    try:
        urllib.request.urlopen(req, timeout=30).close()
    except urllib.error.HTTPError as exc:  # never print the token or the webhook URL
        print(f"Discord rejected a post: HTTP {exc.code}", file=sys.stderr)


def main() -> int:
    token = os.environ.get("DISCORD_BOT_TOKEN", "").strip()
    if token:
        status_hook = os.environ.get("LUMI_STATUS_CHANNEL") or STATUS_CHANNEL
        alerts_hook = os.environ.get("LUMI_ALERTS_CHANNEL") or ALERTS_CHANNEL
    else:
        status_hook = os.environ.get("LUMI_STATUS_WEBHOOK", "")
        alerts_hook = os.environ.get("LUMI_ALERTS_WEBHOOK", "")
    try:
        emojis = json.loads(os.environ.get("LUMI_EMOJIS") or "{}")
    except json.JSONDecodeError:
        emojis = {}

    try:
        data = get_json(FEED)
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
        print(f"Could not read the status feed: {exc}", file=sys.stderr)
        return 0  # a failed read is not a service change; try again next run
    if not data.get("monitoringAvailable", True):
        print("Monitoring data unavailable; skipping this run.")
        return 0

    now = {}
    detail = {}
    for p in data.get("products", []):
        if not p.get("healthAvailable", True):
            continue
        name = p.get("label") or p.get("domain") or "?"
        now[name] = p.get("health", "idle")
        detail[name] = p

    state = json.loads(STATE.read_text()) if STATE.exists() else None
    if state is not None and "posted" not in state:  # older flat format
        state = {"posted": state, "seen": state}
    first = state is None
    posted = dict(now) if first else dict(state["posted"])
    seen = {} if first else state["seen"]

    changes = []
    for n, h in sorted(now.items()):
        if n not in posted:  # a new product: start tracking quietly
            posted[n] = h
        elif h != posted[n] and seen.get(n) == h:  # confirmed on two runs in a row
            changes.append((n, posted[n], h))
            posted[n] = h

    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps({"posted": posted, "seen": now}, indent=1, sort_keys=True))
    if first:
        print(f"First run: recorded {len(now)} products, posted nothing.")
        return 0
    for name, old, new in changes:
        ename, fallback, colour, words = LOOK.get(new, LOOK["idle"])
        icon = emojis.get(ename, fallback)
        p = detail[name]
        where = f" ({p['domain']})" if p.get("domain") else ""
        line = f"{icon} **{name}**{where} {words}: {old} → {new}"
        if status_hook:
            post(status_hook, {"content": line}, token)
        if alerts_hook:
            recent = p.get("recent") or {}
            fields = [
                {"name": "Last 2 h", "value": f"{recent.get('errors', 0)} errors / {recent.get('total', 0)} requests", "inline": True},
                {"name": "24 h uptime", "value": f"{p.get('uptime24hPct', 0):.2f}%", "inline": True},
                {"name": "30 d uptime", "value": f"{p.get('uptimePct', 0):.2f}%", "inline": True},
            ]
            post(alerts_hook, {"embeds": [{
                "title": f"{name} {words}", "url": "https://status.elixpo.com", "color": colour,
                "description": f"{icon} {old} → **{new}**{where}", "fields": fields,
            }]}, token)
    print(f"{len(changes)} change(s) posted." if changes else "No changes.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
