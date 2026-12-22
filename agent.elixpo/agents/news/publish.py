"""Publish merged news posts to Discord, Instagram and LinkedIn.

    python -m agents.news.publish news/posts/2026-12-25-some-slug            # every platform
    python -m agents.news.publish news/posts/... --only instagram             # one platform (re-runs)
    python -m agents.news.publish --since <sha> --until <sha>                 # posts added in a push
    python -m agents.news.publish news/posts/... --dry-run                    # print, send nothing

A post folder holds image.jpg, caption.md and post.json (agents/news/run.py writes them; the
review PR is where people edit the caption). Merging that PR to main runs .github/workflows/
publish-news.yml, which calls this with the push range, so only posts *added* in that push are
published: editing an old post later never posts it again.

Platforms (each is skipped, not failed, when its secrets are missing):
  discord    DISCORD_BOT_TOKEN: Lumi herself posts in #announcements (DISCORD_NEWS_CHANNEL to
             override), laid out as news, then publishes it to servers that follow the channel.
  instagram  INSTAGRAM_ACCESS_TOKEN and INSTAGRAM_USER_ID (a Facebook-login token, so the Graph
             host is graph.facebook.com). The image is fetched by Meta from its raw GitHub URL.
  linkedin   LINKEDIN_ACCESS_TOKEN and LINKEDIN_ORG_ID; not built until the API access is approved.

Exit status is 1 when a platform that was configured failed, so the run shows red.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from dataclasses import dataclass
from datetime import date
from pathlib import Path

import httpx

REPO = "elixpo/agent.elixpo"
GRAPH = "https://graph.facebook.com/v21.0"
DISCORD_API = "https://discord.com/api/v10"
PLATFORMS = ("discord", "instagram", "linkedin")
DISCORD_LIMIT = 2000
INSTAGRAM_LIMIT = 2200
GUILD = "1582072918311960668"  # the Elixpo server
ANNOUNCEMENTS = "1582073242032672790"  # #announcements
UA = "elixpo-news-publisher (https://github.com/elixpo/agent.elixpo)"


@dataclass
class Result:
    platform: str
    status: str  # posted | skipped | failed | dry-run
    detail: str = ""
    link: str = ""


@dataclass
class Post:
    folder: Path
    caption: str
    meta: dict

    @property
    def image(self) -> Path:
        return self.folder / "image.jpg"

    def image_url(self, ref: str) -> str:
        """Raw GitHub URL of the image at `ref`; the path starts at news/posts/ however the folder was given."""
        path = self.folder.resolve().as_posix()
        rel = path[path.rindex("news/posts/"):]
        return f"https://raw.githubusercontent.com/{REPO}/{ref}/{rel}/image.jpg"


def load(folder: Path) -> Post:
    folder = Path(folder)
    for name in ("image.jpg", "caption.md", "post.json"):
        if not (folder / name).is_file():
            raise FileNotFoundError(f"{folder}/{name} is missing")
    caption = (folder / "caption.md").read_text().strip()
    if not caption:
        raise ValueError(f"{folder}/caption.md is empty")
    return Post(folder, caption, json.loads((folder / "post.json").read_text()))


def added_posts(since: str, until: str, root: Path = Path(".")) -> list[Path]:
    """Post folders whose post.json was added between two commits (a merge adds, an edit modifies)."""
    if not since or set(since) == {"0"}:  # a new branch: no range to compare
        return []
    out = subprocess.run(["git", "diff", "--name-only", "--diff-filter=A", since, until, "--", "news/posts/"],
                         cwd=root, capture_output=True, text=True, check=True).stdout
    return sorted({Path(line).parent for line in out.splitlines() if line.endswith("/post.json")})


def clip(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


# Discord -------------------------------------------------------------------------------------


KICKER = {"announcement": "Release", "roundup": "This week at Elixpo", "pr": "Just merged", "greeting": "Greetings",
          "ecosystem": "From the ecosystem", "evergreen": "Spotlight", "note": "From the team"}
NEWS_COLOUR = 0x3DDC97  # Lumi's green, the bar down the side of the card
URL = re.compile(r"<?(https?://[^\s>]+)>?")
SENTENCE = re.compile(r"(?<=[.!?])\s+(?=[A-Z\"'(])")


def _day(iso: str) -> str:
    try:
        return date.fromisoformat(iso).strftime("%-d %b %Y")
    except (TypeError, ValueError):
        return ""


def news_parts(post: Post) -> dict:
    """The caption split for a news layout: headline, kicker line, lede, body paragraphs, thanks, links.
    Hashtags are dropped: they read as noise on Discord."""
    meta = post.meta
    title = (meta.get("direction") or {}).get("title") or post.folder.name
    kind = meta.get("kind", "")
    refs = meta.get("prs") or []
    if kind == "announcement":
        kicker = "Release" if any("@" in r for r in refs) else "Just merged"
    else:
        kicker = KICKER.get(kind, "News")
    byline = " · ".join(x for x in ("Elixpo News", kicker, _day(meta.get("date", ""))) if x)

    text = re.sub(r"(\s+#\w+)+\s*$", "", post.caption.strip())  # trailing hashtags
    links = list(dict.fromkeys(URL.findall(text) + [s for s in meta.get("sources") or [] if s.startswith("http")]))
    links += [f"https://github.com/{r.replace('#', '/pull/')}" for r in refs if "#" in r and not links]
    text = URL.sub("", text)
    paragraphs = [" ".join(p.split()) for p in re.split(r"\n\s*\n", text) if p.strip()]
    if len(paragraphs) == 1:  # an old one-block caption: one sentence per line instead
        paragraphs = [s.strip() for line in text.splitlines() for s in SENTENCE.split(line) if s.strip()]
    paragraphs = [p for p in paragraphs if p not in ".!?"]
    lede = paragraphs.pop(0) if len(paragraphs) > 1 and len(paragraphs[0]) <= 90 else ""
    thanks = [p for p in paragraphs if re.match(r"(a )?(big |huge )?thank", p, re.I)]
    body = [p for p in paragraphs if p not in thanks]
    return {"title": title, "byline": byline, "lede": lede, "body": body, "thanks": thanks, "links": links[:3]}


def discord_card(post: Post) -> dict:
    """A newspaper card: the photo first (masthead above it), then the story in a block below,
    both under Lumi's colour bar so they read as one piece."""
    parts = news_parts(post)
    story = []
    if parts["lede"]:
        story.append(f"*{parts['lede']}*")
    story += parts["body"]
    story += [f"🙌 {p}" for p in parts["thanks"]]
    if parts["links"]:
        story.append("**Read more:** " + " · ".join(f"<{url}>" for url in parts["links"]))
    photo = {"color": NEWS_COLOUR, "author": {"name": f"📰 {parts['byline']}"},
             "image": {"url": "attachment://image.jpg"}}
    article = {"color": NEWS_COLOUR, "title": clip(parts["title"], 256),
               "description": clip("\n\n".join(story), 4096),
               "footer": {"text": "Elixpo · Built in the Open"}}
    if parts["links"]:
        article["url"] = parts["links"][0]
    try:
        article["timestamp"] = date.fromisoformat(post.meta.get("date", "")).isoformat() + "T09:00:00+05:30"
    except (TypeError, ValueError):
        pass
    return {"content": "", "embeds": [photo, article], "allowed_mentions": {"parse": []},
            "attachments": [{"id": 0, "filename": "image.jpg"}]}


def to_discord(post: Post, client: httpx.Client, env: dict) -> Result:
    """Posts as the Lumi bot itself (no webhook identity), then publishes to following servers."""
    token = env.get("DISCORD_BOT_TOKEN")
    if not token:
        return Result("discord", "skipped", "DISCORD_BOT_TOKEN is not set")
    channel = env.get("DISCORD_NEWS_CHANNEL") or ANNOUNCEMENTS
    auth = {"Authorization": f"Bot {token}"}
    payload = discord_card(post)
    with post.image.open("rb") as image:
        response = client.post(f"{DISCORD_API}/channels/{channel}/messages", headers=auth,
                               data={"payload_json": json.dumps(payload)},
                               files={"files[0]": ("image.jpg", image, "image/jpeg")})
    if response.status_code >= 300:
        return Result("discord", "failed", f"send {response.status_code}: {response.text[:200]}")
    message_id = response.json().get("id")
    link = f"https://discord.com/channels/{GUILD}/{channel}/{message_id}"
    crossposted = client.post(f"{DISCORD_API}/channels/{channel}/messages/{message_id}/crosspost", headers=auth)
    # Only announcement channels can publish; a plain text channel answers 400, which is fine.
    detail = f"message {message_id}, " + ("published to followers" if crossposted.status_code < 300
                                          else f"not published to followers ({crossposted.status_code})")
    return Result("discord", "posted", detail, link)


# Instagram -----------------------------------------------------------------------------------


def _graph_error(response: httpx.Response) -> str:
    try:
        error = response.json().get("error", {})
        return f"{response.status_code}: {error.get('message', '')} (code {error.get('code')})"
    except ValueError:
        return f"{response.status_code}: {response.text[:200]}"


def to_instagram(post: Post, client: httpx.Client, env: dict, ref: str, *,
                 wait: float = 5.0, tries: int = 24) -> Result:
    token, user = env.get("INSTAGRAM_ACCESS_TOKEN"), env.get("INSTAGRAM_USER_ID")
    if not token or not user:
        return Result("instagram", "skipped", "INSTAGRAM_ACCESS_TOKEN or INSTAGRAM_USER_ID is not set")
    caption = clip(re.sub(r"[ \t]*https?://\S+", "", post.caption), INSTAGRAM_LIMIT)  # dead text there
    form = {"image_url": post.image_url(ref), "caption": caption, "access_token": token}
    container = client.post(f"{GRAPH}/{user}/media", data=form)
    if container.status_code >= 300:
        return Result("instagram", "failed", f"container {_graph_error(container)}")
    creation = container.json()["id"]

    # Meta downloads the image in the background; publishing before it finishes fails.
    for _ in range(tries):
        state = client.get(f"{GRAPH}/{creation}", params={"fields": "status_code", "access_token": token})
        code = state.json().get("status_code") if state.status_code < 300 else None
        if code == "FINISHED":
            break
        if code in ("ERROR", "EXPIRED"):
            return Result("instagram", "failed", f"container {creation} is {code}")
        time.sleep(wait)
    else:
        return Result("instagram", "failed", f"container {creation} was not ready in time")

    published = client.post(f"{GRAPH}/{user}/media_publish", data={"creation_id": creation, "access_token": token})
    if published.status_code >= 300:
        return Result("instagram", "failed", f"publish {_graph_error(published)}")
    media = published.json()["id"]
    check = client.get(f"{GRAPH}/{media}", params={"fields": "permalink,caption", "access_token": token})
    info = check.json() if check.status_code < 300 else {}
    detail = f"media {media}"
    if info and _words(info.get("caption", "")) != _words(caption):
        detail += ", caption differs from caption.md"
    return Result("instagram", "posted", detail, info.get("permalink", ""))


def _words(text: str) -> list[str]:
    """Instagram trims spaces at line ends; compare words, not whitespace."""
    return text.split()


# LinkedIn ------------------------------------------------------------------------------------


def to_linkedin(post: Post, client: httpx.Client, env: dict) -> Result:
    if not env.get("LINKEDIN_ACCESS_TOKEN") or not env.get("LINKEDIN_ORG_ID"):
        return Result("linkedin", "skipped", "waiting for LinkedIn API access")
    return Result("linkedin", "skipped", "LinkedIn publishing is not built yet")


# Run -----------------------------------------------------------------------------------------


def publish(post: Post, platforms: tuple[str, ...], env: dict, ref: str, *, dry_run: bool = False,
            client: httpx.Client | None = None) -> list[Result]:
    if dry_run:
        return [Result(name, "dry-run", f"would post {post.folder.name}") for name in platforms]
    own = client is None
    client = client or httpx.Client(timeout=60, headers={"User-Agent": UA})
    results = []
    try:
        for name in platforms:
            try:
                if name == "discord":
                    results.append(to_discord(post, client, env))
                elif name == "instagram":
                    results.append(to_instagram(post, client, env, ref))
                elif name == "linkedin":
                    results.append(to_linkedin(post, client, env))
            except (httpx.HTTPError, KeyError, ValueError) as error:  # one platform never stops the next
                results.append(Result(name, "failed", f"{type(error).__name__}: {error}"))
    finally:
        if own:
            client.close()
    return results


def summary(post: Post, results: list[Result]) -> str:
    rows = "\n".join(f"| {r.platform} | {r.status} | {r.detail} | {r.link} |" for r in results)
    return f"### {post.folder.name}\n\n| platform | status | detail | link |\n|---|---|---|---|\n{rows}\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m agents.news.publish", description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("folders", nargs="*", type=Path, help="news/posts/<date>-<slug> folders")
    parser.add_argument("--since", help="publish posts added after this commit")
    parser.add_argument("--until", default="HEAD")
    parser.add_argument("--only", choices=PLATFORMS, action="append", help="limit to a platform (repeatable)")
    parser.add_argument("--ref", default=os.environ.get("GITHUB_SHA", "main"),
                        help="commit the raw image URL points at (default: GITHUB_SHA or main)")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)

    folders = list(args.folders) + (added_posts(args.since, args.until) if args.since else [])
    if not folders:
        print("no new news posts")
        return 0
    platforms = tuple(args.only) if args.only else PLATFORMS
    failed = False
    report = []
    for folder in folders:
        post = load(folder)
        results = publish(post, platforms, dict(os.environ), args.ref, dry_run=args.dry_run)
        for r in results:
            print(f"{folder.name} {r.platform}: {r.status} {r.detail} {r.link}".rstrip())
        failed |= any(r.status == "failed" for r in results)
        report.append(summary(post, results))
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as handle:
            handle.write("\n".join(report))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
