"""Pure millimeter-to-pixel geometry for Key Copier.

Computes calibration bar lengths and monotonic 1:1 blade outlines without OS imports.
"""

SCREEN_W = 320
SCREEN_H = 240

DEFAULT_PX_PER_MM = 320.0 / 57.6    # 2.8" PCB active width (57.6 mm)
PANEL_20_PX_PER_MM = 320.0 / 40.8   # 2.0" breadboard active width (40.8 mm)
MIN_PX_PER_MM = 3.5
MAX_PX_PER_MM = 9.0

# Ruler targets (20-35 mm) fit both panels; 53.98 mm is credit-card height (2.8" only).
REF_MM_OPTIONS = (20.0, 25.4, 30.0, 35.0, 53.98)


def clamp_scale(px_per_mm):
    try:
        v = float(px_per_mm)
    except Exception:
        return DEFAULT_PX_PER_MM
    if v < MIN_PX_PER_MM:
        return MIN_PX_PER_MM
    if v > MAX_PX_PER_MM:
        return MAX_PX_PER_MM
    return v


def mm_to_px(mm, px_per_mm):
    return int(round(mm * px_per_mm))


def calibration_bar_px(ref_mm, px_per_mm, max_w=300):
    px = mm_to_px(ref_mm, clamp_scale(px_per_mm))
    return 12 if px < 12 else max_w if px > max_w else px


def blade_profile_mm(fmt, cuts):
    """Build monotonic (x_mm, h_mm) top-edge vertices from shoulder stop to blade tip.

    Adjacent deep cuts whose ramps overlap are intersected at a lowered ridge peak.
    """
    bh = fmt["blade_h_mm"]
    flat = fmt["cut_flat_mm"]
    slope = fmt["slope_ratio"]
    heights = fmt["heights_mm"]

    notches = []
    for i, c_idx in enumerate(cuts):
        cx = fmt["first_pin_mm"] + i * fmt["pin_spacing_mm"]
        h_cut = heights[c_idx]
        run = max(0.0, bh - h_cut) * slope
        f0 = max(0.0, cx - flat * 0.5)
        f1 = max(f0, cx + flat * 0.5)
        notches.append((max(0.0, f0 - run), f0, f1, f1 + run, h_cut))

    pts = [(0.0, bh)]
    for i, (xe, xf0, xf1, xx, hc) in enumerate(notches):
        prev_x, prev_h = pts[-1]
        if xe > prev_x:
            if prev_h < bh:
                pts.append((prev_x, bh))
            pts.append((xe, bh))
        pts.append((xf0, hc))
        pts.append((xf1, hc))

        if i + 1 < len(notches) and xx > notches[i + 1][0]:
            nxt_xe, nxt_xf0 = notches[i + 1][0], notches[i + 1][1]
            xm = max(xf1, min(nxt_xf0, 0.5 * (xx + nxt_xe)))
            ridge_h = min(bh, hc + (xm - xf1) / slope if slope > 0 else bh)
            pts.append((xm, ridge_h))
        else:
            pts.append((xx, bh))

    tip_end = fmt["blade_len_mm"]
    bevel_start = max(pts[-1][0], tip_end - fmt["tip_bevel_mm"])
    if bevel_start > pts[-1][0]:
        pts.append((bevel_start, bh))
    pts.append((tip_end, fmt["tip_h_mm"]))
    return pts


def blade_outline(fmt, cuts, px_per_mm, shoulder_x, spine_y):
    """Convert `fmt` and `cuts` into integer screen coordinates anchored at shoulder/spine."""
    scale = clamp_scale(px_per_mm)
    mm_pts = blade_profile_mm(fmt, cuts)
    top_pts = [
        (shoulder_x + mm_to_px(x_mm, scale), spine_y - mm_to_px(h_mm, scale))
        for x_mm, h_mm in mm_pts
    ]
    pin_xs = [
        shoulder_x + mm_to_px(fmt["first_pin_mm"] + i * fmt["pin_spacing_mm"], scale)
        for i in range(fmt["pins"])
    ]
    tip_x = shoulder_x + mm_to_px(fmt["blade_len_mm"], scale)
    return {
        "top_pts": top_pts,
        "pin_xs": pin_xs,
        "shoulder_x": int(shoulder_x),
        "spine_y": int(spine_y),
        "tip_x": int(tip_x),
        "blade_top_y": spine_y - mm_to_px(fmt["blade_h_mm"], scale),
    }
