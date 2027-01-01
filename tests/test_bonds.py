"""Hardware-free tests for the Bluetooth bond and secret store in oreoOS/bonds.py.

Run from the repository root with only the standard library:

    python3 -m unittest tests.test_bonds -v
"""

import importlib.util
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent


def load(relative_path, name):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


bonds_mod = load("oreoOS/bonds.py", "oreo_bonds_under_test")


class BondsStoreTest(unittest.TestCase):
    def setUp(self):
        self._orig_cwd = os.getcwd()
        self._tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmpdir.cleanup)
        self.addCleanup(os.chdir, self._orig_cwd)
        os.chdir(self._tmpdir.name)
        bonds_mod._state = None

    def tearDown(self):
        bonds_mod._state = None

    def test_add_uppercases_mac_and_updates_existing_without_duplicate(self):
        self.assertTrue(bonds_mod.add("aa:bb:cc:dd:ee:01", "Phone", "phone"))
        self.assertEqual(bonds_mod.count(), 1)
        entry = bonds_mod.list_bonds()[0]
        self.assertEqual(entry["mac"], "AA:BB:CC:DD:EE:01")
        self.assertEqual(entry["name"], "Phone")
        self.assertEqual(entry["kind"], "phone")

        # Re-adding same MAC (different case) updates name/kind without adding a 2nd entry
        self.assertTrue(bonds_mod.add("AA:BB:CC:DD:EE:01", "Phone Pro", "watch"))
        self.assertEqual(bonds_mod.count(), 1)
        updated = bonds_mod.list_bonds()[0]
        self.assertEqual(updated["mac"], "AA:BB:CC:DD:EE:01")
        self.assertEqual(updated["name"], "Phone Pro")
        self.assertEqual(updated["kind"], "watch")

    def test_add_rejects_empty_or_none_mac_and_allows_update_at_cap(self):
        self.assertFalse(bonds_mod.add("", "Empty"))
        self.assertFalse(bonds_mod.add(None, "NoneMac"))
        self.assertEqual(bonds_mod.count(), 0)

        self.assertTrue(bonds_mod.add("00:11:22:33:44:01", "Dev1", "phone"))
        self.assertTrue(bonds_mod.add("00:11:22:33:44:02", "Dev2", "watch"))
        self.assertTrue(bonds_mod.add("00:11:22:33:44:03", "Dev3", "sensor"))
        self.assertEqual(bonds_mod.count(), bonds_mod.BOND_CAP)

        with mock.patch.object(bonds_mod, "_now", return_value=9999):
            self.assertTrue(bonds_mod.add("00:11:22:33:44:02", "Dev2 Updated", "audio"))

        self.assertEqual(bonds_mod.count(), bonds_mod.BOND_CAP)
        dev2 = next(b for b in bonds_mod.list_bonds() if b["mac"] == "00:11:22:33:44:02")
        self.assertEqual(dev2["name"], "Dev2 Updated")
        self.assertEqual(dev2["kind"], "audio")
        self.assertEqual(dev2["last_seen_ts"], 9999)

    def test_fourth_distinct_device_is_refused_at_cap(self):
        self.assertEqual(bonds_mod.BOND_CAP, 3)
        self.assertTrue(bonds_mod.add("00:11:22:33:44:01", "Dev1"))
        self.assertTrue(bonds_mod.add("00:11:22:33:44:02", "Dev2"))
        self.assertTrue(bonds_mod.add("00:11:22:33:44:03", "Dev3"))
        self.assertEqual(bonds_mod.count(), 3)

        self.assertFalse(bonds_mod.add("00:11:22:33:44:04", "Dev4"))
        self.assertEqual(bonds_mod.count(), 3)
        self.assertFalse(bonds_mod.is_paired("00:11:22:33:44:04"))

    def test_is_paired_case_insensitive_and_empty_mac_false(self):
        self.assertFalse(bonds_mod.is_paired(""))
        self.assertFalse(bonds_mod.is_paired(None))
        self.assertTrue(bonds_mod.add("aa:bb:cc:11:22:33", "Headset"))

        self.assertTrue(bonds_mod.is_paired("AA:BB:CC:11:22:33"))
        self.assertTrue(bonds_mod.is_paired("aa:bb:cc:11:22:33"))
        self.assertTrue(bonds_mod.is_paired("Aa:Bb:Cc:11:22:33"))
        self.assertFalse(bonds_mod.is_paired("FF:FF:FF:FF:FF:FF"))

    def test_remove_deletes_bond_and_matching_mac_hex_secrets_only(self):
        mac_hex = "AABBCCDDEEFF"
        key_with_mac = bytes.fromhex(f"01{mac_hex}99")
        other_key = bytes.fromhex("01112233445566")

        self.assertTrue(bonds_mod.add("AA:BB:CC:DD:EE:FF", "Target", "phone"))
        self.assertTrue(bonds_mod.add("11:22:33:44:55:66", "Keeper", "phone"))
        self.assertTrue(bonds_mod.set_secret(1, key_with_mac, b"\x01\x02"))
        self.assertTrue(bonds_mod.set_secret(1, other_key, b"\x03\x04"))

        self.assertTrue(bonds_mod.remove("aa:bb:cc:dd:ee:ff"))
        self.assertEqual(bonds_mod.count(), 1)
        self.assertFalse(bonds_mod.is_paired("AA:BB:CC:DD:EE:FF"))
        self.assertTrue(bonds_mod.is_paired("11:22:33:44:55:66"))

        # Secret containing MAC hex is removed; unrelated secret remains
        self.assertIsNone(bonds_mod.get_secret(1, 0, key_with_mac))
        self.assertEqual(bonds_mod.get_secret(1, 0, other_key), b"\x03\x04")

    def test_remove_negative_cases_leave_bonds_and_secrets_intact(self):
        key = b"\x01\x02\x03"
        val = b"\xaa\xbb"
        self.assertTrue(bonds_mod.add("11:22:33:44:55:66", "Keeper", "phone"))
        self.assertTrue(bonds_mod.set_secret(1, key, val))

        for bad_mac in ("", None, "FF:FF:FF:FF:FF:FF"):
            with self.subTest(mac=bad_mac):
                self.assertFalse(bonds_mod.remove(bad_mac))

        self.assertEqual(bonds_mod.count(), 1)
        self.assertTrue(bonds_mod.is_paired("11:22:33:44:55:66"))
        self.assertEqual(bonds_mod.get_secret(1, 0, key), val)

    def test_touch_updates_timestamp_persists_and_noops_on_missing_or_empty(self):
        with mock.patch.object(bonds_mod, "_now", return_value=1000):
            self.assertTrue(bonds_mod.add("AA:BB:CC:11:22:00", "Watch", "watch"))

        bonds_mod.touch("")
        bonds_mod.touch(None)
        bonds_mod.touch("FF:FF:FF:FF:FF:FF")
        self.assertEqual(bonds_mod.list_bonds()[0]["last_seen_ts"], 1000)

        with mock.patch.object(bonds_mod, "_now", return_value=2000):
            bonds_mod.touch("aa:bb:cc:11:22:00")

        bonds_mod._state = None
        self.assertEqual(bonds_mod.list_bonds()[0]["last_seen_ts"], 2000)

    def test_secret_delete_with_none_overwrite_missing_lookup_and_iter(self):
        k1 = b"\x01\x02"
        k2 = b"\x03\x04"
        k_other_type = b"\x05\x06"
        v1 = b"\x10\x11"
        v2 = b"\x20\x21"
        v_other = b"\x30\x31"

        # Missing exact key lookup & deleting an absent key are safe
        self.assertIsNone(bonds_mod.get_secret(1, 0, b"\x99\x99"))
        self.assertTrue(bonds_mod.set_secret(1, k1, None))

        self.assertTrue(bonds_mod.set_secret(1, k1, v1))
        self.assertTrue(bonds_mod.set_secret(2, k_other_type, v_other))
        self.assertTrue(bonds_mod.set_secret(1, k2, v2))

        # Overwriting an existing key updates its value in place
        self.assertTrue(bonds_mod.set_secret(1, k1, b"\xaa\xbb"))
        self.assertEqual(bonds_mod.get_secret(1, 0, k1), b"\xaa\xbb")

        # Positional iteration over sec_type=1 only, returning None past end
        self.assertEqual(bonds_mod.get_secret(1, 0, None), (k1, b"\xaa\xbb"))
        self.assertEqual(bonds_mod.get_secret(1, 1, None), (k2, v2))
        self.assertIsNone(bonds_mod.get_secret(1, 2, None))

        # Deleting a key via value=None removes it and shifts remaining index
        self.assertTrue(bonds_mod.set_secret(1, k1, None))
        self.assertIsNone(bonds_mod.get_secret(1, 0, k1))
        self.assertEqual(bonds_mod.get_secret(1, 0, None), (k2, v2))
        self.assertIsNone(bonds_mod.get_secret(1, 1, None))

    def test_missing_corrupt_or_non_object_file_loads_empty_store(self):
        # 1. Missing file
        self.assertEqual(bonds_mod.list_bonds(), [])
        self.assertEqual(bonds_mod.count(), 0)

        # 2. Corrupt JSON
        bonds_mod._state = None
        Path("bonds.json").write_text("{not valid json", encoding="utf-8")
        self.assertEqual(bonds_mod.list_bonds(), [])

        # 3. Non-object JSON (list)
        bonds_mod._state = None
        Path("bonds.json").write_text('["not", "a", "dict"]', encoding="utf-8")
        self.assertEqual(bonds_mod.list_bonds(), [])

    def test_state_survives_reload_across_reset(self):
        key = b"\xde\xad\xbe\xef"
        val = b"\xca\xfe"
        self.assertTrue(bonds_mod.add("10:20:30:40:50:60", "Sensor", "sensor"))
        self.assertTrue(bonds_mod.set_secret(3, key, val))
        self.assertTrue(Path("bonds.json").exists())

        # Simulate cold reload by clearing in-memory cache
        bonds_mod._state = None
        self.assertTrue(bonds_mod.is_paired("10:20:30:40:50:60"))
        self.assertEqual(bonds_mod.count(), 1)
        self.assertEqual(bonds_mod.list_bonds()[0]["name"], "Sensor")
        self.assertEqual(bonds_mod.get_secret(3, 0, key), val)
        self.assertEqual(bonds_mod.get_secret(3, 0, None), (key, val))


if __name__ == "__main__":
    unittest.main()
