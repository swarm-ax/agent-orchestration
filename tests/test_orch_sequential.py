"""Tests for the pure sequential statistics kernel (Part of #533)."""

from __future__ import annotations

import ast
import json
import math
from pathlib import Path
import random
import statistics
import sys
import unittest

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = REPO_ROOT / "skills" / "agent-orchestration" / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import orch_sequential as seq

CONTRACT_PATH = REPO_ROOT / "engine" / "contracts" / "sequential-v1.json"
MODULE_PATH = SCRIPTS_DIR / "orch_sequential.py"
ALLOWED_IMPORTS = {"__future__", "collections.abc", "math", "typing"}


class TestGoldenContractVectors(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.contract = json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))
        cls.tol = cls.contract["tolerance"]

    def _assert_close(self, got: float, want: float, msg: str = "") -> None:
        self.assertTrue(
            math.isclose(got, want, rel_tol=self.tol, abs_tol=self.tol),
            f"{msg}: got {got!r} != want {want!r}",
        )

    def test_prpl_eb_cs_vectors(self) -> None:
        for case in self.contract["prpl_eb_cs"]["cases"]:
            alpha = case["input"]["alpha"]
            values = case["input"]["values"]
            exp = case["expected"]
            cs = seq.ConfidenceSequence(alpha=alpha)
            step_bounds = [list(cs.update(y)) for y in values]
            self.assertEqual(cs.n, exp["n"], case["id"])
            self._assert_close(cs.lower, exp["lower"], f"{case['id']}.lower")
            self._assert_close(cs.upper, exp["upper"], f"{case['id']}.upper")
            batch_lo, batch_hi = seq.prpl_eb_cs(values, alpha=alpha)
            self.assertEqual((batch_lo, batch_hi), cs.bounds, case["id"])
            if exp["raw_mean"] is None:
                self.assertIsNone(cs.raw_mean, case["id"])
            else:
                self._assert_close(cs.raw_mean, exp["raw_mean"], f"{case['id']}.raw_mean")
            if "step_bounds" in exp:
                self.assertEqual(len(step_bounds), len(exp["step_bounds"]))
                for idx, (got_b, want_b) in enumerate(zip(step_bounds, exp["step_bounds"])):
                    self._assert_close(got_b[0], want_b[0], f"{case['id']}[{idx}].lo")
                    self._assert_close(got_b[1], want_b[1], f"{case['id']}[{idx}].hi")
                    if idx > 0:
                        self.assertGreaterEqual(got_b[0], step_bounds[idx - 1][0])
                        self.assertLessEqual(got_b[1], step_bounds[idx - 1][1])
            restored = seq.ConfidenceSequence.from_dict(exp["checkpoint"])
            self.assertEqual(restored.to_dict(), exp["checkpoint"], case["id"])

    def test_paired_loss_eprocess_vectors(self) -> None:
        for case in self.contract["paired_loss_eprocess"]["cases"]:
            inp = case["input"]
            exp = case["expected"]
            if case["id"] == "rollback_restart_hysteresis":
                proc = seq.paired_loss_eprocess(
                    inp["pre_rollback"], etas=inp["etas"], rollback_threshold=inp["rollback_threshold"]
                )
                self._assert_close(proc.r_drop, exp["pre_rollback_r_drop"], case["id"])
                self.assertTrue(proc.rollback_triggered)
                proc.restart_on_rollback()
                self.assertEqual(proc.e_value, exp["after_restart"]["e_value"])
                self.assertEqual(proc.r_drop, exp["after_restart"]["r_drop"])
                self.assertEqual(proc.rollback_cycles, exp["after_restart"]["rollback_cycles"])
                self.assertEqual(proc.n_since_rollback, exp["after_restart"]["n_since_rollback"])
                for row in inp["post_rollback"]:
                    proc.update(*row)
                self._assert_close(proc.e_value, exp["post_rollback_e_value"], case["id"])
                self._assert_close(proc.r_drop, exp["post_rollback_r_drop"], case["id"])
                self.assertEqual(proc.rollback_cycles, exp["rollback_cycles"])
                self.assertEqual(proc.n_since_rollback, exp["n_since_rollback"])
            else:
                proc = seq.paired_loss_eprocess(
                    inp["observations"], etas=inp["etas"], rollback_threshold=inp["rollback_threshold"]
                )
                self.assertEqual(proc.n, exp["n"], case["id"])
                self.assertEqual(proc.n_used, exp["n_used"], case["id"])
                self._assert_close(proc.e_value, exp["e_value"], f"{case['id']}.e_value")
                self._assert_close(proc.r_drop, exp["r_drop"], f"{case['id']}.r_drop")
                self.assertEqual(proc.rollback_triggered, exp["rollback_triggered"], case["id"])
                self.assertEqual(proc.rollback_cycles, exp["rollback_cycles"], case["id"])
            restored = seq.PairedLossEProcess.from_dict(exp["checkpoint"])
            self.assertEqual(restored.to_dict(), exp["checkpoint"], case["id"])

    def test_global_e_value_and_page_cusum_vectors(self) -> None:
        for case in self.contract["global_e_value"]["cases"]:
            got = seq.global_e_value(case["input"]["e_values"])
            self._assert_close(got, case["expected"]["global_e_value"], case["id"])
        for case in self.contract["page_cusum"]["cases"]:
            pc = seq.PageCUSUM(arms=case["input"]["arms"])
            for step in case["input"]["steps"]:
                pc.update(step["log_factors"], step["ts"])
            exp = case["expected"]
            self.assertEqual(pc.change_point(), exp["change_point"], case["id"])
            self._assert_close(pc.max_cusum, exp["max_cusum"], case["id"])
            if "checkpoint" in exp:
                self.assertEqual(seq.PageCUSUM.from_dict(exp["checkpoint"]).to_dict(), exp["checkpoint"])

    def test_shared_downstream_primitive_vectors(self) -> None:
        for case in self.contract["paired_diff_eprocess"]["cases"]:
            proc = seq.paired_diff_eprocess(case["input"]["pairs"], etas=case["input"]["etas"])
            exp = case["expected"]
            self.assertEqual(proc.n, exp["n"])
            self.assertEqual(proc.n_used, exp["n_used"])
            self._assert_close(proc.e_value, exp["e_value"], case["id"])
            self.assertEqual(seq.PairedDiffEProcess.from_dict(exp["checkpoint"]).to_dict(), exp["checkpoint"])
        for case in self.contract["betting_sr_edetector"]["cases"]:
            inp, exp = case["input"], case["expected"]
            det = seq.BettingSREDetector(
                theta0=inp["theta0"], fractions=inp["fractions"], threshold=inp["threshold"]
            )
            for z, ts in inp["steps"]:
                det.update(z, ts)
            self.assertEqual(det.n, exp["n"])
            self._assert_close(det.stat, exp["stat"], case["id"])
            self.assertEqual(det.triggered, exp["triggered"])
            self.assertEqual(det.change_point, exp["change_point"])
            self.assertEqual(seq.BettingSREDetector.from_dict(exp["checkpoint"]).to_dict(), exp["checkpoint"])
        for case in self.contract["fixed_n_betting_lcb"]["cases"]:
            inp = case["input"]
            got = seq.fixed_n_betting_lcb(inp["values"], alpha=inp["alpha"], steps=inp["steps"])
            self._assert_close(got, case["expected"]["lcb"], case["id"])
        for case in self.contract["kaplan_meier_median"]["cases"]:
            med, cens = seq.kaplan_meier_median(case["input"]["observations"])
            self.assertEqual(cens, case["expected"]["censored"], case["id"])
            self._assert_close(med, case["expected"]["median"], case["id"])


class TestCheckpointsAndHysteresis(unittest.TestCase):
    def test_bit_exact_checkpoint_round_trip_after_1_10_100_steps(self) -> None:
        rng = random.Random(20260533)
        ys = [rng.choice([0.0, 0.5, 1.0]) for _ in range(100)]
        loss_rows = [(y, round(rng.uniform(0.3, 0.7), 2), round(rng.uniform(0.3, 0.9), 2)) for y in ys]
        diff_rows = [(y, 0.5, rng.choice([0.0, 0.5, 1.0]), 0.4) for y in ys]
        cusum_rows = [([rng.uniform(-0.4, 0.4) for _ in range(3)], f"t-{i}") for i in range(100)]
        sr_rows = [(rng.choice([0.0, 0.5, 1.0]), f"s-{i}") for i in range(100)]

        for split in (1, 10, 100):
            cs_full = seq.ConfidenceSequence()
            cs_inc = seq.ConfidenceSequence()
            ple_full = seq.PairedLossEProcess()
            ple_inc = seq.PairedLossEProcess()
            cusum_full = seq.PageCUSUM(arms=3)
            cusum_inc = seq.PageCUSUM(arms=3)
            pd_full = seq.PairedDiffEProcess()
            pd_inc = seq.PairedDiffEProcess()
            sr_full = seq.BettingSREDetector(theta0=0.25)
            sr_inc = seq.BettingSREDetector(theta0=0.25)

            for i in range(100):
                cs_full.update(ys[i])
                ple_full.update(*loss_rows[i])
                cusum_full.update(*cusum_rows[i])
                pd_full.update(*diff_rows[i])
                sr_full.update(*sr_rows[i])

                if i == split:
                    cs_inc = seq.ConfidenceSequence.from_dict(json.loads(json.dumps(cs_inc.to_dict())))
                    ple_inc = seq.PairedLossEProcess.from_dict(json.loads(json.dumps(ple_inc.to_dict())))
                    cusum_inc = seq.PageCUSUM.from_dict(json.loads(json.dumps(cusum_inc.to_dict())))
                    pd_inc = seq.PairedDiffEProcess.from_dict(json.loads(json.dumps(pd_inc.to_dict())))
                    sr_inc = seq.BettingSREDetector.from_dict(json.loads(json.dumps(sr_inc.to_dict())))

                cs_inc.update(ys[i])
                ple_inc.update(*loss_rows[i])
                cusum_inc.update(*cusum_rows[i])
                pd_inc.update(*diff_rows[i])
                sr_inc.update(*sr_rows[i])

            if split == 100:
                cs_inc = seq.ConfidenceSequence.from_dict(json.loads(json.dumps(cs_inc.to_dict())))
                ple_inc = seq.PairedLossEProcess.from_dict(json.loads(json.dumps(ple_inc.to_dict())))
                cusum_inc = seq.PageCUSUM.from_dict(json.loads(json.dumps(cusum_inc.to_dict())))
                pd_inc = seq.PairedDiffEProcess.from_dict(json.loads(json.dumps(pd_inc.to_dict())))
                sr_inc = seq.BettingSREDetector.from_dict(json.loads(json.dumps(sr_inc.to_dict())))

            self.assertEqual(cs_inc.to_dict(), cs_full.to_dict())
            self.assertEqual(cs_inc.bounds, cs_full.bounds)
            self.assertEqual(ple_inc.to_dict(), ple_full.to_dict())
            self.assertEqual((ple_inc.e_value, ple_inc.r_drop), (ple_full.e_value, ple_full.r_drop))
            self.assertEqual(cusum_inc.to_dict(), cusum_full.to_dict())
            self.assertEqual(cusum_inc.change_point(), cusum_full.change_point())
            self.assertEqual(pd_inc.to_dict(), pd_full.to_dict())
            self.assertEqual(pd_inc.e_value, pd_full.e_value)
            self.assertEqual(sr_inc.to_dict(), sr_full.to_dict())
            self.assertEqual((sr_inc.stat, sr_inc.change_point), (sr_full.stat, sr_full.change_point))

    def test_rollback_hysteresis_requires_post_rollback_evidence(self) -> None:
        e_open = 10.0
        proc = seq.PairedLossEProcess()
        for _ in range(25):
            proc.update(1.0, 0.5, 0.8)
        self.assertGreaterEqual(proc.e_value, e_open)
        self.assertFalse(proc.rollback_triggered)

        for _ in range(25):
            proc.update(0.0, 0.5, 0.8)
        self.assertTrue(proc.rollback_triggered)
        self.assertGreaterEqual(proc.r_drop, 50.0)

        proc.restart_on_rollback()
        self.assertEqual(proc.e_value, 1.0)
        self.assertEqual(proc.r_drop, 0.0)
        self.assertFalse(proc.rollback_triggered)
        self.assertEqual(proc.rollback_cycles, 1)
        self.assertEqual(proc.n_since_rollback, 0)

        fresh = seq.PairedLossEProcess()
        reopened_step = None
        for step in range(1, 30):
            proc.update(1.0, 0.5, 0.8)
            fresh.update(1.0, 0.5, 0.8)
            self.assertEqual(proc.e_value, fresh.e_value)
            if step <= 5:
                self.assertLess(proc.e_value, e_open)
            if proc.e_value >= e_open and reopened_step is None:
                reopened_step = step
        self.assertIsNotNone(reopened_step)
        self.assertGreater(reopened_step, 5)

    def test_long_stream_overflow_and_underflow_safety(self) -> None:
        win = seq.PairedLossEProcess()
        lose = seq.PairedLossEProcess()
        for _ in range(5000):
            win.update(1.0, 0.4, 0.9)
            lose.update(0.0, 0.4, 0.9)
        self.assertTrue(math.isinf(win.e_value))
        self.assertGreater(win.log_e_value, 709.0)
        self.assertTrue(math.isfinite(win.r_drop))
        self.assertEqual(lose.e_value, 0.0)
        self.assertTrue(math.isinf(lose.r_drop))
        self.assertTrue(lose.rollback_triggered)
        json.dumps(win.to_dict(), allow_nan=False)
        json.dumps(lose.to_dict(), allow_nan=False)


class TestMonteCarloSequentialGuarantees(unittest.TestCase):
    def test_null_cs_anytime_valid_non_coverage(self) -> None:
        rng = random.Random(53301)
        trials, horizon = 300, 150
        miscovered = 0
        for idx in range(trials):
            true_p = (0.2, 0.5, 0.8)[idx % 3]
            cs = seq.ConfidenceSequence(alpha=0.10)
            for _ in range(horizon):
                lo, hi = cs.update(1.0 if rng.random() < true_p else 0.0)
                if true_p < lo or true_p > hi:
                    miscovered += 1
                    break
        self.assertLessEqual(miscovered / trials, 0.10)

    def test_null_eprocess_false_crossing_at_e20(self) -> None:
        rng = random.Random(53302)
        trials, horizon = 300, 150
        crossed = 0
        for _ in range(trials):
            proc = seq.PairedLossEProcess()
            for _ in range(horizon):
                e_val, _ = proc.update(1.0 if rng.random() < 0.60 else 0.0, 0.50, 0.70)
                if e_val >= 20.0:
                    crossed += 1
                    break
        self.assertLessEqual(crossed / trials, 0.05)

    def test_post_graduation_20pp_reversal_trips_r_drop_quickly(self) -> None:
        rng = random.Random(53303)
        trials = 150
        detection_steps = []
        for _ in range(trials):
            proc = seq.PairedLossEProcess()
            for _ in range(50):
                proc.update(1.0 if rng.random() < 0.70 else 0.0, 0.50, 0.70)
            for step in range(1, 151):
                _, r_val = proc.update(1.0 if rng.random() < 0.50 else 0.0, 0.50, 0.70)
                if r_val >= 50.0:
                    detection_steps.append(step)
                    break
        self.assertGreaterEqual(len(detection_steps) / trials, 0.95)
        self.assertLessEqual(statistics.median(detection_steps), 45)

    def test_fixed_n_lcb_coverage_and_page_cusum_exact_argmax(self) -> None:
        rng = random.Random(53304)
        miscovered = 0
        for _ in range(200):
            xs = [1.0 if rng.random() < 0.70 else 0.0 for _ in range(30)]
            if seq.fixed_n_betting_lcb(xs, alpha=0.05) > 0.70:
                miscovered += 1
        self.assertLessEqual(miscovered / 200, 0.05)

        for _ in range(30):
            logs = [rng.uniform(-1.0, 1.0) for _ in range(35)]
            pc = seq.PageCUSUM(arms=1)
            for idx, lf in enumerate(logs, start=1):
                pc.update([lf], idx)
            best_sum, best_k = -math.inf, None
            for k in range(1, len(logs) + 1):
                suffix = sum(logs[k - 1 :])
                if suffix >= best_sum:
                    best_sum, best_k = suffix, k
            if best_sum > 0.0:
                self.assertAlmostEqual(pc.cusum_logs[0], best_sum, places=12)
                self.assertEqual(pc.change_point(), best_k)
            else:
                self.assertIsNone(pc.change_point())


class TestEdgeCasesAndPurity(unittest.TestCase):
    def test_empty_states_are_safe(self) -> None:
        self.assertEqual(seq.prpl_eb_cs([]), (0.0, 1.0))
        self.assertIsNone(seq.ConfidenceSequence().raw_mean)
        proc = seq.PairedLossEProcess()
        self.assertEqual(proc.e_value, 1.0)
        self.assertEqual(proc.log_e_value, 0.0)
        self.assertEqual(proc.r_drop, 0.0)
        self.assertFalse(proc.rollback_triggered)
        self.assertEqual(seq.global_e_value([]), 1.0)
        self.assertIsNone(seq.PageCUSUM().change_point())
        self.assertEqual(seq.PageCUSUM().max_cusum, 0.0)
        self.assertEqual(seq.PairedDiffEProcess().e_value, 1.0)
        det = seq.BettingSREDetector(theta0=0.10)
        self.assertEqual(det.stat, 0.0)
        self.assertFalse(det.triggered)
        self.assertIsNone(det.change_point)
        self.assertEqual(seq.fixed_n_betting_lcb([]), 0.0)
        self.assertEqual(seq.fixed_n_betting_lcb([0.0, 0.0, 0.0]), 0.0)
        self.assertEqual(seq.kaplan_meier_median([]), (None, False))
        self.assertEqual(seq.kaplan_meier_median([(5.0, 1, 0.0)]), (None, False))

    def test_tiny_scale_steps_skipped_cleanly(self) -> None:
        proc = seq.PairedLossEProcess()
        e_val, r_val = proc.update(1.0, 0.5, 0.5)
        self.assertEqual((e_val, r_val, proc.n, proc.n_used), (1.0, 0.0, 1, 0))
        e_val, r_val = proc.update(0.0, 0.5, 0.5 + 1e-12)
        self.assertEqual((e_val, r_val, proc.n, proc.n_used), (1.0, 0.0, 2, 0))
        diff = seq.PairedDiffEProcess()
        self.assertEqual(diff.update(0.5, 0.0, 0.5, 1.0), 1.0)
        self.assertEqual((diff.n, diff.n_used), (1, 0))

    def test_invalid_inputs_rejected_loudly(self) -> None:
        cs = seq.ConfidenceSequence()
        for bad in (-0.01, 1.01, float("nan"), float("inf"), True, "0.5"):
            with self.assertRaises(ValueError):
                cs.update(bad)
        proc = seq.PairedLossEProcess()
        for bad_args in ((-0.1, 0.5, 0.5), (0.5, 1.2, 0.5), (0.5, 0.5, float("nan")), (False, 0.5, 0.5)):
            with self.assertRaises(ValueError):
                proc.update(*bad_args)
        for bad_alpha in (0.0, 1.0, -0.1, float("nan"), True):
            with self.assertRaises(ValueError):
                seq.ConfidenceSequence(alpha=bad_alpha)
        for bad_e in ([-1.0], [float("nan")], [True]):
            with self.assertRaises(ValueError):
                seq.global_e_value(bad_e)
        with self.assertRaises(ValueError):
            seq.PairedLossEProcess(etas=())
        with self.assertRaises(ValueError):
            seq.PageCUSUM(arms=0)
        with self.assertRaises(ValueError):
            seq.PageCUSUM(arms=2).update([0.1], "t1")
        with self.assertRaises(ValueError):
            seq.BettingSREDetector(theta0=0.0)
        with self.assertRaises(ValueError):
            seq.BettingSREDetector(theta0=0.2).update(1.5)
        with self.assertRaises(ValueError):
            seq.kaplan_meier_median([(-1.0, 1, 1.0)])
        with self.assertRaises(ValueError):
            seq.kaplan_meier_median([(1.0, 1, -1.0)])

    def test_module_has_no_io_imports_and_respects_loc_budget(self) -> None:
        source = MODULE_PATH.read_text(encoding="utf-8")
        self.assertLessEqual(len(source.splitlines()), 350)
        tree = ast.parse(source, filename=str(MODULE_PATH))
        found_imports = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                found_imports.update(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module is not None:
                found_imports.add(node.module)
        self.assertTrue(
            found_imports <= ALLOWED_IMPORTS,
            f"unexpected imports in orch_sequential.py: {sorted(found_imports - ALLOWED_IMPORTS)}",
        )


if __name__ == "__main__":
    unittest.main()
