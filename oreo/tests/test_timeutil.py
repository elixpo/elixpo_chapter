"""Host tests for oreoOS.timeutil NTP sync success path and now()."""

import calendar
import importlib.util
import sys
import time as _real_time
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _load_timeutil():
    spec = importlib.util.spec_from_file_location(
        "oreoOS.timeutil_test_mod", ROOT / "oreoOS" / "timeutil.py"
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _FakeRTC:
    def __init__(self, state):
        self._state = state

    def datetime(self, tup):
        if self._state["raise_msg"] is not None:
            raise RuntimeError(self._state["raise_msg"])
        self._state["calls"].append(tup)
        y, m, d, _wd1, hh, mm, ss, _sub = tup
        self._state["clock"] = calendar.timegm((y, m, d, hh, mm, ss, 0, 0, 0))


class _FakeTime:
    def __init__(self, state):
        self._state = state

    def time(self):
        return self._state["clock"]

    def localtime(self, secs=None):
        if secs is None:
            secs = self._state["clock"]
        return _real_time.gmtime(secs)


class TimeutilSyncSuccessTest(unittest.TestCase):
    def setUp(self):
        self._saved = {}
        for name in ("oreoWare", "oreoWare.wifi", "oreoOS", "oreoOS.profile",
                     "machine", "time"):
            self._saved[name] = sys.modules.get(name)

        self.rtc_state = {"calls": [], "clock": 0, "raise_msg": None}

        oreoware = types.ModuleType("oreoWare")
        wifi = types.ModuleType("oreoWare.wifi")
        wifi.is_connected = lambda: True
        oreoware.wifi = wifi

        oreoos = types.ModuleType("oreoOS")
        profile = types.ModuleType("oreoOS.profile")
        profile.get = lambda key, default=None: default
        oreoos.profile = profile

        machine = types.ModuleType("machine")
        machine.RTC = lambda: _FakeRTC(self.rtc_state)

        sys.modules["oreoWare"] = oreoware
        sys.modules["oreoWare.wifi"] = wifi
        sys.modules["oreoOS"] = oreoos
        sys.modules["oreoOS.profile"] = profile
        sys.modules["machine"] = machine
        sys.modules["time"] = _FakeTime(self.rtc_state)

        self.tu = _load_timeutil()

    def tearDown(self):
        for name, prev in self._saved.items():
            if prev is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = prev

    def test_sync_writes_utc_and_shifts_across_midnight_and_month_end(self):
        # 2026-03-31 20:30:00 UTC (Tuesday -> tm_wday=1 -> RTC wd=2).
        t_mar31 = calendar.timegm((2026, 3, 31, 20, 30, 0, 0, 0, 0))
        self.tu._ntp_raw = lambda: t_mar31

        # Offset 0: single UTC write.
        self.rtc_state["calls"].clear()
        self.assertEqual(self.tu.sync_from_ntp(0), (True, "synced"))
        self.assertEqual(self.rtc_state["calls"], [
            (2026, 3, 31, 2, 20, 30, 0, 0),
        ])

        # Offset +5.5: crosses midnight and month end into 2026-04-01 02:00:00 (Wed -> wd=3).
        self.rtc_state["calls"].clear()
        self.assertEqual(self.tu.sync_from_ntp(5.5), (True, "synced"))
        self.assertEqual(self.rtc_state["calls"], [
            (2026, 3, 31, 2, 20, 30, 0, 0),
            (2026, 4, 1, 3, 2, 0, 0, 0),
        ])

        # 2026-04-01 01:30:00 UTC with -4: crosses midnight and month end back to 2026-03-31 21:30:00.
        t_apr01 = calendar.timegm((2026, 4, 1, 1, 30, 0, 0, 0, 0))
        self.tu._ntp_raw = lambda: t_apr01
        self.rtc_state["calls"].clear()
        self.assertEqual(self.tu.sync_from_ntp(-4), (True, "synced"))
        self.assertEqual(self.rtc_state["calls"], [
            (2026, 4, 1, 3, 1, 30, 0, 0),
            (2026, 3, 31, 2, 21, 30, 0, 0),
        ])

    def test_none_offset_reads_profile_and_falls_back_to_zero(self):
        t_base = calendar.timegm((2026, 5, 10, 12, 0, 0, 0, 0, 0))
        self.tu._ntp_raw = lambda: t_base

        # Profile returns 5.5 -> shifted write happens.
        sys.modules["oreoOS.profile"].get = lambda key, default=None: 5.5 if key == "TIMEZONE_OFFSET" else default
        self.rtc_state["calls"].clear()
        self.assertEqual(self.tu.sync_from_ntp(None), (True, "synced"))
        self.assertEqual(len(self.rtc_state["calls"]), 2)
        self.assertEqual(self.rtc_state["calls"][1], (2026, 5, 10, 7, 17, 30, 0, 0))

        # Profile import fails -> falls back to 0 (single UTC write).
        sys.modules["oreoOS.profile"] = None
        del sys.modules["oreoOS"].profile
        self.rtc_state["calls"].clear()
        self.assertEqual(self.tu.sync_from_ntp(None), (True, "synced"))
        self.assertEqual(self.rtc_state["calls"], [
            (2026, 5, 10, 7, 12, 0, 0, 0),
        ])

    def test_status_ts_count_and_rtc_write_failure(self):
        t_base = calendar.timegm((2026, 5, 10, 12, 0, 0, 0, 0, 0))
        self.tu._ntp_raw = lambda: t_base

        self.assertEqual(self.tu.last_sync_status(), "never")
        self.assertEqual(self.tu.last_sync_ts(), 0)
        self.assertEqual(self.tu.sync_count(), 0)

        self.assertEqual(self.tu.sync_from_ntp(0), (True, "synced"))
        self.assertEqual(self.tu.last_sync_status(), "ok")
        self.assertEqual(self.tu.last_sync_ts(), t_base)
        self.assertEqual(self.tu.sync_count(), 1)

        # RTC().datetime raises -> status becomes "failed" with truncated message.
        self.rtc_state["raise_msg"] = "rtc hardware write error too long"
        ok, msg = self.tu.sync_from_ntp(0)
        self.assertFalse(ok)
        self.assertEqual(msg, "rtc hardware write e")
        self.assertEqual(len(msg), 20)
        self.assertEqual(self.tu.last_sync_status(), "failed")
        self.assertEqual(self.tu.sync_count(), 1)

    def test_now_localtime_branch_without_datetime(self):
        # 2026-04-01 02:04:05 (Wednesday -> tm_wday=2).
        self.rtc_state["clock"] = calendar.timegm((2026, 4, 1, 2, 4, 5, 0, 0, 0))
        saved_dt = sys.modules.get("datetime")
        sys.modules["datetime"] = None
        try:
            tu_mp = _load_timeutil()
            self.assertEqual(tu_mp.now(), (2, 4, 5, "Wed", 1, "Apr", 2026))
        finally:
            if saved_dt is None:
                sys.modules.pop("datetime", None)
            else:
                sys.modules["datetime"] = saved_dt


if __name__ == "__main__":
    unittest.main()
