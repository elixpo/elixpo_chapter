"""Add Elixpo branding to a generated image, with Pillow.

Lettering mode `model` (default, config/art_style.yaml): the image model letters the title,
subtitle, notes and url into the scene; this only adds the transparent Elixpo lockup in the
bottom-left corner. Mode `overlay` (fallback for models that can't spell) also draws the text
here, on soft ivory cards:

    ┌──────────────────────────────────────────────┐
    │              ╭ title ───────────╮             │
    │              ╰ subtitle ────────╯             │
    │ ╭ note 1 ╮                       ╭ note 2 ╮   │
    │ ╰────────╯           Lumi        ╰────────╯   │
    │ panda Elixpo lockup               ╭ url ╮      │
    └──────────────────────────────────────────────┘

Positions scale with the image; the layout is designed at 1920x1080.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

from agents.news import style as art

DESIGN_WIDTH = 1920


@dataclass
class Lettering:
    title: str = ""
    subtitle: str = ""
    notes: list[str] = field(default_factory=list)
    url: str = ""


def _hex(color: str, alpha: int = 255) -> tuple[int, int, int, int]:
    color = color.lstrip("#")
    return (int(color[0:2], 16), int(color[2:4], 16), int(color[4:6], 16), alpha)


class Compositor:
    def __init__(self, style: dict | None = None, root: Path = art.ROOT) -> None:
        self.style = style or art.load_style()
        self.cfg = self.style["lettering"]
        self.root = root
        self.ink = _hex(self.cfg["ink"])
        self.paper = _hex(self.cfg["paper"], 236)
        self.edge = _hex(self.cfg["edge"])

    def font(self, size: float, weight: str) -> ImageFont.FreeTypeFont:
        font = ImageFont.truetype(str(self.root / self.cfg["font"]), max(8, round(size)))
        font.set_variation_by_name(weight)
        return font

    def check(self, text: Lettering) -> list[str]:
        """Length limits from art_style.yaml; an empty list means the text fits its slots."""
        cfg, problems = self.cfg, []
        if len(text.title) > cfg["title_max_chars"]:
            problems.append(f"title over {cfg['title_max_chars']} chars")
        if len(text.subtitle) > cfg["subtitle_max_chars"]:
            problems.append(f"subtitle over {cfg['subtitle_max_chars']} chars")
        if len(text.notes) > cfg["notes_max"]:
            problems.append(f"more than {cfg['notes_max']} notes")
        problems += [f"note over {cfg['note_max_chars']} chars: {note!r}"
                     for note in text.notes if len(note) > cfg["note_max_chars"]]
        return problems

    # ---- drawing helpers ---------------------------------------------------------------

    def _card(self, size: tuple[int, int], scale: float, radius: float = 26) -> Image.Image:
        """An ivory card with a brown ink edge and a soft shadow, on a transparent canvas."""
        pad = round(18 * scale)
        width, height = size
        layer = Image.new("RGBA", (width + 2 * pad, height + 2 * pad), (0, 0, 0, 0))
        shadow = Image.new("RGBA", layer.size, (0, 0, 0, 0))
        offset = round(5 * scale)
        ImageDraw.Draw(shadow).rounded_rectangle(
            (pad, pad + offset, pad + width, pad + height + offset), radius * scale, fill=(60, 40, 25, 70))
        layer = Image.alpha_composite(layer, shadow.filter(ImageFilter.GaussianBlur(8 * scale)))
        ImageDraw.Draw(layer).rounded_rectangle(
            (pad, pad, pad + width, pad + height), radius * scale, fill=self.paper, outline=self.edge,
            width=max(2, round(3 * scale)))
        return layer

    @staticmethod
    def _wrap(text: str, font: ImageFont.FreeTypeFont, max_width: float) -> list[str]:
        lines: list[str] = []
        for word in text.split():
            if lines and font.getlength(f"{lines[-1]} {word}") <= max_width:
                lines[-1] = f"{lines[-1]} {word}"
            else:
                lines.append(word)
        return lines

    def _text_card(self, lines: list[tuple[str, ImageFont.FreeTypeFont]], scale: float,
                   pad: tuple[float, float] = (34, 18), gap: float = 6) -> Image.Image:
        """A card sized to its lines, each line centred."""
        heights = [font.getbbox("Hg")[3] for _, font in lines]
        widths = [font.getlength(text) for text, font in lines]
        inner_w = max(widths)
        inner_h = sum(heights) + gap * scale * (len(lines) - 1)
        width, height = round(inner_w + 2 * pad[0] * scale), round(inner_h + 2 * pad[1] * scale)
        card = self._card((width, height), scale)
        draw = ImageDraw.Draw(card)
        offset = round(18 * scale)  # the card's own shadow padding
        y = offset + pad[1] * scale
        for (text, font), line_w, line_h in zip(lines, widths, heights, strict=True):
            draw.text((offset + (width - line_w) / 2, y), text, font=font, fill=self.ink)
            y += line_h + gap * scale
        return card

    def _lockup(self, canvas: Image.Image, scale: float, margin: float) -> None:
        """The transparent Elixpo lockup, small, in the bottom-left corner."""
        mark = Image.open(self.root / self.cfg["logo"]).convert("RGBA")
        mark_h = self.cfg["logo_height"] * scale
        mark = mark.resize((round(mark.width * mark_h / mark.height), round(mark_h)), Image.LANCZOS)
        canvas.alpha_composite(mark, (round(margin * 0.8), round(canvas.height - margin * 0.8 - mark.height)))

    @staticmethod
    def _paste(base: Image.Image, layer: Image.Image, x: float, y: float) -> None:
        base.alpha_composite(layer, (round(x), round(y)))

    # ---- slots ---------------------------------------------------------------------------

    def compose(self, image: Image.Image, text: Lettering) -> Image.Image:
        problems = self.check(text)
        if problems:
            raise ValueError("; ".join(problems))
        canvas = image.convert("RGBA")
        width, height = canvas.size
        scale = width / DESIGN_WIDTH
        margin = 44 * scale
        shadow_pad = 18 * scale

        if text.title and self.cfg["mode"] == "overlay":
            lines = [(text.title, self.font(66 * scale, "SemiBold"))]
            if text.subtitle:
                lines.append((text.subtitle, self.font(34 * scale, "Regular")))
            card = self._text_card(lines, scale, pad=(44, 20))
            self._paste(canvas, card, (width - card.width) / 2, margin - shadow_pad)

        note_font = self.font(32 * scale, "Medium")
        for index, note in enumerate(text.notes if self.cfg["mode"] == "overlay" else []):
            wrapped = self._wrap(note, note_font, 380 * scale)
            card = self._text_card([(line, note_font) for line in wrapped], scale, pad=(26, 14), gap=2)
            card = card.rotate(3 if index == 0 else -3, resample=Image.BICUBIC, expand=True)
            x = margin - shadow_pad if index == 0 else width - margin + shadow_pad - card.width
            self._paste(canvas, card, x, height * 0.40)

        if self.cfg["mode"] == "overlay":
            url = text.url or self.cfg["url"]
            card = self._text_card([(url, self.font(36 * scale, "Medium"))], scale, pad=(30, 16))
            self._paste(canvas, card, width - margin + shadow_pad - card.width,
                        height - margin - card.height + shadow_pad)
        self._lockup(canvas, scale, margin)
        return canvas.convert("RGB")


def compose_file(source: Path, target: Path, text: Lettering, style: dict | None = None) -> Path:
    image = Compositor(style).compose(Image.open(source), text)
    image.save(target, quality=92)
    return target
