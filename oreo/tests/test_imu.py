"""Hardware-free host tests for the MPU6050 driver in oreoWare/imu.py.

Run from the repository root with only the standard library:

    python3 -m unittest tests.test_imu -v
"""

import importlib.util
import math
import struct
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent


def _load_imu_module():
    stubbed_keys = ("oreoWare", "oreoWare.pins")
    had_prev = {key: key in sys.modules for key in stubbed_keys}
    prev_mods = {key: sys.modules.get(key) for key in stubbed_keys}

    ware_pkg = types.ModuleType("oreoWare")
    ware_pkg.__path__ = [str(ROOT / "oreoWare")]
    pins_mod = types.ModuleType("oreoWare.pins")
    pins_mod.I2C_SCL = 47
    pins_mod.I2C_SDA = 42

    sys.modules["oreoWare"] = ware_pkg
    sys.modules["oreoWare.pins"] = pins_mod

    try:
        spec = importlib.util.spec_from_file_location("oreo_imu_under_test", ROOT / "oreoWare/imu.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    finally:
        for key in stubbed_keys:
            if had_prev[key]:
                sys.modules[key] = prev_mods[key]
            else:
                sys.modules.pop(key, None)


imu_mod = _load_imu_module()


def _pack_burst(ax=0, ay=0, az=0, temp_raw=0, gx=0, gy=0, gz=0):
    return struct.pack(">hhhhhhh", ax, ay, az, temp_raw, gx, gy, gz)


class FakeI2C:
    def __init__(self, burst_payload=None):
        self.writes = []
        self.burst_payload = bytearray(burst_payload or _pack_burst())
        self.mem_reads = {}

    def writeto_mem(self, addr, reg, data):
        self.writes.append((addr, reg, bytes(data)))

    def readfrom_mem(self, addr, reg, nbytes):
        if (addr, reg) in self.mem_reads:
            payload = self.mem_reads[(addr, reg)]
            return bytes(payload[:nbytes])
        return b"\x00" * nbytes

    def readfrom_mem_into(self, addr, reg, buf):
        src = self.burst_payload
        n = min(len(buf), len(src))
        buf[:n] = src[:n]
        for i in range(n, len(buf)):
            buf[i] = 0


class ImuDriverHostTest(unittest.TestCase):
    def test_constructor_register_writes_in_order(self):
        bus = FakeI2C()
        sensor = imu_mod.MPU6050(i2c=bus, addr=0x68)
        self.assertEqual(sensor._addr, 0x68)
        self.assertEqual(
            bus.writes,
            [
                (0x68, 0x6B, b"\x01"),  # _PWR_MGMT_1
                (0x68, 0x19, b"\x00"),  # _SMPLRT_DIV
                (0x68, 0x1A, b"\x03"),  # _CONFIG
                (0x68, 0x1B, b"\x00"),  # _GYRO_CFG (±250 dps)
                (0x68, 0x1C, b"\x00"),  # _ACCEL_CFG (±2 g)
            ],
        )

    def test_unit_conversions_and_temperature_formula(self):
        # Z = 16384 -> +1.0 g; Gyro X = 131 -> +1.0 dps; temp_raw = 340 -> 37.53 C
        temp_raw = 340
        bus = FakeI2C(_pack_burst(ax=0, ay=0, az=16384, temp_raw=temp_raw, gx=131, gy=0, gz=0))
        sensor = imu_mod.MPU6050(i2c=bus)

        ax, ay, az = sensor.read_accel_g()
        self.assertAlmostEqual(ax, 0.0, places=6)
        self.assertAlmostEqual(ay, 0.0, places=6)
        self.assertAlmostEqual(az, 1.0, places=6)

        gx, gy, gz = sensor.read_gyro_dps()
        self.assertAlmostEqual(gx, 1.0, places=6)
        self.assertAlmostEqual(gy, 0.0, places=6)
        self.assertAlmostEqual(gz, 0.0, places=6)

        r_ax, r_ay, r_az, r_gx, r_gy, r_gz, temp_c = sensor.read_all()
        self.assertAlmostEqual(r_ax, 0.0, places=6)
        self.assertAlmostEqual(r_ay, 0.0, places=6)
        self.assertAlmostEqual(r_az, 1.0, places=6)
        self.assertAlmostEqual(r_gx, 1.0, places=6)
        self.assertAlmostEqual(r_gy, 0.0, places=6)
        self.assertAlmostEqual(r_gz, 0.0, places=6)
        self.assertAlmostEqual(temp_c, 37.53, places=6)

    def test_calibrate_computes_biases_and_subtracts_on_subsequent_reads(self):
        bus = FakeI2C(_pack_burst(ax=1638, ay=-1638, az=16384, temp_raw=0, gx=262, gy=0, gz=0))
        sensor = imu_mod.MPU6050(i2c=bus)

        sleep_calls = []
        with mock.patch("time.sleep_ms", side_effect=sleep_calls.append, create=True):
            a_bias, g_bias = sensor.calibrate(samples=10, settle_ms=3)

        self.assertEqual(len(sleep_calls), 10)
        self.assertTrue(all(ms == 3 for ms in sleep_calls))
        self.assertAlmostEqual(a_bias[0], 1638 / 16384.0, places=6)
        self.assertAlmostEqual(a_bias[1], -1638 / 16384.0, places=6)
        self.assertAlmostEqual(a_bias[2], 0.0, places=6)
        self.assertAlmostEqual(g_bias[0], 262 / 131.0, places=6)
        self.assertAlmostEqual(g_bias[1], 0.0, places=6)
        self.assertAlmostEqual(g_bias[2], 0.0, places=6)

        ax, ay, az = sensor.read_accel_g()
        self.assertAlmostEqual(ax, 0.0, places=6)
        self.assertAlmostEqual(ay, 0.0, places=6)
        self.assertAlmostEqual(az, 1.0, places=6)

        gx, gy, gz = sensor.read_gyro_dps()
        self.assertAlmostEqual(gx, 0.0, places=6)
        self.assertAlmostEqual(gy, 0.0, places=6)
        self.assertAlmostEqual(gz, 0.0, places=6)

    def test_tilt_deg_flat_and_plus_minus_90_degrees(self):
        bus = FakeI2C(_pack_burst(ax=0, ay=0, az=16384))
        sensor = imu_mod.MPU6050(i2c=bus)
        pitch, roll = sensor.tilt_deg()
        self.assertAlmostEqual(pitch, 0.0, places=6)
        self.assertAlmostEqual(roll, 0.0, places=6)

        bus.burst_payload = bytearray(_pack_burst(ax=0, ay=16384, az=0))
        pitch, roll = sensor.tilt_deg()
        self.assertAlmostEqual(pitch, 90.0, places=5)
        self.assertTrue(math.isfinite(roll))

        bus.burst_payload = bytearray(_pack_burst(ax=0, ay=-16384, az=0))
        pitch, roll = sensor.tilt_deg()
        self.assertAlmostEqual(pitch, -90.0, places=5)

        bus.burst_payload = bytearray(_pack_burst(ax=16384, ay=0, az=0))
        _pitch, roll = sensor.tilt_deg()
        self.assertAlmostEqual(roll, 90.0, places=5)

        bus.burst_payload = bytearray(_pack_burst(ax=-16384, ay=0, az=0))
        _pitch, roll = sensor.tilt_deg()
        self.assertAlmostEqual(roll, -90.0, places=5)

    def test_enable_cycle_mode_rate_bits(self):
        expected_pwr2 = {
            1: (0b00 << 6) | 0x07,
            5: (0b01 << 6) | 0x07,
            20: (0b10 << 6) | 0x07,
            40: (0b11 << 6) | 0x07,
        }
        for rate_hz, expected_val in expected_pwr2.items():
            with self.subTest(rate_hz=rate_hz):
                bus = FakeI2C()
                sensor = imu_mod.MPU6050(i2c=bus)
                bus.writes.clear()
                sensor.enable_cycle_mode(rate_hz=rate_hz)
                self.assertEqual(
                    bus.writes,
                    [
                        (0x68, 0x6B, b"\x28"),
                        (0x68, 0x6C, bytes((expected_val,))),
                    ],
                )

    def test_enable_motion_int_clamps_high_threshold_to_255(self):
        bus = FakeI2C()
        sensor = imu_mod.MPU6050(i2c=bus)
        bus.writes.clear()

        sensor.enable_motion_int(thresh_mg=1000, duration_ms=500)
        self.assertEqual(
            bus.writes,
            [
                (0x68, 0x37, b"\x60"),
                (0x68, 0x38, b"\x40"),
                (0x68, 0x1F, b"\xff"),
                (0x68, 0x20, b"\xff"),
            ],
        )

        bus.writes.clear()
        sensor.enable_motion_int(thresh_mg=0, duration_ms=0)
        self.assertEqual(
            bus.writes,
            [
                (0x68, 0x37, b"\x60"),
                (0x68, 0x38, b"\x40"),
                (0x68, 0x1F, b"\x01"),
                (0x68, 0x20, b"\x01"),
            ],
        )


if __name__ == "__main__":
    unittest.main()
