"""The news pipeline, end to end and unattended: decide, generate, open a review PR.

    python -m agents.news.run                 # today: decide, make the post, open the review PR
    python -m agents.news.run --no-pr         # everything except git and the PR (news-trials/posts/)
    python -m agents.news.run --date 2026-12-25 --no-pr
    python -m agents.news.run --ref elixpo/crumb.elixpo@v1.9.0   # skip deciding: post this release
    python -m agents.news.run --ref elixpo/agent.elixpo#86       # or this merged PR
    python -m agents.news.run --greeting                         # a greeting for today's festival
    python -m agents.news.run --occasions-only   # only a greeting, and only on an occasion's actual day

Scheduled by .github/workflows/news-draft.yml: a full run once a week (the roundup weekday in
config/news_sources.yaml) and an occasions-only check on the other days, so festivals and birthdays
still get their post on the day without a model call on ordinary days.

Steps:
  1. Worktree: a temporary git worktree on origin/main, so the caller's checkout is never touched.
     Posts already on main or waiting in open `news/*` branches count as posted.
  2. Decide (agents/news/plan.py). A quiet day ends here, at the cost of at most one judge call.
  3. Make the post (trial.make_post): director scene, mai image, Elixpo lockup, caption.
  4. Write news/posts/<date>-<slug>/ with image.jpg, caption.md and post.json.
  5. Commit to news/<date>-<slug>, push, open a PR labelled `news`. Merging it publishes the
     post (the publish workflow); closing it discards it.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from datetime import date
from pathlib import Path

from PIL import Image

from agents.news import plan, trial, watch
from agents.news import style as art

ROOT = art.ROOT
POSTS = Path("news/posts")
JUDGE = DIRECTOR = "openai/gpt-5.4-nano"
IMAGE_QUALITY = 86  # ~400 KB at 1920x1080; the repo keeps every post's image


def git(*args: str, cwd: Path = ROOT, check: bool = True) -> str:
    result = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True)
    if check and result.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)}: {result.stderr.strip()}")
    return result.stdout.strip()


@contextmanager
def main_worktree():
    """A throwaway worktree on origin/main (with the news/* branches fetched)."""
    git("fetch", "--quiet", "origin", "main", "+refs/heads/news/*:refs/remotes/origin/news/*")
    path = Path(tempfile.mkdtemp(prefix="elixpo-news-"))
    git("worktree", "add", "--quiet", "--detach", str(path), "origin/main")
    try:
        yield path
    finally:
        git("worktree", "remove", "--force", str(path), check=False)
        shutil.rmtree(path, ignore_errors=True)


def pending_posts(worktree: Path, into: Path) -> None:
    """Copy post.json from every open news/* branch into `into`, so drafts count as posted."""
    refs = git("for-each-ref", "--format=%(refname:short)", "refs/remotes/origin/news/", cwd=worktree).split()
    for ref in refs:
        for path in git("ls-tree", "-r", "--name-only", ref, "--", str(POSTS), cwd=worktree).split():
            if path.endswith("/post.json"):
                target = into / Path(path).parent.name
                target.mkdir(parents=True, exist_ok=True)
                (target / "post.json").write_text(git("show", f"{ref}:{path}", cwd=worktree))


def known_posts(worktree: Path | None) -> Path:
    """A folder holding every post.json on main and in open drafts (for dedupe and quiet days)."""
    folder = Path(tempfile.mkdtemp(prefix="elixpo-news-posted-"))
    source = (worktree or ROOT) / POSTS
    if source.is_dir():
        for meta in source.glob("*/post.json"):
            (folder / meta.parent.name).mkdir()
            shutil.copy(meta, folder / meta.parent.name / "post.json")
    if worktree is not None:
        pending_posts(worktree, folder)
    return folder


def post_args(decision: plan.Decision, day: date, image_model: str, director: str) -> list[str]:
    """The trial `image` arguments that make this decision's post."""
    args = ["image", "--model", image_model, "--director", director, "--date", day.isoformat()]
    if decision.kind == "greeting":
        args += ["--greeting"]
    elif decision.kind == "roundup":
        args += ["--hot", str(decision.hot), "--since", str(decision.since)]
    elif decision.kind == "announcement":
        args += [f"--{decision.ref_kind}", decision.ref]
    elif decision.kind == "evergreen":
        args += {"issues": ["--issues", "3"], "spotlight": ["--spotlight", decision.ref],
                 "season": ["--season"]}[decision.ref_kind]
    else:
        for url in decision.sources:
            args += ["--source", url]
    if decision.ref:
        repo = decision.ref.split("#")[0].split("@")[0]
        site = next((r.get("site") for r in watch.config()["repos"] if r["repo"] == repo), None)
        if site:
            args += ["--url", site]
    return args


def write_post(folder: Path, day: date, decision: plan.Decision, post: dict) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    Image.open(post["image"]).convert("RGB").save(folder / "image.jpg", quality=IMAGE_QUALITY, optimize=True)
    direction = {k: post["direction"].get(k) for k in ("activity", "project", "scene", "title", "subtitle", "notes")}
    caption = post["caption"]
    (folder / "caption.md").write_text(caption["text"].strip() + "\n")
    news = post["news"]
    meta = {
        "date": day.isoformat(), "status": "draft", "kind": decision.kind, "reason": decision.reason,
        "theme": post["theme"].id, "direction": direction,
        "sources": sorted(set(decision.sources) | set(news.get("sources") or [])),
        "prs": [decision.ref] if decision.ref else [f"{p['repo']}#{p['number']}" for p in news.get("prs") or []],
        "caption_lint": caption["problems"],
        "models": {"image": post["image_result"]["model"], "text": post["direction"].get("director")},
        "image_usage": post["image_result"].get("cost_headers"),
        "prompt": post["prompt"], "reference": post["reference"],
    }
    (folder / "post.json").write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n")
    return folder


def pr_body(folder: Path, branch: str, decision: plan.Decision, meta: dict, caption: str) -> str:
    image = f"https://github.com/elixpo/agent.elixpo/blob/{branch}/{folder.as_posix()}/image.jpg?raw=true"
    lint = "clean" if not meta["caption_lint"] else "; ".join(meta["caption_lint"])
    sources = "\n".join(f"- {s}" for s in meta["sources"] + meta["prs"]) or "- none"
    return f"""A news post drafted by the pipeline (#88). **Merge to publish** to Instagram, LinkedIn and \
Discord; **close to discard**. Edit `caption.md` on this branch before merging if the wording needs work.

![post]({image})

**Why today:** {decision.kind}: {decision.reason}

**Caption** (lint: {lint})

> {caption.strip().replace(chr(10), chr(10) + '> ')}

**Scene:** {meta['direction']['activity']}: {meta['direction']['scene'] or '(default)'}

**Sources**
{sources}

Check before merging: spelling on the image, facts in the caption match the sources, one panda with \
the E badge.
"""


def open_pr(worktree: Path, folder: Path, branch: str, title: str, body: str) -> str:
    git("switch", "--quiet", "-c", branch, cwd=worktree)
    git("add", str(folder), cwd=worktree)
    git("commit", "--quiet", "-m", f"news: {title}", cwd=worktree)
    git("push", "--quiet", "-u", "origin", branch, cwd=worktree)
    created = subprocess.run(["gh", "pr", "create", "--repo", "elixpo/agent.elixpo", "--base", "main",
                              "--head", branch, "--title", f"news: {title}", "--body", body, "--label", "news"],
                             cwd=worktree, capture_output=True, text=True)
    if created.returncode != 0 and "label" in created.stderr:
        subprocess.run(["gh", "label", "create", "news", "--repo", "elixpo/agent.elixpo", "--color", "F0A04B",
                        "--description", "Social post drafted by the news pipeline"], capture_output=True)
        created = subprocess.run(["gh", "pr", "create", "--repo", "elixpo/agent.elixpo", "--base", "main",
                                  "--head", branch, "--title", f"news: {title}", "--body", body, "--label", "news"],
                                 cwd=worktree, capture_output=True, text=True)
    if created.returncode != 0:
        raise RuntimeError(f"gh pr create: {created.stderr.strip()}")
    return created.stdout.strip()


def chosen(ref: str) -> plan.Decision:
    """A decision picked by hand: owner/repo@tag is a release, owner/repo#N a merged PR."""
    if "@" in ref:
        return plan.Decision("announcement", f"chosen by hand: release {ref}", ref=ref, ref_kind="release")
    if "#" in ref and ref.rsplit("#", 1)[1].isdigit():
        return plan.Decision("announcement", f"chosen by hand: {ref}", ref=ref, ref_kind="pr")
    raise SystemExit(f"--ref must be owner/repo@tag or owner/repo#N, not {ref!r}")


def festival_greeting(day: date) -> plan.Decision:
    """A greeting for the festival whose window covers `day` (its lead-in days count)."""
    theme = art.theme_for(day)
    if theme.kind == "season":
        raise SystemExit(f"--greeting: no festival around {day}; it's {theme.name}")
    return plan.Decision("greeting", f"chosen by hand: {theme.name} greeting", theme=theme.id)


def greeted(posts: Path, day: date) -> bool:
    """True when a greeting for `day` is already on main or waiting in an open news/* draft."""
    for meta in posts.glob("*/post.json"):
        try:
            data = json.loads(meta.read_text())
        except (OSError, json.JSONDecodeError):
            continue
        if data.get("kind") == "greeting" and data.get("date") == day.isoformat():
            return True
    return False


def occasion_greeting(day: date, worktree: Path | None) -> plan.Decision:
    """A greeting when `day` is an occasion's actual day and none was drafted yet; else a quiet day."""
    occasion = art.occasion_on(day)
    if occasion is None:
        return plan.Decision("quiet", "occasions only: no occasion today")
    posted_dir = known_posts(worktree)
    try:
        if greeted(posted_dir, day):
            return plan.Decision("quiet", f"occasions only: {occasion.name} greeting already drafted")
    finally:
        shutil.rmtree(posted_dir, ignore_errors=True)
    return plan.Decision("greeting", f"today is {occasion.name}", theme=occasion.id)


def run(day: date, *, open_pull_request: bool, judge_model: str, director: str, image_model: str,
        ref: str = "", greeting: bool = False, occasions_only: bool = False) -> int:
    with main_worktree() if open_pull_request else _no_worktree() as worktree:
        if greeting:
            decision = festival_greeting(day)
        elif occasions_only:
            decision = occasion_greeting(day, worktree)
        elif ref:
            decision = chosen(ref)
        else:
            posted_dir = known_posts(worktree)
            try:
                trial._check_free("text", judge_model, False)

                def chat(system: str, user: str) -> str:
                    return trial._chat(judge_model, system, user, 120, json_mode=True)[0]

                decision = plan.decide(day, chat, posts_dir=posted_dir)
            finally:
                shutil.rmtree(posted_dir, ignore_errors=True)
        print(f"{day}: {decision.kind}: {decision.reason}")
        if decision.kind == "quiet":
            return 0

        args = trial.build_parser().parse_args(post_args(decision, day, image_model, director))
        post = trial.make_post(args)
        title = post["direction"].get("title") or decision.kind
        slug = trial._slug(title)[:40].strip("-.") or decision.kind
        rel = POSTS / f"{day.isoformat()}-{slug}"
        base = worktree if worktree is not None else ROOT / "news-trials"  # local runs stay gitignored
        folder = write_post(base / rel, day, decision, post)
        meta = json.loads((folder / "post.json").read_text())
        print(f"post: {folder}")
        print(f"caption ({'clean' if not meta['caption_lint'] else '; '.join(meta['caption_lint'])}):\n"
              f"{post['caption']['text']}")
        if not open_pull_request:
            return 0
        branch = f"news/{day.isoformat()}-{slug}"
        url = open_pr(worktree, rel, branch, title, pr_body(rel, branch, decision, meta, post["caption"]["text"]))
        print(f"review PR: {url}")
        return 0


@contextmanager
def _no_worktree():
    yield None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m agents.news.run", description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--date", help="YYYY-MM-DD; default today")
    parser.add_argument("--no-pr", action="store_true", help="write the post locally; no branch, push or PR")
    parser.add_argument("--ref", default="", help="skip deciding and post this: owner/repo@tag or owner/repo#N")
    parser.add_argument("--greeting", action="store_true", help="skip deciding: a greeting for today's festival")
    parser.add_argument("--occasions-only", action="store_true",
                        help="post only on an occasion's actual day (a greeting); otherwise a quiet day, no model call")
    parser.add_argument("--judge", default=JUDGE)
    parser.add_argument("--director", default=DIRECTOR)
    parser.add_argument("--image-model", default=trial.DEFAULT_IMAGE_MODEL)
    args = parser.parse_args(argv)
    day = date.fromisoformat(args.date) if args.date else date.today()
    return run(day, open_pull_request=not args.no_pr, judge_model=args.judge, director=args.director,
               image_model=args.image_model, ref=args.ref, greeting=args.greeting,
               occasions_only=args.occasions_only)


if __name__ == "__main__":
    sys.exit(main())
