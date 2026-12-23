"""Hardware-free tests for the bucket rules in oreoOS/storage.py.

Run from the repository root with only the standard library:

    python3 -m unittest discover -s tests -v

The module is loaded straight from its file so that importing it does not pull
in the rest of the oreoOS package (the launcher expects a badge).
"""

import importlib.util
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def load(relative_path, name):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


storage = load("oreoOS/storage.py", "oreo_storage_under_test")


class ClassifyTest(unittest.TestCase):
    def assert_bucket(self, bucket, *paths):
        for path in paths:
            with self.subTest(path=path):
                self.assertEqual(storage._classify(path), bucket)

    def test_boot_files_are_system(self):
        self.assert_bucket("system", "main.py", "boot.py", "secrets.py")

    def test_os_driver_and_asset_trees_are_system(self):
        self.assert_bucket(
            "system",
            "oreoOS/storage.py",
            "oreoWare/pins.py",
            "assets/icons/apps_icon.py",
        )

    def test_gallery_assets_are_gallery(self):
        self.assert_bucket("gallery", "apps/gallery/assets/photo.py")

    def test_the_rest_of_the_gallery_app_is_apps(self):
        self.assert_bucket("apps", "apps/gallery/src/app.py")

    def test_documents_tree_is_documents(self):
        self.assert_bucket("documents", "documents/notes.md")

    def test_ota_staging_and_state_trees_are_misc(self):
        self.assert_bucket(
            "misc",
            "_ota/main.py",
            ".ota/manifest.json",
            "ota_staging/oreoOS/api.py",
            "state/snake.json",
        )

    def test_deploy_hashes_profile_and_crash_log_are_misc(self):
        self.assert_bucket(
            "misc", ".deploy_hashes.json", "profile.json", "crash.log"
        )

    def test_those_file_names_inside_an_app_stay_apps(self):
        self.assert_bucket(
            "apps",
            "apps/weather/profile.json",
            "apps/weather/crash.log",
            "apps/weather/.deploy_hashes.json",
        )

    def test_cache_and_state_suffixes_are_misc_at_any_depth(self):
        self.assert_bucket(
            "misc",
            "cache.txt",
            "state.txt",
            "apps/weather/cache.txt",
            "apps/snake/state.txt",
        )

    def test_suffix_must_be_the_whole_file_name(self):
        self.assert_bucket(
            "apps", "apps/weather/mycache.txt", "apps/snake/oldstate.txt"
        )

    def test_tree_rules_win_over_the_suffix_rule(self):
        self.assert_bucket("system", "oreoOS/cache.txt")
        self.assert_bucket("gallery", "apps/gallery/assets/cache.txt")
        self.assert_bucket("documents", "documents/state.txt")

    def test_other_files_under_apps_are_apps(self):
        self.assert_bucket("apps", "apps/snake/src/app.py")

    def test_anything_unrecognised_is_misc(self):
        self.assert_bucket("misc", "notes.txt", "lib/main.py", "apps")

    def test_every_result_is_a_known_bucket(self):
        for path in ("main.py", "apps/a/b", "documents/a", "x",
                     "apps/gallery/assets/a"):
            with self.subTest(path=path):
                self.assertIn(storage._classify(path), storage.BUCKETS)


if __name__ == "__main__":
    unittest.main()
