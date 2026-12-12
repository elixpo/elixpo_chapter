"""Check the breadboard pinout table in docs/HARDWARE.md against pins.py.

Run from the repository root with only the standard library:

    python3 -m unittest discover -s tests -v

pins.py is parsed, not imported, so no hardware modules are needed.
"""

import ast
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Constants in pins.py that are settings, not GPIO numbers.
NOT_PINS = ("DISPLAY_BAUD",)

# A table row that starts with: | GPIO | `SIGNAL` |
ROW = re.compile(r"^\|\s*(\d+)\s*\|\s*`([A-Z0-9_]+)`\s*\|")


def code_pins():
    """Return {name: gpio} for every pin assigned in oreoWare/pins.py."""
    source = (ROOT / "oreoWare" / "pins.py").read_text(encoding="utf-8")
    pins = {}
    for node in ast.parse(source).body:
        if isinstance(node, ast.Assign):
            name = node.targets[0].id
            if name not in NOT_PINS:
                pins[name] = ast.literal_eval(node.value)
    return pins


def documented_rows():
    """Return [(name, gpio)] from the Pinout section of docs/HARDWARE.md."""
    source = (ROOT / "docs" / "HARDWARE.md").read_text(encoding="utf-8")
    section = source.split("\n## Pinout\n", 1)[1].split("\n## ", 1)[0]
    matches = (ROW.match(line) for line in section.splitlines())
    return [(m.group(2), int(m.group(1))) for m in matches if m]


class PinoutDocsTest(unittest.TestCase):
    def test_table_matches_pins_py(self):
        self.assertEqual(dict(documented_rows()), code_pins())

    def test_each_signal_is_listed_once(self):
        names = [name for name, _ in documented_rows()]
        self.assertEqual(sorted(names), sorted(set(names)))

    def test_no_gpio_is_used_twice(self):
        gpios = list(code_pins().values())
        self.assertEqual(sorted(gpios), sorted(set(gpios)))


if __name__ == "__main__":
    unittest.main()
