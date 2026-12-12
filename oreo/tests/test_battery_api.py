import importlib.util
import sys
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _load(rel_path, mod_name):
    spec = importlib.util.spec_from_file_location(mod_name, ROOT / rel_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class BatteryApiTest(unittest.TestCase):
    def setUp(self):
        self.saved_mods = {
            k: sys.modules.get(k)
            for k in (
                "oreoOS",
                "oreoOS.api",
                "oreoOS.theme",
                "oreoOS.timeutil",
                "oreoOS.netsvc",
                "oreoOS.home",
                "oreoWare.battery",
            )
        }
        self.addCleanup(self._restore_mods)

        import time as _std_time
        self._had_ticks_ms = hasattr(_std_time, "ticks_ms")
        self._had_ticks_diff = hasattr(_std_time, "ticks_diff")
        self._orig_ticks_ms = getattr(_std_time, "ticks_ms", None)
        self._orig_ticks_diff = getattr(_std_time, "ticks_diff", None)
        if not self._had_ticks_ms:
            _std_time.ticks_ms = lambda: int(_std_time.monotonic() * 1000)
        if not self._had_ticks_diff:
            _std_time.ticks_diff = lambda a, b: a - b

        api_mod = _load("oreoOS/api.py", "oreoOS.api")
        theme_mod = _load("oreoOS/theme.py", "oreoOS.theme")
        timeutil_mod = types.ModuleType("oreoOS.timeutil")
        timeutil_mod.now = lambda: (2026, 12, 1, 12, 0, 0, 1, 335)

        netsvc_mod = types.ModuleType("oreoOS.netsvc")
        netsvc_mod.status = lambda: ("off", 0)
        netsvc_mod.poll = lambda: None

        pkg = types.ModuleType("oreoOS")
        pkg.api = api_mod
        pkg.theme = theme_mod
        pkg.timeutil = timeutil_mod
        pkg.netsvc = netsvc_mod
        pkg.App = _load("oreoOS/app.py", "oreoOS.app").App

        sys.modules["oreoOS"] = pkg
        sys.modules["oreoOS.api"] = api_mod
        sys.modules["oreoOS.theme"] = theme_mod
        sys.modules["oreoOS.timeutil"] = timeutil_mod
        sys.modules["oreoOS.netsvc"] = netsvc_mod
        sys.modules.pop("oreoWare.battery", None)

        self.api = api_mod
        self.home_mod = _load("oreoOS/home.py", "oreoOS.home")

    def _restore_mods(self):
        import time as _std_time
        if not self._had_ticks_ms and hasattr(_std_time, "ticks_ms"):
            delattr(_std_time, "ticks_ms")
        elif self._had_ticks_ms:
            _std_time.ticks_ms = self._orig_ticks_ms
        if not self._had_ticks_diff and hasattr(_std_time, "ticks_diff"):
            delattr(_std_time, "ticks_diff")
        elif self._had_ticks_diff:
            _std_time.ticks_diff = self._orig_ticks_diff

        for k, v in self.saved_mods.items():
            if v is None:
                sys.modules.pop(k, None)
            else:
                sys.modules[k] = v

    def test_home_does_not_import_oreoware_battery(self):
        src = (ROOT / "oreoOS" / "home.py").read_text(encoding="utf-8")
        self.assertNotIn("oreoWare.battery", src)
        self.assertNotIn("from oreoWare import battery", src)

    def test_home_falls_back_to_85_without_adc(self):
        home = self.home_mod.Home([])
        self.assertEqual(home._battery_pct, 85)
        home.on_enter(types.SimpleNamespace(adc=None))
        self.assertEqual(home._battery_pct, 85)

    def test_home_reads_battery_percent_via_os_adc(self):
        class FakeADC(self.api.ADC):
            def __init__(self, pct):
                self._pct = pct

            def battery_voltage(self):
                return 3.75

            def battery_percent(self):
                return self._pct

        adc = FakeADC(62)
        os_stub = types.SimpleNamespace(adc=adc)
        home = self.home_mod.Home([])
        home.on_enter(os_stub)
        self.assertEqual(home._battery_pct, 62)

        adc._pct = 45
        home._last_batt_ms = -40000
        home.update(0.016)
        self.assertEqual(home._battery_pct, 45)
        self.assertTrue(home._status_dirty)

    def test_home_reads_battery_voltage_via_api_helper(self):
        class VoltageOnlyADC(self.api.ADC):
            def battery_voltage(self):
                return 3.75

        home = self.home_mod.Home([])
        home.on_enter(types.SimpleNamespace(adc=VoltageOnlyADC()))
        self.assertGreater(home._battery_pct, 0)
        self.assertLess(home._battery_pct, 100)

    def test_api_adc_uses_lipo_curve(self):
        class CurveADC(self.api.ADC):
            def __init__(self, voltage):
                self._voltage = voltage

            def battery_voltage(self):
                return self._voltage

        self.assertEqual(CurveADC(3.80).battery_percent(), 50)
        self.assertEqual(CurveADC(4.20).battery_percent(), 100)
        self.assertEqual(CurveADC(3.30).battery_percent(), 0)

    def test_real_os_exposes_adc_with_battery_percent(self):
        saved = {
            k: sys.modules.get(k)
            for k in (
                "framebuf",
                "machine",
                "oreoWare",
                "oreoWare.pins",
                "oreoWare.adc",
                "oreoWare.battery",
                "oreoWare.os",
                "oreoOS.state",
            )
        }
        import time as _std_time
        _had_sleep_us = hasattr(_std_time, "sleep_us")
        _orig_sleep_us = getattr(_std_time, "sleep_us", None)
        if not _had_sleep_us:
            _std_time.sleep_us = lambda us: None
        _had_sleep_ms = hasattr(_std_time, "sleep_ms")
        _orig_sleep_ms = getattr(_std_time, "sleep_ms", None)
        if not _had_sleep_ms:
            _std_time.sleep_ms = lambda ms: None
        try:
            class _DummyPin:
                IN = 0
                OUT = 1
                PULL_UP = 2
                IRQ_FALLING = 1
                IRQ_RISING = 2

                def __init__(self, *args, **kwargs):
                    pass

                def value(self, *args):
                    return 1

                def irq(self, *args, **kwargs):
                    pass

                def __call__(self, *args):
                    return 1

            class _DummySPI:
                def __init__(self, *args, **kwargs):
                    pass

                def write(self, *args):
                    pass

            class _DummyFrameBuffer:
                RGB565 = 1

                def __init__(self, *args, **kwargs):
                    pass

                def fill(self, *args):
                    pass

                def pixel(self, *args):
                    pass

                def line(self, *args):
                    pass

                def rect(self, *args):
                    pass

                def text(self, *args):
                    pass

                def blit(self, *args):
                    pass

            fb_mod = types.ModuleType("framebuf")
            fb_mod.FrameBuffer = _DummyFrameBuffer
            fb_mod.RGB565 = _DummyFrameBuffer.RGB565
            sys.modules["framebuf"] = fb_mod

            machine_mod = types.ModuleType("machine")
            machine_mod.Pin = _DummyPin
            machine_mod.SPI = _DummySPI
            sys.modules["machine"] = machine_mod

            ware_pkg = types.ModuleType("oreoWare")
            ware_pkg.__path__ = [str(ROOT / "oreoWare")]
            sys.modules["oreoWare"] = ware_pkg

            pins_mod = _load("oreoWare/pins.py", "oreoWare.pins")
            sys.modules["oreoWare.pins"] = pins_mod
            ware_pkg.pins = pins_mod

            state_mod = types.ModuleType("oreoOS.state")
            state_mod.load = lambda name: {}
            state_mod.save = lambda name, data: None
            sys.modules["oreoOS.state"] = state_mod
            self.api.state = state_mod

            battery_mod = _load("oreoWare/battery.py", "oreoWare.battery")
            sys.modules["oreoWare.battery"] = battery_mod
            ware_pkg.battery = battery_mod

            adc_mod = _load("oreoWare/adc.py", "oreoWare.adc")
            sys.modules["oreoWare.adc"] = adc_mod
            ware_pkg.adc = adc_mod

            os_mod = _load("oreoWare/os.py", "oreoWare.os")
            sys.modules["oreoWare.os"] = os_mod
            ware_pkg.os = os_mod

            os_instance = os_mod.OS()
            self.assertIsNotNone(os_instance.adc)
            self.assertTrue(callable(os_instance.adc.battery_percent))
            self.assertEqual(os_instance.adc.battery_percent(), 85)
        finally:
            if not _had_sleep_us and hasattr(_std_time, "sleep_us"):
                delattr(_std_time, "sleep_us")
            elif _had_sleep_us:
                _std_time.sleep_us = _orig_sleep_us
            if not _had_sleep_ms and hasattr(_std_time, "sleep_ms"):
                delattr(_std_time, "sleep_ms")
            elif _had_sleep_ms:
                _std_time.sleep_ms = _orig_sleep_ms
            for k, v in saved.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v


if __name__ == "__main__":
    unittest.main()
