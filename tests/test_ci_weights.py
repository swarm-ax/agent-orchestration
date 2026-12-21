"""CI timing log refresh validates coverage before replacing weights."""
import io
import json
import math
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from tools import ci_weights

CI_REFRESH = 'python3 -I tools/performance.py --record-weights-from-ci <run-id of a green full validate run for this commit>'


def _zip_logs(entries):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as archive:
        for name, text in entries.items():
            archive.writestr(name, text.encode('utf-8'))
    return buf.getvalue()


class CITimings(unittest.TestCase):
    def test_log_parses_each_shard_and_rejects_duplicates(self):
        from tools import performance

        self.assertEqual(ci_weights.parse_shards('unit 1 suite-weights-json: {"a":1}\nunit 2 suite-weights-json: {"b":2}\n'),
                         [{'a': 1}, {'b': 2}])
        with self.assertRaisesRegex(ValueError, 'duplicate'):
            ci_weights.parse_shards('suite-weights-json: {"a":1}\nsuite-weights-json: {"a":2}')
        with tempfile.TemporaryDirectory() as tmp:
            weights = Path(tmp) / 'tools/suite-weights.json'
            weights.parent.mkdir()
            weights.write_text('{"slow": 2, "threshold": 2, "large": 10}', encoding='utf-8')
            result = {'cpu': 50, 'metric': 'suite CPU', 'count': 3, 'test_cpu': 50, 'fixtures': [],
                      'slow_wall': [], 'slow_cpu': [], 'timings': {'slow': 12.01, 'threshold': 12, 'large': 30.01}}
            lines = []
            self.assertEqual(performance.report_suite(tmp, 90, lines.append, lambda _: result), 0)
            warnings = [line for line in lines if line.startswith('warning:')]
            self.assertEqual(len(warnings), 2)
            self.assertTrue(any('slow' in line for line in warnings))
            self.assertTrue(any('large' in line for line in warnings))
            self.assertTrue(all(CI_REFRESH in line and 'after a full validate run' in line for line in warnings))
            weights.write_text('[]', encoding='utf-8')
            self.assertEqual(performance.report_suite(tmp, 90, lambda _: None, lambda _: result), 0)
            weights.unlink()
            self.assertEqual(performance.report_suite(tmp, 90, lambda _: None, lambda _: result), 0)

    def test_normalization_preserves_relative_predicted_load(self):
        previous = {f"{group}{i}": cost for group, cost in (("a", 10), ("b", 20), ("c", 10))
                    for i in range(10)}
        shards = [{f"{group}{i}": cost for i in range(10)}
                  for group, cost in (("a", 15), ("b", 20), ("c", 8))]
        shards[0]["new"] = 3
        shards.append({"uncalibrated": 12, "zero": 0})
        weights = ci_weights.normalize_shards(shards, previous)
        self.assertEqual(weights["b0"], 20)
        self.assertAlmostEqual(weights["b0"], 2 * weights["a0"])
        self.assertAlmostEqual(weights["a0"], weights["c0"])
        self.assertAlmostEqual(weights["new"], weights["a0"] / 5)
        self.assertEqual(weights["uncalibrated"], 12)
        self.assertEqual(weights["zero"], 0)

    def test_normalization_limits_outliers_and_needs_comparable_shards(self):
        shards = [{f"{group}{i}": cost for i in range(10)}
                  for group, cost in (("a", 1), ("b", 10), ("c", 10))]
        raw = {name: cost for shard in shards for name, cost in shard.items()}
        weights = ci_weights.normalize_shards(shards, dict.fromkeys(raw, 10))
        self.assertAlmostEqual(weights["a0"] / weights["b0"], 0.155)
        self.assertAlmostEqual(weights["a0"], 1.55)
        for previous in ({}, shards[0]):
            self.assertEqual(ci_weights.normalize_shards(shards, previous), raw)

    def test_isolated_cpu_growth_and_eight_test_shards_keep_measured_weights(self):
        baseline = [{f"{group}{i}": 5.0 for i in range(count)}
                    for group, count in (("a", 10), ("b", 10), ("c", 10), ("small", 8))]
        previous = {name: cost for shard in baseline for name, cost in shard.items()}
        shards = [dict(shard) for shard in baseline]
        shards[0]["a0"] *= 2
        shards[-1] = dict.fromkeys(shards[-1], 90.3 / 8)
        raw = {name: cost for shard in shards for name, cost in shard.items()}
        self.assertEqual(ci_weights.normalize_shards(shards, previous), raw)
        self.assertEqual(ci_weights.normalize_shards(shards, {}), raw)

    def test_fast_vm_does_not_reduce_normal_shard_cpu(self):
        baseline = [{f"{group}{i}": 8.98 for i in range(10)} for group in ("normal", "peer", "fast")]
        previous = {name: cost for shard in baseline for name, cost in shard.items()}
        normal, peer, fast = [dict(shard) for shard in baseline]
        normal["normal0"] = 9.48
        fast = {name: cost * 0.8 for name, cost in fast.items()}

        weights = ci_weights.normalize_shards([normal, peer, fast], previous)

        self.assertGreaterEqual(weights["normal0"], 9.48)
        self.assertGreaterEqual(math.fsum(weights[name] for name in normal), 90.30)
        self.assertEqual({name: weights[name] for name in peer}, peer)
        self.assertAlmostEqual(weights["fast0"], 8.98)

    def test_refresh_is_atomic_when_run_has_missing_or_extra_tests(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'suite-weights.json'
            path.write_text('{"old": 1}\n', encoding='utf-8')
            metadata = subprocess.CompletedProcess([], 0, '{"attempt": 2}', '')
            first = subprocess.CompletedProcess([], 0, _zip_logs({'1_unit.txt': 'suite-weights-json: {"a": 1}'}), b'')
            second = subprocess.CompletedProcess([], 0, _zip_logs({'1_unit.txt': 'suite-weights-json: {"a": 2}'}), b'')
            with patch.object(ci_weights.subprocess, 'run', side_effect=[metadata, first, second] * 2):
                with self.assertRaisesRegex(ValueError, 'do not match discovery'):
                    ci_weights.refresh('123', path, lambda: ['a', 'b'])
                self.assertEqual(json.loads(path.read_text(encoding='utf-8')), {'old': 1})
                self.assertEqual(ci_weights.refresh('123', path, lambda: ['a']), 1)
                self.assertEqual(json.loads(path.read_text(encoding='utf-8')), {'a': 2})
            with patch.object(ci_weights.subprocess, 'run', side_effect=[metadata, first, second]):
                with self.assertRaisesRegex(ValueError, 'must both contain tests'):
                    ci_weights.refresh('123', path, lambda: [])
                self.assertEqual(json.loads(path.read_text(encoding='utf-8')), {'a': 2})

    def test_refresh_reads_zip_archive_with_over_30_jobs_in_single_api_call(self):
        entries = {'0_validate.txt': 'no timings here\n'}
        expected = []
        for idx in range(1, 35):
            name = f't_{idx}'
            expected.append(name)
            line = f'suite-weights-json: {{"{name}": {idx * 0.1:.1f}}}\n'
            entries[f'{idx}_unit ({idx}_34).txt'] = line
            entries[f'unit ({idx}_34)/5_Run tests.txt'] = line
        metadata = subprocess.CompletedProcess([], 0, '{"attempt": 1}', '')
        archive = subprocess.CompletedProcess([], 0, _zip_logs(entries), b'')
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'suite-weights.json'
            with patch.object(ci_weights.subprocess, 'run', side_effect=[metadata, archive]) as run:
                self.assertEqual(ci_weights.refresh('50539871804', path, lambda: expected), 34)
            self.assertEqual(run.call_count, 2)
            api_call = run.call_args_list[1]
            self.assertEqual(
                api_call.args[0],
                ['gh', 'api', 'repos/{owner}/{repo}/actions/runs/50539871804/attempts/1/logs'],
            )
            self.assertNotIn('text', api_call.kwargs)
            self.assertEqual(len(json.loads(path.read_text(encoding='utf-8'))), 34)

class WeightAdvisory(unittest.TestCase):
    def test_changed_tests_warn_without_blocking_and_name_refresh(self):
        from tools import repo_checks
        from tools.repo_common import Report

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'tools').mkdir()
            (root / 'tools/performance.py').touch()
            (root / 'tools/suite-weights.json').write_text('{"old": 1}', encoding='utf-8')
            def git(args, _cwd):
                if args[1] == 'merge-base':
                    return 0, 'base'
                raise AssertionError(args)
            report = Report()
            with patch.object(repo_checks.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, '["old", "new"]')):
                repo_checks.check_test_weights(root, report, 'main', git)
            self.assertFalse(report.errors)
            self.assertIn(CI_REFRESH, '\n'.join(report.render()))
            self.assertIn('after a full validate run', '\n'.join(report.render()))
        for case in (self._check_merge_base_failure, self._check_discovery_timeout, self._check_unweighted_cpu_floor):
            with self.subTest(case=case.__name__):
                case()

    def _check_merge_base_failure(self):
        from tools import repo_checks
        from tools.repo_common import Report

        report = Report()
        repo_checks.check_test_weights('.', report, 'main', lambda *_: (1, 'git failed'))
        self.assertFalse(report.errors)
        self.assertTrue(any(line.startswith('warning:') for line in report.render()))
        self.assertIn('git fetch origin', '\n'.join(report.render()))

    def _check_discovery_timeout(self):
        from tools import repo_checks
        from tools.repo_common import Report

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'tools').mkdir()
            (root / 'tools/performance.py').touch()
            (root / 'tools/suite-weights.json').write_text('{}', encoding='utf-8')
            report = Report()
            with patch.object(repo_checks.subprocess, 'run', side_effect=subprocess.TimeoutExpired('discovery', 30)):
                repo_checks.check_test_weights(root, report, 'main', lambda *_: (0, 'base'))
            self.assertFalse(report.errors)
            self.assertTrue(any(line.startswith('warning:') for line in report.render()))
            self.assertIn(CI_REFRESH, '\n'.join(report.render()))

    def _check_unweighted_cpu_floor(self):
        from tools import performance

        with tempfile.TemporaryDirectory() as tmp:
            weights = Path(tmp) / 'tools/suite-weights.json'
            weights.parent.mkdir()
            weights.write_text('{}', encoding='utf-8')
            result = {'cpu': 21, 'metric': 'suite CPU', 'count': 3, 'test_cpu': 21, 'fixtures': [],
                      'slow_wall': [], 'slow_cpu': [], 'timings': {'below': 9.99, 'floor': 10, 'above': 10.01}}
            lines = []
            self.assertEqual(performance.report_suite(tmp, 90, lines.append, lambda _: result), 0)
            warnings = [line for line in lines if line.startswith('warning:')]
            self.assertEqual(len(warnings), 1)
            self.assertIn('above', warnings[0])
            self.assertIn(CI_REFRESH, warnings[0])
            self.assertIn('after a full validate run', warnings[0])
