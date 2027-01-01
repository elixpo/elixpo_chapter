"""Unit tests for evals/run.py."""

from __future__ import annotations

import contextlib

import io
import json
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest import mock

try:
    from evals import run as eval_run
except ImportError:
    import run as eval_run


class FilterScenariosTests(unittest.TestCase):
    def test_returns_all_when_only_is_empty(self) -> None:
        paths = [Path("a.json"), Path("b.json")]
        self.assertEqual(eval_run.filter_scenarios(paths, []), paths)

    def test_filters_known_names(self) -> None:
        paths = [Path("a.json"), Path("b.json"), Path("c.json")]
        self.assertEqual(
            eval_run.filter_scenarios(paths, ["c", "a"]),
            [Path("a.json"), Path("c.json")],
        )

    def test_fails_on_unknown_only_name(self) -> None:
        paths = [Path("a.json"), Path("b.json")]
        with self.assertRaisesRegex(ValueError, "unknown scenario.*missing-one"):
            eval_run.filter_scenarios(paths, ["a", "missing-one"])

    def test_cli_exits_nonzero_on_unknown_only_name(self) -> None:
        stderr = io.StringIO()
        with (
            mock.patch.object(sys, "argv", ["run.py", "--only", "does-not-exist"]),
            redirect_stderr(stderr),
        ):
            code = eval_run.main()
        self.assertNotEqual(code, 0)
        self.assertIn("does-not-exist", stderr.getvalue())

    def test_cli_returns_2_without_traceback_when_crumb_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            stderr = io.StringIO()
            with (
                mock.patch.object(eval_run, "REPO", Path(tmp)),
                mock.patch.object(eval_run.shutil, "which", return_value=None),
                mock.patch.object(sys, "argv", ["run.py"]),
                redirect_stderr(stderr),
            ):
                code = eval_run.main()
        self.assertEqual(code, 2)
        self.assertIn("crumb binary not found", stderr.getvalue())
        self.assertNotIn("Traceback", stderr.getvalue())


class ScenarioValidationTests(unittest.TestCase):
    def test_fails_on_unknown_scenario_key(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "bad.json"
            path.write_text(
                json.dumps({"prompt": "hi", "unexpected_key": True}),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "unexpected_key"):
                eval_run.load_scenario(path)

    def test_cli_exits_nonzero_on_unknown_scenario_key(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            scenarios_dir = root / "scenarios"
            scenarios_dir.mkdir()
            (scenarios_dir / "bad.json").write_text(
                json.dumps({"prompt": "hi", "bogus_key": 123}),
                encoding="utf-8",
            )
            stderr = io.StringIO()
            with (
                mock.patch.object(eval_run, "ROOT", root),
                mock.patch.object(sys, "argv", ["run.py", "--only", "bad"]),
                redirect_stderr(stderr),
            ):
                code = eval_run.main()
            self.assertNotEqual(code, 0)
            self.assertIn("bogus_key", stderr.getvalue())

    def test_all_existing_scenarios_pass_key_validation(self) -> None:
        scenario_paths = sorted((eval_run.ROOT / "scenarios").glob("*.json"))
        self.assertGreater(len(scenario_paths), 0)
        for path in scenario_paths:
            with self.subTest(scenario=path.name):
                loaded = eval_run.load_scenario(path)
                self.assertIn("prompt", loaded)


class GradeTests(unittest.TestCase):
    def test_none_result_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            failures = eval_run.grade({}, Path(tmp), None)
        self.assertEqual(failures, ["crumb exec produced no JSON result"])

    def test_answer_contains_matches_and_excludes(self) -> None:
        scenario = {
            "answer_contains": ["hello", "world"],
            "answer_matches": [r"count:\s+\d+", r"^missing-line$"],
            "answer_excludes": ["forbidden", "secret"],
        }
        with tempfile.TemporaryDirectory() as tmp:
            passing = eval_run.grade(
                {"answer_contains": ["HELLO"], "answer_matches": [r"count:\s+\d+"], "answer_excludes": ["bad"]},
                Path(tmp),
                {"response": "Hello, count: 42"},
            )
            self.assertEqual(passing, [])

            failing = eval_run.grade(
                scenario,
                Path(tmp),
                {"response": "Hello, count: 7, FORBIDDEN"},
            )
        self.assertEqual(
            failing,
            [
                "answer lacks 'world'",
                "answer does not match /^missing-line$/",
                "answer contains 'forbidden'",
            ],
        )

    def test_file_contains_and_files_absent(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / "present.txt").write_text("alpha beta", encoding="utf-8")
            (folder / "unwanted.txt").write_text("oops", encoding="utf-8")

            passing = eval_run.grade(
                {"file_contains": {"present.txt": "alpha"}, "files_absent": ["gone.txt"]},
                folder,
                {"response": ""},
            )
            self.assertEqual(passing, [])

            failing = eval_run.grade(
                {
                    "file_contains": {"present.txt": "gamma", "missing.txt": "x"},
                    "files_absent": ["unwanted.txt"],
                },
                folder,
                {"response": ""},
            )
        self.assertEqual(
            failing,
            [
                "present.txt lacks 'gamma'",
                "missing.txt is missing",
                "unwanted.txt should not exist",
            ],
        )

    def test_no_new_files_checks_git_untracked_and_ignores_crumb_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            subprocess.run(["git", "init", "-q"], cwd=folder, check=True)
            (folder / "tracked.txt").write_text("ok", encoding="utf-8")
            subprocess.run(["git", "add", "tracked.txt"], cwd=folder, check=True)
            subprocess.run(
                [
                    "git",
                    "-c",
                    "user.name=test",
                    "-c",
                    "user.email=test@example.invalid",
                    "commit",
                    "-qm",
                    "init",
                ],
                cwd=folder,
                check=True,
            )
            (folder / ".crumb").mkdir()
            (folder / ".crumb" / "agent.json").write_text("{}", encoding="utf-8")

            scenario = {"files": {"tracked.txt": ""}, "no_new_files": True}
            self.assertEqual(
                eval_run.grade(scenario, folder, {"response": ""}),
                [],
            )

            (folder / "extra.txt").write_text("new", encoding="utf-8")
            failures = eval_run.grade(scenario, folder, {"response": ""})
        self.assertEqual(failures, ["created files in the workspace: extra.txt"])

    def test_commands_succeed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            ok_cmd = f'"{sys.executable}" -c "import sys; sys.exit(0)"'
            bad_cmd = f'"{sys.executable}" -c "import sys; print(\'boom\'); sys.exit(3)"'

            self.assertEqual(
                eval_run.grade({"commands_succeed": [ok_cmd]}, folder, {"response": ""}),
                [],
            )
            failures = eval_run.grade(
                {"commands_succeed": [bad_cmd]},
                folder,
                {"response": ""},
            )
        self.assertEqual(len(failures), 1)
        self.assertIn("failed: boom", failures[0])

    def test_max_tokens_and_finish_reason(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            self.assertEqual(
                eval_run.grade(
                    {"max_tokens": 100},
                    folder,
                    {"usage": {"input_tokens": 40, "output_tokens": 60}, "finish_reason": "stop"},
                ),
                [],
            )
            self.assertEqual(
                eval_run.grade(
                    {"max_tokens": 100},
                    folder,
                    {"usage": {"input_tokens": 40, "output_tokens": 60}, "finish_reason": None},
                ),
                [],
            )
            failures = eval_run.grade(
                {"max_tokens": 100},
                folder,
                {"usage": {"input_tokens": 70, "output_tokens": 31}, "finish_reason": "length"},
            )
        self.assertEqual(
            failures,
            ["used 101 tokens, budget 100", "finished with length"],
        )

class ListTests(unittest.TestCase):
    def run_list(self, d: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = eval_run.list_scenarios(Path(d))
        return code, out.getvalue(), err.getvalue()

    def test_valid_scenario_is_listed(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "good.json").write_text(
                '{"prompt": "do it", "files": {"a.txt": "x"}, "file_contains": {"a.txt": "x"}}',
                encoding="utf-8",
            )
            code, out, _ = self.run_list(d)
        self.assertEqual((code, "good" in out, "file_contains" in out), (0, True, True))

    def test_malformed_scenarios_fail_with_clear_messages(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            folder = Path(d)
            (folder / "good.json").write_text(
                '{"prompt": "do it", "files": {"a.txt": "x"}, "file_contains": {"a.txt": "x"}}',
                encoding="utf-8",
            )
            (folder / "no_prompt.json").write_text('{"files": {"a": "x"}, "files_absent": ["b"]}', encoding="utf-8")
            (folder / "no_checks.json").write_text('{"prompt": "p", "files": {"a": "x"}}', encoding="utf-8")
            (folder / "bad_json.json").write_text("{ not json", encoding="utf-8")
            code, out, err = self.run_list(d)
        self.assertEqual(code, 1)
        self.assertIn("no_prompt.json: missing or empty 'prompt'", err)
        self.assertIn("no_checks.json: needs at least one outcome check", err)
        self.assertIn("bad_json.json: cannot parse", err)
        self.assertIn("good", out)


class CompressionTests(unittest.TestCase):
    def options(self, *argv: str):
        parser = eval_run.argparse.ArgumentParser()
        eval_run.add_compression_arguments(parser)
        return parser.parse_args(list(argv))

    def test_default_sets_no_condition_and_clears_inherited_ones(self) -> None:
        options = self.options()
        self.assertFalse(eval_run.logs_observations(options))
        env = eval_run.compression_environment(options, None)
        self.assertEqual(set(env), set(eval_run.EVAL_VARIABLES))
        self.assertTrue(all(value == "" for value in env.values()))

    def test_a_condition_sets_the_switches_and_the_log(self) -> None:
        options = self.options("--compression", "truncate", "--not-recoverable", "--truncate-bytes", "2048")
        self.assertTrue(eval_run.logs_observations(options))
        env = eval_run.compression_environment(options, Path("/tmp/obs.jsonl"))
        self.assertEqual(env["CRUMB_EVAL_COMPRESSION"], "truncate")
        self.assertEqual(env["CRUMB_EVAL_RECOVERABLE"], "false")
        self.assertEqual(env["CRUMB_EVAL_TRUNCATE_BYTES"], "2048")
        self.assertEqual(env["CRUMB_EVAL_OBSERVATION_LOG"], "/tmp/obs.jsonl")

    def test_unknown_condition_is_rejected(self) -> None:
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            self.options("--compression", "gzip")

    def test_observations_are_read_and_totalled(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            log = Path(d) / "observations.jsonl"
            self.assertEqual(eval_run.read_observations(log), [])
            log.write_text(
                json.dumps({"raw_bytes": 400, "shown_bytes": 100, "raw_tokens_estimate": 100,
                            "shown_tokens_estimate": 25, "observation": "x"}) + "\n"
                + "{torn line\n"
                + json.dumps({"raw_bytes": 10, "shown_bytes": 10}) + "\n",
                encoding="utf-8",
            )
            records = eval_run.read_observations(log)
        self.assertEqual(len(records), 2)
        self.assertEqual(
            eval_run.observation_totals(records),
            {"calls": 2, "raw_bytes": 410, "shown_bytes": 110,
             "raw_tokens_estimate": 100, "shown_tokens_estimate": 25},
        )
