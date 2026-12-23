"""Watch the major Elixpo projects (GSoC ones first) for announcements worth their own post.

Runs daily at almost no cost: GitHub API calls only (one search for merged PRs across every
watched repo, one releases call per repo). Every merged PR and release is scored by rules; only
the few that clear `announce_min_score` reach the small LLM judge in plan.py, in one batched call.

What scores high:
  - a minor or major release (x.y.0 or a new major), never patch releases or pre-releases
  - a merged PR labelled `announce` (maintainers' override); `no-announce` always skips
  - a feature PR in a GSoC project, especially one labelled gsoc-2027*, and big ones
"""

from __future__ import annotations

import re
from datetime import UTC, date, datetime, timedelta

import httpx

from agents.news import picks, sources

SEMVER = re.compile(r"v?(\d+)\.(\d+)(?:\.(\d+))?")


def config() -> dict:
    return sources.load_sources()["watch"]


def _published(raw: str | None) -> datetime | None:
    return datetime.fromisoformat(raw.replace("Z", "+00:00")) if raw else None


def release_score(tag: str, previous: str | None) -> float:
    """6 for a new minor or major version, 0 for patches and anything that isn't semver."""
    match = SEMVER.fullmatch(tag.strip())
    if not match:
        return 0.0
    major, minor, patch = (int(part or 0) for part in match.groups())
    if patch:
        return 0.0
    prev = SEMVER.fullmatch(previous.strip()) if previous else None
    if prev and int(prev.group(1)) < major:
        return 8.0  # new major
    return 6.0


def releases(repo: dict, since: datetime) -> list[dict]:
    response = httpx.get(f"{picks.GITHUB}/repos/{repo['repo']}/releases", headers=picks._headers(),
                         params={"per_page": 10}, timeout=30)
    if response.status_code != 200:
        return []
    items = [r for r in response.json() if not r.get("draft") and not r.get("prerelease")]
    found = []
    for index, release in enumerate(items):
        published = _published(release.get("published_at"))
        if not published or published < since:
            continue
        previous = items[index + 1]["tag_name"] if index + 1 < len(items) else None
        score = release_score(release["tag_name"], previous)
        if not score:
            continue
        found.append({"type": "release", "ref": f"{repo['repo']}@{release['tag_name']}", "repo": repo["repo"],
                      "project": repo["project"], "gsoc": repo.get("gsoc", False),
                      "score": score + (1 if repo.get("gsoc") else 0), "title": release.get("name") or
                      release["tag_name"], "url": release["html_url"], "body": (release.get("body") or "")[:1500],
                      "author": (release.get("author") or {}).get("login", "")})
    return found


def pr_score(item: dict, repo: dict, cfg: dict, team: set[str]) -> float:
    """Rule score for one merged PR from the search API (before size is known)."""
    labels = {label["name"].lower() for label in item.get("labels") or []}
    if labels & {label.lower() for label in cfg["skip_labels"]}:
        return 0.0
    if labels & {label.lower() for label in cfg["announce_labels"]}:
        return 10.0
    base = picks.score(item, team)
    if base is None:
        return 0.0
    score, kind = base
    if kind not in {"feature", "release", "performance"}:
        return 0.0  # fixes, tests and docs go in the weekly roundup, not their own post
    if repo.get("gsoc"):
        score += 1.0
    if any(label.startswith("gsoc") for label in labels):
        score += 2.0
    return score


def merged_prs(repos: list[dict], since: date, cfg: dict) -> list[dict]:
    query = " ".join(["is:pr is:merged", f"merged:>={since.isoformat()}", *(f"repo:{r['repo']}" for r in repos)])
    response = httpx.get(f"{picks.GITHUB}/search/issues", headers=picks._headers(), timeout=30,
                         params={"q": query, "per_page": 100, "sort": "updated"})
    response.raise_for_status()
    by_repo = {r["repo"]: r for r in repos}
    team = picks.maintainers()
    found = []
    for item in response.json().get("items", []):
        repo = by_repo.get(item["repository_url"].split("/repos/", 1)[1])
        if repo is None:
            continue
        score = pr_score(item, repo, cfg, team)
        if score < cfg["size_check_from"]:
            continue
        found.append({"type": "pr", "ref": f"{repo['repo']}#{item['number']}", "repo": repo["repo"],
                      "project": repo["project"], "gsoc": repo.get("gsoc", False), "score": score,
                      "title": item["title"], "url": item["html_url"], "body": (item.get("body") or "")[:1500],
                      "author": item["user"]["login"]})
    return found


def add_size(candidate: dict) -> dict:
    """Big changes are bigger news: +2 at 500 changed lines, +1 at 150 (one API call, shortlist only)."""
    pr = picks.fetch_pr(candidate["ref"])
    changed = pr.get("additions", 0) + pr.get("deletions", 0)
    bonus = 2.0 if changed >= 500 else 1.0 if changed >= 150 else 0.0
    return {**candidate, "score": candidate["score"] + bonus, "changed": changed}


def announcements(days: int, today: date, used: set[str], cfg: dict | None = None) -> list[dict]:
    """Release and PR candidates from the watched repos, best first, not posted before."""
    cfg = cfg or config()
    since_day = today - timedelta(days=days)
    since = datetime.combine(since_day, datetime.min.time(), UTC)
    found = []
    for repo in cfg["repos"]:
        found += releases(repo, since)
    found += [add_size(c) for c in merged_prs(cfg["repos"], since_day, cfg)]
    fresh = [c for c in found if c["ref"] not in used and c["url"] not in used and c["score"] >= cfg["min_score"]]
    return sorted(fresh, key=lambda c: c["score"], reverse=True)


def fetch_release(ref: str) -> dict:
    """owner/repo@tag -> release text for a post."""
    repo, tag = ref.split("@", 1)
    response = httpx.get(f"{picks.GITHUB}/repos/{repo}/releases/tags/{tag}", headers=picks._headers(), timeout=30)
    response.raise_for_status()
    data = response.json()
    about = httpx.get(f"{picks.GITHUB}/repos/{repo}", headers=picks._headers(), timeout=30)
    description = (about.json().get("description") or "") if about.status_code < 300 else ""
    return {"repo": repo, "tag": tag, "title": data.get("name") or tag, "url": data["html_url"],
            "body": (data.get("body") or "")[:3000], "author": (data.get("author") or {}).get("login", ""),
            "description": description}


def describe_release(release: dict) -> str:
    about = [f"What the project is (its own description): {d}"] if (d := release.get("description")) else []
    return "\n".join([f"Release of an Elixpo project: {release['repo']} {release['tag']}", *about,
                      f"Title: {release['title']}", "Release notes:", "<<<", release["body"], ">>>"])
