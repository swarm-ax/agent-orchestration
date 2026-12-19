from datetime import timedelta
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests._isolation import bind_orch, isolate_module
from tests._orch_test_support import CATALOG_PATH, orch


setUpModule = isolate_module
NOW = "2026-12-12T12:00:00Z"
MODELS = ("gpt-6-2-sol", "claude-sonnet-5-5")
AVAILABLE = f"first:{MODELS[0]},second:{MODELS[1]}"


class CalibrationTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.assets = self.root / "assets.yaml"
        self.ledger = self.root / "ledger.jsonl"
        self.catalog = orch.load_catalog_with_local(CATALOG_PATH, str(self.assets))
        self.now = orch.get_now(NOW)
        self.calibration = orch._sibling_module("orch_calibration")
        self.ranking = orch._sibling_module("orch_ranking")
        self.cli = bind_orch(Path(orch.__file__), self.root, "--assets", str(self.assets),
                             "--catalog", str(CATALOG_PATH), "--now", NOW)

    def write(self, rows):
        self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")

    def assets_text(self, mode, extra=""):
        self.assets.write_text(f"""preferences:
  quota: {{pacing: legacy}}
  selection: {{calibration: {mode}{extra}}}
providers:
  - id: first
    effort_key: reasoning_effort
    resets_at: 2026-12-12T13:00:00Z
  - id: second
    effort_key: effort
    resets_at: 2026-12-12T15:00:00Z
""", encoding="utf-8")

    def select(self, *flags):
        return self.cli("select", "--complexity", "standard", "--risk", "low", "--available", AVAILABLE, *flags)

    def training(self, count=24):
        rows = []
        for index in range(count):
            first = index % 2 == 0
            stamp = self.now - timedelta(hours=count - index)
            base = {"ts": stamp.isoformat(), "repo": "example", "ref": f"item-{index}", "complexity": "standard", "risk": "low"}
            model = MODELS[0] if first else MODELS[1]
            provider = "first" if first else "second"
            effort = "low" if first else "high"
            rows.append(dict(base, event="select", provider=provider, model=model, effort=effort))
            if not first:
                rows.append(dict(base, event="review-round", run_id=f"review-{index}", implementer=model, result="clean"))
            rows.append(dict(base, event="complete", provider=provider, model=model, effort=effort,
                             outcome="rework" if first else "ok"))
        return rows

    def dataset(self, rows, assets=None):
        return self.calibration.Dataset(orch, list(enumerate(rows)), self.catalog, assets or {}, self.now)

    def test_advisory_emits_one_note_on_keeps_legacy_picks_until_enabled(self):
        self.write(self.training(60))
        self.assets_text("advisory")
        rc, advisory = self.select()
        self.assertEqual(rc, 0, advisory)
        self.assertIn("dispatch first/", advisory)
        self.assertEqual(advisory.count("note: calibration "), 1, advisory)
        self.assertIn(f"would pick second:{MODELS[1]}@high over first:{MODELS[0]}@low", advisory)
        self.assets_text("auto")
        self.assertEqual(self.select(), (rc, advisory))
        self.assets_text("on")
        rc, enabled = self.select()
        self.assertEqual(rc, 0, enabled)
        self.assertIn("dispatch second/", enabled)
        (self.root / "brief.md").write_text("GOAL: Implement the task.\n")
        (self.root / "task.launch.yaml").write_text(
            "role: implementer\nbrief: brief.md\n"
            "rubric: {size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 0, coordination: 0}\n")
        rc, launched = self.cli("launch", "task.launch.yaml", "--available", AVAILABLE, "--no-probe",
                                "--ledger", self.ledger, "--out", "payload.json")
        self.assertEqual(rc, 0, launched)
        payload = json.loads((self.root / "payload.json").read_text())
        self.assertEqual(payload["modelSelection"]["instanceId"], "second")
        self.assets_text("off")
        self.assertIn("dispatch first/", self.select()[1])

    def test_undercoverage_suppresses_even_strong_evidence(self):
        rows = self.training(40)
        for i, row in enumerate(rows):
            if int(row["ref"].split("-")[-1]) >= 20:
                rows[i] = {k: v for k, v in row.items() if k != "risk"}
        self.write(rows)
        self.assets_text("on")
        code, output = self.select()
        self.assertEqual(code, 0, output)
        self.assertIn("dispatch first/", output)
        self.assertEqual(output.count("note: calibration "), 1)
        self.assertIn("coverage below minimum", output)

    def test_snapshot_discounts_once_and_walk_forward_obeys_cutoff(self):
        rows = self.training(8)
        selected = [row for row in rows if row["event"] == "select" and row["provider"] == "first"]
        for i, row in enumerate(selected):
            row["executed_model"] = f"{MODELS[0]}-202612{'01' if i < 2 else '11'}"
            row["verified"] = True
        self.catalog = {**self.catalog, "models": [
            {**model, "prior_epoch": "2026-12-13"} if model["id"] == MODELS[0] else model
            for model in self.catalog["models"]]}
        dataset = self.dataset(rows)
        cut = orch._ts(selected[2])
        previous = dataset.fit(cut, strict=True)
        current = dataset.fit(self.now)
        self.assertEqual(previous.total.n, 4)
        self.assertFalse(previous.discounts)
        self.assertEqual(current.discounts["first", MODELS[0]], 2)
        self.assertEqual(current.total.n, 8)
        unshifted = self.dataset([{k: v for k, v in row.items() if k != "executed_model"} for row in rows]).fit(self.now)
        shift_weight = unshifted.total.weight - current.total.weight
        older = sum(2 ** (-(self.now - orch._ts(row)).total_seconds() / 86400 / 30) for row in selected[:2])
        self.assertAlmostEqual(shift_weight, .70 * older)

    def test_history_check_is_deterministic_and_predicts_out_of_sample(self):
        self.write(list(reversed(self.training(60))))
        self.assets_text("advisory")
        result = self.cli("history", "--calibration", "--role", "implementer", "--check")
        self.assertEqual(result, self.cli("history", "--calibration", "--check"))
        rc, output = result
        self.assertEqual(rc, 0, output)
        self.assertIn("walk-forward: 60 predictions", output)
        self.assertRegex(output, r"(?s)coverage:.*effort 60/60.*effort-evidence coverage:")
        self.assertIn("flip rate: n/a", output)
        self.assertIn("invariant violations: 0", output)

    def test_walk_forward_replays_receipt_offers_and_passes_evidence_gates(self):
        self.write(self.training(60))
        self.assets_text("advisory")
        for i in range(5):
            if i == 2:
                text = self.assets.read_text()
                self.assets.write_text(text.replace("  - id: second\n", "  - id: second\n    policy: spend-first\n"))
            rc, output = self.select("--run-id", f"selection-{i}", "--ref", f"selection-{i}")
            self.assertEqual(rc, 0, output)
            self.assertIn(f"dispatch {'first' if i < 2 else 'second'}/", output)
        rc, output = self.cli("history", "--calibration", "--check")
        self.assertEqual(rc, 0, output)
        self.assertIn("flip rate: 40.0% (2/5)", output)
        self.assertIn("invariant violations: 0", output)
        self.assertIn("evidence gates passed", output)

    def test_rebalance_matches_pool_precedence_without_task_context(self):
        self.assets_text("on")
        self.write(self.training(24))
        offers = f"first:{MODELS[0]},second:{MODELS[0]}"
        rc, output = self.cli("select", "--complexity", "standard", "--risk", "low", "--available", offers)
        self.assertEqual(rc, 0, output)
        self.assertIn("dispatch first/", output)
        snapshot = {"repo": "example", "threads": [
            {"id": "worker", "ref": "item", "role": "implementer", "state": "idle", "current": f"second:{MODELS[0]}@low"}
        ]}
        (self.root / "threads.json").write_text(json.dumps(snapshot))
        rc, output = self.cli("rebalance", "threads.json", "--available", offers)
        self.assertEqual(rc, 0, output)
        self.assertIn(f"suggest: worker -> first:{MODELS[0]}@low", output)

    def test_explanation_arithmetic(self):
        estimate = self.calibration.Estimate(24, 22., (.71, .04, 0.), (.64, .04, 0.),
                                             (.48, .04, 0.), (0, 2))
        fit = self.dataset([]).fit(self.now)
        ctx = orch.RankingContext(self.catalog, {}, self.now, role="implementer", complexity="standard")
        row = {"provider": "pool-a", "model": {"id": "model-alpha"}, "effort": "low", "calibration_estimate": estimate}
        points = 20 * (estimate.score - self.calibration.quality(estimate.baseline))
        self.assertEqual(self.calibration.explain(orch, row, ctx, points, fit),
                         "note: calibration +1.6 for pool-a:model-alpha@low on standard "
                         "(n=24, clean 71%/severe 4% -> score 80% vs stratum 72%)")

    def test_bounded_adjustment_caps_and_protected_capacity(self):
        config = self.calibration.calibration_settings(orch, {"preferences": {"selection": {"total_max_points": 3}}})
        ctx = orch.RankingContext(self.catalog, {}, self.now, role="implementer", complexity="standard", risk="low")
        for points in (-100, -2., 0., 2., 100.):
            for cost, extra in (("normal", {}), ("emergency", {}), ("normal", {"emergency": True}),
                                ("normal", {"metered": True}), ("normal", {"service_tier": "fast"})):
                with self.subTest(points=points, cost=cost, extra=extra):
                    row = {"calibration_points": points, "calibration_options": config,
                           "apply_quota_pacing": True, "quota_surplus": 100, **extra}
                    adj = self.ranking.bounded_adjustment(row, ctx, role=ctx.role, complexity=ctx.complexity,
                                                         risk=ctx.risk, cost_class=cost, pool="example")
                    self.assertLessEqual(abs(adj.calibration), 5)
                    self.assertLessEqual(abs(sum(adj)), 3)
                    self.assertLessEqual(adj.pacing, 2.5)
                    if cost == "emergency" or extra:
                        self.assertEqual(adj.pacing, 0)

    def test_emergency_surcharge_and_floor_keep_legacy_order_at_boundary(self):
        key = lambda row: row["key"]  # noqa: E731
        for advantage, margin, expected in ((3., 3., "peer"), (3.01, 3., "emergency"), (5., float("inf"), "peer")):
            rows = [
                {"name": "peer", "key": (0, 0, 0, 0, 2, advantage, 0),
                 "adjustment": (-advantage, 0), "secondary": (4, 3), "emergency": False},
                {"name": "emergency", "key": (0, 0, 0, 0, 2, 0., 1),
                 "adjustment": (0., 0.), "secondary": (1, 1), "emergency": True},
            ]
            self.ranking._rank_evidence_bands(rows, key, "precedence", 1., emergency_margin=margin)
            self.assertEqual(rows[0]["name"], expected)

    def test_empty_ledger_matches_v077_select_golden_with_protected_offers(self):
        # Golden decision lines captured with the v0.77.0 select command.
        offers = ["regular:gpt-6-2-sol", "codex:gpt-6-2-sol", "emergency:gpt-6-3-astra", "api:gpt-6-2-sol"]
        golden = (
            (0, "action: dispatch regular/gpt-6-2-sol @ low (service_tier=default) now; choose the reviewer when its step starts"),
            (0, "action: dispatch codex/gpt-6-2-sol @ low (service_tier=fast, quota_multiplier=2.5) now; choose the reviewer when its step starts"),
            (0, "action: dispatch emergency/gpt-6-3-astra @ low (service_tier=default) now; choose the reviewer when its step starts"),
            (3, "action: ask the user once (only emergency or pay-per-use models remain, and spending them needs approval)"),
        )
        self.write([])
        for mode in ("off", "advisory", "auto", "on"):
            self.assets.write_text(f"""preferences:
  quota: {{pacing: legacy}}
  selection: {{calibration: {mode}}}
  approved_emergency: [gpt-6-3-astra, "emergency:*"]
  approved_fast: [codex]
  pay_per_use: ask
providers:
  - id: regular
    resets_at: 2026-12-12T13:00:00Z
  - id: codex
    service_tier: fast-when-approved
    resets_at: 2026-12-12T14:00:00Z
  - id: emergency
    resets_at: 2026-12-12T15:00:00Z
  - id: api
    pay_per_use: true
""")
            for index, expected in enumerate(golden):
                with self.subTest(mode=mode, remaining=offers[index:]):
                    run = self.cli("select", "--complexity", "standard", "--risk", "low",
                                   "--available", ",".join(reversed(offers[index:])))
                    self.assertEqual((run[0], run[1].splitlines()[-1]), expected)
                    self.assertNotIn("note: calibration", run[1])

    def test_calibration_on_keeps_pacing_bands_when_adjustments_are_equal(self):
        self.write(self.training(24))
        self.assets_text("on", ", tie_margin: 1.0")
        text = self.assets.read_text().replace("pacing: legacy", "pacing: on")
        self.assets.write_text(text.replace("  quota:", "  select: {tie_margin: 0.5}\n  quota:"))
        pacing = orch._sibling_module("orch_quota_pacing")
        estimate = self.calibration.Estimate(20, 20., (.72, .04, 0.), (.72, .04, 0.), (.71, .04, 0.), (0, 2))
        with (patch.object(pacing, "surplus", side_effect=lambda *args, pool, **kw: .6 if pool["id"] == "second" else 0.),
              patch.object(self.calibration.Fit, "estimate", return_value=estimate)):
            rc, output = self.select()
        self.assertEqual(rc, 0, output)
        self.assertIn("dispatch second/", output)
        self.assertIn("note: calibration +0.1 for second:", output)

    def test_selection_fit_cache_reuses_evidence_after_usage_append_and_refits_on_outcome(self):
        self.write(self.training(60))
        self.assets_text("advisory")
        events = orch._sibling_module("orch_selection_history")
        cache = orch._sibling_module("orch_calibration_cache")
        assets = orch.load_file(self.assets)

        def fit_at(stamp):
            rows = events.ranking_rows(orch, str(self.ledger))
            return cache.selection_fit(orch, self.calibration, str(self.ledger), rows, self.catalog, assets, stamp)

        with patch.object(self.calibration, "Dataset", wraps=self.calibration.Dataset) as dataset:
            original = fit_at(self.now)
            with self.ledger.open("a") as stream:
                stream.write(json.dumps({"event": "usage", "ts": NOW}) + "\n")
            later = fit_at(self.now + timedelta(days=30))
            self.assertEqual(dataset.call_count, 1)
            self.assertAlmostEqual(later.total.weight, original.total.weight * .5)
            earlier = fit_at(self.now - timedelta(hours=30))
            self.assertEqual(dataset.call_count, 2)
            self.assertLess(earlier.total_items, original.total_items)
            with self.ledger.open("a") as stream:
                stream.write(json.dumps({"event": "complete", "ts": NOW, "repo": "example", "ref": "new",
                                         "outcome": "rework", "model": MODELS[0], "effort": "low",
                                         "complexity": "standard", "risk": "low"}) + "\n")
            self.assertEqual(fit_at(self.now).total_items, original.total_items + 1)
            self.assertEqual(dataset.call_count, 3)

    def test_unreviewed_ok_mnar_weighting_and_causal_prior(self):
        t0 = self.now - timedelta(hours=10)

        def item(idx, hours, *, risk="low", outcome="ok", review=None, failure_class=None):
            stamp = (t0 + timedelta(hours=hours)).isoformat()
            base = {"ts": stamp, "repo": "example", "ref": f"mnar-{idx}", "complexity": "standard", "risk": risk}
            out = [dict(base, event="select", provider="first", model=MODELS[0], effort="low")]
            if review is not None:
                out.append(dict(base, event="review-round", run_id=f"rev-{idx}", implementer=MODELS[0], result=review))
            complete = dict(base, event="complete", provider="first", model=MODELS[0], effort="low", outcome=outcome)
            if failure_class is not None:
                complete["failure_class"] = failure_class
            out.append(complete)
            return out

        rows = [
            *item(0, 0, risk="low", outcome="ok"),                                   # no prior -> 0.75
            *item(1, 1, risk="low", outcome="ok", review="clean"),                   # reviewed CLEAN
            *item(2, 2, risk="low", outcome="ok"),                                   # prior [CLEAN] -> 1.0
            *item(3, 3, risk="low", outcome="ok", review="findings"),                # reviewed FIXED
            *item(4, 4, risk="low", outcome="ok"),                                   # prior [CLEAN, FIXED] -> 0.75
            *item(5, 5, risk="medium", outcome="ok"),                                # medium stratum, no prior -> 0.75
            *item(6, 6, risk="high", outcome="ok"),                                  # high risk -> excluded (None)
            *item(7, 7, risk="low", outcome="ok", failure_class="regression"),       # severe failure_class
            *item(8, 8, risk="low", outcome="ok"),                                   # later reverted -> SEVERE w=1.0
            {"ts": (t0 + timedelta(hours=9)).isoformat(), "repo": "example", "ref": "mnar-8", "event": "revert"},
        ]
        # Default weight (0.5): low/medium unreviewed ok included with weight_factor=0.5.
        dataset = self.dataset(rows)
        by_ref = {}
        for sample, rev in dataset.samples:
            by_ref[sample.observed] = (sample, rev)
        s0 = by_ref[t0 + timedelta(hours=0)][0]
        s2 = by_ref[t0 + timedelta(hours=2)][0]
        s4 = by_ref[t0 + timedelta(hours=4)][0]
        s5 = by_ref[t0 + timedelta(hours=5)][0]
        s6 = by_ref[t0 + timedelta(hours=6)][0]
        s7 = by_ref[t0 + timedelta(hours=7)][0]
        s8, rev8 = by_ref[t0 + timedelta(hours=8)]
        self.assertEqual(s0.state, self.calibration.FIXED)
        self.assertEqual(s0.weight_factor, 0.5)
        self.assertAlmostEqual(s0.soft_value, 0.75)
        self.assertAlmostEqual(s2.soft_value, 1.0)
        self.assertAlmostEqual(s4.soft_value, 0.75)
        self.assertEqual(s5.state, self.calibration.FIXED)
        self.assertEqual(s5.weight_factor, 0.5)
        self.assertAlmostEqual(s5.soft_value, 0.75)
        self.assertIsNone(s6.state)
        self.assertEqual(s7.state, self.calibration.SEVERE)
        self.assertEqual(s7.weight_factor, 1.0)
        self.assertIsNone(s7.soft_value)
        self.assertIsNotNone(rev8)

        # Future reviewed attempts do not leak into earlier unreviewed ok pseudo-scores.
        reversed_fit_samples = self.dataset(list(reversed(rows))).samples
        s0_rev = next(s for s, _ in reversed_fit_samples if s.observed == t0)
        self.assertAlmostEqual(s0_rev.soft_value, 0.75)

        # Reverted unreviewed ok becomes SEVERE at full weight (1.0) after its revert time.
        before_revert = dataset.fit(t0 + timedelta(hours=8, minutes=30))
        after_revert = dataset.fit(self.now)
        self.assertAlmostEqual(before_revert.total.severe, 2 ** (-1.5 / 24 / 30), places=5)
        self.assertAlmostEqual(after_revert.total.severe,
                               2 ** (-3.0 / 24 / 30) + 2 ** (-2.0 / 24 / 30), places=5)
        self.assertGreater(after_revert.total.weight, before_revert.total.weight * (2 ** (-3.5 / 24 / 30)))

        # Revert of a reviewed CLEAN attempt removes it only from strictly later unreviewed ok priors.
        revert_prior_rows = [
            *item(0, 0, risk="low", outcome="ok", review="clean"),
            *item(1, 1, risk="low", outcome="ok"),  # before revert at h=2 -> prior [CLEAN] => 1.0
            {"ts": (t0 + timedelta(hours=2)).isoformat(), "repo": "example", "ref": "mnar-0", "event": "revert"},
            *item(2, 3, risk="low", outcome="ok"),  # after revert at h=2 -> prior [] => 0.75
        ]
        rp_samples = {s.observed: s for s, _ in self.dataset(revert_prior_rows).samples}
        self.assertAlmostEqual(rp_samples[t0 + timedelta(hours=1)].soft_value, 1.0)
        self.assertAlmostEqual(rp_samples[t0 + timedelta(hours=3)].soft_value, 0.75)

        # Weight 0.0 restores legacy exclusion (state=None) for unreviewed ok attempts.
        zero_assets = {"preferences": {"selection": {"calibration_unreviewed_ok_weight": 0.0}}}
        zero_samples = {s.observed: s for s, _ in self.dataset(rows, assets=zero_assets).samples}
        self.assertIsNone(zero_samples[t0].state)
        self.assertIsNone(zero_samples[t0 + timedelta(hours=2)].state)
        self.assertIsNone(zero_samples[t0 + timedelta(hours=5)].state)

        # Walk-forward handles weighted soft_value samples cleanly with zero violations.
        self.write(rows)
        self.assets_text("advisory")
        rc, out = self.cli("history", "--calibration", "--role", "implementer", "--check")
        self.assertEqual(rc, 0, out)
        self.assertIn("invariant violations: 0", out)

        # Validation rejects out-of-range and boolean values.
        for bad in ("-0.1", "1.1", "true"):
            with self.subTest(bad=bad):
                self.assets_text("advisory", f", calibration_unreviewed_ok_weight: {bad}")
                rc, out = self.cli("check")
                self.assertEqual(rc, 1, out)
                self.assertIn("calibration_unreviewed_ok_weight", out)

        # Selection fit cache keys on unreviewed_ok_weight.
        events = orch._sibling_module("orch_selection_history")
        cache = orch._sibling_module("orch_calibration_cache")
        ledger_rows = events.ranking_rows(orch, str(self.ledger))
        fit_default = cache.selection_fit(orch, self.calibration, str(self.ledger), ledger_rows,
                                          self.catalog, {"preferences": {"selection": {"calibration_unreviewed_ok_weight": 0.5}}}, self.now)
        fit_zero = cache.selection_fit(orch, self.calibration, str(self.ledger), ledger_rows,
                                       self.catalog, zero_assets, self.now)
        self.assertGreater(fit_default.total.n, fit_zero.total.n)
