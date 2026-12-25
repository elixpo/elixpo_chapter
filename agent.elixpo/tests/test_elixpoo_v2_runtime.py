from __future__ import annotations

import asyncio
import json

from agents.elixpoo_v2 import __main__ as cli
from lib.config import FollowupSettings, ProjectSettings


def test_empty_numeric_settings_fall_back_to_defaults(monkeypatch) -> None:
    # Actions passes unset variables as empty strings, always on fork pull requests.
    monkeypatch.setenv("ELIXPO_GITHUB_PROJECT_NUMBER", "")
    monkeypatch.setenv("ELIXPO_FOLLOWUP_TTL_DAYS", "")
    assert ProjectSettings().number == 0
    assert FollowupSettings().ttl_days == 360
    monkeypatch.setenv("ELIXPO_GITHUB_PROJECT_NUMBER", "7")
    assert ProjectSettings().number == 7


def _pull(head: str, base: str = "elixpo/agent.elixpo") -> dict:
    return {"pull_request": {"head": {"repo": {"full_name": head}}, "base": {"repo": {"full_name": base}}}}


def test_from_fork_only_for_pull_requests_from_another_repository() -> None:
    assert cli._from_fork(_pull("someone/agent.elixpo"))
    assert not cli._from_fork(_pull("elixpo/agent.elixpo"))
    assert not cli._from_fork({"issue": {"number": 1}})
    assert not cli._from_fork({})


def _run_without_credentials(monkeypatch, tmp_path, event: dict) -> int:
    from lib.config import settings

    path = tmp_path / "event.json"
    path.write_text(json.dumps(event))
    monkeypatch.setenv("GITHUB_EVENT_PATH", str(path))
    monkeypatch.setattr(settings.github, "token", "")
    monkeypatch.setattr(settings.pollinations, "api_key", "")
    return asyncio.run(cli._run("mention"))


def test_fork_run_without_credentials_skips_cleanly(monkeypatch, tmp_path, capsys) -> None:
    assert _run_without_credentials(monkeypatch, tmp_path, _pull("someone/agent.elixpo")) == 0
    last = capsys.readouterr().out.strip().splitlines()[-1]
    assert json.loads(last)["status"] == "skipped"


def test_same_repository_run_without_credentials_still_fails(monkeypatch, tmp_path) -> None:
    assert _run_without_credentials(monkeypatch, tmp_path, _pull("elixpo/agent.elixpo")) == 1
