"""Cover unit shard placement and the intra-shard CPU limit."""

import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tools import performance_workers, suite_weights, unit_shards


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
        for available, override, expected in ((8, "", 4), (6, "", 3), (4, "", 2), (3, "", 1), (1, "", 1),
                                                (1, "3", 3), (6, "1", 1), (6, "9", 4),
                                                (4, "abc", 2), (6, "0", 3)):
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
