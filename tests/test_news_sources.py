from datetime import date

from agents.news import picks, sources
from agents.news import style as art
from agents.news.trial import KIND_GUIDE, _clause, check_direction, director_prompt

RSS = """<rss><channel><item><title>Python 3.16.0a3 &amp; more</title><link>https://python.org/a</link>
<pubDate>Mon, 15 Dec 2026 10:00:00 GMT</pubDate>
<description>&lt;p&gt;Alpha &lt;b&gt;three&lt;/b&gt;&lt;/p&gt;</description>
</item></channel></rss>"""
ATOM = """<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Rust 1.99</title>
<link rel="alternate" href="https://blog.rust-lang.org/x"/><updated>2026-12-18T00:00:00Z</updated>
<summary>Stable.</summary></entry></feed>"""
RDF = """<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/"
xmlns:dc="http://purl.org/dc/elements/1.1/"><item><title>Debian 14 released</title>
<link>https://debian.org/News/x</link><dc:date>2026-12-20</dc:date></item></rdf:RDF>"""


def test_parse_rss_atom_rdf():
    rss, atom, rdf = sources.parse_feed(RSS), sources.parse_feed(ATOM), sources.parse_feed(RDF)
    assert rss[0]["title"] == "Python 3.16.0a3 & more" and rss[0]["summary"] == "Alpha three"
    assert rss[0]["published"].date() == date(2026, 12, 15)
    assert atom[0]["url"] == "https://blog.rust-lang.org/x"
    assert rdf[0]["published"].date() == date(2026, 12, 20)


def test_ecosystem_text_credits_and_fences():
    item = {**sources.parse_feed(ATOM)[0], "name": "Rust Blog", "via": "rust-lang.org"}
    text = sources.describe([item])
    assert "via rust-lang.org" in text and "<<<\nStable.\n>>>" in text and "never invent" in text


def test_every_source_feed_is_complete():
    for feed in sources.load_sources()["feeds"]:
        assert {"id", "name", "via", "weight", "url"} <= set(feed), feed


def test_subtitle_never_ends_mid_phrase():
    text = "Four merged PRs add a Doctor squad, shared TTL cache, and accessibility improvements for everyone"
    assert _clause(text, 80) == "Four merged PRs add a Doctor squad, shared TTL cache"
    assert _clause("one very long phrase without any break at all " * 3, 80) == ""
    assert _clause("short", 80) == "short"


def test_greeting_may_name_the_occasion_but_news_may_not():
    style = art.load_style()
    diwali = art.theme_by_id("diwali")
    answer = {"activity": art.DEFAULT_ACTIVITY, "project": None, "scene": "Lumi lights a row of clay lamps",
              "title": "Happy Diwali", "subtitle": "Light and warmth from all of us", "notes": []}
    assert check_direction(answer, diwali, style, "greeting") == []
    assert any("occasion" in p for p in check_direction(answer, diwali, style, "pr"))


def test_director_prompt_follows_the_post_kind():
    style = art.load_style()
    winter = art.theme_by_id("christmas")
    system, user = director_prompt({"kind": "roundup", "text": "Roundup. ..."}, winter, style)
    assert KIND_GUIDE["roundup"] in system and "must not mention it" in user
    system, user = director_prompt({"kind": "greeting", "text": "Greeting post"}, winter, style)
    assert KIND_GUIDE["greeting"] in system and user.startswith("Occasion: Christmas")
    assert "newspaper-bench" in director_prompt({"kind": "ecosystem", "text": "x"}, winter, style)[0]


def test_roundup_totals_are_the_whole_window():
    def item(login, repo, kind="User"):
        return {"user": {"login": login, "type": kind}, "repository_url": f"https://api.github.com/repos/elixpo/{repo}"}
    items = [item("Circuit-Overtime", "a"), item("ann", "a"), item("bob", "b"), item("ann", "c"),
             item("dependabot[bot]", "a", "Bot")]
    totals = picks.stats(items, 7)
    assert totals == {"days": 7, "merged": 4, "contributors": 3, "community": 2, "repos": 3}
    assert picks.describe([], totals).startswith("Roundup. In the last 7 days the Elixpo org merged 4 PRs")
