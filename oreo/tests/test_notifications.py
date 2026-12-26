"""Hardware-free tests for oreoOS/notifications.py.

Run from the repository root with only the standard library:

    python3 -m unittest discover -s tests -v

The module is loaded straight from its file so that importing it does not pull
in the rest of the oreoOS package.
"""

import importlib.util
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent


def load(relative_path, name):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


notifications = load("oreoOS/notifications.py", "oreo_notifications_under_test")


class NotificationsTest(unittest.TestCase):
    def setUp(self):
        notifications._items[:] = []
        notifications._seq = 0
        notifications._last_seen = 0
        self.time_patch = mock.patch.object(notifications.time, "time", return_value=1700000000)
        self.time_patch.start()
        self.addCleanup(self.time_patch.stop)

    def test_push_after_mark_read_in_same_second_is_unread(self):
        notifications.push("file", "First", "body 1")
        self.assertEqual(notifications.unread_count(), 1)
        self.assertEqual(notifications.items()[0]["ts"], 1700000000)

        notifications.mark_read()
        self.assertEqual(notifications.unread_count(), 0)

        notifications.push("ota", "Second", "body 2")
        self.assertEqual(notifications.unread_count(), 1)

        notifications.push("bt", "Third", "body 3")
        self.assertEqual(notifications.unread_count(), 2)

    def test_mark_read_when_empty_then_push_in_same_second_is_unread(self):
        notifications.mark_read()
        self.assertEqual(notifications.unread_count(), 0)

        notifications.push("system", "Boot", "ready")
        self.assertEqual(notifications.unread_count(), 1)

    def test_clear_then_push_in_same_second_is_unread(self):
        notifications.push("file", "One")
        notifications.push("file", "Two")
        self.assertEqual(notifications.unread_count(), 2)

        notifications.clear()
        self.assertEqual(notifications.items(), [])
        self.assertEqual(notifications.unread_count(), 0)

        notifications.push("wifi", "Connected")
        self.assertEqual(notifications.unread_count(), 1)

    def test_ring_keeps_max_items_newest_first(self):
        total = notifications.MAX_ITEMS + 4
        for i in range(total):
            notifications.push("system", "Item %d" % i)

        items = notifications.items()
        self.assertEqual(len(items), notifications.MAX_ITEMS)
        self.assertEqual([it["title"] for it in items],
                         ["Item %d" % i for i in range(total - 1, total - 1 - notifications.MAX_ITEMS, -1)])

    def test_remove_at_valid_and_out_of_range(self):
        notifications.push("file", "First")
        notifications.push("file", "Second")
        notifications.push("file", "Third")

        notifications.remove_at(-1)
        notifications.remove_at(3)
        notifications.remove_at(99)
        self.assertEqual([it["title"] for it in notifications.items()],
                         ["Third", "Second", "First"])

        notifications.remove_at(1)
        self.assertEqual([it["title"] for it in notifications.items()],
                         ["Third", "First"])
