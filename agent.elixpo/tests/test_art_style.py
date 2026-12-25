"""config/art_style.yaml must cover every season, festival, Elixpo event and birthday."""

from __future__ import annotations

from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
STYLE = yaml.safe_load((ROOT / "config/art_style.yaml").read_text())
CALENDAR = yaml.safe_load((ROOT / "config/festivals.yaml").read_text())
FIELDS = {"palette", "scene", "props", "outfit", "friends", "mood"}


def test_every_calendar_entry_has_a_theme() -> None:
    wanted = {item["id"] for item in CALENDAR["festivals"]} | {item["id"] for item in CALENDAR["seasons"]}
    if CALENDAR.get("birthdays"):
        wanted.add("birthday")
    assert wanted <= set(STYLE["themes"]), sorted(wanted - set(STYLE["themes"]))


def test_every_theme_is_complete() -> None:
    for name, theme in STYLE["themes"].items():
        assert FIELDS <= set(theme), (name, sorted(FIELDS - set(theme)))
        assert 3 <= len(theme["palette"]) <= 5, name


def test_seasons_cover_every_month_once() -> None:
    months = [month for season in CALENDAR["seasons"] for month in season["months"]]
    assert sorted(months) == list(range(1, 13))


def test_text_and_logo_are_never_left_to_the_model() -> None:
    assert STYLE["lettering"]["mode"] in {"overlay", "model"}
    assert "only lettering" in STYLE["base"]["lettering_rule"]
    assert "bottom-left corner" in STYLE["base"]["composition"]  # kept plain for the lockup
    # Naming text in the avoid list makes models draw it; the lettering rule says it positively.
    assert not any(word in STYLE["base"]["avoid"] for word in ("letters", "words", "logo", "URL"))
    for path in STYLE["references"].values():
        assert (ROOT / path).is_file(), path
    assert "#Elixpo" in STYLE["caption"]["hashtags"]["always"]


def test_lumi_keeps_her_locked_identity() -> None:
    mascot = STYLE["base"]["mascot"]
    for required in ("she/her", "#FF5D68", "#DC3C32", "letter E", "panda"):
        assert required in mascot, required
    dark = ("navy", "midnight", "black background")
    for name, theme in STYLE["themes"].items():
        assert not any(word in " ".join(theme["palette"]).lower() for word in dark), name
