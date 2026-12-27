"""Pure framebuffer rendering helpers for Key Copier screens.

Draws the 1:1 blade matcher, ruler calibration view, saved key list, and tag picker.
"""

from oreoOS import api, theme, widgets

SW = api.SCREEN_W
SH = api.SCREEN_H

PAD_X = 6
PAD_Y = widgets.HEADER_H + 4
PAD_W = SW - PAD_X * 2
PAD_H = SH - widgets.HEADER_H - widgets.HINT_H - 8
STAGE_BG = api.rgb(24, 28, 38)
KEY_FILL = api.rgb(185, 192, 204)
KEY_EDGE = api.WHITE
PIN_DIM = api.rgb(175, 185, 200)
ROW_H = 22
ROW_TOP_Y = widgets.HEADER_H + 14
VISIBLE_ROWS = (SH - widgets.HINT_H - ROW_TOP_Y - 4) // ROW_H


def _fill_blade_span(d, top_pts, spine_y, fill_color):
    """Fill vertical columns between monotonic `top_pts` and `spine_y` inside stage."""
    x_min, x_max = PAD_X + 1, SW - PAD_X - 1
    for i in range(len(top_pts) - 1):
        x0, y0 = top_pts[i]
        x1, y1 = top_pts[i + 1]
        if x1 <= x0:
            continue
        dx = x1 - x0
        for x in range(max(x_min, x0), min(x_max, x1)):
            t_y = y0 + ((y1 - y0) * (x - x0)) // dx
            if t_y < PAD_Y:
                t_y = PAD_Y
            h = spine_y - t_y + 1
            if h > 0:
                d.rect(x, t_y, 1, h, fill_color, fill=True)


def draw_measure(d, fmt, cuts, sel_cut, outline, bitting_txt,
                 saved_flash=0.0, flash_msg="Saved!", flash_ok=True):
    d.clear(theme.BG)
    widgets.draw_header(d, "KEY COPIER")

    d.rect(PAD_X, PAD_Y, PAD_W, PAD_H, STAGE_BG, fill=True)
    d.text(fmt["name"], 14, PAD_Y + 8, theme.GOLD)
    bx = SW - 14 - len(bitting_txt) * 16
    d.text(bitting_txt, bx, PAD_Y + 6, api.WHITE, scale=2)

    sx = outline["shoulder_x"]
    sy = outline["spine_y"]
    d.line(sx, outline["blade_top_y"] - 10, sx, sy + 10, theme.TEAL)
    d.text("SHLDR", 10, sy - 4, theme.TEAL)

    pts = outline["top_pts"]
    x_max = SW - PAD_X - 1
    tip_x = min(x_max, outline["tip_x"])
    _fill_blade_span(d, pts, sy, KEY_FILL)
    for i in range(len(pts) - 1):
        x0, y0 = min(x_max, pts[i][0]), max(PAD_Y, pts[i][1])
        x1, y1 = min(x_max, pts[i + 1][0]), max(PAD_Y, pts[i + 1][1])
        d.line(x0, y0, x1, y1, KEY_EDGE)
    d.line(sx, outline["blade_top_y"], sx, sy, KEY_EDGE)
    d.line(sx, sy, tip_x, sy, KEY_EDGE)
    d.line(tip_x, max(PAD_Y, pts[-1][1]), tip_x, sy, KEY_EDGE)

    for i, px in enumerate(outline["pin_xs"]):
        if px > x_max - 6:
            continue
        active = (i == sel_cut)
        col = theme.PRIMARY if active else PIN_DIM
        d.line(px, sy + 4, px, sy + (12 if active else 8), col)
        lbl = fmt["codes"][cuts[i]]
        if active:
            d.rect(px - 6, sy + 14, 12, 12, theme.PRIMARY, fill=True)
        d.text(lbl, px - 4, sy + 16, api.WHITE if active else PIN_DIM)

    if saved_flash > 0:
        msg = flash_msg
        mw = len(msg) * 16
        tx = (SW - mw) // 2
        ty = PAD_Y + 34
        bg = theme.GREEN if flash_ok else theme.PRIMARY
        d.rect(tx - 8, ty - 4, mw + 16, 22, bg, fill=True)
        d.text(msg, tx, ty, api.WHITE, scale=2)

    widgets.draw_hint(d, "A:menu B:back C:format")


def draw_calibrate(d, ref_mm, px_per_mm, bar_px):
    d.clear(theme.BG)
    widgets.draw_header(d, "CALIBRATE")
    d.text("Match bar to a ruler or card edge:", 14, PAD_Y + 10, theme.TEXT_BRIGHT)
    ref_lbl = "%.2f mm (Card H)" % ref_mm if abs(ref_mm - 53.98) < 0.05 else "%.1f mm" % ref_mm
    d.text("Ref: %s  (%.2f px/mm)" % (ref_lbl, px_per_mm),
           14, PAD_Y + 26, theme.TEXT_DIM)

    bx = (SW - bar_px) // 2
    by = PAD_Y + 74
    d.rect(bx, by, bar_px, 14, theme.PRIMARY, fill=True)
    d.line(bx, by - 10, bx, by + 24, theme.TEXT_BRIGHT)
    d.line(bx + bar_px - 1, by - 10, bx + bar_px - 1, by + 24, theme.TEXT_BRIGHT)

    # 5 mm / 10 mm ruler ticks
    mm = 5.0
    while mm < ref_mm - 0.5:
        tx = bx + int(round(mm * px_per_mm))
        if bx < tx < bx + bar_px - 1:
            tick_h = 8 if int(mm) % 10 == 0 else 4
            d.line(tx, by - tick_h, tx, by, theme.TEXT_BRIGHT)
        mm += 5.0

    if int(round(ref_mm * px_per_mm)) > 300:
        d.text("Too wide for panel - pick <= 35 mm", 14, PAD_Y + 102, theme.PRIMARY)
    d.text("L/R: size   U/D: ref length", 14, PAD_Y + 118, theme.TEXT_DIM)
    d.text("C: toggle 2.8\" / 2.0\" preset", 14, PAD_Y + 134, theme.TEAL)
    widgets.draw_hint(d, "A:ok B:back C:preset")


def draw_menu(d, items, cursor):
    d.clear(theme.BG)
    widgets.draw_header(d, "KEY COPIER")
    y0 = 64
    row_h = 34
    for i, label in enumerate(items):
        y = y0 + i * row_h
        if i == cursor:
            d.rect(24, y - 4, SW - 48, row_h - 4, theme.DOCK_SEL, fill=True)
            d.rect(24, y - 4, SW - 48, row_h - 4, theme.PRIMARY)
        col = theme.TEXT_BRIGHT if i == cursor else theme.TEXT_DIM
        prefix = "> " if i == cursor else "  "
        d.text(prefix + label, 36, y + 4, col)
    widgets.draw_hint(d, "A:select B:back")


def draw_saved(d, entries, cursor, fmt_lookup, confirm_del=None):
    d.clear(theme.BG)
    widgets.draw_header(d, "SAVED KEYS")
    if not entries:
        d.text("No saved keys yet.", (SW - 18 * 8) // 2, 110, theme.MUTED)
        widgets.draw_hint(d, "B:back")
        return

    top = max(0, cursor - VISIBLE_ROWS + 1)
    for row_i in range(VISIBLE_ROWS):
        idx = top + row_i
        if idx >= len(entries):
            break
        e = entries[idx]
        y = ROW_TOP_Y + row_i * ROW_H
        if idx == cursor:
            d.rect(6, y - 2, SW - 14, ROW_H - 2, theme.DOCK_SEL, fill=True)
            if confirm_del == cursor:
                d.rect(6, y - 2, SW - 14, ROW_H - 2, theme.PRIMARY)
        fmt = fmt_lookup(e["fmt"])
        code = "-".join(fmt["codes"][c] for c in e["cuts"])
        d.text(e["tag"][:10], 14, y + 3, theme.TEXT_BRIGHT)
        d.text("%s %s" % (fmt["id"].upper(), code), 114, y + 3, theme.PRIMARY)

    widgets.draw_scrollbar(d, SW - 5, ROW_TOP_Y, VISIBLE_ROWS * ROW_H,
                           len(entries), VISIBLE_ROWS, top)
    hint = "C:confirm del A:load B:back" if confirm_del == cursor else "A:load C:del B:back"
    widgets.draw_hint(d, hint)


def draw_save_tag(d, tag_buf, cursor, bitting_txt, confirm_clear=False):
    d.clear(theme.BG)
    widgets.draw_header(d, "NAME KEY")
    widgets.draw_panel(d, 16, 56, SW - 32, 124)
    code_lbl = "Code: " + bitting_txt
    d.text(code_lbl, (SW - len(code_lbl) * 8) // 2, 72, theme.TEXT_DIM)

    n = len(tag_buf)
    slot_w = 22
    x0 = (SW - n * slot_w) // 2
    y = 108
    for i, ch in enumerate(tag_buf):
        sx = x0 + i * slot_w
        active = (i == cursor)
        bg = theme.PRIMARY if active else theme.BG
        fg = api.WHITE if active else theme.TEXT_BRIGHT
        d.rect(sx + 1, y, slot_w - 2, 22, bg, fill=True)
        if active:
            d.line(sx + 6, y - 5, sx + slot_w // 2, y - 9, theme.PRIMARY)
            d.line(sx + slot_w // 2, y - 9, sx + slot_w - 6, y - 5, theme.PRIMARY)
            d.line(sx + 6, y + 26, sx + slot_w // 2, y + 30, theme.PRIMARY)
            d.line(sx + slot_w // 2, y + 30, sx + slot_w - 6, y + 26, theme.PRIMARY)
        d.text(ch, sx + 3, y + 3, fg, scale=2)

    hint = "C:confirm clear A:ok B:back" if confirm_clear else "C:clear A:ok B:back"
    widgets.draw_hint(d, hint)
