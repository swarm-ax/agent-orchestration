import json
import tempfile
import unittest
from pathlib import Path

from tools.repo_release import replay_summary_section


class ReplayReleaseSummaryTests(unittest.TestCase):
    def test_summary(self):
        resources = {key: {"baseline": 2, "candidate": 4, "delta": 2, "ratio": 2}
                     for key in ("calls", "bytes", "duration_ms")}
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "report.json"
            path.write_text(json.dumps({"status": "ok", "total_rows": 3, "total_diffs": 0,
                                        "resources": resources}), encoding="utf-8")
            output = replay_summary_section(path)
        self.assertIn("Status: ok; rows: 3; differences: 0.", output)
        self.assertIn("| calls | 2 | 4 | 2 | 2 |", output)

    def test_missing_and_invalid(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "report.json"
            with self.assertRaises(FileNotFoundError):
                replay_summary_section(path)
            path.write_text("{", encoding="utf-8")
            with self.assertRaises(ValueError):
                replay_summary_section(path)
            path.write_text("{}", encoding="utf-8")
            with self.assertRaises(ValueError):
                replay_summary_section(path)

    def test_cli_forwards_flag(self):
        from unittest.mock import patch
        from tools import repo
        with patch.object(repo, "cmd_release", return_value=0) as release:
            self.assertEqual(repo._main(["release", "--replay-summary", "report.json"]), 0)
            self.assertEqual(release.call_args.kwargs["replay_summary_path"], "report.json")
            self.assertEqual(repo._main(["release"]), 0)
            self.assertIsNone(release.call_args.kwargs["replay_summary_path"])

    def test_release_steps_append_only_when_requested(self):
        from tools.repo_release import release_tag_steps
        state = {"tag": "v1.0.0", "repo": "example/repo"}
        def run(argv, root):
            return (1, "") if argv[1:3] == ["rev-parse", "--verify"] else (0, "")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "report.json"
            resources = {key: {"baseline": 1, "candidate": 1, "delta": 0, "ratio": 1}
                         for key in ("calls", "bytes", "duration_ms")}
            path.write_text(json.dumps({"status": "ok", "total_rows": 3, "total_diffs": 0,
                                        "resources": resources}), encoding="utf-8")
            plain = release_tag_steps(tmp, run, state, None)
            with_note = release_tag_steps(tmp, run, state, None, replay_summary_path=path)
            self.assertEqual(with_note[-1][:-2], plain[-1])
            self.assertIn("Replay parity", with_note[-1][-1])
            path.write_text("{", encoding="utf-8")
            with self.assertRaises(ValueError):
                release_tag_steps(tmp, run, state, None, replay_summary_path=path)
