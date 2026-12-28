"""Cover unit shard placement and the intra-shard CPU limit."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tools import performance, performance_workers, suite_weights, unit_shards


class SuiteWeights(unittest.TestCase):
    def test_fragment_pinning_respects_target_and_does_not_double_count_ruff(self):
        fragments = sorted(unit_shards.FRAGMENT_TESTS)
        weights = {"ruff": 2, "large": 8, "small": 3, **dict.fromkeys(fragments, 1)}
        ruff = {"ruff", fragments[0]}
        ordered = suite_weights.estimates(weights)
        assignments, loads = suite_weights.partition(ordered, 3, ruff_ids=ruff, target_seconds=10)
        self.assertEqual({assignments[name] for name in ruff | set(fragments)}, {0})
        self.assertEqual(loads[0], 10)
        self.assertEqual(sum(loads), sum(weights.values()))

        assignments, loads = suite_weights.partition(ordered, 3, ruff_ids=ruff, target_seconds=9)
        self.assertEqual({assignments[name] for name in ruff}, {0})
        self.assertGreater(len({assignments[name] for name in fragments}), 1)
        self.assertEqual(ordered.keys(), assignments.keys())

    def test_cgroup_cpu_quota_combines_with_process_cpu_count(self):
        for quota, expected in (("250000 100000", 2), ("25000 100000", 1), ("max 100000", 6),
                                ("1000000 100000", 6), ("invalid", 6), ("1 0", 6)):
            with (self.subTest(quota=quota), patch.object(os, "process_cpu_count", return_value=6, create=True),
                  patch.object(Path, "read_text", return_value=quota)):
                self.assertEqual(suite_weights.cgroup_cpus(), expected)
        with (patch.object(os, "process_cpu_count", return_value=6, create=True),
              patch.object(Path, "read_text", side_effect=FileNotFoundError)):
            self.assertEqual(suite_weights.cgroup_cpus(), 6)

    def test_cgroup_cpu_quota_inherits_nested_parent_limit(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            child = root / "parent/child"
            child.mkdir(parents=True)
            (child / "cpu.max").write_text("max 100000")
            (child.parent / "cpu.max").write_text("200000 100000")
            (root / "cpu.max").write_text("400000 100000")
            proc_cgroup = root / "proc-cgroup"
            proc_cgroup.write_bytes(b"9:cpu:/legacy-\xff\n0::/parent/child\n")
            read_text = Path.read_text

            def read_cgroup(path, **kwargs):
                target = proc_cgroup if path == Path("/proc/self/cgroup") else path
                return read_text(target, **kwargs)

            with (patch.object(os, "process_cpu_count", return_value=6, create=True),
                  patch.object(suite_weights, "CGROUP_ROOT", root),
                  patch.object(Path, "read_text", read_cgroup)):
                self.assertEqual(suite_weights.cgroup_cpus(), 2)

    def test_worker_cap_and_override_keep_module_order_and_coverage(self):
        cases = []
        for module in ("alpha", "beta", "gamma", "delta", "epsilon"):
            cls = type("Example", (unittest.TestCase,), {"__module__": module})
            cases.extend((cls(), cls()))
            for index, case in enumerate(cases[-2:]):
                case.id = lambda module=module, index=index: f"{module}.{index}"
        ids = [case.id() for case in cases]
        weights = dict.fromkeys(ids, 1)
        for available, override, expected in ((8, "", 4), (6, "", 4), (4, "", 4), (3, "", 3), (2, "", 2), (1, "", 1),
                                                (1, "3", 3), (6, "1", 1), (6, "9", 4),
                                                (4, "abc", 4), (6, "0", 4)):
            with (self.subTest(available=available, override=override),
                  patch.object(suite_weights, "cgroup_cpus", return_value=available, create=True),
                  patch.dict(os.environ, {"CI": "true", "AO_SUITE_WORKERS": override})):
                batches = suite_weights.worker_batches(cases, weights)
                self.assertEqual(len(batches), expected)
                self.assertCountEqual([name for batch in batches for name in batch], ids)
                for first, second in zip(ids[::2], ids[1::2]):
                    batch = next(batch for batch in batches if first in batch)
                    self.assertEqual(batch[batch.index(first) + 1], second)
        for quota, override, expected in ((8, "", 2), (3, "", 2), (1, "", 1), (1, "3", 3)):
            with (self.subTest(quota=quota, override=override),
                  patch.object(suite_weights, "cgroup_cpus", return_value=quota),
                  patch.dict(os.environ, {"CI": "", "AO_SUITE_WORKERS": override})):
                self.assertEqual(len(suite_weights.worker_batches(cases, weights)), expected)

    def test_ci_worker_command_is_unchanged(self):
        args = ("-I", "performance.py", "--suite-worker")
        with patch.dict(os.environ, {"CI": "true"}):
            self.assertEqual(performance_workers.worker_python_args(*args), args)

    def test_select_cases_filters_by_prefix_and_fails_closed_on_miss(self):
        class FakeCase:
            def __init__(self, name):
                self._name = name

            def id(self):
                return self._name

        cases = [FakeCase(name) for name in (
            "test_alpha.Alpha.test_one",
            "test_alpha.Alpha.test_two",
            "test_beta.Beta.test_only",
        )]
        self.assertEqual([c.id() for c in suite_weights.select_cases(cases, None)], [c.id() for c in cases])
        self.assertEqual(
            [c.id() for c in suite_weights.select_cases(cases, '["test_alpha"]')],
            ["test_alpha.Alpha.test_one", "test_alpha.Alpha.test_two"],
        )
        self.assertEqual(
            [c.id() for c in suite_weights.select_cases(cases, '["test_beta.Beta.test_only"]')],
            ["test_beta.Beta.test_only"],
        )
        for bad in ("[]", "{}", '["test_missing"]', '["test_alpha", "test_missing"]', '[""]', "[1]"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                suite_weights.select_cases(cases, bad)

    @unittest.skipIf(performance.getrusage is None, "requires child CPU accounting")
    def test_single_shard_uses_parallel_workers_and_applies_selectors_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "tests").mkdir()
            for index in range(4):
                (root / "tests" / f"test_worker_{index}.py").write_text(
                    "import os, pathlib, tempfile, unittest\n"
                    "class Worker(unittest.TestCase):\n    def test_work(self):\n"
                    "        self.assertNotIn('AO_SUITE_SELECTORS', os.environ)\n"
                    f"        pathlib.Path('{index}.tmpdir').write_text(tempfile.gettempdir())\n",
                    encoding="utf-8",
                )
            with patch.dict(os.environ, TMPDIR=tmp, AO_SUITE_WORKERS="4"), patch.object(tempfile, "tempdir", None):
                full = performance.run_suite(root, 1, 1, full=True)
            self.assertEqual((full["discovered"], full["count"]), (4, 4))
            self.assertEqual(len({Path(path.read_text()) for path in root.glob("*.tmpdir")}), 4)
            for path in root.glob("*.tmpdir"):
                path.unlink()
            with patch.dict(os.environ, TMPDIR=tmp, AO_SUITE_WORKERS="4",
                            AO_SUITE_SELECTORS='["test_worker_1","test_worker_3"]'), patch.object(tempfile, "tempdir", None):
                selected = performance.run_suite(root, 1, 1, full=True)
            self.assertEqual((selected["discovered"], selected["count"]), (4, 2))
            self.assertEqual(set(selected["timings"]), {"test_worker_1.Worker.test_work", "test_worker_3.Worker.test_work"})
            with patch.dict(os.environ, TMPDIR=tmp, AO_SUITE_SELECTORS='["test_missing"]'), \
                    patch.object(tempfile, "tempdir", None), \
                    self.assertRaisesRegex(ValueError, "unit tests failed"):
                performance.run_suite(root, 1, 1, full=False)

    def test_workers_inherit_caller_scratch_root_and_export_all_four_vars(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            caller, stale = root / "caller", root / "stale"
            caller.mkdir()
            stale.mkdir()

            def check_suite(*_args, env, **_kwargs):
                scratch = Path(env["TMPDIR"])
                self.assertEqual(scratch.parent, caller)
                for name in ("TMPDIR", "TMP", "TEMP", "AO_TEST_TMPDIR"):
                    self.assertEqual(env[name], str(scratch))
                return subprocess.CompletedProcess([], 0, stdout='{"count": 1}')

            with patch.dict(os.environ, AO_TEST_TMPDIR=str(caller)), patch.object(tempfile, "tempdir", str(stale)), \
                    patch.object(performance_workers.subprocess, "run", side_effect=check_suite):
                os.environ.pop("TMPDIR", None)
                self.assertEqual(performance_workers.run_suite(root, 1, 1), {"count": 1})

            def check_worker(*_args, env, **_kwargs):
                scratch = Path(env["TMPDIR"])
                self.assertEqual(scratch.parent, caller)
                for name in ("TMPDIR", "TMP", "TEMP", "AO_TEST_TMPDIR"):
                    self.assertEqual(env[name], str(scratch))
                return subprocess.CompletedProcess(
                    [], 0, stdout='{"count": 1, "timings": [], "fixtures": []}',
                )

            with patch.dict(os.environ, AO_TEST_TMPDIR=str(caller)), patch.object(tempfile, "tempdir", str(stale)), \
                    patch.object(performance_workers.subprocess, "run", side_effect=check_worker):
                os.environ.pop("TMPDIR", None)
                os.environ.pop("AO_SUITE_WORKER_ROOT", None)
                result = performance_workers.run_profile_workers([["test_a"]])
                self.assertEqual(result, {"count": 1, "timings": [], "fixtures": []})

            deleted = root / "deleted-tmpdir"
            with patch.dict(os.environ, TMPDIR=str(deleted), AO_TEST_TMPDIR=str(caller)), \
                    patch.object(tempfile, "tempdir", str(stale)), \
                    patch.object(performance_workers.subprocess, "run", side_effect=check_suite):
                self.assertEqual(performance_workers.run_suite(root, 1, 1), {"count": 1})

            with patch.dict(os.environ, TMPDIR=str(deleted), AO_TEST_TMPDIR=str(caller)), \
                    patch.object(tempfile, "tempdir", str(stale)), \
                    patch.object(performance_workers.subprocess, "run", side_effect=check_worker):
                os.environ.pop("AO_SUITE_WORKER_ROOT", None)
                result = performance_workers.run_profile_workers([["test_a"]])
                self.assertEqual(result, {"count": 1, "timings": [], "fixtures": []})
