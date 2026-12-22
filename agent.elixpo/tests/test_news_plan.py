import json
from datetime import date

import pytest
from agents.news import plan, watch
from agents.news import style as art

CFG = {"announce_labels": ["announce"], "skip_labels": ["no-announce"], "size_check_from": 5, "min_score": 7}
SCHEDULE = {"roundup_weekday": "friday", "roundup_days": 7, "roundup_highlights": 4, "roundup_min_merged": 5,
            "ecosystem_days": 4, "judge_max_items": 10, "ecosystem_min_score": 7, "announcement_min_score": 7,
            "max_quiet_days": 3, "relaxed_min_score": 5}


def test_only_minor_and_major_releases_are_news():
    assert watch.release_score("v1.9.0", "v1.8.2") == 6
    assert watch.release_score("v2.0.0", "v1.9.0") == 8
    assert watch.release_score("v1.8.2", "v1.8.1") == 0
    assert watch.release_score("nightly-2026-12-21", None) == 0


def _pr(title, labels=(), login="someone"):
    return {"title": title, "body": "Described.", "labels": [{"name": n} for n in labels],
            "user": {"login": login, "type": "User"}}


def test_pr_rules():
    gsoc_repo, plain = {"gsoc": True}, {"gsoc": False}
    team = {"circuit-overtime"}
    assert watch.pr_score(_pr("fix: crash", ["announce"]), plain, CFG, team) == 10  # maintainer override
    assert watch.pr_score(_pr("feat: big thing", ["no-announce"]), gsoc_repo, CFG, team) == 0
    assert watch.pr_score(_pr("fix: crash on undo"), gsoc_repo, CFG, team) == 0  # fixes go to the roundup
    labelled = watch.pr_score(_pr("feat: OT editing", ["gsoc-2027"]), gsoc_repo, CFG, team)
    unlabelled = watch.pr_score(_pr("feat: OT editing"), plain, CFG, team)
    assert labelled == unlabelled + 3


def test_occasion_on_its_actual_day_only():
    assert art.occasion_on(date(2026, 12, 25)).id == "christmas"
    assert art.occasion_on(date(2026, 12, 22)) is None  # inside the window, not the day
    assert art.occasion_on(date(2027, 1, 5)).kind == "birthday"
    assert art.occasion_on(date(2027, 1, 18)).id == "gsoc-org-applications"
    assert art.occasion_on(date(2027, 1, 19)) is None
    assert art.occasion_on(date(2027, 6, 1)) is None


def _stub(monkeypatch, announcements=(), merged=0, eco=()):
    monkeypatch.setattr(plan.watch, "config", lambda: {"days": 3})
    monkeypatch.setattr(plan.watch, "announcements", lambda *a, **k: list(announcements))
    monkeypatch.setattr(plan.picks, "hot_picks", lambda *a, **k: (
        [{"ref": "elixpo/a#1"}] if merged else [], {"merged": merged}))
    monkeypatch.setattr(plan, "ecosystem_candidates", lambda *a, **k: list(eco))


def _chat(pick, score):
    return lambda system, user: json.dumps({"scores": [{"index": 0, "score": score, "reason": "r"}], "pick": pick})


CANDIDATE = {"type": "release", "ref": "elixpo/crumb.elixpo@v1.9.0", "repo": "elixpo/crumb.elixpo", "gsoc": True,
             "title": "Crumb v1.9.0", "body": "notes", "author": "a", "score": 7}
ECO = {"name": "Python Insider", "title": "Python 3.16.0", "summary": "stable", "published": None,
       "url": "https://python.org/x"}


def _recent_post(posts_dir, day="2027-02-08"):
    (posts_dir / f"{day}-x").mkdir()
    (posts_dir / f"{day}-x/post.json").write_text("{}")


def test_decision_order(monkeypatch, tmp_path):
    friday, tuesday = date(2027, 2, 12), date(2027, 2, 9)
    _recent_post(tmp_path, "2027-02-11")
    _stub(monkeypatch, [CANDIDATE], merged=20, eco=[ECO])
    assert plan.decide(date(2026, 12, 25), _chat(0, 9), schedule=SCHEDULE, posts_dir=tmp_path).kind == "greeting"
    first = plan.decide(friday, _chat(0, 9), schedule=SCHEDULE, posts_dir=tmp_path)
    assert (first.kind, first.ref, first.ref_kind) == ("announcement", CANDIDATE["ref"], "release")
    _stub(monkeypatch, [], merged=20, eco=[ECO])
    assert plan.decide(friday, _chat(0, 9), schedule=SCHEDULE, posts_dir=tmp_path).kind == "roundup"
    eco = plan.decide(tuesday, _chat(0, 9), schedule=SCHEDULE, posts_dir=tmp_path)
    assert eco.kind == "ecosystem" and eco.sources == [ECO["url"]]
    assert plan.decide(tuesday, _chat(0, 5), schedule=SCHEDULE, posts_dir=tmp_path).kind == "quiet"
    _stub(monkeypatch)
    assert plan.decide(tuesday, None, schedule=SCHEDULE, posts_dir=tmp_path).kind == "quiet"


@pytest.mark.parametrize("reply", ["not json", '{"pick": 7, "scores": []}', '{"pick": "0", "scores": []}'])
def test_judge_cannot_pick_outside_the_list(reply):
    assert plan.judge([ECO], lambda s, u: reply, 7)["pick"] is None


def test_posted_links_are_never_picked_again(tmp_path):
    (tmp_path / "2026-12-20-python").mkdir()
    (tmp_path / "2026-12-20-python/post.json").write_text(json.dumps(
        {"sources": ["https://python.org/x"], "prs": ["elixpo/a#1"]}))
    assert plan.posted(tmp_path) == {"https://python.org/x", "elixpo/a#1"}


def test_overdue_lowers_the_bar_instead_of_going_silent(monkeypatch, tmp_path):
    tuesday = date(2027, 2, 9)
    _recent_post(tmp_path, "2027-02-08")
    _stub(monkeypatch, eco=[ECO])
    assert plan.decide(tuesday, _chat(None, 5), schedule=SCHEDULE, posts_dir=tmp_path).kind == "quiet"
    late = date(2027, 2, 11)  # 3 quiet days
    relaxed = plan.decide(late, _chat(None, 5), schedule=SCHEDULE, posts_dir=tmp_path)
    assert relaxed.kind == "ecosystem" and "relaxed" in relaxed.reason
    _stub(monkeypatch, merged=2)
    assert plan.decide(late, _chat(None, 2), schedule=SCHEDULE, posts_dir=tmp_path).kind == "roundup"
    _stub(monkeypatch)
    monkeypatch.setattr(plan.evergreen, "good_first_issues", lambda repos: [{"url": "https://github.com/i/1"}])
    monkeypatch.setattr(plan.watch, "config", lambda: {"days": 3, "repos": [{"repo": "elixpo/crumb.elixpo",
                                                                           "gsoc": True}]})
    kinds = {plan.decide(date(2027, 2, 11 + n), None, schedule=SCHEDULE, posts_dir=tmp_path).ref_kind
             for n in range(3)}
    assert kinds == {"issues", "spotlight", "season"}  # rotates day by day


def test_last_post(tmp_path):
    assert plan.last_post(tmp_path) is None
    _recent_post(tmp_path, "2027-02-08")
    _recent_post(tmp_path, "2027-02-10")
    assert plan.last_post(tmp_path) == date(2027, 2, 10)


def test_a_hand_picked_ref_skips_deciding():
    import pytest
    from agents.news.run import chosen

    release = chosen("elixpo/crumb.elixpo@v1.9.0")
    assert (release.kind, release.ref_kind, release.ref) == ("announcement", "release", "elixpo/crumb.elixpo@v1.9.0")
    assert chosen("elixpo/agent.elixpo#86").ref_kind == "pr"
    with pytest.raises(SystemExit):
        chosen("crumb")


def test_greeting_by_hand_needs_a_festival():
    from datetime import date

    import pytest
    from agents.news.run import festival_greeting

    assert festival_greeting(date(2026, 12, 22)).theme == "christmas"
    with pytest.raises(SystemExit):
        festival_greeting(date(2026, 7, 15))
