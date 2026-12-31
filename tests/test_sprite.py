"""Hardware-free tests for SpriteSheet and Animation in oreoOS/sprite.py.

Run from the repository root with only the standard library:

    python3 -m unittest discover -s tests -v

The module is loaded straight from its file so that importing it does not pull
in the rest of the oreoOS package (the launcher expects a badge).
"""

import importlib.util
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def load(relative_path, name):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


sprite_module = load("oreoOS/sprite.py", "oreo_sprite_under_test")

# A 6x4 sheet of 3 columns by 2 rows, so every frame is 2x2. Each pixel is two
# bytes, (y, x), which shows where on the sheet it came from.
SHEET_W, SHEET_H, COLS, ROWS = 6, 4, 3, 2
DATA = bytes(b for y in range(SHEET_H) for x in range(SHEET_W) for b in (y, x))


def pixels(*yx):
    return bytes(b for pixel in yx for b in pixel)


def make_sheet():
    module = types.SimpleNamespace(DATA=DATA, W=SHEET_W, H=SHEET_H)
    return sprite_module.SpriteSheet(module, cols=COLS, rows=ROWS)


class SpriteSheetTest(unittest.TestCase):
    def setUp(self):
        self.sheet = make_sheet()

    def test_frame_size_and_count(self):
        sheet = self.sheet
        self.assertEqual((sheet.fw, sheet.fh), (2, 2))
        self.assertEqual((sheet.cols, sheet.rows), (COLS, ROWS))

    def test_first_frame(self):
        self.assertEqual(
            self.sheet.sprite(0, 0),
            (pixels((0, 0), (0, 1), (1, 0), (1, 1)), 2, 2),
        )

    def test_frame_in_another_column_and_row(self):
        self.assertEqual(
            self.sheet.sprite(2, 1),
            (pixels((2, 4), (2, 5), (3, 4), (3, 5)), 2, 2),
        )

    def test_second_request_returns_the_cached_object(self):
        first = self.sheet.sprite(1, 0)
        self.assertIs(self.sheet.sprite(1, 0), first)

    def test_accepts_a_data_width_height_tuple(self):
        sheet = sprite_module.SpriteSheet(
            (DATA, SHEET_W, SHEET_H), cols=COLS, rows=ROWS
        )
        self.assertEqual(sheet.sprite(2, 1), self.sheet.sprite(2, 1))

    # A cell outside the grid is not rejected. The next two tests record what
    # happens today.

    def test_column_past_the_end_reads_the_following_pixel_row(self):
        data, w, h = self.sheet.sprite(COLS, 0)
        self.assertEqual((w, h), (2, 2))
        self.assertEqual(data, pixels((1, 0), (1, 1), (2, 0), (2, 1)))

    def test_row_past_the_end_gives_a_short_blank_buffer(self):
        # A frame is 8 bytes. Each pixel row copied from past the data is
        # empty and shrinks the buffer, leaving 4 zero bytes.
        self.assertEqual(self.sheet.sprite(0, ROWS), (bytes(4), 2, 2))


class AnimationTest(unittest.TestCase):
    """Animation has no clock: the caller chooses the frame index."""

    def setUp(self):
        self.sheet = make_sheet()

    def test_walks_along_its_row(self):
        animation = self.sheet.animation(row=1)
        self.assertEqual(animation.count(), COLS)
        for i in range(COLS):
            with self.subTest(frame=i):
                self.assertEqual(animation.frame(i), self.sheet.sprite(i, 1))

    def test_start_column_shortens_the_default_count(self):
        animation = self.sheet.animation(row=0, start_col=1)
        self.assertEqual(animation.count(), COLS - 1)
        self.assertEqual(animation.frame(0), self.sheet.sprite(1, 0))

    def test_explicit_frame_count(self):
        self.assertEqual(self.sheet.animation(frames=2).count(), 2)

    def test_index_past_the_end_stays_on_the_last_frame(self):
        animation = self.sheet.animation(frames=2)
        self.assertEqual(animation.frame(2), self.sheet.sprite(1, 0))
        self.assertEqual(animation.frame(99), self.sheet.sprite(1, 0))

    def test_negative_index_stays_on_the_first_frame(self):
        animation = self.sheet.animation(frames=2)
        self.assertEqual(animation.frame(-1), self.sheet.sprite(0, 0))

    def test_fractional_index_is_truncated(self):
        animation = self.sheet.animation()
        self.assertEqual(animation.frame(1.9), self.sheet.sprite(1, 0))


if __name__ == "__main__":
    unittest.main()
