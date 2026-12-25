"""Hardware-free host tests for Level (apps_market/level)."""

import importlib
import importlib.util
import math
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


math_mod = _load("apps_market/level/src/level_math.py", "level_math_ut")


class MathTest(unittest.TestCase):
    def test_accel_to_tilt_vectors(self):
        self.assertEqual(math_mod.accel_to_tilt(0.0, 0.0, 0.0), (0.0, 0.0))
        p, r = math_mod.accel_to_tilt(0.0, 0.0, 1.0)
        self.assertAlmostEqual(p, 0.0, places=4)
        self.assertAlmostEqual(r, 0.0, places=4)

        s = math.sin(math.radians(10.0))
        c = math.cos(math.radians(10.0))
        p2, r2 = math_mod.accel_to_tilt(0.0, s, c)
        self.assertAlmostEqual(p2, 10.0, places=2)
        self.assertAlmostEqual(r2, 0.0, places=2)

    def test_mode_hysteresis_and_bar_axis(self):
        m = math_mod.detect_mode(0.0, 0.0, 1.0, math_mod.MODE_BUBBLE)
        self.assertEqual(m, math_mod.MODE_BUBBLE)
        # In the deadband (az=0.45), keep previous mode.
        self.assertEqual(math_mod.detect_mode(0.0, 0.89, 0.45, math_mod.MODE_BUBBLE), math_mod.MODE_BUBBLE)
        self.assertEqual(math_mod.detect_mode(0.0, 0.95, 0.2, math_mod.MODE_BUBBLE), math_mod.MODE_BAR)
        self.assertEqual(math_mod.detect_mode(0.0, 0.85, 0.48, math_mod.MODE_BAR), math_mod.MODE_BAR)
        self.assertEqual(math_mod.detect_mode(0.0, 0.2, 0.9, math_mod.MODE_BAR), math_mod.MODE_BUBBLE)

        self.assertEqual(math_mod.bar_angle_from_accel(0.02, 0.99, 89.0, 1.2), 1.2)
        self.assertEqual(math_mod.bar_angle_from_accel(0.99, 0.02, -1.5, 89.0), -1.5)

    def test_ema_filter_and_180_calibration(self):
        v = None
        for _ in range(40):
            v = math_mod.ema_step(v, 10.0, 0.03)
        self.assertGreater(v, 9.9)
        self.assertEqual(math_mod.ema_step(3.0, 10.0, 0.0), 3.0)

        # Table sloped (+2.3, -1.1), sensor error (+0.8, -0.4): 180-deg flip cancels slope.
        r0 = (2.3 + 0.8, -1.1 - 0.4)
        r180 = (-2.3 + 0.8, 1.1 - 0.4)
        off = math_mod.calc_offset_180(r0, r180)
        self.assertAlmostEqual(off[0], 0.8, places=4)
        self.assertAlmostEqual(off[1], -0.4, places=4)
        cp, cr = math_mod.apply_offset(r0[0], r0[1], off)
        self.assertAlmostEqual(cp, 2.3, places=4)
        self.assertAlmostEqual(cr, -1.1, places=4)

    def test_tolerance_and_clamping(self):
        self.assertTrue(math_mod.is_level_bubble(0.3, 0.3))
        self.assertFalse(math_mod.is_level_bubble(0.4, 0.4))
        self.assertTrue(math_mod.is_level_bar(-0.5))
        self.assertFalse(math_mod.is_level_bar(0.6))

        bx, by = math_mod.bubble_xy(45.0, -45.0, 160, 112, 40)
        self.assertLessEqual(math.hypot(bx - 160, by - 112), 40.5)
        self.assertEqual(math_mod.bar_x(-90.0, 160, 100), 260)


class _FakeDisplay:
    def __init__(self):
        self.calls = 0
        self.texts = []

    def clear(self, *a, **k):
        self.calls += 1

    def pixel(self, *a, **k):
        self.calls += 1

    def line(self, *a, **k):
        self.calls += 1

    def rect(self, *a, **k):
        self.calls += 1

    def text(self, s, *a, **k):
        self.calls += 1
        self.texts.append(s)

    def blit(self, *a, **k):
        self.calls += 1


class _FakeButtons:
    def __init__(self):
        self.held_ms = {}

    def pressed_for_ms(self, btn):
        return self.held_ms.get(btn, 0)


class _FakeIMU:
    def __init__(self, accel=(0.0, 0.0, 1.0)):
        self.accel = accel
        self.awake = False
        self.wakes = 0
        self.sleeps = 0

    def wake(self):
        self.awake = True
        self.wakes += 1

    def sleep(self):
        self.awake = False
        self.sleeps += 1

    def read_accel_g(self):
        return self.accel


class _FakeOS:
    def __init__(self, imu):
        self.buttons = _FakeButtons()
        self.imu = imu
        self.quit_calls = 0

    def quit(self):
        self.quit_calls += 1


class AppSmokeTest(unittest.TestCase):
    def _import_app(self):
        saved_mods = {k: v for k, v in sys.modules.items()
                      if k == "oreoOS" or k.startswith("oreoOS.")
                      or k.startswith("apps_market.level")}
        for k in saved_mods:
            del sys.modules[k]

        def restore():
            for k in [k for k in sys.modules
                      if k == "oreoOS" or k.startswith("oreoOS.")
                      or k.startswith("apps_market.level")]:
                del sys.modules[k]
            sys.modules.update(saved_mods)

        self.addCleanup(restore)
        sys.path.insert(0, str(ROOT))
        self.addCleanup(sys.path.remove, str(ROOT))
        mod = importlib.import_module("apps_market.level.src.app")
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

    def test_saved_fallback_and_clamp(self):
        mod, _ = self._import_app()
        self._with_temp_state(mod)

        self.assertTrue(mod.saved.save_offset(99.0, -99.0))
        self.assertEqual(mod.saved.load_offset(), (15.0, -15.0))

        old_state = mod.saved.state
        mod.saved.state = None
        self.addCleanup(setattr, mod.saved, "state", old_state)
        self.assertFalse(mod.saved.save_offset(1.0, 1.0))
        self.assertEqual(mod.saved.load_offset(), (0.0, 0.0))

    def test_hold_calibration_bar_mode_and_back(self):
        mod, api = self._import_app()
        self._with_temp_state(mod)
        imu = _FakeIMU((0.0, 0.0, 1.0))
        os_obj = _FakeOS(imu)
        app = mod.App()
        app.on_enter(os_obj)

        self.assertTrue(imu.awake)

        d = _FakeDisplay()
        app.update(0.05)
        app.draw(d)
        self.assertGreater(d.calls, 0)

        # Short press + release A freezes readings (HOLD).
        app.on_button_press(api.BTN_A)
        app.on_button_release(api.BTN_A)
        self.assertTrue(app._held)
        imu.accel = (0.0, 0.99, 0.05)
        app.update(0.1)
        app.draw(d)
        self.assertIn("HOLD", d.texts)
        before_idle = d.calls
        app.draw(d)
        self.assertEqual(d.calls, before_idle)

        # Release HOLD resets EMA filter and snaps cleanly to new orientation.
        app.on_button_press(api.BTN_A)
        app.on_button_release(api.BTN_A)
        self.assertFalse(app._held)
        self.assertIsNone(app._f_pitch)
        imu.accel = (0.0, 0.0, 1.0)
        app.update(0.03)
        self.assertAlmostEqual(app._f_pitch, 0.0, places=3)

        # invalidate() clears pending A-hold so panel overlays don't toggle HOLD.
        app.on_button_press(api.BTN_A)
        self.assertTrue(app._a_down)
        app.invalidate()
        self.assertFalse(app._a_down)
        app.on_button_release(api.BTN_A)
        self.assertFalse(app._held)

        app.on_button_press(api.BTN_A)
        os_obj.buttons.held_ms[api.BTN_A] = mod.HOLD_CAL_MS
        app.update(0.05)
        app.on_button_release(api.BTN_A)
        self.assertEqual(app._cal_step, 1)
        self.assertFalse(app._held)
        app.draw(d)

        # Sample step 1 (table +2 deg, bias +1 deg) and step 2 (180 deg turn).
        s_0 = math.radians(3.0)
        s_180 = math.radians(-1.0)
        imu.accel = (0.0, math.sin(s_0), math.cos(s_0))
        app.on_button_press(api.BTN_A)
        self.assertEqual(app._cal_step, 2)
        app.draw(d)
        imu.accel = (0.0, math.sin(s_180), math.cos(s_180))
        app.on_button_press(api.BTN_A)
        self.assertEqual(app._cal_step, 0)
        self.assertTrue(app._cal_ok)
        self.assertAlmostEqual(app._offset[0], 1.0, places=2)
        self.assertEqual(mod.saved.load_offset()[0], round(app._offset[0], 3))

        # Calibrated toast displays while active, then counts down and clears.
        app.draw(d)
        self.assertIn("Calibrated!", d.texts)
        d.texts.clear()
        app.update(2.0)
        self.assertEqual(app._cal_toast, 0.0)
        app.draw(d)
        self.assertNotIn("Calibrated!", d.texts)

        # Upright edge triggers bar view automatically.
        imu.accel = (0.02, 0.99, 0.05)
        app.update(0.05)
        self.assertEqual(app._mode, mod.level_math.MODE_BAR)
        app.draw(d)

        # B in calibration steps back & resets filter; B in Level quits to launcher.
        app._cal_step = 1
        app.on_button_press(api.BTN_B)
        self.assertEqual(app._cal_step, 0)
        self.assertIsNone(app._f_pitch)
        self.assertEqual(os_obj.quit_calls, 0)
        app.on_button_press(api.BTN_B)
        self.assertEqual(os_obj.quit_calls, 1)

        app.on_exit()
        self.assertFalse(imu.awake)

    def test_failed_calibration_save_shows_ram_badge(self):
        mod, api = self._import_app()
        old_state = mod.saved.state
        mod.saved.state = None
        self.addCleanup(setattr, mod.saved, "state", old_state)

        os_obj = _FakeOS(_FakeIMU((0.0, 0.0, 1.0)))
        app = mod.App()
        app.on_enter(os_obj)
        app._cal_step = 1
        app.on_button_press(api.BTN_A)
        app.on_button_press(api.BTN_A)
        self.assertFalse(app._cal_ok)
        d = _FakeDisplay()
        app.draw(d)
        self.assertIn("Cal (RAM)", d.texts)
        self.assertNotIn("Calibrated!", d.texts)

    def test_no_imu_fallback_and_os_without_imu_attr(self):
        mod, api = self._import_app()
        self._with_temp_state(mod)
        bare_os = types.SimpleNamespace(buttons=_FakeButtons(), quit_calls=0)
        bare_os.quit = lambda: setattr(bare_os, "quit_calls", bare_os.quit_calls + 1)

        app = mod.App()
        app.on_enter(bare_os)
        self.assertIsNone(app._imu)
        d = _FakeDisplay()
        app.update(0.05)
        app.draw(d)
        self.assertIn("No MPU-6050 IMU found", d.texts)
        app.on_button_press(api.BTN_A)
        app.on_button_press(api.BTN_B)
        self.assertEqual(bare_os.quit_calls, 1)

    def test_detect_and_cache_fallback_without_cached_os_imu(self):
        mod, _ = self._import_app()
        self._with_temp_state(mod)
        fake_imu = _FakeIMU((0.0, 0.0, 1.0))
        fake_imu.awake = False

        fake_imu_mod = types.ModuleType("oreoWare.imu")
        fake_imu_mod.detect = lambda: fake_imu
        fake_pkg = types.ModuleType("oreoWare")
        fake_pkg.imu = fake_imu_mod

        old_pkg = sys.modules.get("oreoWare")
        old_imu = sys.modules.get("oreoWare.imu")
        sys.modules["oreoWare"] = fake_pkg
        sys.modules["oreoWare.imu"] = fake_imu_mod

        def _restore():
            if old_pkg is None:
                sys.modules.pop("oreoWare", None)
            else:
                sys.modules["oreoWare"] = old_pkg
            if old_imu is None:
                sys.modules.pop("oreoWare.imu", None)
            else:
                sys.modules["oreoWare.imu"] = old_imu

        self.addCleanup(_restore)

        bare_os = types.SimpleNamespace(buttons=_FakeButtons(), quit_calls=0)
        app = mod.App()
        app.on_enter(bare_os)
        self.assertIs(app._imu, fake_imu)
        self.assertIs(getattr(bare_os, "_imu", None), fake_imu)
        self.assertTrue(fake_imu.awake)

        app.on_exit()
        self.assertFalse(fake_imu.awake)


if __name__ == "__main__":
    unittest.main()
