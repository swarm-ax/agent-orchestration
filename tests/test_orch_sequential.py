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
ALLOWED_IMPORTS = {"__future__", "collections.abc", "fractions", "math", "typing"}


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

    def _assert_checkpoint_matches(self, got: object, want: object, msg: str = "") -> None:
        if isinstance(want, dict):
            self.assertIsInstance(got, dict, msg)
            self.assertEqual(set(got.keys()), set(want.keys()), msg)
            for key in want:
                self._assert_checkpoint_matches(got[key], want[key], f"{msg}.{key}")
        elif isinstance(want, list):
            self.assertIsInstance(got, list, msg)
            self.assertEqual(len(got), len(want), msg)
            for idx, (g_item, w_item) in enumerate(zip(got, want)):
                self._assert_checkpoint_matches(g_item, w_item, f"{msg}[{idx}]")
        elif isinstance(want, bool) or want is None or isinstance(want, str):
            self.assertIs(type(got), type(want), msg)
            self.assertEqual(got, want, msg)
        elif isinstance(want, int):
            self.assertIs(type(got), int, msg)
            self.assertEqual(got, want, msg)
        elif isinstance(want, float):
            self.assertIsInstance(got, (int, float), msg)
            self.assertNotIsInstance(got, bool, msg)
            self._assert_close(float(got), want, msg)
        else:
            self.assertEqual(got, want, msg)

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
            self.assertEqual(seq.prpl_eb_cs(values, alpha=alpha), cs.bounds, case["id"])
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
            self._assert_checkpoint_matches(cs.to_dict(), exp["checkpoint"], case["id"])
            resumed = seq.ConfidenceSequence.from_dict(json.loads(json.dumps(exp["checkpoint"], allow_nan=False)))
            for extra in (0.5, 1.0):
                cs.update(extra)
                resumed.update(extra)
            self._assert_checkpoint_matches(resumed.to_dict(), cs.to_dict(), f"{case['id']}.resume")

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
                mid_ckpt = json.loads(json.dumps(proc.to_dict(), allow_nan=False))
                resumed_mid = seq.PairedLossEProcess.from_dict(mid_ckpt)
                for row in inp["post_rollback"]:
                    proc.update(*row)
                    resumed_mid.update(*row)
                self.assertEqual(resumed_mid.to_dict(), proc.to_dict())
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
            self._assert_checkpoint_matches(proc.to_dict(), exp["checkpoint"], case["id"])
            resumed = seq.PairedLossEProcess.from_dict(json.loads(json.dumps(exp["checkpoint"], allow_nan=False)))
            proc.update(1.0, 0.5, 0.8)
            resumed.update(1.0, 0.5, 0.8)
            self._assert_checkpoint_matches(resumed.to_dict(), proc.to_dict(), f"{case['id']}.resume")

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
                self._assert_checkpoint_matches(pc.to_dict(), exp["checkpoint"], case["id"])
                resumed = seq.PageCUSUM.from_dict(json.loads(json.dumps(exp["checkpoint"], allow_nan=False)))
                extra = [0.2] * pc.arms
                pc.update(extra, "2026-01-06T00:00:00Z")
                resumed.update(extra, "2026-01-06T00:00:00Z")
                self._assert_checkpoint_matches(resumed.to_dict(), pc.to_dict(), f"{case['id']}.resume")

    def test_shared_downstream_primitive_vectors(self) -> None:
        for case in self.contract["paired_diff_eprocess"]["cases"]:
            proc = seq.paired_diff_eprocess(case["input"]["pairs"], etas=case["input"]["etas"])
            exp = case["expected"]
            self.assertEqual(proc.n, exp["n"], case["id"])
            self.assertEqual(proc.n_used, exp["n_used"], case["id"])
            self._assert_close(proc.e_value, exp["e_value"], case["id"])
            self._assert_checkpoint_matches(proc.to_dict(), exp["checkpoint"], case["id"])
            resumed = seq.PairedDiffEProcess.from_dict(json.loads(json.dumps(exp["checkpoint"], allow_nan=False)))
            proc.update(1.0, 0.5, 0.5, 0.5)
            resumed.update(1.0, 0.5, 0.5, 0.5)
            self._assert_checkpoint_matches(resumed.to_dict(), proc.to_dict(), f"{case['id']}.resume")
        for case in self.contract["betting_sr_edetector"]["cases"]:
            inp, exp = case["input"], case["expected"]
            det = seq.BettingSREDetector(
                theta0=inp["theta0"], fractions=inp["fractions"], threshold=inp["threshold"]
            )
            for z, ts in inp["steps"]:
                det.update(z, ts)
            self.assertEqual(det.n, exp["n"], case["id"])
            self._assert_close(det.stat, exp["stat"], case["id"])
            self.assertEqual(det.triggered, exp["triggered"], case["id"])
            self.assertEqual(det.change_point, exp["change_point"], case["id"])
            self._assert_checkpoint_matches(det.to_dict(), exp["checkpoint"], case["id"])
            resumed = seq.BettingSREDetector.from_dict(json.loads(json.dumps(exp["checkpoint"], allow_nan=False)))
            det.update(1.0, "post")
            resumed.update(1.0, "post")
            self._assert_checkpoint_matches(resumed.to_dict(), det.to_dict(), f"{case['id']}.resume")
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
            cs_full, cs_inc = seq.ConfidenceSequence(), seq.ConfidenceSequence()
            ple_full, ple_inc = seq.PairedLossEProcess(), seq.PairedLossEProcess()
            cusum_full, cusum_inc = seq.PageCUSUM(arms=3), seq.PageCUSUM(arms=3)
            pd_full, pd_inc = seq.PairedDiffEProcess(), seq.PairedDiffEProcess()
            sr_full, sr_inc = seq.BettingSREDetector(theta0=0.25), seq.BettingSREDetector(theta0=0.25)

            for i in range(100):
                cs_full.update(ys[i])
                ple_full.update(*loss_rows[i])
                cusum_full.update(*cusum_rows[i])
                pd_full.update(*diff_rows[i])
                sr_full.update(*sr_rows[i])

                if i == split:
                    cs_inc = seq.ConfidenceSequence.from_dict(json.loads(json.dumps(cs_inc.to_dict(), allow_nan=False)))
                    ple_inc = seq.PairedLossEProcess.from_dict(json.loads(json.dumps(ple_inc.to_dict(), allow_nan=False)))
                    cusum_inc = seq.PageCUSUM.from_dict(json.loads(json.dumps(cusum_inc.to_dict(), allow_nan=False)))
                    pd_inc = seq.PairedDiffEProcess.from_dict(json.loads(json.dumps(pd_inc.to_dict(), allow_nan=False)))
                    sr_inc = seq.BettingSREDetector.from_dict(json.loads(json.dumps(sr_inc.to_dict(), allow_nan=False)))

                cs_inc.update(ys[i])
                ple_inc.update(*loss_rows[i])
                cusum_inc.update(*cusum_rows[i])
                pd_inc.update(*diff_rows[i])
                sr_inc.update(*sr_rows[i])

            if split == 100:
                cs_inc = seq.ConfidenceSequence.from_dict(json.loads(json.dumps(cs_inc.to_dict(), allow_nan=False)))
                ple_inc = seq.PairedLossEProcess.from_dict(json.loads(json.dumps(ple_inc.to_dict(), allow_nan=False)))
                cusum_inc = seq.PageCUSUM.from_dict(json.loads(json.dumps(cusum_inc.to_dict(), allow_nan=False)))
                pd_inc = seq.PairedDiffEProcess.from_dict(json.loads(json.dumps(pd_inc.to_dict(), allow_nan=False)))
                sr_inc = seq.BettingSREDetector.from_dict(json.loads(json.dumps(sr_inc.to_dict(), allow_nan=False)))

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

    def test_sr_detector_profile_mle_over_dip_and_reset(self) -> None:
        zs = [1.0] * 17 + [0.0] * 7 + [1.0] * 12
        det = seq.BettingSREDetector(theta0=0.5, threshold=200.0)
        logs_by_arm = [[] for _ in det.etas]
        for idx, z in enumerate(zs, start=1):
            det.update(z, idx)
            for j, eta in enumerate(det.etas):
                logs_by_arm[j].append(math.log1p(eta * (z - 0.5)))
        self.assertTrue(det.triggered)
        self.assertAlmostEqual(det.stat, 2607.9119747387113, places=9)
        best_sum, best_k = -math.inf, None
        for arm_logs in logs_by_arm:
            for k in range(1, len(zs) + 1):
                s = sum(arm_logs[k - 1 :])
                if s > best_sum:
                    best_sum, best_k = s, k
        self.assertEqual(best_k, 1)
        self.assertEqual(det.change_point, best_k)
        det.reset()
        self.assertEqual((det.n, det.stat, det.triggered, det.change_point), (0, 0.0, False, None))

    def test_sr_detector_all_negative_triggered_returns_exact_nonempty_argmax(self) -> None:
        zs = [0.0] * 254
        det = seq.BettingSREDetector(theta0=0.001, threshold=200.0)
        logs_by_arm = [[] for _ in det.etas]
        for idx, z in enumerate(zs, start=1):
            det.update(z, idx)
            for j, eta in enumerate(det.etas):
                logs_by_arm[j].append(math.log1p(eta * (z - 0.001)))
        self.assertTrue(det.triggered)
        self.assertGreater(det.stat, 200.0)
        best_sum, best_k = -math.inf, None
        for arm_logs in logs_by_arm:
            for k in range(1, len(zs) + 1):
                s = sum(arm_logs[k - 1 :])
                if s > best_sum:
                    best_sum, best_k = s, k
        self.assertEqual(best_k, 254)
        self.assertEqual(det.change_point, 254)


class TestMonteCarloSequentialGuarantees(unittest.TestCase):
    @staticmethod
    def _sample_three_point(rng: random.Random, strong: bool) -> float:
        r = rng.random()
        if strong:
            return 1.0 if r < 0.75 else (0.5 if r < 0.95 else 0.0)
        return 1.0 if r < 0.30 else (0.5 if r < 0.80 else 0.0)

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

    def test_null_eprocess_false_crossing_at_e10(self) -> None:
        rng = random.Random(53310)
        trials, horizon = 350, 200
        crossed = 0
        for _ in range(trials):
            proc = seq.PairedLossEProcess()
            base_n, base_y = 5.0, 2.5
            m_n, m_y = [0.0, 0.0], [0.0, 0.0]
            for _ in range(horizon):
                m = rng.randrange(2)
                qb = base_y / base_n
                qc = (m_y[m] + 10.0 * qb) / (m_n[m] + 10.0)
                y = 1.0 if rng.random() < 0.65 else 0.0
                e_val, _ = proc.update(y, qb, qc)
                base_n, base_y = base_n + 1.0, base_y + y
                m_n[m], m_y[m] = m_n[m] + 1.0, m_y[m] + y
                if e_val >= 10.0:
                    crossed += 1
                    break
        self.assertLessEqual(crossed / trials, 0.05)

    def test_opening_power_30pp_separation(self) -> None:
        rng = random.Random(53311)
        trials, horizon = 160, 200
        open_steps = []
        for _ in range(trials):
            proc = seq.PairedLossEProcess()
            base_n, base_y = 5.0, 2.5
            m_n, m_y = [0.0, 0.0], [0.0, 0.0]
            for step in range(1, horizon + 1):
                m = step & 1
                qb = base_y / base_n
                qc = (m_y[m] + 10.0 * qb) / (m_n[m] + 10.0)
                y = self._sample_three_point(rng, bool(m))
                e_val, _ = proc.update(y, qb, qc)
                base_n, base_y = base_n + 1.0, base_y + y
                m_n[m], m_y[m] = m_n[m] + 1.0, m_y[m] + y
                if e_val >= 10.0:
                    open_steps.append(step)
                    break
        self.assertGreaterEqual(len(open_steps) / trials, 0.80)
        self.assertLessEqual(statistics.median(open_steps), 95)

    def test_post_graduation_20pp_reversal_trips_r_drop_quickly(self) -> None:
        rng = random.Random(53312)
        target_graduated = 80
        max_trials = 2000
        graduated = 0
        detection_steps = []
        for _ in range(max_trials):
            if graduated == target_graduated:
                break
            proc = seq.PairedLossEProcess()
            opened = False
            for _ in range(120):
                e_val, r_val = proc.update(1.0 if rng.random() < 0.70 else 0.0, 0.50, 0.70)
                if r_val >= 50.0:
                    break
                if e_val >= 10.0:
                    opened = True
                    break
            if not opened:
                continue
            self.assertGreaterEqual(proc.e_value, 10.0)
            self.assertLess(proc.r_drop, 50.0)
            graduated += 1
            for step in range(1, 151):
                _, r_val = proc.update(1.0 if rng.random() < 0.50 else 0.0, 0.50, 0.70)
                if r_val >= 50.0:
                    detection_steps.append(step)
                    break
        if graduated < target_graduated:
            self.fail(f"only {graduated}/{target_graduated} paths graduated cleanly in {max_trials} trials")
        self.assertGreaterEqual(len(detection_steps) / graduated, 0.95)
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
        self.assertEqual((proc.e_value, proc.log_e_value, proc.r_drop, proc.rollback_triggered), (1.0, 0.0, 0.0, False))
        self.assertEqual(seq.global_e_value([]), 1.0)
        self.assertIsNone(seq.PageCUSUM().change_point())
        self.assertEqual(seq.PageCUSUM().max_cusum, 0.0)
        self.assertEqual(seq.PairedDiffEProcess().e_value, 1.0)
        det = seq.BettingSREDetector(theta0=0.10)
        self.assertEqual((det.stat, det.triggered, det.change_point), (0.0, False, None))
        self.assertEqual(seq.fixed_n_betting_lcb([]), 0.0)
        self.assertEqual(seq.fixed_n_betting_lcb([0.0, 0.0, 0.0]), 0.0)
        self.assertEqual(seq.kaplan_meier_median([]), (None, False))
        self.assertEqual(seq.kaplan_meier_median([(5.0, True, 0.0)]), (None, False))

    def test_paired_loss_skip_and_paired_diff_zero_scale_boundary(self) -> None:
        proc = seq.PairedLossEProcess()
        e_val, r_val = proc.update(1.0, 0.5, 0.5)
        self.assertEqual((e_val, r_val, proc.n, proc.n_used), (1.0, 0.0, 1, 0))
        e_val, r_val = proc.update(0.0, 0.5, 0.5 + 1e-12)
        self.assertEqual((e_val, r_val, proc.n, proc.n_used), (1.0, 0.0, 2, 0))

        diff = seq.PairedDiffEProcess()
        e_gain = diff.update(1.0, 0.0, 0.0, 1.0)
        expected_e = sum(1.0 + eta * (2.0 / 1e-9) for eta in seq.DEFAULT_ETAS) / len(seq.DEFAULT_ETAS)
        self.assertTrue(math.isclose(e_gain, expected_e, rel_tol=1e-12))
        self.assertEqual((diff.n, diff.n_used), (1, 1))

        diff_zero = seq.PairedDiffEProcess()
        self.assertEqual(diff_zero.update(0.0, 0.0, 1.0, 1.0), 1.0)
        self.assertEqual((diff_zero.n, diff_zero.n_used), (1, 1))

    def test_global_e_value_overflow_and_subnormal_safety(self) -> None:
        self.assertEqual(seq.global_e_value([0.1, 0.1, 0.1]), 0.1)
        self.assertEqual(seq.global_e_value([0.1] * 5000), 0.1)
        self.assertEqual(seq.global_e_value([1e-323, 2.5e-323]), 2e-323)
        self.assertEqual(seq.global_e_value([1e308, 1e308]), 1e308)
        self.assertEqual(seq.global_e_value([1e308, 5e-324]), 5e307)
        self.assertEqual(seq.global_e_value([5e-324, 5e-324]), 5e-324)
        self.assertEqual(seq.global_e_value([0.0, 0.0]), 0.0)
        self.assertTrue(math.isinf(seq.global_e_value([float("inf"), 1.0])))

    def test_page_cusum_ties_reset_and_timestamp_validation(self) -> None:
        pc = seq.PageCUSUM(arms=2)
        pc.update([0.5, 0.2], "t1")
        pc.update([-0.5, 0.3], "t2")
        pc.update([0.4, -0.1], "t3")
        self.assertEqual(pc.start_ts, ["t3", "t1"])
        self.assertEqual(pc.change_point(), "t3")
        pc.reset()
        self.assertEqual((pc.cusum_logs, pc.start_ts, pc.change_point(), pc.max_cusum), ([0.0, 0.0], [None, None], None, 0.0))

        pc.update([0.4, 0.4], "a")
        self.assertEqual(pc.change_point(), "a")
        snapshot = pc.to_dict()
        for bad_ts in (("t", 1), ["t", 1], {"t": 1}, True, False, float("nan"), float("inf"), float("-inf")):
            with self.assertRaises(ValueError):
                pc.update([0.1, 0.1], bad_ts)
            self.assertEqual(pc.to_dict(), snapshot)
            bad_ckpt = {"arms": 2, "cusum_logs": [0.1, 0.1], "start_ts": [bad_ts, None]}
            with self.assertRaises(ValueError):
                seq.PageCUSUM.from_dict(bad_ckpt)

        det = seq.BettingSREDetector(theta0=0.2)
        det.update(0.5, "ok")
        det_snap = det.to_dict()
        with self.assertRaises(ValueError):
            det.update(0.5, ("bad", 1))
        self.assertEqual(det.to_dict(), det_snap)

        huge = 10**400
        pc_huge = seq.PageCUSUM(arms=2)
        pc_huge.update([0.2, 0.4], huge)
        self.assertEqual(pc_huge.change_point(), huge)
        self.assertEqual(
            seq.PageCUSUM.from_dict(json.loads(json.dumps(pc_huge.to_dict(), allow_nan=False))).change_point(),
            huge,
        )

        det_huge_ckpt = seq.BettingSREDetector(theta0=0.2).to_dict()
        det_huge_ckpt["n"] = huge
        det_huge = seq.BettingSREDetector.from_dict(det_huge_ckpt)
        before_bad = det_huge.to_dict()
        with self.assertRaises(ValueError):
            det_huge.update(0.5, ("bad", 1))
        self.assertEqual(det_huge.to_dict(), before_bad)
        det_huge.update(0.5)
        self.assertEqual(det_huge.n, huge + 1)
        self.assertEqual(det_huge.change_point, huge + 1)

    def test_kaplan_meier_cancellation_precision_ties_and_bool_validation(self) -> None:
        self.assertEqual(seq.kaplan_meier_median([(1.0, False, 1e16), (2.0, True, 1.0)]), (2.0, False))
        self.assertEqual(seq.kaplan_meier_median([(1.0, False, 1e308), (1.0, False, 1e308)]), (1.0, True))
        self.assertEqual(seq.kaplan_meier_median([(1.0, True, 1.0), (2.0, False, 1.0000000000000002)]), (2.0, True))
        self.assertEqual(seq.kaplan_meier_median([(1.0, True, 1e308), (2.0, True, 1e308)]), (1.0, False))
        self.assertEqual(seq.kaplan_meier_median([(1.0, True, 0.5 - 1e-13), (2.0, False, 0.5 + 1e-13)]), (2.0, True))
        self.assertEqual(seq.kaplan_meier_median([(5.0, False, 1.0), (12.0, False, 2.0)]), (12.0, True))
        self.assertEqual(seq.kaplan_meier_median([(10.0, True, 1.0), (10.0, False, 1.0), (20.0, True, 1.0)]), (20.0, False))

        max_f = sys.float_info.max
        a_w, c_w = 1.25 * (2.0**1023), 2.0**968
        obs_overflow = [(1.0, True, a_w)] + [(float(i), False, c_w) for i in range(2, 10)] + [(10.0, False, max_f - a_w)]
        self.assertEqual(seq.kaplan_meier_median(obs_overflow), (1.0, False))

        base = float(2**55)
        obs_stall = [(0.0, True, base - 64.0)] + [(float(i), True, 1.0) for i in range(1, 201)] + [(1000.0, False, base + 64.0)]
        self.assertEqual(seq.kaplan_meier_median(obs_stall), (164.0, False))

        for bad_obs in (1, 0, float("nan"), "yes", None):
            with self.assertRaises(ValueError):
                seq.kaplan_meier_median([(1.0, bad_obs, 1.0)])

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
            seq.kaplan_meier_median([(-1.0, True, 1.0)])
        with self.assertRaises(ValueError):
            seq.kaplan_meier_median([(1.0, True, -1.0)])

    def test_module_has_no_io_imports_and_respects_loc_budget(self) -> None:
        source = MODULE_PATH.read_text(encoding="utf-8")
        self.assertLessEqual(len(source.splitlines()), 400)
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
