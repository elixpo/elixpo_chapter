"""Persistent calibration and saved bitting records in /state/keycopier.json.

Guarded against OS releases prior to oreoOS.state so App Store installs never crash.
"""

try:
    from oreoOS import state
except ImportError:  # OS <= v2.0.5 has no oreoOS.state
    state = None

from . import formats, geometry

APP_ID = "keycopier"
MAX_SAVED = 16
MAX_TAG_LEN = 10
TAG_CHARS = " ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-"


def default_tag_buf(fmt, count):
    seed = ("%s %d" % (fmt["id"].upper(), count + 1))[:MAX_TAG_LEN]
    buf = [ch if ch in TAG_CHARS else " " for ch in seed]
    while len(buf) < MAX_TAG_LEN:
        buf.append(" ")
    return buf


def default_data():
    return {
        "px_per_mm": round(geometry.DEFAULT_PX_PER_MM, 4),
        "ref_mm": 30.0,
        "keys": [],
    }


def _clean_entry(raw):
    if not isinstance(raw, dict):
        return None
    fmt = formats.get_format(raw.get("fmt"))
    cuts = formats.clamp_cuts(fmt, raw.get("cuts") or ())
    tag = str(raw.get("tag") or fmt["name"])[:14]
    return {"tag": tag, "fmt": fmt["id"], "cuts": cuts}


def load_data():
    d = default_data()
    if state is None:
        return d
    raw = state.load(APP_ID, d)
    d["px_per_mm"] = round(geometry.clamp_scale(raw.get("px_per_mm", d["px_per_mm"])), 4)
    ref = raw.get("ref_mm", 30.0)
    d["ref_mm"] = float(ref) if ref in geometry.REF_MM_OPTIONS else 30.0
    raw_keys = raw.get("keys")
    if not isinstance(raw_keys, list):
        raw_keys = ()
    cleaned = []
    for item in raw_keys[:MAX_SAVED]:
        c = _clean_entry(item)
        if c is not None:
            cleaned.append(c)
    d["keys"] = cleaned
    return d


def save_data(data):
    if state is None:
        return False
    return bool(state.save(APP_ID, data))


def add_key(data, tag, fmt, cuts):
    entry = {
        "tag": str(tag)[:14],
        "fmt": fmt["id"],
        "cuts": list(formats.clamp_cuts(fmt, cuts)),
    }
    keys = [entry] + list(data.get("keys") or ())
    data["keys"] = keys[:MAX_SAVED]
    return entry


def delete_key(data, idx):
    keys = data.get("keys") or []
    if 0 <= idx < len(keys):
        keys.pop(idx)
        return True
    return False
