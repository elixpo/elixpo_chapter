"""Key Copier — 1:1 pin-tumbler key gauge and bitting recorder.

Controls: L/R select cut, U/D step depth, C switch format, A menu, B back.
"""

import oreoOS
from oreoOS import api, widgets

from . import formats, geometry, render, saved

MODE_MEASURE, MODE_CALIBRATE, MODE_SAVED, MODE_SAVE_TAG, MODE_MENU = 0, 1, 2, 3, 4
MENU_ITEMS = ("Save code", "Saved keys", "Calibrate")
SCALE_STEP = 0.05
SHOULDER_X = 54
SPINE_Y = widgets.HEADER_H + 136


class App(oreoOS.App):
    name = "Key Copier"
    CAPTURES_C = True

    def on_enter(self, os):
        super().on_enter(os)
        self._data = saved.load_data()
        self._fmt_idx = 0
        self._cuts = formats.default_cuts(self._fmt())
        self._drafts = {self._fmt()["id"]: self._cuts}
        self._sel_cut = 0
        self._mode = MODE_MEASURE
        self._menu_idx = 0
        self._saved_idx = 0
        self._tag_buf = saved.default_tag_buf(self._fmt(), len(self._data["keys"]))
        self._tag_pos = 0
        self._saved_flash = 0.0
        self._flash_msg = "Saved!"
        self._flash_ok = True
        self._confirm_del = None
        self._confirm_clear = False
        self._state_dirty = False
        self._dirty = True

    def invalidate(self):
        """Disarm pending C-confirm prompts when an OS overlay covered the app."""
        self._confirm_del = None
        self._confirm_clear = False
        self._dirty = True

    def on_exit(self):
        if self._state_dirty and saved.save_data(self._data):
            self._state_dirty = False

    def _fmt(self):
        return formats.FORMATS[self._fmt_idx]

    def _persist(self, flash_s):
        ok = saved.save_data(self._data)
        if ok:
            self._state_dirty = False
        self._flash_ok = ok
        self._flash_msg = "Saved!" if ok else "Save failed!"
        self._saved_flash = flash_s

    def on_button_press(self, btn):
        if self._mode == MODE_MEASURE:
            self._btn_measure(btn)
        elif self._mode == MODE_CALIBRATE:
            self._btn_calibrate(btn)
        elif self._mode == MODE_SAVED:
            self._btn_saved(btn)
        elif self._mode == MODE_SAVE_TAG:
            self._btn_save_tag(btn)
        elif self._mode == MODE_MENU:
            self._btn_menu(btn)

        self._dirty = True

    def _btn_measure(self, btn):
        fmt = self._fmt()
        max_d = len(fmt["codes"]) - 1
        if btn == api.BTN_LEFT:
            self._sel_cut = (self._sel_cut - 1) % fmt["pins"]
        elif btn == api.BTN_RIGHT:
            self._sel_cut = (self._sel_cut + 1) % fmt["pins"]
        elif btn == api.BTN_UP:
            self._cuts[self._sel_cut] = max(0, self._cuts[self._sel_cut] - 1)
        elif btn == api.BTN_DOWN:
            self._cuts[self._sel_cut] = min(max_d, self._cuts[self._sel_cut] + 1)
        elif btn == api.BTN_C:
            self._drafts[fmt["id"]] = self._cuts
            self._fmt_idx = (self._fmt_idx + 1) % len(formats.FORMATS)
            nxt = self._fmt()
            self._cuts = self._drafts.setdefault(nxt["id"], formats.default_cuts(nxt))
            self._sel_cut = min(self._sel_cut, nxt["pins"] - 1)
        elif btn == api.BTN_A:
            self._menu_idx = 0
            self._mode = MODE_MENU
        elif btn == api.BTN_B:
            if self.os is not None:
                self.os.quit()

    def _btn_menu(self, btn):
        if btn == api.BTN_B:
            self._mode = MODE_MEASURE
        elif btn in (api.BTN_UP, api.BTN_DOWN):
            step = -1 if btn == api.BTN_UP else 1
            self._menu_idx = (self._menu_idx + step) % len(MENU_ITEMS)
        elif btn == api.BTN_A:
            if self._menu_idx == 0:
                self._tag_buf = saved.default_tag_buf(
                    self._fmt(), len(self._data["keys"]))
                self._tag_pos = 0
                self._confirm_clear = False
                self._mode = MODE_SAVE_TAG
            elif self._menu_idx == 1:
                self._confirm_del = None
                self._mode = MODE_SAVED
            else:
                self._mode = MODE_CALIBRATE

    def _btn_calibrate(self, btn):
        if btn == api.BTN_LEFT:
            self._data["px_per_mm"] = geometry.clamp_scale(
                self._data["px_per_mm"] - SCALE_STEP)
            self._state_dirty = True
        elif btn == api.BTN_RIGHT:
            self._data["px_per_mm"] = geometry.clamp_scale(
                self._data["px_per_mm"] + SCALE_STEP)
            self._state_dirty = True
        elif btn in (api.BTN_UP, api.BTN_DOWN):
            opts = geometry.REF_MM_OPTIONS
            i = opts.index(self._data["ref_mm"]) if self._data["ref_mm"] in opts else 0
            step = 1 if btn == api.BTN_UP else -1
            self._data["ref_mm"] = opts[(i + step) % len(opts)]
            self._state_dirty = True
        elif btn == api.BTN_C:
            cur = self._data["px_per_mm"]
            self._data["px_per_mm"] = (
                geometry.PANEL_20_PX_PER_MM
                if abs(cur - geometry.DEFAULT_PX_PER_MM) < 0.5
                else geometry.DEFAULT_PX_PER_MM
            )
            self._state_dirty = True
        elif btn == api.BTN_A:
            self._persist(1.0)
            self._mode = MODE_MEASURE
        elif btn == api.BTN_B:
            self._mode = MODE_MEASURE

    def _btn_saved(self, btn):
        keys = self._data["keys"]
        if btn == api.BTN_B:
            self._confirm_del = None
            self._mode = MODE_MEASURE
            return
        if not keys:
            self._confirm_del = None
            return
        if btn == api.BTN_UP:
            self._confirm_del = None
            self._saved_idx = (self._saved_idx - 1) % len(keys)
        elif btn == api.BTN_DOWN:
            self._confirm_del = None
            self._saved_idx = (self._saved_idx + 1) % len(keys)
        elif btn == api.BTN_A:
            self._confirm_del = None
            e = keys[self._saved_idx]
            self._fmt_idx = (
                formats.FORMAT_IDS.index(e["fmt"])
                if e["fmt"] in formats.FORMAT_IDS else 0
            )
            self._cuts = formats.clamp_cuts(self._fmt(), e["cuts"])
            self._drafts[self._fmt()["id"]] = self._cuts
            self._sel_cut = 0
            self._mode = MODE_MEASURE
        elif btn == api.BTN_C:
            # Two-press confirm keeps the first C of a panel double-tap non-destructive.
            if self._confirm_del == self._saved_idx:
                saved.delete_key(self._data, self._saved_idx)
                self._state_dirty = True
                if saved.save_data(self._data):
                    self._state_dirty = False
                self._saved_idx = max(0, min(self._saved_idx, len(keys) - 1))
                self._confirm_del = None
            else:
                self._confirm_del = self._saved_idx

    def _btn_save_tag(self, btn):
        chars = saved.TAG_CHARS
        if btn == api.BTN_LEFT:
            self._confirm_clear = False
            self._tag_pos = (self._tag_pos - 1) % len(self._tag_buf)
        elif btn == api.BTN_RIGHT:
            self._confirm_clear = False
            self._tag_pos = (self._tag_pos + 1) % len(self._tag_buf)
        elif btn in (api.BTN_UP, api.BTN_DOWN):
            self._confirm_clear = False
            cur = self._tag_buf[self._tag_pos]
            idx = chars.index(cur) if cur in chars else 0
            step = 1 if btn == api.BTN_UP else -1
            self._tag_buf[self._tag_pos] = chars[(idx + step) % len(chars)]
        elif btn == api.BTN_C:
            if self._confirm_clear:
                self._tag_buf = [" " for _ in range(saved.MAX_TAG_LEN)]
                self._tag_pos = 0
                self._confirm_clear = False
            else:
                self._confirm_clear = True
        elif btn == api.BTN_A:
            self._confirm_clear = False
            name = "".join(self._tag_buf).strip() or self._fmt()["id"].upper()
            saved.add_key(self._data, name, self._fmt(), self._cuts)
            self._state_dirty = True
            self._persist(1.2)
            self._mode = MODE_MEASURE
        elif btn == api.BTN_B:
            self._confirm_clear = False
            self._mode = MODE_MEASURE

    def update(self, dt):
        if self._saved_flash > 0:
            self._saved_flash = max(0.0, self._saved_flash - dt)
            self._dirty = True

    def draw(self, d):
        if not self._dirty:
            return
        self._dirty = False
        if self._mode == MODE_MEASURE:
            fmt = self._fmt()
            outline = geometry.blade_outline(
                fmt, self._cuts, self._data["px_per_mm"], SHOULDER_X, SPINE_Y)
            render.draw_measure(
                d, fmt, self._cuts, self._sel_cut, outline,
                formats.bitting_string(fmt, self._cuts),
                self._saved_flash, self._flash_msg, self._flash_ok)
        elif self._mode == MODE_CALIBRATE:
            ref = self._data["ref_mm"]
            scale = self._data["px_per_mm"]
            render.draw_calibrate(d, ref, scale, geometry.calibration_bar_px(ref, scale))
        elif self._mode == MODE_SAVED:
            render.draw_saved(
                d, self._data["keys"], self._saved_idx,
                formats.get_format, self._confirm_del)
        elif self._mode == MODE_SAVE_TAG:
            render.draw_save_tag(
                d, self._tag_buf, self._tag_pos,
                formats.bitting_string(self._fmt(), self._cuts),
                self._confirm_clear)
        elif self._mode == MODE_MENU:
            render.draw_menu(d, MENU_ITEMS, self._menu_idx)
