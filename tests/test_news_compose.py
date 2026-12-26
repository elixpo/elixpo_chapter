import copy

from agents.news import style as art
from agents.news.compose import Compositor, Lettering
from PIL import Image

OVERLAY = copy.deepcopy(art.load_style())
OVERLAY["lettering"]["mode"] = "overlay"


def _blank() -> Image.Image:
    return Image.new("RGB", (1920, 1080), (120, 170, 120))


def test_overlay_mode_draws_every_slot():
    out = Compositor(OVERLAY).compose(_blank(), Lettering("A doctor for Elixpoo", "Loops stop early",
                                                   ["PR #86 · merged", "thanks @koustavx08"], "agent.elixpo.com"))
    assert out.size == (1920, 1080)
    background = (120, 170, 120)
    for x, y in [(960, 90),     # title
                 (130, 470),    # note 1
                 (1790, 470),   # note 2
                 (120, 990),    # lockup
                 (1760, 1000)]: # url
        assert out.getpixel((x, y)) != background, (x, y)
    assert out.getpixel((960, 600)) == background  # Lumi's area stays untouched


def test_model_mode_adds_only_the_lockup():
    out = Compositor().compose(_blank(), Lettering("A doctor for Elixpoo", "Loops stop early", ["PR #86"]))
    background = (120, 170, 120)
    assert out.getpixel((960, 90)) == background     # the model letters the title
    assert out.getpixel((130, 470)) == background    # and the notes
    assert out.getpixel((1760, 1000)) == background  # and the url
    assert out.getpixel((120, 990)) != background    # the lockup is ours
    lockup = Image.open(art.ROOT / "brand/elixpo-lockup.png")
    assert lockup.mode == "RGBA" and lockup.getpixel((0, 0))[3] == 0  # transparent


def test_scales_with_image_size():
    out = Compositor().compose(Image.new("RGB", (1080, 608), "white"), Lettering("Hello"))
    assert out.size == (1080, 608)


def test_limits():
    compositor = Compositor()
    assert compositor.check(Lettering("x" * 41, "y" * 81, ["a", "b", "c"])) == [
        "title over 40 chars", "subtitle over 80 chars", "more than 2 notes"]
    assert compositor.check(Lettering("ok", notes=["n" * 29])) == ["note over 28 chars: '" + "n" * 29 + "'"]
