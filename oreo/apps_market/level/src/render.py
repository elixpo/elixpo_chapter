"""Framebuffer rendering helpers for Level views."""

from oreoOS import api, theme, widgets

from . import level_math

SW = api.SCREEN_W
SH = api.SCREEN_H

DIAL_CX = SW // 2
DIAL_CY = widgets.HEADER_H + 84
DIAL_R = 62
BUBBLE_R = 13
TARGET_R = 16

BAR_W = 252
BAR_H = 34
BAR_X = (SW - BAR_W) // 2
BAR_Y = widgets.HEADER_H + 62
BAR_PILL_W = 24


def _filled_circle(d, cx, cy, r, color):
    """Filled circle via horizontal scanlines."""
    for dy in range(-r, r + 1):
        dx = int((r * r - dy * dy) ** 0.5)
        d.rect(cx - dx, cy + dy, dx * 2 + 1, 1, color, fill=True)


def _ring_circle(d, cx, cy, r, color):
    """1-px circle outline using integer midpoint symmetry."""
    x, y = r, 0
    err = 1 - r
    while x >= y:
        for px, py in (
            (cx + x, cy + y), (cx + y, cy + x),
            (cx - y, cy + x), (cx - x, cy + y),
            (cx - x, cy - y), (cx - y, cy - x),
            (cx + y, cy - x), (cx + x, cy - y),
        ):
            d.pixel(px, py, color)
        y += 1
        if err < 0:
            err += 2 * y + 1
        else:
            x -= 1
            err += 2 * (y - x) + 1


def _draw_badges(d, held, cal_toast_t, cal_ok=True):
    y = widgets.HEADER_H + 6
    if cal_toast_t > 0.0:
        msg = "Calibrated!" if cal_ok else "Cal (RAM)"
        w = len(msg) * 8 + 8
        d.rect(8, y, w, 14, theme.GREEN if cal_ok else theme.PRIMARY, fill=True)
        d.text(msg, 12, y + 3, api.WHITE)
    if held:
        d.rect(SW - 48, y, 40, 14, theme.GOLD, fill=True)
        d.text("HOLD", SW - 44, y + 3, theme.TEXT_BRIGHT)


def draw_bubble(d, pitch, roll, held, cal_toast_t=0.0, cal_ok=True):
    d.clear(theme.BG)
    widgets.draw_header(d, "LEVEL")

    _filled_circle(d, DIAL_CX, DIAL_CY, DIAL_R, theme.CARD)
    _ring_circle(d, DIAL_CX, DIAL_CY, DIAL_R, theme.TEXT_DIM)
    d.line(DIAL_CX - DIAL_R + 4, DIAL_CY, DIAL_CX + DIAL_R - 4, DIAL_CY, theme.MUTED2)
    d.line(DIAL_CX, DIAL_CY - DIAL_R + 4, DIAL_CX, DIAL_CY + DIAL_R - 4, theme.MUTED2)
    _ring_circle(d, DIAL_CX, DIAL_CY, TARGET_R, theme.TEAL)

    bx, by = level_math.bubble_xy(pitch, roll, DIAL_CX, DIAL_CY, DIAL_R - BUBBLE_R - 2)
    ok = level_math.is_level_bubble(pitch, roll)
    _filled_circle(d, bx, by, BUBBLE_R, theme.GREEN if ok else theme.PRIMARY)
    _ring_circle(d, bx, by, BUBBLE_R, theme.TEXT_BRIGHT)
    d.rect(bx - 4, by - 5, 3, 3, api.WHITE, fill=True)

    _draw_badges(d, held, cal_toast_t, cal_ok)
    lbl = "P:%+.1f  R:%+.1f deg" % (pitch, roll)
    d.text(lbl, (SW - len(lbl) * 8) // 2, DIAL_CY + DIAL_R + 14, theme.TEXT_BRIGHT)
    widgets.draw_hint(d, "A:hold  Hold-A:cal  B:back")


def draw_bar(d, angle, held, cal_toast_t=0.0, cal_ok=True):
    d.clear(theme.BG)
    widgets.draw_header(d, "LEVEL")

    d.rect(BAR_X, BAR_Y, BAR_W, BAR_H, theme.CARD, fill=True)
    d.rect(BAR_X, BAR_Y, BAR_W, BAR_H, theme.TEXT_DIM)

    cx = SW // 2
    tick_off = BAR_PILL_W // 2 + 4
    d.line(cx - tick_off, BAR_Y + 2, cx - tick_off, BAR_Y + BAR_H - 3, theme.TEAL)
    d.line(cx + tick_off, BAR_Y + 2, cx + tick_off, BAR_Y + BAR_H - 3, theme.TEAL)

    half_travel = (BAR_W - BAR_PILL_W) // 2 - 4
    px = level_math.bar_x(angle, cx, half_travel)
    ok = level_math.is_level_bar(angle)
    col = theme.GREEN if ok else theme.PRIMARY
    d.rect(px - BAR_PILL_W // 2, BAR_Y + 4, BAR_PILL_W, BAR_H - 8, col, fill=True)
    d.rect(px - BAR_PILL_W // 2, BAR_Y + 4, BAR_PILL_W, BAR_H - 8, theme.TEXT_BRIGHT)

    _draw_badges(d, held, cal_toast_t, cal_ok)
    txt = "%+.1f deg" % angle
    d.text(txt, (SW - len(txt) * 16) // 2, BAR_Y + BAR_H + 22, theme.TEXT_BRIGHT, scale=2)
    widgets.draw_hint(d, "A:hold  Hold-A:cal  B:back")


def draw_calibrate(d, step, raw_pitch, raw_roll):
    d.clear(theme.BG)
    widgets.draw_header(d, "CALIBRATE")
    widgets.draw_panel(d, 16, 48, SW - 32, 136)

    title = "Step %d of 2" % step
    d.text(title, (SW - len(title) * 16) // 2, 62, theme.PRIMARY, scale=2)

    if step == 1:
        msg1 = "Lay badge flat on surface"
        msg2 = "Press A to take reading"
    else:
        msg1 = "Turn 180 deg on same spot"
        msg2 = "Press A to finish"
    d.text(msg1, (SW - len(msg1) * 8) // 2, 98, theme.TEXT_BRIGHT)
    d.text(msg2, (SW - len(msg2) * 8) // 2, 114, theme.TEXT_DIM)

    raw_lbl = "Raw P:%+.1f  R:%+.1f" % (raw_pitch, raw_roll)
    d.text(raw_lbl, (SW - len(raw_lbl) * 8) // 2, 148, theme.TEAL)
    widgets.draw_hint(d, "A:sample  B:back")


def draw_no_imu(d):
    d.clear(theme.BG)
    widgets.draw_header(d, "LEVEL")
    widgets.draw_panel(d, 24, 72, SW - 48, 96)
    msg1 = "No MPU-6050 IMU found"
    msg2 = "Connect IMU on I2C bus"
    d.text(msg1, (SW - len(msg1) * 8) // 2, 102, theme.PRIMARY)
    d.text(msg2, (SW - len(msg2) * 8) // 2, 124, theme.TEXT_DIM)
    widgets.draw_hint(d, "B:back")
