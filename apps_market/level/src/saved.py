"""Persistent IMU zero-offset calibration in /state/level.json.

Guarded against OS releases without oreoOS.state so App Store installs never crash.
"""

try:
    from oreoOS import state
except ImportError:
    state = None

APP_ID = "level"
MAX_OFFSET_DEG = 15.0


def _clamp_deg(val):
    try:
        v = float(val)
    except Exception:
        return 0.0
    if v < -MAX_OFFSET_DEG:
        return -MAX_OFFSET_DEG
    if v > MAX_OFFSET_DEG:
        return MAX_OFFSET_DEG
    return v


def load_offset():
    if state is None:
        return (0.0, 0.0)
    raw = state.load(APP_ID, {"pitch": 0.0, "roll": 0.0})
    return (_clamp_deg(raw.get("pitch", 0.0)), _clamp_deg(raw.get("roll", 0.0)))


def save_offset(pitch_off, roll_off):
    if state is None:
        return False
    return bool(state.save(APP_ID, {
        "pitch": round(_clamp_deg(pitch_off), 3),
        "roll": round(_clamp_deg(roll_off), 3),
    }))
