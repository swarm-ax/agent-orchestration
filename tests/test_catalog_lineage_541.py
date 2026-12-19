from datetime import timedelta
import json
from pathlib import Path
import tempfile
import unittest

from tests._isolation import bind_orch, isolate_module
from tests._orch_test_support import orch


setUpModule = isolate_module
NOW = "2026-12-19T12:00:00Z"


def _catalog_text(models, *, index_date="2026-11-20", extra_index=""):
    return (
        "version: 1\n"
        "index_versions:\n"
        f"  idx-main: {{name: Main Index, url: \"https://example.invalid/idx\", retrieved: {index_date}}}\n"
        f"{extra_index}"
        "models:\n"
        + models
    )


class CatalogHygieneAndLineageTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.assets = self.root / "assets.yaml"
        self.catalog = self.root / "catalog.yaml"
        self.ledger = self.root / "ledger.jsonl"
        self.now = orch.get_now(NOW)
        self.calibration = orch._sibling_module("orch_calibration")
        self.cli = bind_orch(
            Path(orch.__file__),
            self.root,
            "--assets", str(self.assets),
            "--catalog", str(self.catalog),
            "--now", NOW,
        )

    def _write_basic(self, *, index_date="2026-11-20", prefs="", providers="", extra_models=""):
        self.catalog.write_text(_catalog_text(
            "  - id: model-alpha\n"
            "    name: Model Alpha\n"
            "    family: alpha\n"
            "    cost: cheap\n"
            "    rating: rated\n"
            "    source: idx-main\n"
            "    scores: {low: 25, medium: 38, high: 46.77}\n"
            "  - id: model-beta\n"
            "    name: Model Beta\n"
            "    family: alpha\n"
            "    cost: cheap\n"
            "    rating: rated\n"
            "    source: idx-main\n"
            "    scores: {low: 28, medium: 42, high: 49.81}\n"
            + extra_models,
            index_date=index_date,
        ), encoding="utf-8")
        self.assets.write_text(
            "version: 1\n"
            + (f"preferences:\n{prefs}" if prefs else "")
            + "providers:\n"
            + (providers or "  - id: pool-a\n    resets_at: 2026-12-20T00:00:00Z\n"),
            encoding="utf-8",
        )

    def test_stale_index_warning_default_and_disabled(self):
        self._write_basic(index_date="2026-09-19")  # 91 days before 2026-12-19
        rc, out = self.cli("check")
        self.assertEqual(rc, 0, out)
        self.assertIn("warning: catalog index source idx-main retrieved 2026-09-19 is 91d old (>90d;", out)
        self.assertIn("preferences.catalog.stale_days: 0", out)

        self._write_basic(index_date="2026-09-20")  # exactly 90 days -> no warning
        rc, out = self.cli("check")
        self.assertEqual(rc, 0, out)
        self.assertNotIn("is 90d old", out)

        self._write_basic(index_date="2026-01-01", prefs="  catalog:\n    stale_days: 0\n")
        rc, out = self.cli("check")
        self.assertEqual(rc, 0, out)
        self.assertNotIn("catalog index source idx-main", out)

        for bad in ("-1", "true", "90.5", '"90"'):
            self._write_basic(prefs=f"  catalog:\n    stale_days: {bad}\n")
            rc, out = self.cli("check")
            self.assertEqual(rc, 1, out)
            self.assertIn("preferences.catalog.stale_days", out)

        for bad_date in ("not-a-date", ""):
            self._write_basic(index_date=bad_date)
            rc, out = self.cli("check")
            self.assertEqual(rc, 0, out)
            self.assertIn("warning: catalog index source idx-main lacks a valid retrieved YYYY-MM-DD date", out)

    def test_missing_usage_usd_per_million_warning(self):
        self._write_basic(
            providers="  - id: metered-a\n    pay_per_use: true\n",
            extra_models=(
                "  - id: model-priced\n"
                "    name: Model Priced\n"
                "    family: alpha\n"
                "    cost: cheap\n"
                "    rating: rated\n"
                "    source: idx-main\n"
                "    scores: {high: 50}\n"
                "    usage_usd_per_million: {uncached_input_tokens: 1, cached_input_tokens: 0.1, output_tokens: 4}\n"
            ),
        )
        rc, out = self.cli("check", "--available", "metered-a:model-alpha,metered-a:model-priced")
        self.assertEqual(rc, 0, out)
        self.assertIn("warning: pay_per_use model model-alpha lacks usage_usd_per_million;", out)
        self.assertNotIn("model-priced lacks usage_usd_per_million", out)

        # Model marked avoid should not trigger an active pay_per_use warning.
        self._write_basic(
            prefs="  models:\n    avoid: [model-alpha]\n",
            providers="  - id: metered-a\n    pay_per_use: true\n",
        )
        rc, out = self.cli("check", "--available", "metered-a:model-alpha")
        self.assertEqual(rc, 0, out)
        self.assertNotIn("pay_per_use model model-alpha lacks usage_usd_per_million", out)

        # Without --available, models listed in a pay_per_use provider group are checked.
        self._write_basic(
            providers=(
                "  - id: metered-a\n"
                "    pay_per_use: true\n"
                "    groups:\n"
                "      - name: Active\n"
                "        models: [model-beta]\n"
            ),
        )
        rc, out = self.cli("check")
        self.assertEqual(rc, 0, out)
        self.assertIn("warning: pay_per_use model model-beta lacks usage_usd_per_million;", out)

        self._write_basic(
            providers=(
                "  - id: metered-avoid\n"
                "    pay_per_use: true\n"
                "    policy: avoid\n"
                "    groups:\n"
                "      - name: Active\n"
                "        models: [model-beta]\n"
            ),
        )
        rc, out = self.cli("check")
        self.assertEqual(rc, 0, out)
        self.assertNotIn("pay_per_use model model-beta lacks usage_usd_per_million", out)

    def test_replaces_and_prior_epoch_validation(self):
        # Valid replaces: passes and prints declared lineage.
        self._write_basic(
            extra_models=(
                "  - id: model-gamma\n"
                "    name: Model Gamma\n"
                "    family: alpha\n"
                "    cost: cheap\n"
                "    rating: rated\n"
                "    source: idx-main\n"
                "    prior_epoch: 2026-12-01\n"
                "    replaces: model-alpha\n"
                "    scores: {high: 52}\n"
            ),
        )
        rc, out = self.cli("check")
        self.assertEqual(rc, 0, out)
        self.assertIn("note: catalog lineage: model-gamma replaces model-alpha", out)

        # Invalid prior_epoch.
        self._write_basic(extra_models=(
            "  - id: model-bad\n"
            "    name: Model Bad\n"
            "    family: alpha\n"
            "    cost: cheap\n"
            "    rating: unrated\n"
            "    prior_epoch: not-a-date\n"
        ))
        rc, out = self.cli("check")
        self.assertEqual(rc, 1, out)
        self.assertIn("prior_epoch must be YYYY-MM-DD", out)

        # Self-replace error.
        self._write_basic(extra_models=(
            "  - id: model-self\n"
            "    name: Model Self\n"
            "    family: alpha\n"
            "    cost: cheap\n"
            "    rating: unrated\n"
            "    replaces: model-self\n"
        ))
        rc, out = self.cli("check")
        self.assertEqual(rc, 1, out)
        self.assertIn("replaces cannot reference itself", out)

        # Unknown predecessor error.
        self._write_basic(extra_models=(
            "  - id: model-orphan\n"
            "    name: Model Orphan\n"
            "    family: alpha\n"
            "    cost: cheap\n"
            "    rating: unrated\n"
            "    replaces: does-not-exist\n"
        ))
        rc, out = self.cli("check")
        self.assertEqual(rc, 1, out)
        self.assertIn("replaces references unknown model does-not-exist", out)

        # Cycle error (a -> b -> a).
        self.catalog.write_text(_catalog_text(
            "  - id: cycle-a\n"
            "    name: Cycle A\n"
            "    family: alpha\n"
            "    cost: cheap\n"
            "    rating: unrated\n"
            "    replaces: cycle-b\n"
            "  - id: cycle-b\n"
            "    name: Cycle B\n"
            "    family: alpha\n"
            "    cost: cheap\n"
            "    rating: unrated\n"
            "    replaces: cycle-a\n"
        ), encoding="utf-8")
        self.assets.write_text("version: 1\nproviders:\n  - id: pool-a\n", encoding="utf-8")
        rc, out = self.cli("check")
        self.assertEqual(rc, 1, out)
        self.assertIn("replaces cycle (cycle-a -> cycle-b -> cycle-a)", out)

        # Cross-file cycle between catalog.yaml and catalog.local.yaml.
        self.catalog.write_text(_catalog_text(
            "  - id: base-a\n"
            "    name: Base A\n"
            "    family: alpha\n"
            "    cost: cheap\n"
            "    rating: unrated\n"
            "    replaces: local-b\n"
        ), encoding="utf-8")
        local_catalog = self.root / "catalog.local.yaml"
        local_catalog.write_text(
            "models:\n"
            "  - id: local-b\n"
            "    name: Local B\n"
            "    family: alpha\n"
            "    cost: cheap\n"
            "    rating: unrated\n"
            "    replaces: base-a\n",
            encoding="utf-8",
        )
        rc, out = self.cli("check")
        self.assertEqual(rc, 1, out)
        self.assertIn("replaces cycle (base-a -> local-b -> base-a)", out)
        local_catalog.unlink()

        # Declared lineage notes are sorted by model ID regardless of catalog order.
        self.catalog.write_text(_catalog_text(
            "  - id: base-root\n"
            "    name: Base Root\n"
            "    family: alpha\n"
            "    cost: cheap\n"
            "    rating: unrated\n"
            "  - id: model-z\n"
            "    name: Model Z\n"
            "    family: alpha\n"
            "    cost: cheap\n"
            "    rating: unrated\n"
            "    replaces: base-root\n"
            "  - id: model-a\n"
            "    name: Model A\n"
            "    family: alpha\n"
            "    cost: cheap\n"
            "    rating: unrated\n"
            "    replaces: base-root\n"
        ), encoding="utf-8")
        rc, out = self.cli("check")
        self.assertEqual(rc, 0, out)
        self.assertIn("note: catalog lineage: model-a replaces base-root, model-z replaces base-root", out)

    def test_uncataloged_available_model_flagged(self):
        self._write_basic()
        rc, out = self.cli("check", "--available", "pool-a:model-alpha,pool-a:mystery-x,pool-a:mystery-y")
        self.assertEqual(rc, 0, out)
        self.assertIn("note: uncataloged model in --available; run references/research-unrated.md: pool-a:mystery-x, pool-a:mystery-y", out)

    def _training_rows(self, model, count, *, outcome="ok", review_result="clean", offset_hours=0):
        rows = []
        for i in range(count):
            stamp = self.now - timedelta(hours=offset_hours + count - i)
            base = {"ts": stamp.isoformat(), "repo": "demo", "ref": f"{model}-{offset_hours}-{i}",
                    "complexity": "standard", "risk": "low"}
            rows.append(dict(base, event="select", provider="pool-a", model=model, effort="high"))
            if review_result:
                rows.append(dict(base, event="review-round", run_id=f"rev-{model}-{offset_hours}-{i}",
                                 implementer=model, result=review_result))
            rows.append(dict(base, event="complete", provider="pool-a", model=model, effort="high", outcome=outcome))
        return rows

    def test_lineage_prior_empty_ledger_discount_and_convergence(self):
        self._write_basic(extra_models=(
            "  - id: model-next\n"
            "    name: Model Next\n"
            "    family: alpha\n"
            "    cost: cheap\n"
            "    rating: rated\n"
            "    source: idx-main\n"
            "    replaces: model-alpha\n"
            "    scores: {high: 50}\n"
            "  - id: model-fresh\n"
            "    name: Model Fresh\n"
            "    family: alpha\n"
            "    cost: cheap\n"
            "    rating: estimated\n"
            "    scores: {high: 50}\n"
        ))
        catalog = orch.load_catalog_with_local(str(self.catalog), str(self.assets))
        assets = orch.load_file(self.assets)
        stratum = ("standard", "low")

        # Empty ledger -> exact 0.0 prior (baseline == estimate).
        empty_fit = self.calibration.Dataset(orch, [], catalog, assets, self.now).fit(self.now)
        empty_est = empty_fit.estimate("model-next", "high", stratum)
        self.assertIsNone(empty_est.lineage_from)
        self.assertEqual(empty_est.rates, empty_est.baseline)
        self.assertEqual(empty_est.n, 0)

        # Predecessor with strong positive residual, peer model with negative residual to pull baseline down.
        base_rows = (
            self._training_rows("model-alpha", 12, outcome="ok", review_result="clean")
            + self._training_rows("model-beta", 12, outcome="rework", review_result=None)
        )
        fit = self.calibration.Dataset(orch, list(enumerate(base_rows)), catalog, assets, self.now).fit(self.now)
        old_est = fit.estimate("model-alpha", "high", stratum)
        new_est = fit.estimate("model-next", "high", stratum)
        fresh_est = fit.estimate("model-fresh", "high", stratum)

        self.assertEqual(new_est.lineage_from, "model-alpha")
        self.assertEqual(new_est.n, 0)
        self.assertEqual(fresh_est.rates, fresh_est.baseline)
        old_delta = old_est.score - self.calibration.quality(old_est.baseline)
        new_delta = new_est.score - self.calibration.quality(new_est.baseline)
        self.assertGreater(old_delta, 0.1)
        self.assertAlmostEqual(new_delta, self.calibration.VERSION_WEIGHT * old_delta, places=6)

        row_stub = {"provider": "pool-a", "model": {"id": "model-next"}, "effort": "high",
                    "calibration_estimate": new_est}
        ctx = orch.RankingContext(catalog, assets, self.now, role="implementer", complexity="standard", risk="low")
        note = self.calibration.explain(orch, row_stub, ctx, 1.0, fit)
        self.assertIn("lineage prior from model-alpha (x0.30)", note)

        # As model-next collects its own severe outcomes, it converges toward its own negative residual.
        small = base_rows + self._training_rows("model-next", 4, outcome="rework", review_result=None, offset_hours=1)
        large = base_rows + self._training_rows("model-next", 40, outcome="rework", review_result=None, offset_hours=1)
        small_est = self.calibration.Dataset(orch, list(enumerate(small)), catalog, assets, self.now).fit(self.now).estimate(
            "model-next", "high", stratum
        )
        large_est = self.calibration.Dataset(orch, list(enumerate(large)), catalog, assets, self.now).fit(self.now).estimate(
            "model-next", "high", stratum
        )
        self.assertLess(small_est.score, new_est.score)
        self.assertLess(large_est.score, small_est.score)
        self.assertLess(large_est.score, self.calibration.quality(large_est.baseline))

    def test_history_models_shows_lineage_and_sibling_hints(self):
        self._write_basic(extra_models=(
            "  - id: model-next\n"
            "    name: Model Next\n"
            "    family: alpha\n"
            "    cost: cheap\n"
            "    rating: rated\n"
            "    source: idx-main\n"
            "    replaces: model-alpha\n"
            "    scores: {high: 50}\n"
            "  - id: model-sibling\n"
            "    name: Model Sibling\n"
            "    family: alpha\n"
            "    cost: cheap\n"
            "    rating: rated\n"
            "    source: idx-main\n"
            "    scores: {high: 48}\n"
            "  - id: model-other-family\n"
            "    name: Model Other\n"
            "    family: beta\n"
            "    cost: cheap\n"
            "    rating: rated\n"
            "    source: idx-main\n"
            "    scores: {high: 48}\n"
        ))
        rows = self._training_rows("model-alpha", 6, outcome="ok", review_result="clean")
        self.ledger.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
        rc, out = self.cli("history", "--models", "--ledger", str(self.ledger))
        self.assertEqual(rc, 0, out)
        self.assertIn("lineage: model-next replaces model-alpha (discount x0.30;", out)
        self.assertIn("sibling hint: model-sibling (family alpha, high 48) near model-alpha (46.77,", out)
        self.assertIn("non-binding", out)
        self.assertNotIn("sibling hint: model-next", out)
        self.assertNotIn("sibling hint: model-other-family", out)

        rc, out = self.cli("history", "--models", "--check", "--ledger", str(self.ledger))
        self.assertEqual(rc, 1, out)
        self.assertIn("pass --calibration with --check", out)

        report = orch._sibling_module("orch_calibration_report")
        sibling = {"scores": {"medium": 42, "high": 52}}
        self.assertEqual(
            report._sibling_score_pair({"scores": {"medium": 40, "high": 50}}, sibling, orch.EFFORT_ORDER),
            report._sibling_score_pair({"scores": {"high": 50, "medium": 40}}, sibling, orch.EFFORT_ORDER),
        )
        cross_sibling = {"scores": {"low": 30, "xhigh": 50}}
        self.assertEqual(
            report._sibling_score_pair({"scores": {"medium": 32, "high": 48}}, cross_sibling, orch.EFFORT_ORDER),
            report._sibling_score_pair({"scores": {"high": 48, "medium": 32}}, cross_sibling, orch.EFFORT_ORDER),
        )

    def test_superseded_tie_breaker_prefers_active_successor_safely(self):
        self._write_basic(
            extra_models=(
                "  - id: model-next\n"
                "    name: Model Next\n"
                "    family: alpha\n"
                "    cost: cheap\n"
                "    rating: rated\n"
                "    source: idx-main\n"
                "    replaces: model-alpha\n"
                "    scores: {high: 49.81}\n"
                "  - id: model-next-v2\n"
                "    name: Model Next v2\n"
                "    family: alpha\n"
                "    cost: cheap\n"
                "    rating: rated\n"
                "    source: idx-main\n"
                "    replaces: model-next\n"
                "    scores: {high: 50.5}\n"
                "  - id: model-expensive-next\n"
                "    name: Model Expensive Next\n"
                "    family: alpha\n"
                "    cost: expensive\n"
                "    rating: rated\n"
                "    source: idx-main\n"
                "    replaces: model-beta\n"
                "    scores: {medium: 45, high: 51}\n"
                "  - id: model-beta-high-only\n"
                "    name: Model Beta High Only\n"
                "    family: alpha\n"
                "    cost: cheap\n"
                "    rating: rated\n"
                "    source: idx-main\n"
                "    replaces: model-beta\n"
                "    scores: {high: 50}\n"
                "  - id: model-third-med\n"
                "    name: Model Third Med\n"
                "    family: alpha\n"
                "    cost: cheap\n"
                "    rating: rated\n"
                "    source: idx-main\n"
                "    scores: {medium: 44, high: 48}\n"
                "  - id: model-third-high\n"
                "    name: Model Third High\n"
                "    family: alpha\n"
                "    cost: cheap\n"
                "    rating: rated\n"
                "    source: idx-main\n"
                "    scores: {high: 48}\n"
            ),
            providers=(
                "  - id: pool-a\n"
                "    resets_at: 2026-12-20T00:00:00Z\n"
                "  - id: pool-b\n"
                "    resets_at: 2026-12-20T00:00:00Z\n"
                "  - id: pool-later\n"
                "    resets_at: 2026-12-21T00:00:00Z\n"
                "  - id: pool-preserve\n"
                "    policy: preserve\n"
                "    resets_at: 2026-12-20T00:00:00Z\n"
            ),
        )
        # Same tier (T2 >= 40), same cost (cheap), same policy/pacing/reset, same effort (high):
        # model-next (49.81) beats model-alpha (46.77) even across providers with tied reset.
        rc, out = self.cli("select", "--complexity", "standard", "--risk", "low",
                           "--available", "pool-a:model-alpha,pool-b:model-next")
        self.assertEqual(rc, 0, out)
        self.assertIn("dispatch pool-b/model-next @ high", out)

        # Transitive chain: model-next-v2 beats model-alpha when model-next is absent.
        rc, out = self.cli("select", "--complexity", "standard", "--risk", "low",
                           "--available", "pool-a:model-alpha,pool-b:model-next-v2")
        self.assertEqual(rc, 0, out)
        self.assertIn("dispatch pool-b/model-next-v2 @ high", out)

        # If successor is unavailable, predecessor remains selectable with no hold.
        rc, out = self.cli("select", "--complexity", "standard", "--risk", "low",
                           "--available", "pool-a:model-alpha")
        self.assertEqual(rc, 0, out)
        self.assertIn("dispatch pool-a/model-alpha @ high", out)

        # Policy precedence still wins: preserve successor does NOT beat normal predecessor.
        rc, out = self.cli("select", "--complexity", "standard", "--risk", "low",
                           "--available", "pool-a:model-alpha,pool-preserve:model-next")
        self.assertEqual(rc, 0, out)
        self.assertIn("dispatch pool-a/model-alpha @ high", out)

        # Cost class precedence still wins (both qualify at medium; only cost differs).
        rc, out = self.cli("select", "--complexity", "standard", "--risk", "low",
                           "--available", "pool-a:model-beta,pool-b:model-expensive-next")
        self.assertEqual(rc, 0, out)
        self.assertIn("dispatch pool-a/model-beta @ medium", out)

        # Lower effort precedence still wins and high-only successor does not let a 3rd model beat predecessor.
        rc, out = self.cli("select", "--complexity", "standard", "--risk", "low",
                           "--available", "pool-a:model-beta,pool-a:model-third-med,pool-b:model-beta-high-only")
        self.assertEqual(rc, 0, out)
        self.assertIn("dispatch pool-a/model-beta @ medium", out)

        # Successor in a worse policy bucket (preserve) does not let a 3rd model beat predecessor.
        rc, out = self.cli("select", "--complexity", "standard", "--risk", "low",
                           "--available", "pool-a:model-alpha,pool-a:model-third-high,pool-preserve:model-next")
        self.assertEqual(rc, 0, out)
        self.assertIn("dispatch pool-a/model-alpha @ high", out)

        # Successor in a later reset bucket does not let a 3rd model beat predecessor.
        rc, out = self.cli("select", "--complexity", "standard", "--risk", "low",
                           "--available", "pool-a:model-alpha,pool-a:model-third-high,pool-later:model-next")
        self.assertEqual(rc, 0, out)
        self.assertIn("dispatch pool-a/model-alpha @ high", out)

        # Handback-demoted successor does not let a 3rd model beat healthy predecessor.
        handbacks = [
            {"ts": (self.now - timedelta(hours=i + 1)).isoformat(), "repo": "demo", "ref": f"hb-{i}",
             "run_id": f"hb-run-{i}", "event": "complete", "role": "implementer",
             "outcome": "incomplete", "effective": "pool-b:model-next@high"}
            for i in range(2)
        ]
        self.ledger.write_text("".join(json.dumps(r) + "\n" for r in handbacks), encoding="utf-8")
        rc, out = self.cli("select", "--complexity", "standard", "--risk", "low",
                           "--ledger", str(self.ledger),
                           "--available", "pool-a:model-alpha,pool-a:model-third-high,pool-b:model-next")
        self.assertEqual(rc, 0, out)
        self.assertIn("dispatch pool-a/model-alpha @ high", out)

        # Malformed catalog cycle terminates safely in rank_candidates without raising.
        cyclic_catalog = {
            "version": 1,
            "models": [
                {"id": "cyc-a", "name": "Cyc A", "family": "alpha", "cost": "cheap",
                 "rating": "rated", "scores": {"high": 45}, "replaces": "cyc-b"},
                {"id": "cyc-b", "name": "Cyc B", "family": "alpha", "cost": "cheap",
                 "rating": "rated", "scores": {"high": 46}, "replaces": "cyc-a"},
            ],
        }
        ctx = orch.RankingContext(cyclic_catalog, orch.load_file(self.assets), self.now,
                                  role="implementer", complexity="standard", risk="low")
        ranked, _, _ = orch.rank_candidates(["pool-a:cyc-a", "pool-a:cyc-b"], ctx, floor=40, floors=orch.FLOORS)
        self.assertEqual([r["model"]["id"] for r in ranked], ["cyc-a", "cyc-b"])

        # Exhausted successor does NOT hold predecessor.
        self.assets.write_text(
            "version: 1\nproviders:\n"
            "  - id: pool-a\n    resets_at: 2026-12-20T00:00:00Z\n"
            "  - id: pool-b\n    status: exhausted\n    resets_at: 2026-12-20T00:00:00Z\n",
            encoding="utf-8",
        )
        rc, out = self.cli("select", "--complexity", "standard", "--risk", "low",
                           "--available", "pool-a:model-alpha,pool-b:model-next")
        self.assertEqual(rc, 0, out)
        self.assertIn("dispatch pool-a/model-alpha @ high", out)


if __name__ == "__main__":
    unittest.main()
