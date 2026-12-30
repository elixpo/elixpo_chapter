"""Draw the small Elixpo lockup used on news images: panda head + red E tile + "Elixpo" + tagline.

    python scripts/build_lockup.py

Redrawn from the lockup in the storybook reference ("Cozy Winter with Elixpo!"), on a transparent
background, at 4x and downsampled so the edges stay smooth. Writes brand/elixpo-lockup.png.
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[1]
INK = (43, 33, 28, 255)       # dark brown linework and text
FUR = (255, 253, 248, 255)
RED = (225, 72, 64, 255)      # ear and E tile, close to the brand red #DC3C32
SCALE = 4                     # supersampling
HEIGHT = 200                  # final height in px


def _font(size: int, weight: str) -> ImageFont.FreeTypeFont:
    font = ImageFont.truetype(str(ROOT / "brand/fonts/Fredoka.ttf"), size)
    font.set_variation_by_name(weight)
    return font


def build() -> Image.Image:
    u = HEIGHT * SCALE / 100  # one unit = 1% of the final height
    stroke = round(3.2 * u)
    name = _font(round(46 * u), "SemiBold")
    tagline = _font(round(19 * u), "Regular")
    text_x = 104 * u
    width = round(text_x + max(name.getlength("Elixpo"), tagline.getlength("Built in the Open.")) + 6 * u)
    img = Image.new("RGBA", (width, round(100 * u)), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    def ellipse(cx, cy, rx, ry, fill, outline=INK, angle=0):
        if angle:
            layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
            ImageDraw.Draw(layer).ellipse((cx - rx, cy - ry, cx + rx, cy + ry), fill=fill)
            layer = layer.rotate(angle, center=(cx, cy), resample=Image.BICUBIC)
            img.alpha_composite(layer)
        else:
            d.ellipse((cx - rx, cy - ry, cx + rx, cy + ry), fill=fill, outline=outline, width=stroke)

    # ears behind the head: left dark, right red
    ellipse(17 * u, 24 * u, 13 * u, 13 * u, INK)
    ellipse(79 * u, 24 * u, 13 * u, 13 * u, RED)
    # head
    ellipse(48 * u, 52 * u, 40 * u, 35 * u, FUR)
    # eye patches, tilted outwards, with eyes and highlights
    ellipse(32 * u, 50 * u, 10 * u, 13 * u, INK, angle=-35)
    ellipse(64 * u, 50 * u, 10 * u, 13 * u, INK, angle=35)
    d = ImageDraw.Draw(img)
    for cx in (33, 63):
        d.ellipse(((cx - 4.5) * u, 45 * u, (cx + 4.5) * u, 54 * u), fill=FUR)
        d.ellipse(((cx - 2.5) * u, 47.5 * u, (cx + 2.5) * u, 52.5 * u), fill=INK)
    # nose and smile
    d.ellipse((44 * u, 58 * u, 52 * u, 63 * u), fill=INK)
    d.arc((40 * u, 60 * u, 48 * u, 69 * u), 20, 160, fill=INK, width=round(2.4 * u))
    d.arc((48 * u, 60 * u, 56 * u, 69 * u), 20, 160, fill=INK, width=round(2.4 * u))
    # red E tile, bottom right of the head
    d.rounded_rectangle((60 * u, 66 * u, 90 * u, 96 * u), 7 * u, fill=RED)
    e_font = _font(round(24 * u), "SemiBold")
    box = d.textbbox((0, 0), "E", font=e_font)
    d.text((75 * u - (box[0] + box[2]) / 2, 81 * u - (box[1] + box[3]) / 2), "E", font=e_font, fill=FUR)
    # wordmark text
    d.text((text_x, 14 * u), "Elixpo", font=name, fill=INK)
    d.text((text_x + 1 * u, 66 * u), "Built in the Open.", font=tagline, fill=INK)

    final = img.resize((img.width // SCALE, img.height // SCALE), Image.LANCZOS)
    # soft light halo so it reads on busy backgrounds without a card
    halo_alpha = final.getchannel("A").filter(ImageFilter.MaxFilter(9)).filter(ImageFilter.GaussianBlur(6))
    halo = Image.new("RGBA", final.size, (255, 250, 240, 0))
    halo.putalpha(halo_alpha.point(lambda a: int(a * 0.55)))
    return Image.alpha_composite(halo, final)


if __name__ == "__main__":
    target = ROOT / "brand/elixpo-lockup.png"
    image = build()
    image.save(target, optimize=True)
    print(f"{target} {image.size}")
