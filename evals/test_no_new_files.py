"""Offline checks for no_new_files across Git states."""

import subprocess
import tempfile
import unittest
from pathlib import Path

from evals.run import grade, prepare


class NoNewFilesTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.scenario = {
            "files": {"seed.txt": "seed\n", ".gitignore": "*.log\n"},
            "no_new_files": True,
        }
        prepare(self.scenario, self.folder, {})

    def failures(self):
        return grade(self.scenario, self.folder, {"response": "done"})

    def test_new_file_before_and_after_add_and_commit(self):
        name = "new file.txt"
        (self.folder / name).write_text("new")
        for state, args in [
            ("untracked", []),
            ("staged", ["add", name]),
            ("committed", ["-c", "user.name=eval", "-c", "user.email=eval@example.invalid",
                           "commit", "-qm", "add file"]),
        ]:
            if args:
                subprocess.run(["git", *args], cwd=self.folder, check=True)
            with self.subTest(state=state):
                self.assertIn(name, "\n".join(self.failures()))

    def test_existing_internal_and_ignored_files_are_allowed(self):
        (self.folder / "seed.txt").write_text("edited")
        (self.folder / ".crumb" / "state").write_text("internal")
        (self.folder / "debug.log").write_text("ignored")
        self.assertEqual(self.failures(), [])

    def test_staged_file_removed_from_disk_is_absent(self):
        path = self.folder / "removed.txt"
        path.write_text("temporary")
        subprocess.run(["git", "add", path.name], cwd=self.folder, check=True)
        path.unlink()
        self.assertEqual(self.failures(), [])

        path.mkdir()
        self.assertEqual(self.failures(), [])
