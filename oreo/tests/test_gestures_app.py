"""Hardware-free tests for the Gestures app's button controls."""

import importlib.util
import sys
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def load(relative_path, name):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeOS:
    def __init__(self):
        self.settings = {}
        self.quit_calls = 0

    def settings_get(self, key, default=None):
        return self.settings.get(key, default)

    def settings_set(self, key, value):
        self.settings[key] = value

    def quit(self):
        self.quit_calls += 1


class GesturesAppTest(unittest.TestCase):
    def setUp(self):
        self.api = load("oreoOS/api.py", "gestures_api_under_test")
        base_app = load("oreoOS/app.py", "gestures_base_app_under_test")

        # Give app.py only the OS interfaces it needs. Do not import the
        # hardware-facing oreoOS package or mutate its global App attribute.
        package = types.ModuleType("oreoOS")
        package.__path__ = []
        package.App = base_app.App
        package.api = self.api
        package.theme = types.ModuleType("oreoOS.theme")
        package.widgets = types.ModuleType("oreoOS.widgets")
        package.widgets.HEADER_H = 28

        names = ("oreoOS", "oreoOS.api", "oreoOS.theme", "oreoOS.widgets")
        saved = {name: sys.modules.get(name) for name in names}
        sys.modules["oreoOS"] = package
        sys.modules["oreoOS.api"] = self.api
        sys.modules["oreoOS.theme"] = package.theme
        sys.modules["oreoOS.widgets"] = package.widgets
        self.addCleanup(self._restore_modules, saved)

        self.mod = load(
            "apps_market/gestures/src/app.py",
            "gestures_app_under_test",
        )
        self.os_obj = FakeOS()
        self.app = self.mod.App()
        self.app.on_enter(self.os_obj)

    @staticmethod
    def _restore_modules(saved):
        for name, module in saved.items():
            if module is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = module

    def test_b_exits_the_app(self):
        self.app.on_button_press(self.api.BTN_B)
        self.assertEqual(self.os_obj.quit_calls, 1)

    def test_home_button_does_not_quit(self):
        self.app.on_button_press(self.api.BTN_HOME)
        self.assertEqual(self.os_obj.quit_calls, 0)

    def test_up_and_down_still_navigate(self):
        self.app.on_button_press(self.api.BTN_UP)
        self.assertEqual(self.app._sel, self.app.ROWS[-1])

        self.app.on_button_press(self.api.BTN_DOWN)
        self.assertEqual(self.app._sel, self.app.ROW_MASTER)

    def test_a_still_toggles_selected_setting(self):
        self.assertFalse(
            self.os_obj.settings_get("gestures_enabled", False)
        )

        self.app.on_button_press(self.api.BTN_A)

        self.assertTrue(
            self.os_obj.settings_get("gestures_enabled", False)
        )


if __name__ == "__main__":
    unittest.main()
