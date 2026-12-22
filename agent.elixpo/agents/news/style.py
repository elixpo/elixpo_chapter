"""Pick a post's theme from config/festivals.yaml and build its image prompt from config/art_style.yaml."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parents[2]


@dataclass(frozen=True)
class Theme:
    id: str
    name: str
    kind: str  # "birthday", "festival", "elixpo" or "season"
    greeting: str = ""
    person: str = ""
    url: str = ""


def load_calendar(root: Path = ROOT) -> dict[str, Any]:
    return yaml.safe_load((root / "config/festivals.yaml").read_text())


def load_style(root: Path = ROOT) -> dict[str, Any]:
    return yaml.safe_load((root / "config/art_style.yaml").read_text())


def _windows(festival: dict, year: int, defaults: dict) -> list[tuple[date, date, date, date]]:
    """(window start, window end, first day, last day) for each occurrence near `year`."""
    before = festival.get("before", defaults.get("before", 0))
    after = festival.get("after", defaults.get("after", 0))
    spans: list[tuple[date, date]] = []
    if festival.get("every_year"):
        month, day = (int(part) for part in str(festival["every_year"]).split("-"))
        spans = [(date(y, month, day), date(y, month, day)) for y in (year - 1, year, year + 1)]
    for item in festival.get("dates") or []:
        start = item["start"] if isinstance(item["start"], date) else date.fromisoformat(str(item["start"]))
        end_raw = item.get("end", item["start"])
        end = end_raw if isinstance(end_raw, date) else date.fromisoformat(str(end_raw))
        spans.append((start, end))
    return [(start - timedelta(days=before), end + timedelta(days=after), start, end) for start, end in spans]


def theme_for(day: date, calendar: dict[str, Any] | None = None) -> Theme:
    """Birthday on the day itself, else the nearest active festival or event, else the season."""
    calendar = calendar or load_calendar()
    for person in calendar.get("birthdays") or []:
        if str(person["date"]) == day.strftime("%m-%d"):
            return Theme("birthday", f"{person['name']}'s birthday", "birthday",
                         greeting=f"Happy birthday, {person['name']}", person=person["name"],
                         url=person.get("url") or "")
    defaults = calendar.get("defaults") or {}
    best: tuple[int, dict] | None = None
    for festival in calendar.get("festivals") or []:
        for window_start, window_end, first, last in _windows(festival, day.year, defaults):
            if window_start <= day <= window_end:
                distance = 0 if first <= day <= last else min(abs((day - first).days), abs((day - last).days))
                if best is None or distance < best[0]:
                    best = (distance, festival)
    if best is not None:
        festival = best[1]
        return Theme(festival["id"], festival["name"], festival.get("kind", "festival"),
                     greeting=festival.get("greeting", ""))
    for season in calendar.get("seasons") or []:
        if day.month in season["months"]:
            return Theme(season["id"], season["name"], "season")
    raise ValueError(f"no season covers month {day.month}")


def occasion_on(day: date, calendar: dict[str, Any] | None = None) -> Theme | None:
    """The occasion whose actual day is today (not its lead-in window): a birthday, a festival's
    first day, or an Elixpo event's first day. None on ordinary days."""
    calendar = calendar or load_calendar()
    theme = theme_for(day, calendar)
    if theme.kind == "birthday":
        return theme
    if theme.kind == "season":
        return None
    festival = next(f for f in calendar.get("festivals") or [] if f["id"] == theme.id)
    for _, _, first, _ in _windows(festival, day.year, {}):
        if first == day:
            return theme
    return None


def season_for(day: date, calendar: dict[str, Any] | None = None) -> str:
    calendar = calendar or load_calendar()
    return next(season["id"] for season in calendar["seasons"] if day.month in season["months"])


def reference_for(theme: Theme, day: date, style: dict | None = None) -> str:
    """Repo path of the reference image: the theme's own, else its season's, else the default."""
    refs = (style or load_style())["references"]
    return refs.get(theme.id) or refs.get(season_for(day)) or refs["default"]


def theme_by_id(theme_id: str, calendar: dict[str, Any] | None = None) -> Theme:
    calendar = calendar or load_calendar()
    if theme_id == "birthday":
        return Theme("birthday", "Birthday", "birthday", greeting="Happy birthday")
    for festival in calendar.get("festivals") or []:
        if festival["id"] == theme_id:
            return Theme(theme_id, festival["name"], festival.get("kind", "festival"), festival.get("greeting", ""))
    for season in calendar.get("seasons") or []:
        if season["id"] == theme_id:
            return Theme(theme_id, season["name"], "season")
    raise ValueError(f"unknown theme {theme_id!r}")


DEFAULT_ACTIVITY = "cosy-outdoors"


def activities_for(theme: Theme, style: dict | None = None) -> dict[str, dict]:
    """Activities allowed for this theme: no `themes` list means any; otherwise an id or kind must match."""
    style = style or load_style()
    return {
        name: activity for name, activity in style["activities"].items()
        if not activity.get("themes") or {theme.id, theme.kind} & set(activity["themes"])
    }


def _quoted(text: str) -> str:
    return '"' + " ".join(text.replace('"', "'").split()) + '"'


def lettering_clause(style: dict, title: str = "", subtitle: str = "", notes: list[str] | tuple = (),
                     url: str = "") -> str:
    """What the model letters into the scene (mode `model`), or the no-text rule otherwise."""
    cfg = style["lettering"]
    if cfg["mode"] != "model":
        return f"{style['base']['lettering_rule']}."
    url = url or cfg["url"]
    parts = []
    if title:
        parts.append(f"a curved parchment ribbon banner across the top centre, lettered {_quoted(title)}")
    if subtitle:
        parts.append(f"just below the ribbon, in smaller lettering, {_quoted(subtitle)}")
    for side, note in zip(("left", "right"), notes, strict=False):
        parts.append(f"a small wooden sign on the {side} edge, lettered {_quoted(note)}")
    parts.append(f"small neat lettering in the bottom-right corner, {_quoted(url)}")
    return (f"Text in the picture: {'; '.join(parts)}. All lettering in {' '.join(cfg['style'].split())}, "
            "spelled exactly as quoted, every letter clear. No other words anywhere, not even on screens, "
            "books or boxes; the only other lettering is the white E on Lumi's badge. Leave the bottom-left "
            "corner plain.")


def image_prompt(theme: Theme, *, project: str | None = None, scene: str = "", activity: str | None = None,
                 style: dict | None = None, title: str = "", subtitle: str = "",
                 notes: list[str] | tuple = (), url: str = "") -> str:
    """The full image prompt: base style, theme, activity, project motif, then the news scene."""
    style = style or load_style()
    base = style["base"]
    art = style["themes"][theme.id]
    activity = activity or DEFAULT_ACTIVITY
    allowed = activities_for(theme, style)
    if activity not in allowed:
        raise ValueError(f"activity {activity!r} does not fit theme {theme.id!r}; pick one of {sorted(allowed)}")
    if activity == DEFAULT_ACTIVITY:
        setting = f"Setting: {art['scene']}."
        around = f"Around her: {', '.join(art['props'])}."
    else:
        act = allowed[activity]
        setting = f"Setting: {act['setting']}, dressed up for {theme.name} with a few touches of: {art['scene']}."
        around = f"Around her: {', '.join(act['props'])}, plus one or two of {', '.join(art['props'])}."
    # Most important first: some models read only the start of a long prompt.
    parts = [f"{base['medium']}, {base['format']}.", f"{base['mascot']} Outfit: {art['outfit']}."]
    if scene:
        words = scene.split()
        parts.append(f"The moment: {' '.join(words[:style['scene']['max_words']])}.")
    if project:
        motif = style["projects"][project]
        parts.append(f"In this picture: {motif['motif']}, with touches of {motif['color']}.")
    parts += [
        f"{setting} {around} Small friends: {', '.join(art['friends'])}.",
        f"Palette: {', '.join(art['palette'])}. Background: {base['background']}.",
        f"Composition: {base['composition']}.",
        f"Lighting: {base['lighting']}. Mood: {art['mood']}.",
    ]
    if art.get("notes"):
        parts.append(" ".join(str(art["notes"]).split()))
    parts += [lettering_clause(style, title, subtitle, notes, url), f"Avoid: {base['avoid']}."]
    return " ".join(" ".join(part.split()) for part in parts)
