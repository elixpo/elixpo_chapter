"""Tests for `falera logs --crashes` and `oreo_cli.crashes`."""

import unittest

from fake import FakeTransport
from helpers import run_cli

from oreo_cli import crashes


SAMPLE_LOG = (
    "--- t=850000000 app racer\n"
    "Traceback (most recent call last):\n"
    '  File "/apps/racer/src/app.py", line 42, in update\n'
    "ZeroDivisionError: division by zero\n"
    "--- t=850000065 oreoOS/launcher\n"
    "Traceback (most recent call last):\n"
    '  File "/oreoOS/launcher.py", line 110, in _open\n'
    '  File "/oreoWare/display.py", line 19, in clear\n'
    "RuntimeError: display busy\n"
)


class CrashParserTest(unittest.TestCase):
    def test_two_entries_newest_first(self):
        entries = crashes.parse_crash_log(SAMPLE_LOG)
        self.assertEqual(len(entries), 2)
        self.assertEqual(entries[0]["context"], "oreoOS/launcher")
        self.assertEqual(entries[0]["where"], "oreoWare/display.py:19")
        self.assertEqual(entries[0]["error"], "RuntimeError: display busy")
        self.assertEqual(entries[0]["time"], crashes.format_time(850000065))

        self.assertEqual(entries[1]["context"], "app racer")
        self.assertEqual(entries[1]["where"], "apps/racer/src/app.py:42")
        self.assertEqual(entries[1]["error"], "ZeroDivisionError: division by zero")
        self.assertEqual(entries[1]["time"], crashes.format_time(850000000))

    def test_trimmed_first_entry_parses(self):
        trimmed = (
            '  File "/oreoOS/boot.py", line 8, in main\n'
            "OSError: ENOENT\n"
            "--- t=100 app snake\n"
            "Traceback (most recent call last):\n"
            '  File "/apps/snake/main.py", line 5, in <module>\n'
            "ImportError: no module\n"
        )
        entries = crashes.parse_crash_log(trimmed)
        self.assertEqual(len(entries), 2)
        self.assertEqual(entries[0]["context"], "app snake")
        self.assertEqual(entries[1]["time"], "trimmed")
        self.assertEqual(entries[1]["context"], "(trimmed)")
        self.assertEqual(entries[1]["where"], "oreoOS/boot.py:8")
        self.assertEqual(entries[1]["error"], "OSError: ENOENT")


class LogsCrashesCliTest(unittest.TestCase):
    def setUp(self):
        self.fake = FakeTransport()
        self.addCleanup(self.fake.cleanup)

    def test_missing_crash_log_exits_zero(self):
        r = run_cli(["logs", "--crashes"], fake=self.fake)
        self.assertEqual(r.rc, 0)
        self.assertIn("no /crash.log", r.out)

    def test_empty_crash_log_exits_zero(self):
        self.fake.put("/crash.log", b"")
        r = run_cli(["logs", "--crashes"], fake=self.fake)
        self.assertEqual(r.rc, 0)
        self.assertIn("empty", r.out)

    def test_two_entries_and_clear_with_yes(self):
        self.fake.put("/crash.log", SAMPLE_LOG.encode("utf-8"))
        r = run_cli(["logs", "--crashes"], fake=self.fake)
        self.assertEqual(r.rc, 0)
        self.assertIn("oreoWare/display.py:19", r.out)
        self.assertIn("RuntimeError: display busy", r.out)
        self.assertIn("apps/racer/src/app.py:42", r.out)
        self.assertTrue(self.fake.exists("/crash.log"))

        # Declining confirmation keeps /crash.log.
        r = run_cli(["logs", "--crashes", "--clear"],
                    fake=self.fake, inputs=("n",))
        self.assertEqual(r.rc, 0)
        self.assertTrue(self.fake.exists("/crash.log"))
        self.assertIn("kept /crash.log", r.out)

        # -y removes /crash.log.
        r = run_cli(["-y", "logs", "--crashes", "--clear"], fake=self.fake)
        self.assertEqual(r.rc, 0)
        self.assertFalse(self.fake.exists("/crash.log"))
        self.assertIn("removed /crash.log", r.out)

    def test_clear_without_crashes_errors(self):
        r = run_cli(["logs", "--clear"], fake=self.fake)
        self.assertNotEqual(r.rc, 0)
        self.assertIn("--crashes", r.out)


if __name__ == "__main__":
    unittest.main()
