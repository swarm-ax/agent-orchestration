"""Signature clusters and skill_version trends stay advisory, read-only, and quiet on clean ledgers."""
import copy
import subprocess
from unittest.mock import patch

from tests._isolation import isolate_module
from tests._orch_test_support import _OrchCliFixture, orch

setUpModule = isolate_module

SIG = "hold:land-check:stale-base"


def hit(signature=SIG, repo="app", version="0.137.0", n=1, **extra):
    return {"event": "friction", "signature": signature, "repo": repo, "ref": f"PR-{n}", "run_id": f"r{n}-{version}",
            "ts": f"2026-11-20T10:0{n}:00Z", "skill_version": version, **extra}


def selects(version, n):
    return [{"event": "select", "repo": "app", "ref": f"s-{version}-{i}", "ts": f"2026-11-20T11:0{i}:00Z",
             "skill_version": version} for i in range(n)]


def cluster(rows, **kwargs):
    return orch._sibling_module("orch_retro_clusters").cluster_signatures(orch, rows, **kwargs)


def advise(rows, **kwargs):
    module = orch._sibling_module("orch_retro_clusters")
    return module.format_advisories(orch, module.cluster_signatures(orch, rows), **kwargs)


class Clusters(_OrchCliFixture):
    def test_replays_count_once_by_key_or_identity(self):
        rows = [hit(idempotency_key="k", n=1), hit(idempotency_key="k", n=2), hit(n=3), hit(n=3), hit(n=4)]
        self.assertEqual(cluster(rows)[0]["count"], 3)

    def test_repos_sorted_distinct_and_clusters_ordered(self):
        rows = [hit(repo="zeta", n=1), hit(repo="alpha", n=2), hit(repo="alpha", n=3),
                hit("hold:land-check:checks-pending", repo="alpha", n=4), hit(repo="unknown", n=5)]
        first, second = cluster(rows)
        self.assertEqual((first["signature"], first["count"], first["repos"]), (SIG, 4, ["alpha", "zeta"]))
        self.assertEqual(second["signature"], "hold:land-check:checks-pending")
        self.assertEqual(cluster(rows, repo="zeta")[0]["count"], 1)

    def test_invalid_signatures_and_unversioned_rows_are_ignored(self):
        rows = [hit("Not A Signature"), hit("\x1b[31m:a:b"), {"event": "friction", "signature": 7},
                hit(version="unknown", n=2), hit(version=None, n=3), {"event": "gate", "gate": "x", "reason": "y"}]
        found = cluster(rows)
        self.assertEqual([item["count"] for item in found], [2])
        self.assertEqual(found[0]["by_version"], {})

    def test_versions_compare_numerically(self):
        rows = [hit(version=v, n=i + 1) for i, v in enumerate(("0.10.0", "0.9.0", "0.137.0"))]
        rows += [row for v in ("0.9.0", "0.10.0", "0.137.0") for row in selects(v, 3)]
        self.assertEqual(list(cluster(rows)[0]["by_version"]), ["0.9.0", "0.10.0", "0.137.0"])
        self.assertEqual(cluster(rows)[0]["compare"], ((0, 10, 0), (0, 137, 0)))

    def test_trend_classes(self):
        def trend(before, after, samples=3):
            rows = [hit(version="0.136.0", n=i + 1) for i in range(before)] + [hit(version="0.137.0", n=i + 1) for i in range(after)]
            return cluster(rows + selects("0.136.0", samples) + selects("0.137.0", samples), min_samples=3)[0]["trend"]
        self.assertEqual(trend(3, 1), "improved")
        self.assertEqual(trend(1, 3), "regressed")
        self.assertEqual(trend(2, 2), "unchanged")
        self.assertEqual(trend(0, 1), "regressed")
        self.assertEqual(trend(1, 1, samples=2), "insufficient")
        rows = [hit()] + selects("0.137.0", 5)
        self.assertEqual(cluster(rows)[0]["trend"], "insufficient")
        self.assertEqual(cluster([hit(), *selects("0.136.0", 5), *selects("0.137.0", 1)])[0]["trend"], "insufficient")

    def test_input_is_not_mutated(self):
        rows = [hit(n=1), hit(n=2), *selects("0.137.0", 3)]
        before = copy.deepcopy(rows)
        cluster(rows)
        self.assertEqual(rows, before)


class Advisories(_OrchCliFixture):
    def test_quiet_below_threshold_and_capped(self):
        self.assertEqual(advise([]), [])
        self.assertEqual(advise([hit()]), [])
        rows = [hit(f"hold:land-check:r{k}", n=i) for k in range(4) for i in (1, 2)]
        lines = advise(rows)
        self.assertEqual(len(lines), 4)
        self.assertEqual(lines[-1], "advisory: 1 more recurring signature(s) not shown")

    def test_line_shape_and_sanitized_repo(self):
        rows = [hit(repo="a\x1b[31m", n=1), hit(repo="b", n=2), *selects("0.136.0", 3), *selects("0.137.0", 3)]
        (line,) = advise(rows)
        self.assertEqual(line, f"advisory: signature {SIG}: 2 deduplicated hit(s) across 1 repo(s); regressed 0.136.0 -> 0.137.0")
        self.assertNotIn("\x1b", line)

    def test_retro_check_prints_only_qualifying_clusters_and_stays_read_only(self):
        self.seed({"event": "friction", "repo": "app", "severity": "P3", "note": "plain"})
        self.assertNotIn("advisory:", self.cli("retro-check", "--repo", "app"))
        self.seed(hit(n=1), hit(repo="shop", n=2))
        before = self.ledger.read_bytes()
        real = subprocess.run

        def guarded(argv, *args, **kwargs):
            self.assertNotEqual(argv[0], "gh")
            return real(argv, *args, **kwargs)
        with patch.object(subprocess, "run", guarded):
            out = self.cli("retro-check", "--repo", "app")
        self.assertEqual(sum(line.startswith("advisory: signature ") for line in out.splitlines()), 1)
        self.assertIn(f"advisory: signature {SIG}: 2 deduplicated hit(s) across 2 repo(s); insufficient", out)
        self.assertEqual(self.ledger.read_bytes(), before)
