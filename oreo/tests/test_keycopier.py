"""Hardware-free host tests for Key Copier (apps_market/keycopier)."""

import importlib
import importlib.util
import sys
import tempfile
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _load(rel, name):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


fmt_mod = _load("apps_market/keycopier/src/formats.py", "kc_formats_ut")
geo_mod = _load("apps_market/keycopier/src/geometry.py", "kc_geometry_ut")


class FormatTest(unittest.TestCase):
    def test_formats_well_formed(self):
        for f in fmt_mod.FORMATS:
            self.assertGreaterEqual(f["pins"], 5)
            self.assertEqual(len(f["codes"]), len(f["heights_mm"]))
            self.assertGreater(
                f["blade_len_mm"],
                f["first_pin_mm"] + (f["pins"] - 1) * f["pin_spacing_mm"],
            )
            self.assertLessEqual(max(f["heights_mm"]), f["blade_h_mm"])
            self.assertTrue(all(
                f["heights_mm"][i] > f["heights_mm"][i + 1]
                for i in range(len(f["heights_mm"]) - 1)
            ))

    def test_bitting_and_clamp(self):
        kw1 = fmt_mod.get_format("kw1")
        self.assertEqual(fmt_mod.bitting_string(kw1, [0, 2, 4, 1, 5]), "1-3-5-2-6")
        self.assertEqual(fmt_mod.clamp_cuts(kw1, [-3, 99, 2]), [0, 6, 2, 0, 0])
        self.assertEqual(fmt_mod.get_format("missing")["id"], "kw1")


class GeometryTest(unittest.TestCase):
    def test_scale_clamp_and_mm_to_px(self):
        self.assertEqual(geo_mod.clamp_scale("bad"), geo_mod.DEFAULT_PX_PER_MM)
        self.assertEqual(geo_mod.clamp_scale(0.1), geo_mod.MIN_PX_PER_MM)
        self.assertEqual(geo_mod.clamp_scale(99.0), geo_mod.MAX_PX_PER_MM)
        self.assertEqual(geo_mod.mm_to_px(10.0, 5.56), 56)

    def test_deep_adjacent_cuts_keep_x_monotonic(self):
        for f in fmt_mod.FORMATS:
            deep = [len(f["codes"]) - 1] * f["pins"]
            pts = geo_mod.blade_profile_mm(f, deep)
            for i in range(len(pts) - 1):
                self.assertLessEqual(pts[i][0], pts[i + 1][0], f["id"])

    def test_calibration_scales_blade_and_bar(self):
        kw1 = fmt_mod.get_format("kw1")
        cuts = fmt_mod.default_cuts(kw1)
        o_28 = geo_mod.blade_outline(kw1, cuts, geo_mod.DEFAULT_PX_PER_MM, 54, 164)
        o_20 = geo_mod.blade_outline(kw1, cuts, geo_mod.PANEL_20_PX_PER_MM, 54, 164)
        self.assertGreater(o_20["tip_x"], o_28["tip_x"])
        self.assertEqual(len(o_28["pin_xs"]), kw1["pins"])
        self.assertGreater(
            geo_mod.calibration_bar_px(30.0, geo_mod.PANEL_20_PX_PER_MM),
            geo_mod.calibration_bar_px(30.0, geo_mod.DEFAULT_PX_PER_MM),
        )
        self.assertEqual(geo_mod.calibration_bar_px(53.98, geo_mod.DEFAULT_PX_PER_MM), 300)
        o_max = geo_mod.blade_outline(kw1, cuts, geo_mod.MAX_PX_PER_MM, 54, 164)
        self.assertLess(o_max["tip_x"], geo_mod.SCREEN_W - 6)


class _FakeDisplay:
    def __init__(self):
        self.calls = 0

    def _c(self, *a, **k):
        self.calls += 1

    clear = pixel = line = rect = text = blit = _c


class _FakeButtons:
    def is_pressed(self, b):
        return False


class _FakeOS:
    def __init__(self):
        self.buttons = _FakeButtons()
        self.quit_calls = 0

    def quit(self):
        self.quit_calls += 1


class AppSmokeTest(unittest.TestCase):
    def _import_app(self):
        saved_mods = {k: v for k, v in sys.modules.items()
                      if k == "oreoOS" or k.startswith("oreoOS.")
                      or k.startswith("apps_market.keycopier")}
        for k in saved_mods:
            del sys.modules[k]

        def restore():
            for k in [k for k in sys.modules
                      if k == "oreoOS" or k.startswith("oreoOS.")
                      or k.startswith("apps_market.keycopier")]:
                del sys.modules[k]
            sys.modules.update(saved_mods)

        self.addCleanup(restore)
        sys.path.insert(0, str(ROOT))
        self.addCleanup(sys.path.remove, str(ROOT))
        mod = importlib.import_module("apps_market.keycopier.src.app")
        api = importlib.import_module("oreoOS.api")
        widgets = importlib.import_module("oreoOS.widgets")
        old_wtime = widgets._time
        widgets._time = types.SimpleNamespace(ticks_ms=lambda: 0, ticks_diff=lambda a, b: a - b)
        self.addCleanup(setattr, widgets, "_time", old_wtime)
        return mod, api

    def _with_temp_state(self, mod):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        old_dir = mod.saved.state.STATE_DIR
        mod.saved.state.STATE_DIR = tmp.name + "/state"
        self.addCleanup(setattr, mod.saved.state, "STATE_DIR", old_dir)

    def test_saved_edge_cases_and_fallback(self):
        mod, _ = self._import_app()
        self._with_temp_state(mod)

        d = mod.saved.load_data()
        kw1 = mod.formats.get_format("kw1")
        for i in range(mod.saved.MAX_SAVED + 4):
            mod.saved.add_key(d, "Key %d" % i, kw1, [0, 1, 2, 3, 4])
        self.assertEqual(len(d["keys"]), mod.saved.MAX_SAVED)

        mod.saved.state.save(mod.saved.APP_ID, {"px_per_mm": "bad", "ref_mm": 99, "keys": 123})
        corrupt = mod.saved.load_data()
        self.assertEqual(corrupt["keys"], [])
        self.assertEqual(corrupt["ref_mm"], 30.0)

        old_state = mod.saved.state
        mod.saved.state = None
        self.addCleanup(setattr, mod.saved, "state", old_state)
        self.assertFalse(mod.saved.save_data(d))
        self.assertEqual(mod.saved.load_data()["keys"], [])

    def test_measure_format_drafts_and_calibrate(self):
        mod, api = self._import_app()
        self._with_temp_state(mod)

        app = mod.App()
        app.on_enter(_FakeOS())
        d = _FakeDisplay()

        app.draw(d)
        before = d.calls
        app.draw(d)
        self.assertEqual(d.calls, before)

        for b in (api.BTN_DOWN, api.BTN_RIGHT, api.BTN_DOWN, api.BTN_UP, api.BTN_RIGHT):
            app.on_button_press(b)
        kw1_cuts = list(app._cuts)
        app.on_button_press(api.BTN_C)
        self.assertEqual(app._fmt()["id"], "sc1")
        app.on_button_press(api.BTN_C)
        self.assertEqual(app._fmt()["id"], "kw1")
        self.assertEqual(app._cuts, kw1_cuts)

        # Open Calibrate via A menu -> Down x2 -> A.
        app.on_button_press(api.BTN_A)
        app.on_button_press(api.BTN_DOWN)
        app.on_button_press(api.BTN_DOWN)
        app.on_button_press(api.BTN_A)
        app.on_button_press(api.BTN_C)
        self.assertAlmostEqual(app._data["px_per_mm"], mod.geometry.PANEL_20_PX_PER_MM, places=3)
        app.on_button_press(api.BTN_LEFT)
        app.on_button_press(api.BTN_DOWN)
        app.draw(d)
        app.on_button_press(api.BTN_A)
        self.assertEqual(app._mode, mod.MODE_MEASURE)
        self.assertTrue(app._flash_ok)
        app.update(1.5)
        app.draw(d)
        self.assertGreater(d.calls, before)

    def test_save_tag_and_saved_list_flow(self):
        mod, api = self._import_app()
        self._with_temp_state(mod)

        app = mod.App()
        app.on_enter(_FakeOS())
        d = _FakeDisplay()

        # First C arms clear; invalidate() disarms it (panel double-tap guard).
        app.on_button_press(api.BTN_A)
        app.on_button_press(api.BTN_A)
        app.on_button_press(api.BTN_C)
        self.assertTrue(app._confirm_clear)
        app.invalidate()
        self.assertFalse(app._confirm_clear)
        app.on_button_press(api.BTN_B)
        self.assertEqual(app._data["keys"], [])

        # Confirm clear with two C taps, type "AB", and save.
        app.on_button_press(api.BTN_A)
        app.on_button_press(api.BTN_A)
        app.on_button_press(api.BTN_C)
        app.on_button_press(api.BTN_C)
        self.assertEqual("".join(app._tag_buf).strip(), "")
        for b in (api.BTN_UP, api.BTN_RIGHT, api.BTN_UP, api.BTN_UP, api.BTN_A):
            app.on_button_press(b)
        self.assertEqual(app._data["keys"][0]["tag"], "AB")
        app.draw(d)

        # Open Saved Keys via A menu -> Down -> A, load entry, then test two-press delete & empty back.
        app.on_button_press(api.BTN_A)
        app.on_button_press(api.BTN_DOWN)
        app.on_button_press(api.BTN_A)
        app.draw(d)
        app.on_button_press(api.BTN_A)
        self.assertEqual(app._mode, mod.MODE_MEASURE)

        app.on_button_press(api.BTN_A)
        app.on_button_press(api.BTN_DOWN)
        app.on_button_press(api.BTN_A)
        app.on_button_press(api.BTN_C)
        self.assertEqual(app._confirm_del, 0)
        app.invalidate()
        self.assertIsNone(app._confirm_del)
        app.on_button_press(api.BTN_C)
        app.draw(d)
        app.on_button_press(api.BTN_C)
        self.assertEqual(app._data["keys"], [])
        app.draw(d)
        app.on_button_press(api.BTN_B)
        self.assertEqual(app._mode, mod.MODE_MEASURE)

    def test_failed_save_reports_error_and_clean_exit_skips_write(self):
        mod, api = self._import_app()
        app = mod.App()
        old_save = mod.saved.save_data
        old_load = mod.saved.load_data
        calls = []
        mod.saved.load_data = lambda: mod.saved.default_data()
        mod.saved.save_data = lambda d: calls.append(d) or False
        self.addCleanup(setattr, mod.saved, "save_data", old_save)
        self.addCleanup(setattr, mod.saved, "load_data", old_load)

        app.on_enter(_FakeOS())
        app.on_exit()
        self.assertEqual(calls, [])

        app.on_button_press(api.BTN_A)
        app.on_button_press(api.BTN_A)
        app.on_button_press(api.BTN_A)
        self.assertFalse(app._flash_ok)
        self.assertEqual(app._flash_msg, "Save failed!")
        d = _FakeDisplay()
        app.draw(d)
        self.assertGreater(d.calls, 0)

    def test_b_always_goes_back_and_menu_reaches_all_screens(self):
        mod, api = self._import_app()
        self._with_temp_state(mod)

        os_obj = _FakeOS()
        app = mod.App()
        app.on_enter(os_obj)
        d = _FakeDisplay()

        # Menu opens on A, draws cleanly, and B returns to Measure without quitting.
        app.on_button_press(api.BTN_A)
        self.assertEqual(app._mode, mod.MODE_MENU)
        app.draw(d)
        app.on_button_press(api.BTN_B)
        self.assertEqual(app._mode, mod.MODE_MEASURE)
        self.assertEqual(os_obj.quit_calls, 0)

        # Every menu item opens its screen and B always returns to Measure.
        targets = [
            (0, mod.MODE_SAVE_TAG),
            (1, mod.MODE_SAVED),
            (2, mod.MODE_CALIBRATE),
        ]
        for downs, expected_mode in targets:
            app.on_button_press(api.BTN_A)
            for _ in range(downs):
                app.on_button_press(api.BTN_DOWN)
            app.on_button_press(api.BTN_A)
            self.assertEqual(app._mode, expected_mode)
            app.on_button_press(api.BTN_B)
            self.assertEqual(app._mode, mod.MODE_MEASURE)
            self.assertEqual(os_obj.quit_calls, 0)

        # B on Measure exits to the launcher.
        app.on_button_press(api.BTN_B)
        self.assertEqual(os_obj.quit_calls, 1)


if __name__ == "__main__":
    unittest.main()
