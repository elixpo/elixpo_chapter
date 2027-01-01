"""USB discovery and port selection using fake serial port records."""

import unittest

from fake import FakePort, badge_port

from oreo_cli import discovery


class PortDiscoveryTest(unittest.TestCase):
    def test_all_ports_filters_non_usb_and_sorts_devices(self):
        ports = [
            FakePort("/dev/ttyUSB1", 0x10C4, 0xEA60),
            FakePort("/dev/ttyS0"),
            badge_port("/dev/ttyACM0"),
        ]
        found = discovery.all_ports(comports=lambda: ports)
        self.assertEqual(
            [p.device for p in found],
            ["/dev/ttyACM0", "/dev/ttyUSB1"],
        )

    def test_all_ports_empty(self):
        self.assertEqual(discovery.all_ports(comports=[]), [])

    def test_find_badges_requires_matching_vid_and_pid(self):
        ports = [
            FakePort("/dev/ttyACM0", 0x303A, 0x1001),
            FakePort("/dev/ttyACM1", 0x10C4, 0x83EC),
            badge_port("/dev/ttyACM2"),
        ]
        found = discovery.find_badges(comports=ports)
        self.assertEqual([p.device for p in found], ["/dev/ttyACM2"])


class PortSelectionTest(unittest.TestCase):
    def test_missing_bare_unix_device_keeps_original_name(self):
        port = discovery.normalize_port(
            "ttyACM9", platform="linux", exists=lambda path: False
        )
        self.assertEqual(port, "ttyACM9")

    def test_windows_port_with_whitespace(self):
        port = discovery.normalize_port("  com12  ", platform="win32")
        self.assertEqual(port, "COM12")

    def test_explicit_port_wins_over_environment(self):
        port = discovery.pick(
            "/dev/ttyACM0",
            comports=[badge_port("/dev/ttyACM2")],
            env={"OREO_PORT": "/dev/ttyACM1"},
        )
        self.assertEqual(port, "/dev/ttyACM0")


class BadgeReconnectTest(unittest.TestCase):
    def test_single_badge_fallback_without_serial(self):
        ports = [badge_port("/dev/ttyACM1")]
        self.assertEqual(
            discovery.find_again("/dev/ttyACM0", None, ports),
            "/dev/ttyACM1",
        )

    def test_missing_badge_returns_none(self):
        self.assertIsNone(
            discovery.find_again("/dev/ttyACM0", "OREO01", [])
        )
