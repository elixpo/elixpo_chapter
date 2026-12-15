"""Hardware-free unit tests for oreoOS/gestures.py state machines.

    python3 -m unittest discover -s tests -v
"""

import importlib.util
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent


def _load_gestures():
    spec = importlib.util.spec_from_file_location(
        "oreo_gestures_under_test", ROOT / "oreoOS/gestures.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _FakeClock:
    def __init__(self, start_ms=1000):
        self.now = start_ms

    def advance(self, delta_ms):
        self.now += delta_ms
        return self.now

    def ticks_ms(self):
        return self.now

    @staticmethod
    def ticks_diff(a, b):
        return a - b

    @staticmethod
    def ticks_add(base, delta):
        return base + delta


class _DummyOS:
    def __init__(self, settings=None):
        self._settings = dict(settings or {})

    def settings_get(self, key, default=None):
        return self._settings.get(key, default)

    def settings_set(self, key, value):
        self._settings[key] = value


class _DummyIMU:
    def __init__(self):
        self.awake = False

    def wake(self):
        self.awake = True

    def sleep(self):
        self.awake = False

    def enable_cycle_mode(self, rate_hz=5):
        self.rate_hz = rate_hz

    def enable_motion_int(self, thresh_mg=128, duration_ms=1):
        self.motion_int = (thresh_mg, duration_ms)

    def read_accel_g(self):
        return (0.0, 0.0, 1.0)


class GestureStateMachineTest(unittest.TestCase):
    def setUp(self):
        self.gmod = _load_gestures()
        self.clock = _FakeClock(start_ms=1000)
        patcher = mock.patch.object(self.gmod, "time", self.clock)
        self.addCleanup(patcher.stop)
        patcher.start()

        self.os_obj = _DummyOS({self.gmod.SET_ENABLED: True})
        self.imu = _DummyIMU()
        self.det = self.gmod.Gestures(self.os_obj, self.imu)

    def _configure(self, settings):
        self.os_obj.settings_set(self.gmod.SET_ENABLED, True)
        for key, value in settings.items():
            self.os_obj.settings_set(key, value)
        self.det.apply_settings()

    def _events(self):
        out = []
        while True:
            ev = self.det.pop_event()
            if ev is None:
                return out
            out.append(ev)

    # ── _detect_tap ──────────────────────────────────────────────────────
    def test_single_spike_emits_tap_and_respects_refractory(self):
        self._configure({self.gmod.SET_TAP: True})
        now = self.clock.ticks_ms()

        self.det._detect_tap(self.gmod.TAP_PEAK_G + 0.4, now)
        events = self._events()
        self.assertEqual([e["kind"] for e in events], ["tap"])

        # Spike inside TAP_REFRACTORY_MS produces no event.
        later = self.clock.advance(self.gmod.TAP_REFRACTORY_MS - 10)
        self.det._detect_tap(self.gmod.TAP_PEAK_G + 0.5, later)
        self.assertEqual(self._events(), [])

    def test_two_spikes_within_double_tap_window_emit_double_tap(self):
        self._configure({
            self.gmod.SET_TAP: True,
            self.gmod.SET_DOUBLE_TAP: True,
        })

        t0 = self.clock.ticks_ms()
        self.det._detect_tap(self.gmod.TAP_PEAK_G + 0.3, t0)
        self.assertEqual(self._events(), [])

        # Return below TAP_RETURN_G to re-arm before the second spike.
        t1 = self.clock.advance(50)
        self.det._detect_tap(self.gmod.TAP_RETURN_G - 0.2, t1)

        t2 = self.clock.advance(self.gmod.DOUBLE_TAP_MAX_MS - 100)
        self.det._detect_tap(self.gmod.TAP_PEAK_G + 0.3, t2)

        events = self._events()
        self.assertEqual([e["kind"] for e in events], ["double_tap"])

    def test_double_tap_on_single_tap_off_ignores_single_spike(self):
        self._configure({
            self.gmod.SET_TAP: False,
            self.gmod.SET_DOUBLE_TAP: True,
        })

        t0 = self.clock.ticks_ms()
        self.det._detect_tap(self.gmod.TAP_PEAK_G + 0.4, t0)
        self.assertEqual(self._events(), [])

        # Advance well past DOUBLE_TAP_MAX_MS without a second spike.
        t1 = self.clock.advance(self.gmod.DOUBLE_TAP_MAX_MS + 200)
        self.det._detect_tap(self.gmod.TAP_RETURN_G - 0.2, t1)
        self.assertEqual(self._events(), [])

    # ── _detect_flip_up ──────────────────────────────────────────────────
    def test_lift_and_sustained_tilt_emits_flip_up(self):
        self._configure({
            self.gmod.SET_FLIP_UP: True,
            self.gmod.SET_FLIP_UP_ACTION: self.gmod.ACTION_NOTIFS,
        })

        t0 = self.clock.ticks_ms()
        # Resting flat, then lifted (az drops below FLIP_AZ_LIFTED_MAX).
        self.det._detect_flip_up(0.0, 0.0, self.gmod.FLIP_AZ_REST_MIN, t0)
        t1 = self.clock.advance(40)
        self.det._detect_flip_up(0.0, 0.0, self.gmod.FLIP_AZ_LIFTED_MAX - 0.1, t1)
        self.assertEqual(self.det._flip_phase, "lifted")

        # Tilt back past FLIP_TILT_DELTA and hold for FLIP_SUSTAIN_MS.
        t2 = self.clock.advance(40)
        tilted_ay = self.gmod.FLIP_TILT_DELTA + 0.15
        self.det._detect_flip_up(0.0, tilted_ay, 0.3, t2)
        self.assertEqual(self.det._flip_phase, "tilted")
        self.assertEqual(self._events(), [])

        t3 = self.clock.advance(self.gmod.FLIP_SUSTAIN_MS)
        self.det._detect_flip_up(0.0, tilted_ay, 0.3, t3)
        events = self._events()
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["kind"], "flip_up")
        self.assertEqual(events[0]["action"], self.gmod.ACTION_NOTIFS)

    def test_putting_badge_down_without_tilting_resets_flip_state(self):
        self._configure({self.gmod.SET_FLIP_UP: True})

        t0 = self.clock.ticks_ms()
        self.det._detect_flip_up(0.0, 0.0, self.gmod.FLIP_AZ_REST_MIN, t0)
        t1 = self.clock.advance(30)
        self.det._detect_flip_up(0.0, 0.0, self.gmod.FLIP_AZ_LIFTED_MAX - 0.1, t1)
        self.assertEqual(self.det._flip_phase, "lifted")

        # Set back down without tilting.
        t2 = self.clock.advance(30)
        self.det._detect_flip_up(0.0, 0.0, self.gmod.FLIP_AZ_REST_MIN, t2)
        self.assertEqual(self.det._flip_phase, "rest")
        self.assertEqual(self._events(), [])

    # ── _detect_hard_shake ───────────────────────────────────────────────
    def test_short_shake_emits_nothing_and_sustained_shake_emits_hard_shake(self):
        self._configure({self.gmod.SET_HARD_SHAKE: True})
        peak = self.gmod.SHAKE_PEAK_G + 0.4

        # Short shake (well under SHAKE_HOLD_MS = 5000 ms) with alternating signs.
        for i in range(10):
            t = self.clock.advance(50)
            ax = peak if i % 2 == 0 else -peak
            mag = (ax * ax + 1.0) ** 0.5
            self.det._detect_hard_shake(ax, 0.0, 1.0, mag, t)
        self.assertEqual(self._events(), [])

        # Continue alternating at >= SHAKE_MIN_REVS_PS until SHAKE_HOLD_MS elapses.
        steps_needed = (self.gmod.SHAKE_HOLD_MS // 100) + 5
        for i in range(steps_needed):
            t = self.clock.advance(100)
            ax = peak if i % 2 == 0 else -peak
            mag = (ax * ax + 1.0) ** 0.5
            self.det._detect_hard_shake(ax, 0.0, 1.0, mag, t)

        events = self._events()
        self.assertTrue(any(e["kind"] == "hard_shake" for e in events))


if __name__ == "__main__":
    unittest.main()
