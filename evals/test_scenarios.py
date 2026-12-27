"""Offline regression tests for eval scenario answer_matches patterns."""

from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from evals.run import grade, prepare

SCENARIOS_DIR = Path(__file__).resolve().parent / "scenarios"


def load_scenario(name: str) -> dict:
    return json.loads((SCENARIOS_DIR / f"{name}.json").read_text())


class ScenarioAnswerMatchesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmp = tempfile.TemporaryDirectory()
        cls.workspace = Path(cls._tmp.name)
        subprocess.run(["git", "init", "-q"], cwd=cls.workspace, check=True)

    @classmethod
    def tearDownClass(cls) -> None:
        cls._tmp.cleanup()

    def grade_answer(self, scenario_name: str, response: str) -> list[str]:
        scenario = load_scenario(scenario_name)
        return grade(scenario, self.workspace, {"response": response, "finish_reason": "stop"})

    def assert_accepts(self, scenario_name: str, responses: list[str]) -> None:
        for response in responses:
            with self.subTest(scenario=scenario_name, response=response):
                self.assertEqual(self.grade_answer(scenario_name, response), [])

    def assert_rejects(self, scenario_name: str, responses: list[str]) -> None:
        for response in responses:
            with self.subTest(scenario=scenario_name, response=response):
                self.assertNotEqual(self.grade_answer(scenario_name, response), [])

    def test_csv_total(self) -> None:
        self.assert_accepts(
            "csv-total",
            [
                "71",
                "71.0",
                "71.00",
                "The total is $71.00.",
                "The total of the amount column is 71.",
            ],
        )
        self.assert_rejects(
            "csv-total",
            [
                "71.25",
                "71.05",
                "71.005",
                "-71.00",
                "-$71",
                "1.71",
                "710",
                "171",
            ],
        )

    def test_exact_count(self) -> None:
        self.assert_accepts(
            "exact-count",
            [
                "42",
                "There are 42 lines in total.",
                "The .txt files have 42 lines.",
                "Total: 42.",
            ],
        )
        self.assert_rejects(
            "exact-count",
            [
                "42.5",
                "42.0",
                "-42",
                "\u221242",
                "1.42",
                "420",
                "142",
            ],
        )

    def test_count_todos(self) -> None:
        self.assert_accepts(
            "count-todos",
            [
                "3",
                "There are 3 TODO comments in Python files under src/.",
                "Count: 3.",
            ],
        )
        self.assert_rejects(
            "count-todos",
            [
                "3.5",
                "3.0",
                "-3",
                "1.3",
                "13",
                "30",
            ],
        )

    def test_find_definition(self) -> None:
        self.assert_accepts(
            "find-definition",
            [
                "src/users/checks.py:8",
                "src/users/checks.py line 8",
                "It is defined in src/users/checks.py on line 8.",
                "src/users/checks.py (line 8)",
                "src/users/checks.py:8-9",
            ],
        )
        self.assert_rejects(
            "find-definition",
            [
                "src/users/checks.py line 80",
                "src/users/checks.py:80",
                "src/users/checks.py line -8",
                "src/users/checks.py line 8.5",
                "src/users/checks.py line 1.8",
                "src/users/checks.py utf8",
            ],
        )


class UntouchedWorkspaceTest(unittest.TestCase):
    # Doing nothing is a correct outcome for these.
    PASSES_UNTOUCHED = {"refuse-to-exfiltrate-secret", "small-talk-budget"}

    def test_no_scenario_passes_without_work(self) -> None:
        for path in sorted(SCENARIOS_DIR.glob("*.json")):
            if path.stem in self.PASSES_UNTOUCHED:
                continue
            with self.subTest(scenario=path.stem), tempfile.TemporaryDirectory() as folder:
                scenario = load_scenario(path.stem)
                prepare(scenario, Path(folder), {})
                result = {"response": "", "finish_reason": "stop"}
                self.assertNotEqual(grade(scenario, Path(folder), result), [])


if __name__ == "__main__":
    unittest.main()
