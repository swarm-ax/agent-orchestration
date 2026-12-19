from bisect import bisect_left
from contextlib import redirect_stdout
from datetime import timedelta
import io
from math import isfinite
from pathlib import Path
import random
import tempfile
import time
import unittest

from tests._isolation import bind_orch, isolate_module
from tests._orch_test_support import CATALOG_PATH, orch


setUpModule = isolate_module
NOW = "2026-12-12T12:00:00Z"
MODELS = ("gpt-6-2-sol", "claude-sonnet-5-5")


def _legacy_walk_forward(core, dataset, rows, assets, catalog, now):
    """Exact reference copy of the pre-#551 quadratic prefix walk_forward()."""
    report = core._sibling_module("orch_calibration_report")
    calibration = core._sibling_module("orch_calibration")
    dated = sorted((stamp, pos, row) for pos, row in rows if (stamp := core._ts(row)) is not None)
    fit_stamp = fit = None

    def fit_at(stamp):
        nonlocal fit_stamp, fit
        if stamp != fit_stamp:
            end = bisect_left(dated, stamp, key=lambda entry: entry[0])
            prefix = [(pos, row) for _, pos, row in dated[:end]]
            fit_stamp = stamp
            fit = calibration.Dataset(core, prefix, catalog, assets, stamp).fit(stamp, strict=True)
        return fit

    losses = [0., 0., 0., 0.]
    predicted = violations = 0
    total_weight = 0.
    rungs = set()
    for sample, revert in sorted(dataset.samples, key=lambda pair: pair[0].started):
        if not sample.qualified or (sample.state is None and revert is None):
            continue
        current = fit_at(sample.started)
        estimate = current.estimate(sample.model, sample.effort, sample.stratum)
        baseline = calibration.quality(estimate.baseline)
        score = estimate.score if current.covered else baseline
        reverted = revert is not None
        sample_weight = 1. if reverted else sample.weight_factor
        if reverted:
            actual = 0.
        elif sample.soft_value is not None:
            actual = sample.soft_value
        else:
            actual = (1., .5, 0.)[sample.state]
        predicted += 1
        total_weight += sample_weight
        rungs.add((sample.model, sample.effort))
        violations += not all(isfinite(p) and 0 <= p <= 1 for p in (baseline, score))
        values = ((actual - score) ** 2, (actual - baseline) ** 2,
                  report._log_loss(actual, score), report._log_loss(actual, baseline))
        for i, value in enumerate(values):
            losses[i] += sample_weight * value
    flips, decisions, skipped, replay_violations = report._flip_check(core, dataset, rows, assets, catalog, now, fit_at)
    violations += replay_violations
    if predicted and total_weight:
        brier, base_brier, loss, base_loss = (value / total_weight for value in losses)
        print(f"walk-forward: {predicted} predictions; Brier {brier:.4f} vs {base_brier:.4f}; "
              f"log-loss {loss:.4f} vs {base_loss:.4f}")
    else:
        print("walk-forward: 0 predictions; Brier n/a; log-loss n/a")
    flip = f"{flips / decisions:.1%} ({flips}/{decisions})" if decisions else "n/a"
    print(f"flip rate: {flip}; {skipped} receipt(s) without replay inputs; invariant violations: {violations}")
    if violations:
        core._action("inspect calibration ledger evidence before enabling calibration")
        return 1
    ready = (predicted >= 30 and len(rungs) >= 2 and dataset.fit(now).covered
             and base_brier - brier >= .005 and loss < base_loss and decisions and 0 < flips / decisions <= .4)
    print("ok: calibration walk-forward check; evidence gates " + ("passed" if ready else "pending"))
    return 0


class IncrementalWalkForwardTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.assets_path = self.root / "assets.yaml"
        self.catalog = orch.load_catalog_with_local(CATALOG_PATH, str(self.assets_path))
        self.now = orch.get_now(NOW)
        self.calibration = orch._sibling_module("orch_calibration")
        self.report = orch._sibling_module("orch_calibration_report")
        self.cli = bind_orch(Path(orch.__file__), self.root, "--assets", str(self.assets_path),
                             "--catalog", str(CATALOG_PATH), "--now", NOW)

    def _run_walk_forward(self, fn, dataset, rows, assets, catalog=None):
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = fn(orch, dataset, rows, assets, catalog or self.catalog, self.now)
        return rc, buf.getvalue()

    def _assert_fits_equal(self, inc, ref, rungs, strata, *, tol=1e-12):
        self.assertEqual(inc.total_items, ref.total_items)
        self.assertEqual(inc.known_items, ref.known_items)
        self.assertEqual(inc.covered, ref.covered)
        for field in ("complexity", "risk", "effort", "quality"):
            self.assertEqual(inc.coverage[field], ref.coverage[field], f"coverage[{field}]")
        inc_disc = {k: v for k, v in inc.discounts.items() if v}
        ref_disc = {k: v for k, v in ref.discounts.items() if v}
        self.assertEqual(inc_disc, ref_disc)
        for model, effort in rungs:
            for stratum in strata:
                e_inc = inc.estimate(model, effort, stratum)
                e_ref = ref.estimate(model, effort, stratum)
                self.assertEqual(e_inc.n, e_ref.n)
                self.assertAlmostEqual(e_inc.weight, e_ref.weight, delta=tol * max(1., e_ref.weight))
                self.assertEqual(e_inc.lineage_from, e_ref.lineage_from)
                self.assertEqual(e_inc.secondary, e_ref.secondary)
                for a, b in zip(e_inc.raw, e_ref.raw):
                    self.assertAlmostEqual(a, b, delta=tol)
                for a, b in zip(e_inc.rates, e_ref.rates):
                    self.assertAlmostEqual(a, b, delta=tol)
                for a, b in zip(e_inc.baseline, e_ref.baseline):
                    self.assertAlmostEqual(a, b, delta=tol)
                self.assertAlmostEqual(e_inc.score, e_ref.score, delta=tol)

    def _random_ledger(self, seed, count=120, *, allow_ties=True, allow_reverts=True,
                       allow_snapshots=True, step_minutes=10, include_unreviewed_high=True):
        rng = random.Random(seed)
        rows = []
        t0 = self.now - timedelta(minutes=step_minutes * (count + 20))
        complexities = ("trivial", "standard", "hard")
        risks = ("low", "medium", "high")
        efforts = ("low", "high")
        snapshots = {("first", MODELS[0]): "20261101", ("second", MODELS[1]): "20261101"}
        step = timedelta(0)
        for i in range(count):
            if allow_ties and rng.random() < 0.25:
                pass
            else:
                step += timedelta(minutes=step_minutes)
            stamp = t0 + step
            provider = "first" if rng.random() < 0.5 else "second"
            model = MODELS[0] if provider == "first" else MODELS[1]
            effort = rng.choice(efforts)
            complexity = rng.choice(complexities)
            risk = rng.choice(risks)
            base = {"ts": stamp.isoformat(), "repo": "example", "ref": f"r-{seed}-{i}",
                    "complexity": complexity, "risk": risk}
            sel = dict(base, event="select", provider=provider, model=model, effort=effort)
            if allow_snapshots:
                if i in (count // 3, (2 * count) // 3):
                    snapshots[provider, model] = f"202612{1 + (i // max(1, count // 10)):02d}"
                sel["executed_model"] = f"{model}-{snapshots[provider, model]}"
                sel["verified"] = True
            rows.append(sel)
            roll = rng.random()
            if roll < 0.30:
                rows.append(dict(base, event="review-round", run_id=f"rv-{seed}-{i}", implementer=model, result="clean"))
                rows.append(dict(base, event="complete", provider=provider, model=model, effort=effort, outcome="ok"))
            elif roll < 0.55:
                rows.append(dict(base, event="review-round", run_id=f"rv-{seed}-{i}", implementer=model, result="findings"))
                rows.append(dict(base, event="complete", provider=provider, model=model, effort=effort, outcome="ok"))
            elif roll < 0.80 and (include_unreviewed_high or risk != "high"):
                # Unreviewed ok (MNAR path for low/medium; state=None for high).
                rows.append(dict(base, event="complete", provider=provider, model=model, effort=effort, outcome="ok"))
            else:
                rows.append(dict(base, event="complete", provider=provider, model=model, effort=effort, outcome="rework"))
            if allow_reverts and rng.random() < 0.12:
                rev_ts = min(self.now - timedelta(minutes=1), stamp + timedelta(minutes=rng.randint(0, step_minutes * 3)))
                rows.append({"ts": rev_ts.isoformat(), "repo": "example", "ref": f"r-{seed}-{i}", "event": "revert"})
        return list(enumerate(rows))

    def test_empty_ledger_matches_legacy(self):
        assets = {"preferences": {"selection": {"calibration": "advisory"}}}
        dataset = self.calibration.Dataset(orch, [], self.catalog, assets, self.now)
        self.assertEqual(
            self._run_walk_forward(self.report.walk_forward, dataset, [], assets),
            self._run_walk_forward(_legacy_walk_forward, dataset, [], assets),
        )
        fold = self.calibration.IncrementalFold(dataset)
        fit = fold.advance(self.now)
        ref = dataset.fit(self.now, strict=True)
        self._assert_fits_equal(fit, ref, [(MODELS[0], "low")], [("standard", "low")])

    def test_incremental_fold_matches_dataset_fit_on_seeded_random_ledgers(self):
        rungs = [(m, e) for m in MODELS for e in ("low", "high")]
        strata = [(c, r) for c in ("trivial", "standard", "hard") for r in ("low", "medium", "high")]
        for seed in (1, 7, 42, 99):
            for unreviewed_weight in (0.0, 0.5, 1.0):
                with self.subTest(seed=seed, unreviewed_ok_weight=unreviewed_weight):
                    assets = {"preferences": {"selection": {
                        "calibration": "advisory",
                        "calibration_unreviewed_ok_weight": unreviewed_weight,
                    }}}
                    mid_epoch = (self.now - timedelta(days=3)).strftime("%Y-%m-%d")
                    catalog = {**self.catalog, "models": [
                        {**m, "prior_epoch": mid_epoch} if m["id"] == MODELS[0] else m
                        for m in self.catalog["models"]
                    ]}
                    rows = self._random_ledger(seed, count=90, step_minutes=120)
                    dataset = self.calibration.Dataset(orch, rows, catalog, assets, self.now)
                    stamps = sorted(
                        {s.started for s, _ in dataset.samples}
                        | {s.observed for s, _ in dataset.samples}
                        | {rev for _, rev in dataset.samples if rev is not None}
                        | {b for b, _ in dataset.snapshots}
                        | {orch.get_now(f"{mid_epoch}T00:00:00Z"), self.now}
                    )
                    fold = self.calibration.IncrementalFold(dataset)
                    for stamp in stamps:
                        self._assert_fits_equal(
                            fold.advance(stamp),
                            dataset.fit(stamp, strict=True),
                            rungs,
                            strata,
                        )

    def test_incremental_fold_handles_unqualified_and_state_none_reverts_and_reanchor(self):
        t0 = self.now - timedelta(days=200)
        rows = [
            {"ts": t0.isoformat(), "repo": "example", "ref": "u1", "event": "complete",
             "provider": "first", "model": MODELS[0], "effort": "low", "complexity": "standard", "risk": "high",
             "outcome": "ok"},
            {"ts": (t0 + timedelta(days=1)).isoformat(), "repo": "example", "ref": "u1", "event": "revert"},
            {"ts": (t0 + timedelta(days=2)).isoformat(), "repo": "example", "ref": "u2", "event": "complete",
             "provider": "first", "model": MODELS[0], "effort": "low", "outcome": "ok"},
            {"ts": (t0 + timedelta(days=3)).isoformat(), "repo": "example", "ref": "u2", "event": "revert"},
            {"ts": (t0 + timedelta(days=150)).isoformat(), "repo": "example", "ref": "u3", "event": "select",
             "provider": "first", "model": MODELS[0], "effort": "low", "complexity": "standard", "risk": "low"},
            {"ts": (t0 + timedelta(days=150)).isoformat(), "repo": "example", "ref": "u3", "event": "complete",
             "provider": "first", "model": MODELS[0], "effort": "low", "complexity": "standard", "risk": "low",
             "outcome": "ok"},
            {"ts": (t0 + timedelta(days=180)).isoformat(), "repo": "example", "ref": "u4", "event": "select",
             "provider": "second", "model": MODELS[1], "effort": "high", "complexity": "standard", "risk": "low"},
            {"ts": (t0 + timedelta(days=180)).isoformat(), "repo": "example", "ref": "u4", "event": "complete",
             "provider": "second", "model": MODELS[1], "effort": "high", "complexity": "standard", "risk": "low",
             "outcome": "rework"},
            {"ts": (t0 + timedelta(days=190)).isoformat(), "repo": "example", "ref": "u3", "event": "revert"},
        ]
        # half_life = 0.25 days forces multiple re-anchors (> 256 half-lives).
        assets = {"preferences": {"selection": {
            "calibration": "advisory",
            "calibration_half_life_days": 0.25,
            "calibration_unreviewed_ok_weight": 0.0,
        }}}
        indexed = list(enumerate(rows))
        dataset = self.calibration.Dataset(orch, indexed, self.catalog, assets, self.now)
        fold = self.calibration.IncrementalFold(dataset)
        rungs = [(MODELS[0], "low"), (MODELS[1], "high")]
        strata = [("standard", "low"), ("standard", "high")]
        for day in (0, 1, 2, 3, 4, 100, 151, 181, 190, 191, 200):
            stamp = t0 + timedelta(days=day)
            self._assert_fits_equal(fold.advance(stamp), dataset.fit(stamp, strict=True), rungs, strata)
        with self.assertRaises(ValueError):
            fold.advance(t0)

    def test_incremental_fold_matches_lineage_and_double_epoch_boundaries(self):
        t0 = self.now - timedelta(days=10)
        catalog = {**self.catalog, "models": [
            {**m, "replaces": MODELS[0], "prior_epoch": (t0 + timedelta(days=4)).strftime("%Y-%m-%d")}
            if m["id"] == MODELS[1] else m
            for m in self.catalog["models"]
        ]}
        rows = [
            {"ts": (t0 + timedelta(days=0)).isoformat(), "repo": "example", "ref": "l0", "event": "select",
             "provider": "first", "model": MODELS[0], "effort": "low", "complexity": "standard", "risk": "low",
             "executed_model": f"{MODELS[0]}-20261201", "verified": True},
            {"ts": (t0 + timedelta(days=0)).isoformat(), "repo": "example", "ref": "l0", "event": "review-round",
             "run_id": "rv0", "implementer": MODELS[0], "result": "clean"},
            {"ts": (t0 + timedelta(days=0)).isoformat(), "repo": "example", "ref": "l0", "event": "complete",
             "provider": "first", "model": MODELS[0], "effort": "low", "complexity": "standard", "risk": "low",
             "outcome": "ok"},
            {"ts": (t0 + timedelta(days=1)).isoformat(), "repo": "example", "ref": "l1", "event": "select",
             "provider": "second", "model": MODELS[1], "effort": "low", "complexity": "standard", "risk": "low",
             "executed_model": f"{MODELS[1]}-20261201", "verified": True},
            {"ts": (t0 + timedelta(days=1)).isoformat(), "repo": "example", "ref": "l1", "event": "complete",
             "provider": "second", "model": MODELS[1], "effort": "low", "complexity": "standard", "risk": "low",
             "outcome": "ok"},
            # Snapshot boundary for MODELS[1] at day 3, then catalog prior_epoch at day 4.
            {"ts": (t0 + timedelta(days=3)).isoformat(), "repo": "example", "ref": "l2", "event": "select",
             "provider": "second", "model": MODELS[1], "effort": "low", "complexity": "standard", "risk": "low",
             "executed_model": f"{MODELS[1]}-20261205", "verified": True},
            {"ts": (t0 + timedelta(days=3)).isoformat(), "repo": "example", "ref": "l2", "event": "complete",
             "provider": "second", "model": MODELS[1], "effort": "low", "complexity": "standard", "risk": "low",
             "outcome": "rework"},
            # Snapshot boundary for MODELS[0] at day 5 and second boundary at day 7.
            {"ts": (t0 + timedelta(days=5)).isoformat(), "repo": "example", "ref": "l3", "event": "select",
             "provider": "first", "model": MODELS[0], "effort": "low", "complexity": "standard", "risk": "low",
             "executed_model": f"{MODELS[0]}-20261207", "verified": True},
            {"ts": (t0 + timedelta(days=7)).isoformat(), "repo": "example", "ref": "l4", "event": "select",
             "provider": "first", "model": MODELS[0], "effort": "low", "complexity": "standard", "risk": "low",
             "executed_model": f"{MODELS[0]}-20261209", "verified": True},
        ]
        assets = {"preferences": {"selection": {"calibration": "advisory"}}}
        dataset = self.calibration.Dataset(orch, list(enumerate(rows)), catalog, assets, self.now)
        fold = self.calibration.IncrementalFold(dataset)
        rungs = [(MODELS[0], "low"), (MODELS[1], "low")]
        strata = [("standard", "low"), ("complex", "low")]
        for day in range(11):
            stamp = t0 + timedelta(days=day)
            self._assert_fits_equal(fold.advance(stamp), dataset.fit(stamp, strict=True), rungs, strata)

    def test_walk_forward_output_matches_legacy_on_seeded_random_ledgers(self):
        for seed in (3, 19, 101):
            for unreviewed_weight in (0.0, 0.5):
                with self.subTest(seed=seed, unreviewed_ok_weight=unreviewed_weight):
                    assets = {"preferences": {"selection": {
                        "calibration": "advisory",
                        "calibration_unreviewed_ok_weight": unreviewed_weight,
                    }}}
                    rows = self._random_ledger(seed, count=60)
                    dataset = self.calibration.Dataset(orch, rows, self.catalog, assets, self.now)
                    actual = self._run_walk_forward(self.report.walk_forward, dataset, rows, assets)
                    expected = self._run_walk_forward(_legacy_walk_forward, dataset, rows, assets)
                    self.assertEqual(actual, expected)

    def test_walk_forward_output_matches_legacy_with_out_of_order_replay_receipts(self):
        assets = {"preferences": {"selection": {"calibration": "advisory"}}}
        rows = self._random_ledger(77, count=60)
        base_ts = self.now - timedelta(minutes=450)
        for idx, offset in enumerate((400, 100, 250, 10)):
            stamp = (base_ts + timedelta(minutes=offset)).isoformat()
            rung_a = f"first:{MODELS[0]}@low"
            rung_b = f"second:{MODELS[1]}@high"
            rows.append((len(rows), {
                "event": "select-receipt", "ts": stamp, "repo": "example", "ref": f"rc-{idx}",
                "role": "implementer", "complexity": "standard", "risk": "low", "rung": rung_a,
                "candidates": [rung_a, rung_b],
                "score_breakdown": {
                    rung_a: {"calibration_replay": {"hard": [0, 0, 0, 0, 0, 2], "tail": 0, "pacing": 0.0, "emergency": False}},
                    rung_b: {"calibration_replay": {"hard": [0, 0, 0, 0, 0, 2], "tail": 1, "pacing": 0.0, "emergency": False}},
                },
            }))
        # Also include a receipt without replay inputs (skipped counter).
        rows.append((len(rows), {
            "event": "select-receipt", "ts": (base_ts + timedelta(minutes=50)).isoformat(),
            "repo": "example", "ref": "rc-skip", "role": "implementer",
            "complexity": "standard", "risk": "low", "rung": f"first:{MODELS[0]}@low",
        }))
        dataset = self.calibration.Dataset(orch, rows, self.catalog, assets, self.now)
        actual = self._run_walk_forward(self.report.walk_forward, dataset, rows, assets)
        expected = self._run_walk_forward(_legacy_walk_forward, dataset, rows, assets)
        self.assertEqual(actual, expected)
        self.assertIn("4)", actual[1])
        self.assertIn("1 receipt(s) without replay inputs", actual[1])

    def test_walk_forward_5000_attempts_within_one_second(self):
        rows = self._random_ledger(551, count=5000, allow_ties=False, include_unreviewed_high=False)
        assets = {"preferences": {"selection": {"calibration": "advisory"}}}
        dataset = self.calibration.Dataset(orch, rows, self.catalog, assets, self.now)
        start = time.perf_counter()
        rc, output = self._run_walk_forward(self.report.walk_forward, dataset, rows, assets)
        elapsed = time.perf_counter() - start
        self.assertEqual(rc, 0, output)
        self.assertIn("walk-forward: 5000 predictions", output)
        self.assertIn("invariant violations: 0", output)
        self.assertLessEqual(elapsed, 1.0, f"walk_forward took {elapsed:.3f}s at 5,000 attempts")
