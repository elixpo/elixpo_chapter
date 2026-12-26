import json
import subprocess
from pathlib import Path

import httpx
from agents.news import publish as pub


def _post(tmp_path: Path, caption: str = "Lumi ships a thing.\n\n#elixpo #opensource") -> pub.Post:
    folder = tmp_path / "news/posts/2026-12-25-a-thing"
    folder.mkdir(parents=True)
    (folder / "image.jpg").write_bytes(b"\xff\xd8\xff\xd9")
    (folder / "caption.md").write_text(caption + "\n")
    (folder / "post.json").write_text(json.dumps({"date": "2026-12-25"}))
    return pub.load(folder)


def _client(handler) -> httpx.Client:
    return httpx.Client(transport=httpx.MockTransport(handler))


def test_discord_card_puts_the_photo_first_then_the_story(tmp_path):
    post = _post(tmp_path, "Hey all, Merry Christmas in advance! ☕\n\nThis week Crumb got cosier. It reads better.\n\n"
                           "A big thank you to ann on GitHub.\n\n#Elixpo #OpenSource")
    post.meta.update({"kind": "announcement", "date": "2026-12-22", "prs": ["elixpo/crumb.elixpo@v1.9.0"],
                      "direction": {"title": "Crumb v1.9.0"},
                      "sources": ["https://github.com/elixpo/crumb.elixpo/releases/tag/v1.9.0"]})
    card = pub.discord_card(post)
    photo, article = card["embeds"]
    assert card["content"] == "" and card["allowed_mentions"] == {"parse": []}
    assert photo["image"]["url"] == "attachment://image.jpg"
    assert photo["author"]["name"] == "📰 Elixpo News · Release · 22 Dec 2026"
    assert article["title"] == "Crumb v1.9.0"
    assert article["url"] == "https://github.com/elixpo/crumb.elixpo/releases/tag/v1.9.0"
    assert article["description"] == (
        "*Hey all, Merry Christmas in advance! ☕*\n\nThis week Crumb got cosier. It reads better.\n\n"
        "🙌 A big thank you to ann on GitHub.\n\n"
        "**Read more:** <https://github.com/elixpo/crumb.elixpo/releases/tag/v1.9.0>")
    assert photo["color"] == article["color"]


def test_a_merged_pr_is_not_called_a_release(tmp_path):
    post = _post(tmp_path, "Hey all.\n\nElixpoo got a check-up.")
    post.meta.update({"kind": "announcement", "date": "2026-12-22", "prs": ["elixpo/agent.elixpo#86"]})
    parts = pub.news_parts(post)
    assert parts["byline"] == "Elixpo News · Just merged · 22 Dec 2026"
    assert parts["links"] == ["https://github.com/elixpo/agent.elixpo/pull/86"]


def test_an_old_one_block_caption_is_split_into_lines(tmp_path):
    post = _post(tmp_path, "Snow and shipping. ☕\nCrumb adds a panel. It is faster. Thanks to ann. "
                           "https://example.com/x #Elixpo")
    parts = pub.news_parts(post)
    assert parts["lede"] == "Snow and shipping. ☕"
    assert parts["body"] == ["Crumb adds a panel.", "It is faster."]
    assert parts["thanks"] == ["Thanks to ann."] and parts["links"] == ["https://example.com/x"]


def test_missing_secrets_skip_every_platform(tmp_path):
    post = _post(tmp_path)
    results = pub.publish(post, pub.PLATFORMS, {}, "main", client=_client(lambda r: httpx.Response(500)))
    assert [r.status for r in results] == ["skipped", "skipped", "skipped"]


def test_discord_posts_as_lumi_and_publishes_to_followers(tmp_path):
    post, calls = _post(tmp_path), []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        assert request.headers["Authorization"] == "Bot t"  # the bot itself, never a webhook
        if "crosspost" in request.url.path:
            return httpx.Response(200, json={})
        assert request.url.path == f"/api/v10/channels/{pub.ANNOUNCEMENTS}/messages"
        assert b'"parse": []' in request.content  # no pings
        return httpx.Response(200, json={"id": "9", "channel_id": pub.ANNOUNCEMENTS})

    result = pub.to_discord(post, _client(handler), {"DISCORD_BOT_TOKEN": "t"})
    assert result.status == "posted" and "published to followers" in result.detail
    assert result.link == f"https://discord.com/channels/{pub.GUILD}/{pub.ANNOUNCEMENTS}/9"
    assert len(calls) == 2


def test_instagram_waits_for_the_container_then_publishes(tmp_path, monkeypatch):
    post, seen = _post(tmp_path), []
    states = iter(["IN_PROGRESS", "FINISHED"])

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        seen.append((request.method, path))
        if path.endswith("/123/media"):
            form = httpx.QueryParams(request.content.decode())
            assert form["image_url"].startswith("https://raw.githubusercontent.com/elixpo/agent.elixpo/abc/news/posts/")
            assert form["access_token"] == "tok"
            return httpx.Response(200, json={"id": "c1"})
        if path.endswith("/c1"):
            return httpx.Response(200, json={"status_code": next(states)})
        if path.endswith("/media_publish"):
            return httpx.Response(200, json={"id": "m1"})
        if path.endswith("/m1"):
            # Instagram trims spaces at line ends; that is not a changed caption.
            return httpx.Response(200, json={"permalink": "https://instagram.com/p/x",
                                             "caption": post.caption.replace("thing.\n", "thing.  \n")})
        return httpx.Response(404)

    env = {"INSTAGRAM_ACCESS_TOKEN": "tok", "INSTAGRAM_USER_ID": "123"}
    result = pub.to_instagram(post, _client(handler), env, "abc", wait=0)
    assert result.status == "posted", result.detail
    assert result.link == "https://instagram.com/p/x" and "differs" not in result.detail
    assert [p.rsplit("/", 1)[-1] for _, p in seen] == ["media", "c1", "c1", "media_publish", "m1"]


def test_instagram_error_fails_without_publishing(tmp_path):
    post = _post(tmp_path)

    def handler(request: httpx.Request) -> httpx.Response:
        assert not request.url.path.endswith("/media_publish")
        return httpx.Response(400, json={"error": {"message": "Invalid token", "code": 190}})

    env = {"INSTAGRAM_ACCESS_TOKEN": "tok", "INSTAGRAM_USER_ID": "123"}
    result = pub.to_instagram(post, _client(handler), env, "abc", wait=0)
    assert result.status == "failed" and "Invalid token" in result.detail


def test_one_platform_failing_does_not_stop_the_next(tmp_path):
    post = _post(tmp_path)

    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("down")

    env = {"DISCORD_BOT_TOKEN": "t"}
    results = pub.publish(post, ("discord", "linkedin"), env, "main", client=_client(handler))
    assert [r.status for r in results] == ["failed", "skipped"]


def test_only_added_posts_are_published(tmp_path):
    def git(*args):
        return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *args], cwd=tmp_path,
                              check=True, capture_output=True, text=True).stdout.strip()

    git("init", "-q")
    old = tmp_path / "news/posts/old"
    old.mkdir(parents=True)
    (old / "post.json").write_text("{}")
    git("add", ".")
    git("commit", "-qm", "old")
    before = git("rev-parse", "HEAD")
    (old / "post.json").write_text('{"edited": true}')
    new = tmp_path / "news/posts/new"
    new.mkdir()
    (new / "post.json").write_text("{}")
    git("add", ".")
    git("commit", "-qm", "new")
    assert pub.added_posts(before, "HEAD", tmp_path) == [Path("news/posts/new")]
    assert pub.added_posts("0" * 40, "HEAD", tmp_path) == []
