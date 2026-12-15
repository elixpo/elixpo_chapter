"""Check the breadboard wiring in the docs against pins.py.

Covers the pinout table in docs/HARDWARE.md and the wiring notes in
docs/BREADBOARD_BOM.md.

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

# pins.py signals that need no wire: the NeoPixel is already on the DevKit.
ONBOARD = ("LED_STATUS",)

# Names on the display module's silkscreen, as BREADBOARD_BOM.md shows them.
DISPLAY_SILKSCREEN = {
    "EN": "DISPLAY_BL",
    "DC": "DISPLAY_DC",
    "SCL": "DISPLAY_SCK",
    "SDA": "DISPLAY_MOSI",
    "CS": "DISPLAY_CS",
    "RST": "DISPLAY_RESET",
}

# Wiring bullets in BREADBOARD_BOM.md: {bullet: {name in it: signal}}.
BOM_BULLETS = {
    "IMU": {"SDA": "I2C_SDA", "SCL": "I2C_SCL", "INT": "IMU_INT"},
    "microSD": {"CLK": "SD_CLK", "CMD": "SD_CMD", "D0": "SD_D0"},
    "Amplifier": {"BCLK": "I2S_BCLK", "LRC": "I2S_LRCLK", "DIN": "I2S_DOUT"},
}

# Pins that BREADBOARD_BOM.md states in running text.
BOM_PHRASES = (
    ("IR_RX", r"OUT → GPIO(\d+)"),
    ("IR_TX", r"GPIO(\d+) → 4\.7k"),
    ("IR_TX", r"from GPIO(\d+)"),
    ("ADC_VBAT", r"Midpoint → GPIO(\d+)"),
    ("ADC_VBAT", r"ADC1_CH0 \(GPIO(\d+)\)"),
    ("IR_RX", r"GPIO(\d+) is now the IR receiver"),
    ("I2S_LRCLK", r"GPIO(\d+) the I²S word clock"),
    ("I2S_DOUT", r"GPIO(\d+) is a boot-strapping pin"),
)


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


def bom_claims():
    """Return [(name, gpio)] for every pin BREADBOARD_BOM.md wires up."""
    source = (ROOT / "docs" / "BREADBOARD_BOM.md").read_text(encoding="utf-8")
    lines = source.splitlines()
    claims = []

    # Display: a code block with a row of names above a row of G<number>.
    block = source.split("**Display pinout reference", 1)[1].split("```")[1]
    names, values = (row.split() for row in block.strip().splitlines())
    for name, value in zip(names, values):
        if value.startswith("G") and value[1:].isdigit():
            claims.append((DISPLAY_SILKSCREEN[name], int(value[1:])))

    # Buttons: a table with the names as its header and one row of GPIOs.
    header = next(i for i, ln in enumerate(lines) if ln.startswith("| HOME |"))
    buttons = lines[header].strip("|").split("|")
    gpios = re.findall(r"GPIO(\d+)", lines[header + 2])
    claims += [("BTN_" + name.strip(), int(g)) for name, g in zip(buttons, gpios)]

    for label, signals in BOM_BULLETS.items():
        bullet = next(ln for ln in lines if ln.startswith(f"- **{label}:**"))
        for name, signal in signals.items():
            found = re.findall(rf"\b{name} → GPIO(\d+)", bullet)
            claims += [(signal, int(g)) for g in found]

    for signal, pattern in BOM_PHRASES:
        claims += [(signal, int(g)) for g in re.findall(pattern, source)]

    return claims


class PinoutDocsTest(unittest.TestCase):
    def test_table_matches_pins_py(self):
        self.assertEqual(dict(documented_rows()), code_pins())

    def test_each_signal_is_listed_once(self):
        names = [name for name, _ in documented_rows()]
        self.assertEqual(sorted(names), sorted(set(names)))

    def test_no_gpio_is_used_twice(self):
        gpios = list(code_pins().values())
        self.assertEqual(sorted(gpios), sorted(set(gpios)))


class BreadboardBomTest(unittest.TestCase):
    def test_every_wired_signal_is_listed(self):
        listed = {name for name, _ in bom_claims()}
        self.assertEqual(listed, set(code_pins()) - set(ONBOARD))

    def test_every_phrase_still_matches(self):
        # A reworded sentence must not silently drop out of the check.
        path = ROOT / "docs" / "BREADBOARD_BOM.md"
        source = path.read_text(encoding="utf-8")
        for _, pattern in BOM_PHRASES:
            self.assertRegex(source, pattern)

    def test_every_gpio_matches_pins_py(self):
        pins = code_pins()
        wrong = [(n, g) for n, g in bom_claims() if pins.get(n) != g]
        self.assertEqual(wrong, [], "BREADBOARD_BOM.md disagrees with pins.py")


if __name__ == "__main__":
    unittest.main()
