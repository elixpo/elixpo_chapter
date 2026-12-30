"""Evergreen posts for when nothing new happened for a while: built from live GitHub data, so they
are always true, and rotated so the feed doesn't repeat itself.

  issues     a call to contribute: open, unassigned "good first issue"s in the watched projects
  spotlight  one watched project, from its repo description, topics and README (rotates weekly)
  season     a mood post from Lumi for the current season
"""

from __future__ import annotations

import base64
import re
from datetime import date

import httpx

from agents.news import picks

KINDS = ("issues", "spotlight", "season")
SKIP_LABELS = {"gsoc-2027-locked", "blocked", "needs-information"}


def good_first_issues(repos: list[dict], limit: int = 3) -> list[dict]:
    query = " ".join(['is:issue is:open label:"good first issue" no:assignee',
                      *(f"repo:{r['repo']}" for r in repos)])
    response = httpx.get(f"{picks.GITHUB}/search/issues", headers=picks._headers(), timeout=30,
                         params={"q": query, "sort": "updated", "order": "desc", "per_page": 30})
    response.raise_for_status()
    found = []
    for item in response.json().get("items", []):
        labels = {label["name"].lower() for label in item.get("labels") or []}
        if labels & SKIP_LABELS:
            continue
        repo = item["repository_url"].split("/repos/", 1)[1]
        found.append({"ref": f"{repo}#{item['number']}", "repo": repo, "title": item["title"],
                      "url": item["html_url"]})
        if len(found) == limit:
            break
    return found


def describe_issues(issues: list[dict]) -> str:
    lines = ["A call to contribute: these open, unassigned starter issues in Elixpo projects are waiting for "
             "someone new. Invite people warmly; list them; link the first one or github.com/elixpo."]
    lines += [f"- {i['repo']} #{i['ref'].rsplit('#', 1)[1]}: {i['title']} ({i['url'].removeprefix('https://')})"
              for i in issues]
    return "\n".join(lines)


def spotlight_repo(repos: list[dict], today: date) -> dict:
    """Rotates weekly through the watched projects, GSoC ones first."""
    ordered = sorted(repos, key=lambda r: not r.get("gsoc"))
    return ordered[today.isocalendar().week % len(ordered)]


def project_spotlight(repo: dict) -> dict:
    base = f"{picks.GITHUB}/repos/{repo['repo']}"
    data = httpx.get(base, headers=picks._headers(), timeout=30).raise_for_status().json()
    readme = httpx.get(f"{base}/readme", headers=picks._headers(), timeout=30)
    text = ""
    if readme.status_code == 200:
        text = base64.b64decode(readme.json().get("content", "")).decode("utf-8", "replace")
        text = re.sub(r"!\[[^\]]*\]\([^)]*\)|<[^>]+>|```.*?```", " ", text, flags=re.S)
        text = " ".join(text.split())[:2500]
    return {"repo": repo["repo"], "project": repo["project"], "gsoc": repo.get("gsoc", False),
            "description": data.get("description") or "", "topics": data.get("topics") or [],
            "homepage": data.get("homepage") or "", "url": data["html_url"], "readme": text}


def describe_spotlight(spot: dict) -> str:
    return "\n".join([
        f"Project spotlight: {spot['repo']}{' (a GSoC 2027 project idea at Elixpo)' if spot['gsoc'] else ''}.",
        f"Description: {spot['description']}", f"Topics: {', '.join(spot['topics'])}",
        f"Website: {spot['homepage'] or 'none'}", f"Repository: {spot['url'].removeprefix('https://')}",
        "README excerpt:", "<<<", spot["readme"], ">>>",
        "Introduce what the project is and who it is for, from this text only."])


def pick_kind(today: date, available: list[str]) -> str | None:
    """Rotate through the evergreen kinds day by day, skipping any that have nothing to say."""
    if not available:
        return None
    start = today.toordinal() % len(KINDS)
    for offset in range(len(KINDS)):
        kind = KINDS[(start + offset) % len(KINDS)]
        if kind in available:
            return kind
    return None
