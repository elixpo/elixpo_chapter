"""News input: one or more merged PRs, given by hand or picked from the org's recent merges.

Hot picks are deterministic (no model call): search the org's PRs merged in the last N days,
drop housekeeping and bot PRs, score the rest by what kind of change it is and who made it,
keep at most two per repository so one busy repo doesn't fill the post, and return the top N.
"""

from __future__ import annotations

import math
import re
from datetime import date, timedelta

import httpx
import yaml
from lib.config import settings

from agents.news import style as art

GITHUB = "https://api.github.com"
MAX_PICKS = 5
PER_REPO = 2

# Housekeeping that is never news. Matched against the lowercased title.
SKIP = re.compile(
    r"^(chore|ci|build|style|deps?|bump|merge|revert|release-please)\b|\[chore\]|"
    r"\bdependabot\b|\bbump\b.*\bfrom\b|readme|copyright|typo|lockfile|retired elixpoo|elixpoo v2 project workflows"
)
# (pattern, weight, kind): the first match sets the base score. Tests and docs come before the
# generic "add" keyword, so "Add unit tests for X" is tests, not a feature.
KINDS = [
    (re.compile(r"^release\b|\brelease v?\d|\bv\d+\.\d+"), 3.0, "release"),
    (re.compile(r"^test|\bunit tests?\b|\btests? for\b"), 1.5, "tests"),
    (re.compile(r"^docs?\b|\bguide\b|\bdocument"), 1.0, "docs"),
    (re.compile(r"^feat|\badd(s|ed)?\b|\bnew\b|\bintroduc|\bsupport"), 3.0, "feature"),
    (re.compile(r"^fix|\bsecurity\b|\bfix(es|ed)?\b|\bguard\b|\bcap\b"), 2.0, "fix"),
    (re.compile(r"^perf|\bfaster\b|\bspeed"), 2.0, "performance"),
    (re.compile(r"^refactor|\bclean ?up\b"), 1.0, "refactor"),
]


PREFIX = re.compile(r"^(\w+)(\([^)]*\))?!?:")
PREFIX_KINDS = {"feat": (3.0, "feature"), "release": (3.0, "release"), "fix": (2.0, "fix"),
                "security": (2.0, "fix"), "perf": (2.0, "performance"), "test": (1.5, "tests"),
                "tests": (1.5, "tests"), "docs": (1.0, "docs"), "refactor": (1.0, "refactor")}


def _headers() -> dict[str, str]:
    headers = {"Accept": "application/vnd.github+json"}
    if settings.github.token:
        headers["Authorization"] = f"Bearer {settings.github.token}"
    return headers


def maintainers() -> set[str]:
    data = yaml.safe_load((art.ROOT / "config/elixpoo_v2.yaml").read_text())
    return {login.lower() for login in data.get("maintainers") or []}


def parse_ref(ref: str) -> tuple[str, str, int]:
    match = re.fullmatch(r"([\w.-]+)/([\w.-]+)#(\d+)", ref.strip())
    if not match:
        raise ValueError(f"PR reference must look like owner/repo#123, got {ref!r}")
    owner, repo, number = match.groups()
    return owner, repo, int(number)


def fetch_pr(ref: str) -> dict:
    owner, repo, number = parse_ref(ref)
    base = f"{GITHUB}/repos/{owner}/{repo}"
    response = httpx.get(f"{base}/pulls/{number}", headers=_headers(), timeout=30)
    response.raise_for_status()
    data = response.json()
    files = httpx.get(f"{base}/pulls/{number}/files", headers=_headers(), params={"per_page": 50}, timeout=30)
    names = [item["filename"] for item in files.json()] if files.status_code == 200 else []
    return {"repo": f"{owner}/{repo}", "number": number, "title": data["title"],
            "body": (data.get("body") or "")[:3000], "author": data["user"]["login"],
            "merged": bool(data.get("merged_at")), "url": data["html_url"], "files": names,
            "additions": data.get("additions", 0), "deletions": data.get("deletions", 0)}


def classify(title: str) -> tuple[float, str] | None:
    """Base score and kind for a PR title; None for housekeeping that is never news."""
    lowered = title.lower()
    if SKIP.search(lowered):
        return None
    prefix = PREFIX.match(lowered)
    if prefix and prefix.group(1) in PREFIX_KINDS:  # a conventional prefix says what it is
        return PREFIX_KINDS[prefix.group(1)]
    for pattern, weight, kind in KINDS:
        if pattern.search(lowered):
            return weight, kind
    return 1.0, "change"


def score(item: dict, team: set[str]) -> tuple[float, str] | None:
    """Score one search result. Community contributions get a bonus: thanking them is the point."""
    user = item.get("user") or {}
    login = (user.get("login") or "").lower()
    if user.get("type") == "Bot" or login.endswith("[bot]") or login in {"elixpoo", "elixpoo-bot"}:
        return None
    base = classify(item.get("title") or "")
    if base is None:
        return None
    weight, kind = base
    if login and login not in team:
        weight += 1.5
    body = item.get("body") or ""
    weight += min(1.0, math.log10(1 + len(body)) / 4)  # a described PR is a better story
    return round(weight, 3), kind


def search_merged(org: str, since: date) -> list[dict]:
    """Every PR in the org merged on or after `since`, newest first (GitHub search, max 300)."""
    items: list[dict] = []
    for page in (1, 2, 3):
        response = httpx.get(f"{GITHUB}/search/issues", headers=_headers(), timeout=30, params={
            "q": f"org:{org} is:pr is:merged merged:>={since.isoformat()}",
            "sort": "updated", "order": "desc", "per_page": 100, "page": page})
        response.raise_for_status()
        batch = response.json().get("items", [])
        items += batch
        if len(batch) < 100:
            break
    return items


def rank(items: list[dict], count: int, team: set[str]) -> list[dict]:
    """Top `count` items by score, at most PER_REPO per repository, ties broken by recency."""
    scored = []
    for item in items:
        result = score(item, team)
        if result is None:
            continue
        repo = item["repository_url"].split("/repos/", 1)[1]
        scored.append({"ref": f"{repo}#{item['number']}", "repo": repo, "score": result[0], "kind": result[1],
                       "title": item["title"], "author": item["user"]["login"],
                       "closed_at": item.get("closed_at") or ""})
    scored.sort(key=lambda pick: (pick["score"], pick["closed_at"]), reverse=True)
    picks, per_repo = [], {}
    for pick in scored:
        if per_repo.get(pick["repo"], 0) >= PER_REPO:
            continue
        per_repo[pick["repo"]] = per_repo.get(pick["repo"], 0) + 1
        picks.append(pick)
        if len(picks) == count:
            break
    return picks


def stats(items: list[dict], days: int) -> dict:
    """Totals for the whole window, so a roundup never undercounts what was merged."""
    people = [item for item in items
              if (item.get("user") or {}).get("type") != "Bot"
              and not (item.get("user") or {}).get("login", "").lower().endswith("[bot]")]
    team = maintainers()
    authors = {item["user"]["login"] for item in people}
    return {"days": days, "merged": len(people),
            "contributors": len(authors),
            "community": len({a for a in authors if a.lower() not in team}),
            "repos": len({item["repository_url"] for item in people})}


def hot_picks(count: int, days: int, org: str = "elixpo", today: date | None = None) -> tuple[list[dict], dict]:
    """Top `count` newsworthy PRs in the window, plus totals for the whole window."""
    count = max(1, min(MAX_PICKS, count))
    since = (today or date.today()) - timedelta(days=days)
    items = search_merged(org, since)
    return rank(items, count, maintainers()), stats(items, days)


def repo_description(repo: str) -> str:
    """Best-effort repository description from GitHub; empty string on failure."""
    try:
        response = httpx.get(f"{GITHUB}/repos/{repo}", headers=_headers(), timeout=30)
        if response.status_code >= 300:
            return ""
        data = response.json()
        return (data.get("description") or "").strip() if isinstance(data, dict) else ""
    except (httpx.HTTPError, ValueError):
        return ""


def describe(prs: list[dict], totals: dict | None = None) -> str:
    """The news text for the director and the caption writer. PR text is fenced as data."""
    blocks = []
    if totals:
        blocks.append(
            f"Roundup. In the last {totals['days']} days the Elixpo org merged {totals['merged']} PRs across "
            f"{totals['repos']} repositories from {totals['contributors']} people "
            f"({totals['community']} from the community). The highlights below are the hot picks; these "
            "totals are the only numbers you may use.")
    elif len(prs) > 1:
        authors = sorted({pr["author"] for pr in prs})
        blocks.append(f"Roundup of {len(prs)} merged PRs from {len({pr['repo'] for pr in prs})} repositories, "
                      f"by {', '.join('@' + a for a in authors)}.")
    descriptions: dict[str, str] = {}
    for pr in prs:
        repo = pr["repo"]
        if repo not in descriptions:
            descriptions[repo] = repo_description(repo)
        about = [f"What the project is (its own description): {d}"] if (d := descriptions[repo]) else []
        body = pr["body"] if len(prs) == 1 else pr["body"][:900]
        blocks.append("\n".join([
            f"Repository: {repo}",
            *about,
            f"PR #{pr['number']}: {pr['title']} by @{pr['author']} ({'merged' if pr['merged'] else 'not merged yet'})",
            f"Link: {pr['url'].removeprefix('https://')}",
            f"Files changed: {', '.join(pr['files'][:15])}",
            "Description:", "<<<", body, ">>>",
        ]))
    return "\n\n".join(blocks)
