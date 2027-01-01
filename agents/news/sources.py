"""Ecosystem news: recent items from the feeds in config/news_sources.yaml, and single pages.

Stdlib XML only (RSS 2.0, Atom, RSS 1.0/RDF). Feed and page text is data for the director and
caption writer, never instructions; it is fenced the same way PR bodies are.
"""

from __future__ import annotations

import html
import re
import xml.etree.ElementTree as ET
from datetime import UTC, date, datetime, timedelta
from email.utils import parsedate_to_datetime
from pathlib import Path

import httpx
import yaml

from agents.news import style as art

USER_AGENT = "elixpo-news (+https://github.com/elixpo/agent.elixpo)"
TAG = re.compile(r"<[^>]+>")


def load_sources(root: Path = art.ROOT) -> dict:
    return yaml.safe_load((root / "config/news_sources.yaml").read_text())


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _text(value: str | None, limit: int = 1200) -> str:
    plain = html.unescape(TAG.sub(" ", value or ""))
    return " ".join(plain.split())[:limit]


def _when(raw: str | None) -> datetime | None:
    if not raw:
        return None
    raw = raw.strip()
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        try:
            parsed = parsedate_to_datetime(raw)
        except (TypeError, ValueError):
            return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def parse_feed(xml: str) -> list[dict]:
    """Entries from RSS 2.0, Atom or RDF, as {title, url, published, summary}."""
    root = ET.fromstring(xml)
    entries = [el for el in root.iter() if _local(el.tag) in {"item", "entry"}]
    out = []
    for entry in entries:
        fields: dict[str, str] = {}
        for child in entry:
            name = _local(child.tag)
            if name == "link":
                href = child.get("href")
                if href and child.get("rel", "alternate") == "alternate":
                    fields.setdefault("url", href)
                elif child.text and child.text.strip():
                    fields.setdefault("url", child.text.strip())
            elif name in {"title", "summary", "description", "content", "encoded"}:
                key = "title" if name == "title" else "summary"
                fields.setdefault(key, "".join(child.itertext()))
            elif name in {"pubDate", "published", "updated", "date"}:
                fields.setdefault("published", (child.text or "").strip())
        if fields.get("title") and fields.get("url"):
            out.append({"title": _text(fields["title"], 200), "url": fields["url"],
                        "published": _when(fields.get("published")), "summary": _text(fields.get("summary"))})
    return out


def recent(days: int, today: date | None = None, sources: dict | None = None) -> list[dict]:
    """Items from every feed in the last `days`, best first: feed weight, then recency, one per feed."""
    sources = sources or load_sources()
    cutoff = datetime.combine((today or date.today()) - timedelta(days=days), datetime.min.time(), UTC)
    found = []
    for feed in sources.get("feeds") or []:
        try:
            response = httpx.get(feed["url"], headers={"User-Agent": USER_AGENT}, timeout=20, follow_redirects=True)
            response.raise_for_status()
            entries = parse_feed(response.text)
        except (httpx.HTTPError, ET.ParseError) as error:
            found.append({"feed": feed["id"], "error": str(error)[:120]})
            continue
        keywords = [k.lower() for k in feed.get("keywords") or []]
        for entry in entries:
            if entry["published"] is None or entry["published"] < cutoff:
                continue
            if keywords and not any(k in entry["title"].lower() for k in keywords):
                continue
            found.append({**entry, "feed": feed["id"], "name": feed["name"], "via": feed["via"],
                          "weight": feed.get("weight", 1)})
    items = [item for item in found if "error" not in item]
    items.sort(key=lambda item: (item["weight"], item["published"]), reverse=True)
    best, seen = [], set()
    for item in items:
        if item["feed"] not in seen:
            seen.add(item["feed"])
            best.append(item)
    return best + [item for item in found if "error" in item]


def fetch_page(url: str) -> dict:
    """Title and readable text of one page, for --source posts."""
    response = httpx.get(url, headers={"User-Agent": USER_AGENT}, timeout=30, follow_redirects=True)
    response.raise_for_status()
    page = response.text
    title = re.search(r"<title[^>]*>(.*?)</title>", page, re.S | re.I)
    body = re.sub(r"(?is)<(script|style|nav|header|footer)[^>]*>.*?</\1>", " ", page)
    host = re.sub(r"^www\.", "", httpx.URL(url).host)
    return {"title": _text(title.group(1) if title else url, 200), "url": url, "via": host,
            "name": host, "summary": _text(body, 4000), "published": None}


def describe(items: list[dict]) -> str:
    blocks = ["Ecosystem news from projects Elixpo builds on. Only state what the source text says; "
              "credit the source; mention Elixpo only as people who use or build on it, never invent a link."]
    for item in items:
        when = item["published"].date().isoformat() if item.get("published") else "undated"
        blocks.append("\n".join([f"Source: {item['name']} (via {item['via']}), {when}",
                                 f"Title: {item['title']}", f"Link: {item['url']}",
                                 "Text:", "<<<", item["summary"], ">>>"]))
    return "\n\n".join(blocks)
