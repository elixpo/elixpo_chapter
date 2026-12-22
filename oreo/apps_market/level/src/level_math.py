"""Pure tilt, low-pass filter, mode hysteresis, and 180-deg calibration math."""

import math

LEVEL_TOL_DEG = 0.5
VIEW_RANGE_DEG = 15.0
DEFAULT_TAU = 0.12
MODE_BUBBLE = "bubble"
MODE_BAR = "bar"


def accel_to_tilt(ax, ay, az):
    """Return (pitch_deg, roll_deg) matching oreoWare/imu.py axis conventions."""
    if ax == 0.0 and ay == 0.0 and az == 0.0:
        return (0.0, 0.0)
    pitch = math.degrees(math.atan2(ay, math.sqrt(ax * ax + az * az)))
    roll = math.degrees(math.atan2(ax, math.sqrt(ay * ay + az * az)))
    return (pitch, roll)


def detect_mode(ax, ay, az, prev_mode=MODE_BUBBLE):
    """Auto-select bubble (flat) or bar (on edge) with anti-flicker hysteresis."""
    az_abs = abs(az)
    horiz = max(abs(ax), abs(ay))
    if prev_mode == MODE_BUBBLE:
        return MODE_BAR if (az_abs < 0.40 and horiz > 0.65) else MODE_BUBBLE
    return MODE_BUBBLE if az_abs > 0.55 else MODE_BAR


def bar_angle_from_accel(ax, ay, pitch, roll):
    """Pick the horizontal level axis along whichever edge the badge rests on."""
    return roll if abs(ay) >= abs(ax) else pitch


def ema_step(prev, target, dt, tau=DEFAULT_TAU):
    if prev is None:
        return float(target)
    if dt <= 0.0:
        return float(prev)
    alpha = dt / (tau + dt)
    return prev + alpha * (target - prev)


def calc_offset_180(r0, r180):
    """Average two 180-deg opposed readings so surface slope cancels sensor bias."""
    return ((r0[0] + r180[0]) * 0.5, (r0[1] + r180[1]) * 0.5)


def apply_offset(pitch, roll, offset):
    return (pitch - offset[0], roll - offset[1])


def is_level_bubble(pitch, roll, tol=LEVEL_TOL_DEG):
    return math.hypot(pitch, roll) <= tol


def is_level_bar(angle, tol=LEVEL_TOL_DEG):
    return abs(angle) <= tol


def bubble_xy(pitch, roll, cx, cy, max_r, range_deg=VIEW_RANGE_DEG):
    """Map (pitch, roll) to clamped dial coordinates; bubble floats toward raised side."""
    scale = max_r / float(range_deg)
    dx = -roll * scale
    dy = pitch * scale
    dist = math.hypot(dx, dy)
    if dist > max_r and dist > 0.0:
        s = max_r / dist
        dx *= s
        dy *= s
    return (int(round(cx + dx)), int(round(cy + dy)))


def bar_x(angle, cx, half_w, range_deg=VIEW_RANGE_DEG):
    dx = (-angle / float(range_deg)) * half_w
    if dx < -half_w:
        dx = -half_w
    elif dx > half_w:
        dx = half_w
    return int(round(cx + dx))
