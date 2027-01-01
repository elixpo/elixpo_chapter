import json
from datetime import date
from types import SimpleNamespace

from agents.news import run


def _post(root, name, **meta):
    folder = root / name
    folder.mkdir(parents=True)
    (folder / "post.json").write_text(json.dumps(meta))


def test_greeted_matches_only_a_greeting_on_that_day(tmp_path):
    _post(tmp_path, "a", kind="roundup", date="2027-01-01")
    _post(tmp_path, "b", kind="greeting", date="2026-12-25")
    assert not run.greeted(tmp_path, date(2027, 1, 1))
    _post(tmp_path, "c", kind="greeting", date="2027-01-01")
    assert run.greeted(tmp_path, date(2027, 1, 1))


def test_occasions_only_is_quiet_on_an_ordinary_day(monkeypatch):
    monkeypatch.setattr(run.art, "occasion_on", lambda day: None)
    decision = run.occasion_greeting(date(2027, 1, 5), None)
    assert decision.kind == "quiet"


def test_occasions_only_greets_once(monkeypatch, tmp_path):
    monkeypatch.setattr(run.art, "occasion_on", lambda day: SimpleNamespace(name="New Year", id="new-year"))
    monkeypatch.setattr(run, "known_posts", lambda worktree: tmp_path)
    decision = run.occasion_greeting(date(2027, 1, 1), None)
    assert (decision.kind, decision.theme) == ("greeting", "new-year")

    _post(tmp_path, "greeting", kind="greeting", date="2027-01-01")
    monkeypatch.setattr(run, "known_posts", lambda worktree: tmp_path)
    assert run.occasion_greeting(date(2027, 1, 1), None).kind == "quiet"
