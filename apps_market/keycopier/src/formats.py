"""Key blank geometry specifications (mm) and bitting helpers.

Pure Python dicts and tuples keep the data MicroPython-safe and testable on host.
"""

INCH_MM = 25.4


def _mm(inches):
    return round(inches * INCH_MM, 3)


# Published residential pin-tumbler spacing and root-height specs (see README.md).
FORMATS = (
    {
        "id": "kw1",
        "name": "Kwikset KW1",
        "pins": 5,
        "codes": ("1", "2", "3", "4", "5", "6", "7"),
        "heights_mm": tuple(_mm(0.329 - i * 0.023) for i in range(7)),
        "blade_h_mm": _mm(0.335),
        "blade_len_mm": _mm(1.125),
        "first_pin_mm": _mm(0.247),
        "pin_spacing_mm": _mm(0.150),
        "cut_flat_mm": _mm(0.084),
        "slope_ratio": 1.0,
        "tip_bevel_mm": 2.5,
        "tip_h_mm": 3.5,
    },
    {
        "id": "sc1",
        "name": "Schlage SC1",
        "pins": 5,
        "codes": ("0", "1", "2", "3", "4", "5", "6", "7", "8", "9"),
        "heights_mm": tuple(_mm(0.335 - i * 0.015) for i in range(10)),
        "blade_h_mm": _mm(0.343),
        "blade_len_mm": _mm(1.0625),
        "first_pin_mm": _mm(0.231),
        "pin_spacing_mm": _mm(0.156),
        "cut_flat_mm": _mm(0.031),
        "slope_ratio": 1.192,
        "tip_bevel_mm": 2.5,
        "tip_h_mm": 3.5,
    },
)

FORMAT_IDS = tuple(f["id"] for f in FORMATS)


def get_format(fmt_id):
    for f in FORMATS:
        if f["id"] == fmt_id:
            return f
    return FORMATS[0]


def default_cuts(fmt):
    start = min(2, len(fmt["codes"]) - 1)
    return [start for _ in range(fmt["pins"])]


def clamp_cuts(fmt, cuts):
    n = fmt["pins"]
    max_d = len(fmt["codes"]) - 1
    out = []
    for i in range(n):
        v = int(cuts[i]) if i < len(cuts) else 0
        out.append(0 if v < 0 else max_d if v > max_d else v)
    return out


def bitting_string(fmt, cuts):
    codes = fmt["codes"]
    return "-".join(codes[c] for c in cuts)
