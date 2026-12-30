import httpx
from agents.news import picks


def _item(repo, number, title, login="someone", kind="User", body="A clear description.", closed="2026-12-20"):
    return {"repository_url": f"https://api.github.com/repos/elixpo/{repo}", "number": number, "title": title,
            "user": {"login": login, "type": kind}, "body": body, "closed_at": closed}


TEAM = {"circuit-overtime"}


def test_housekeeping_is_never_news():
    for title in ["chore: remove the retired Elixpoo review caller", "ci: pin actions", "Bump httpx from 0.27 to 0.28",
                  "README: final GSoC 2027 ideas", "[CHORE] Install Elixpoo v2 project workflows", "fix typo"]:
        assert picks.classify(title) is None, title
    assert picks.classify("release: prepare Crumb v1.9.0")[1] == "release"
    assert picks.classify("feat: export to PNG")[1] == "feature"
    assert picks.classify("fix(security): cap guesses on 2FA codes")[1] == "fix"
    assert picks.classify("[ELIXPO] Add unit tests for renderGraphSVG")[1] == "tests"  # tests before "add"
    assert picks.classify("[ELIXPO] Add accessible dialog semantics")[1] == "feature"
    assert picks.classify('fix: make the "Add to a collection" picker accessible')[1] == "fix"  # prefix wins
    assert picks.classify("feat(a11y)!: accessible canvas")[1] == "feature"


def test_bots_skipped_and_community_ranked_up():
    bot = _item("crumb.elixpo", 1, "feat: something", login="dependabot[bot]", kind="Bot")
    assert picks.score(bot, TEAM) is None
    team_pr = picks.score(_item("crumb.elixpo", 2, "feat: a"), {"someone"})
    community = picks.score(_item("crumb.elixpo", 3, "feat: a"), TEAM)
    assert community[0] > team_pr[0]


def test_rank_caps_each_repo_and_respects_count():
    items = [_item("crumb.elixpo", n, f"feat: thing {n}") for n in range(1, 6)]
    items += [_item("sketch.elixpo", 10, "fix: crash on undo"), _item("blogs.elixpo", 20, "docs: guide")]
    ranked = picks.rank(items, 4, TEAM)
    assert len(ranked) == 4
    assert sum(1 for p in ranked if p["repo"] == "elixpo/crumb.elixpo") == picks.PER_REPO
    assert ranked[0]["kind"] == "feature"
    assert {p["ref"] for p in ranked} >= {"elixpo/sketch.elixpo#10"}


def test_parse_ref():
    assert picks.parse_ref("elixpo/crumb.elixpo#522") == ("elixpo", "crumb.elixpo", 522)


def test_describe_roundup_thanks_everyone(monkeypatch):
    monkeypatch.setattr(picks.httpx, "get", lambda *a, **k: httpx.Response(404))
    prs = [{"repo": "elixpo/a", "number": 1, "title": "feat: x", "author": "ann", "merged": True,
            "url": "https://github.com/elixpo/a/pull/1", "files": ["x.py"], "body": "b" * 2000},
           {"repo": "elixpo/b", "number": 2, "title": "fix: y", "author": "bob", "merged": True,
            "url": "https://github.com/elixpo/b/pull/2", "files": [], "body": "short"}]
    text = picks.describe(prs)
    assert text.startswith("Roundup of 2 merged PRs from 2 repositories, by @ann, @bob.")
    assert "b" * 901 not in text  # bodies trimmed in a roundup
    assert text.count("<<<") == 2


def _pr(repo: str, number: int, author: str = "ann") -> dict:
    return {"repo": repo, "number": number, "title": f"feat: item {number}", "author": author, "merged": True,
            "url": f"https://github.com/{repo}/pull/{number}", "files": ["a.py"], "body": "details"}


def test_describe_includes_repo_description_once_per_repo(monkeypatch):
    calls: list[str] = []
    descriptions = {
        f"{picks.GITHUB}/repos/elixpo/crumb.elixpo": "A local-first notes app",
        f"{picks.GITHUB}/repos/elixpo/sketch.elixpo": "  Collaborative whiteboard  ",
    }

    def fake_get(url, **kwargs):
        calls.append(url)
        return httpx.Response(200, json={"description": descriptions[url]})

    monkeypatch.setattr(picks.httpx, "get", fake_get)
    prs = [_pr("elixpo/crumb.elixpo", 1), _pr("elixpo/crumb.elixpo", 2, "bob"), _pr("elixpo/sketch.elixpo", 3)]
    text = picks.describe(prs)
    assert calls == [f"{picks.GITHUB}/repos/elixpo/crumb.elixpo", f"{picks.GITHUB}/repos/elixpo/sketch.elixpo"]
    assert text.count("What the project is (its own description): A local-first notes app") == 2
    assert "What the project is (its own description): Collaborative whiteboard" in text


def test_describe_skips_missing_or_failed_repo_description(monkeypatch):
    def fake_get(url, **kwargs):
        if url.endswith("/empty"):
            return httpx.Response(200, json={"description": None})
        if url.endswith("/notfound"):
            return httpx.Response(404)
        raise httpx.ConnectError("down")

    monkeypatch.setattr(picks.httpx, "get", fake_get)
    prs = [_pr("elixpo/empty", 1), _pr("elixpo/notfound", 2), _pr("elixpo/down", 3)]
    text = picks.describe(prs)
    assert "What the project is (its own description):" not in text
    assert text.count("<<<") == 3
