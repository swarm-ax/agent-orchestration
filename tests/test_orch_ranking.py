import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module
from tests._orch_test_support import CATALOG_PATH, orch


setUpModule = isolate_module


class RankingTest(unittest.TestCase):
    def test_unavailable_scope_never_falls_back_to_matching_handback_labels(self):
        ranking = orch._sibling_module("orch_ranking")
        router = orch._sibling_module("orch_identity_shadow_router")
        stamp = "2026-11-20T21:00:00Z"
        effective = "pool:engine@high"
        row = dict(event="complete", repo="project", ref="task", run_id="run", outcome="incomplete",
                   ts=stamp, effective=effective)
        with tempfile.TemporaryDirectory() as tmp, patch.object(router, "observe_handbacks", return_value=None):
            ledger = Path(tmp) / "ledger.jsonl"
            ledger.write_text(json.dumps(row) + "\n")
            count = ranking.scoped_handback_count(
                orch, str(ledger), lambda _: (None, None), orch.get_now(stamp), 24, assets={}, limit=2,
                effective=effective, repo="project", ref="task",
            )
            self.assertEqual(count, 0)

    def test_zero_adjustment_keeps_precedence_and_discovery_ties(self):
        catalog = orch.load_catalog_with_local(CATALOG_PATH, orch.def_assets())
        assets = {"providers": [{"id": "preferred", "policy": "spend-first"}]}
        now = orch.get_now("2026-11-20T21:00:00Z")
        ctx = orch.RankingContext(catalog, assets, now, role="reviewer", complexity="standard", risk="low")
        available = [f"{pool}:gpt-6-2-sol" for pool in ("second", "preferred", "first")]
        with patch.object(orch, "bounded_adjustment", wraps=orch.bounded_adjustment) as adjusted:
            rows, _, _ = orch.rank_candidates(available, ctx, floor=0, floors=orch.FLOORS)
        self.assertEqual([row["provider"] for row in rows], ["preferred", "second", "first"])
        self.assertEqual(adjusted.call_count, len(available))
        for (row, context), meta in adjusted.call_args_list:
            self.assertIs(context, ctx)
            self.assertIn("key", row)
            self.assertEqual(meta, {"role": "reviewer", "complexity": "standard", "risk": "low",
                                    "cost_class": row["model"]["cost"], "pool": row["provider"]})
            adjustment = orch.bounded_adjustment(row, context, **meta)
            self.assertEqual(adjustment, (0.0, 0.0))
            self.assertTrue(all(type(part) is float for part in adjustment))

    def test_evidence_bands_are_anchored_and_keep_policy_precedence(self):
        catalog = orch.load_catalog_with_local(CATALOG_PATH, orch.def_assets())
        assets = {"providers": [
            {"id": "priority", "policy": "spend-first"},
            {"id": "strong", "resets_at": "2026-11-20T22:00:00Z"},
            {"id": "within", "resets_at": "2026-11-20T21:30:00Z"},
            {"id": "outside", "resets_at": "2026-11-20T21:10:00Z"},
        ]}
        now = orch.get_now("2026-11-20T21:00:00Z")
        ctx = orch.RankingContext(catalog, assets, now, role="implementer")
        available = [f"{pool['id']}:gpt-6-2-sol" for pool in reversed(assets["providers"])]
        scores = {"priority": 0.0, "strong": 1.0, "within": 0.6, "outside": 0.2}
        adjustment = orch._sibling_module("orch_ranking").Adjustment

        def adjust(row, *_args, **_kwargs):
            self.assertNotIn("key", row)
            return adjustment(calibration=0.0, pacing=scores[row["provider"]])

        with patch.object(orch, "bounded_adjustment", side_effect=adjust):
            rows, _, _ = orch.rank_candidates(available, ctx, floor=0, floors=orch.FLOORS)
        self.assertEqual([row["provider"] for row in rows], ["priority", "within", "strong", "outside"])

    def test_short_window_reset_without_surplus_does_not_beat_cheaper_or_lower_effort(self):
        catalog = {
            "version": 1,
            "models": [
                {"id": "cheap-m", "name": "Cheap", "family": "alpha", "cost": "cheap",
                 "rating": "rated", "scores": {"low": 42}},
                {"id": "exp-m", "name": "Expensive", "family": "alpha", "cost": "expensive",
                 "rating": "rated", "scores": {"low": 42}},
                {"id": "norm-high", "name": "Normal High", "family": "beta", "cost": "normal",
                 "rating": "rated", "scores": {"high": 42}},
                {"id": "norm-low", "name": "Normal Low", "family": "beta", "cost": "normal",
                 "rating": "rated", "scores": {"low": 42}},
            ],
        }
        now = orch.get_now("2026-11-20T12:00:00Z")
        for mode in ("legacy", "advisory", "on"):
            with self.subTest(mode=mode):
                assets = {
                    "preferences": {"quota": {"pacing": mode}},
                    "providers": [
                        {"id": "short5h", "window": "5h", "used_percent": 20,
                         "resets_at": "2026-11-20T15:00:00Z", "observed_at": "2026-11-20T12:00:00Z"},
                        {"id": "long7d", "window": "7d", "used_percent": 20,
                         "resets_at": "2026-11-25T12:00:00Z", "observed_at": "2026-11-20T12:00:00Z"},
                    ],
                }
                ctx = orch.RankingContext(catalog, assets, now, role="implementer", complexity="standard", risk="low")
                rows, _, _ = orch.rank_candidates(["short5h:exp-m", "long7d:cheap-m"], ctx, floor=40, floors=orch.FLOORS)
                self.assertEqual([r["provider"] for r in rows], ["long7d", "short5h"])
                rows, _, _ = orch.rank_candidates(["short5h:norm-high", "long7d:norm-low"], ctx, floor=40, floors=orch.FLOORS)
                self.assertEqual([r["provider"] for r in rows], ["long7d", "short5h"])
                # Same cost and effort still breaks ties by earlier reset timestamp.
                rows, _, _ = orch.rank_candidates(["long7d:cheap-m", "short5h:cheap-m"], ctx, floor=40, floors=orch.FLOORS)
                self.assertEqual([r["provider"] for r in rows], ["short5h", "long7d"])

    def test_expiring_surplus_promotes_only_eligible_pools(self):
        catalog = {
            "version": 1,
            "models": [
                {"id": "cheap-m", "name": "Cheap", "family": "alpha", "cost": "cheap",
                 "rating": "rated", "scores": {"low": 42}},
                {"id": "exp-m", "name": "Expensive", "family": "alpha", "cost": "expensive",
                 "rating": "rated", "scores": {"low": 42}},
                {"id": "emerg-m", "name": "Emergency", "family": "gamma", "cost": "emergency",
                 "rating": "rated", "scores": {"low": 42}},
            ],
        }
        now = orch.get_now("2026-11-20T12:00:00Z")
        assets = {
            "preferences": {"quota": {"pacing": "on"}, "approved_emergency": ["emerg-m"]},
            "providers": [
                {"id": "surplus-pool", "window": "5h", "used_percent": 10,
                 "resets_at": "2026-11-20T12:20:00Z", "observed_at": "2026-11-20T12:00:00Z"},
                {"id": "long7d", "window": "7d", "used_percent": 40,
                 "resets_at": "2026-11-25T12:00:00Z", "observed_at": "2026-11-20T12:00:00Z"},
            ],
        }
        ctx = orch.RankingContext(catalog, assets, now, role="implementer", complexity="standard", risk="low")
        rows, _, _ = orch.rank_candidates(["long7d:cheap-m", "surplus-pool:exp-m"], ctx, floor=40, floors=orch.FLOORS)
        self.assertEqual([r["provider"] for r in rows], ["surplus-pool", "long7d"])

        # Direct _precedence_key guard check: even small surplus promotes eligible pool,
        # never emergency, metered, or non-default service_tier.
        ranking = orch._sibling_module("orch_ranking")
        base_row = {"status": "ok", "policy": "normal", "effort": "low", "score": 42,
                    "apply_quota_pacing": True, "quota_penalty": 0.0}
        cheap_no_surplus = {**base_row, "model": catalog["models"][0], "quota_surplus": 0.0}
        exp_small_surplus = {**base_row, "model": catalog["models"][1], "quota_surplus": 0.2}
        reset_soon = orch.get_now("2026-11-20T12:20:00Z")
        reset_later = orch.get_now("2026-11-25T12:00:00Z")
        kw = {"ui_primary": False, "prefer_family": None, "tier_pacing": None}
        k_cheap = ranking._precedence_key(orch, cheap_no_surplus, (0., 0.), False, False, 42, reset_later, **kw)
        k_exp = ranking._precedence_key(orch, exp_small_surplus, (0., 0.2), False, False, 42, reset_soon, **kw)
        self.assertLess(k_exp, k_cheap)
        for guarded in (
            {"model": catalog["models"][2]},
            {"emergency": True},
            {"metered": True},
            {"service_tier": "fast"},
        ):
            with self.subTest(guarded=guarded):
                row = {**exp_small_surplus, **guarded}
                self.assertFalse(ranking._has_expiring_surplus(row))
                k_guarded = ranking._precedence_key(orch, row, (0., 0.), False, False, 42, reset_soon, **kw)
                self.assertLess(k_cheap, k_guarded)

    def test_ranking_rows_preserves_review_round_model(self):
        history = orch._sibling_module("orch_selection_history")
        with tempfile.TemporaryDirectory() as tmp:
            ledger = Path(tmp) / "ledger.jsonl"
            entry = {
                "event": "review-round", "ts": "2026-11-20T12:00:00Z", "repo": "example", "ref": "item-1",
                "run_id": "rev-1", "implementer": "gpt-6-2-sol", "model": "claude-sonnet-5-5",
                "result": "clean", "complexity": "standard", "risk": "low",
            }
            ledger.write_text(json.dumps(entry) + "\n", encoding="utf-8")
            cold = history.ranking_rows(orch, str(ledger))
            warm = history.ranking_rows(orch, str(ledger))
            self.assertEqual(cold[0][1]["model"], "claude-sonnet-5-5")
            self.assertEqual(warm[0][1]["model"], "claude-sonnet-5-5")
            self.assertGreaterEqual(history._SUMMARY_FORMAT, 17)

    def test_over_pace_downshifts_pick_top_effort_and_respects_floor_and_guards(self):
        catalog = {
            "version": 1,
            "models": [
                {"id": "multi-m", "name": "Multi", "family": "alpha", "cost": "normal",
                 "rating": "rated", "scores": {"low": 42, "medium": 51, "high": 58, "xhigh": 61}},
            ],
        }
        now = orch.get_now("2026-11-20T21:00:00Z")
        reset_7d = "2026-11-22T21:00:00Z"
        over_pool = {"id": "pool-a", "policy": "normal", "status": "ok",
                     "window": "7d", "used_percent": 87, "resets_at": reset_7d, "observed_at": "2026-11-20T21:00:00Z"}
        ctx = orch.RankingContext(catalog, {"providers": [over_pool]}, now, role="reviewer", complexity="hard", risk="medium")
        rows, notes, _ = orch.rank_candidates(["pool-a:multi-m"], ctx, floor=50, floors=orch.FLOORS,
                                              pick_top=True, order="score")
        self.assertEqual((rows[0]["effort"], rows[0]["score"]), ("medium", 51))
        self.assertTrue(any(n.startswith("advisory: quota pacing downshifted pool-a:multi-m from xhigh to medium")
                            for n in notes), notes)

        t4_ctx = orch.RankingContext(catalog, {"providers": [over_pool]}, now, role="reviewer", complexity="frontier", risk="high")
        rows, notes, _ = orch.rank_candidates(["pool-a:multi-m"], t4_ctx, floor=57, floors=orch.FLOORS,
                                              pick_top=True, order="score")
        self.assertEqual((rows[0]["effort"], rows[0]["score"]), ("high", 58))
        self.assertTrue(any("from xhigh to high" in n for n in notes), notes)

        off_ctx = orch.RankingContext(
            catalog, {"preferences": {"select": {"pace_aware": False}}, "providers": [over_pool]},
            now, role="reviewer", complexity="hard", risk="medium",
        )
        rows, notes, _ = orch.rank_candidates(["pool-a:multi-m"], off_ctx, floor=50, floors=orch.FLOORS,
                                              pick_top=True, order="score")
        self.assertEqual((rows[0]["effort"], rows[0]["score"]), ("xhigh", 61))
        self.assertFalse(any("downshifted" in n for n in notes), notes)

        quota = orch._sibling_module("orch_dispatch_quota")
        for pool in (
            {**over_pool, "manual_reset": True},
            {**over_pool, "pay_per_use": True},
            {"id": "pool-a", "policy": "normal", "status": "ok"},
        ):
            with self.subTest(pool=pool):
                self.assertIsNone(quota.window_over_pace(orch, pool, None, now, margin_pct=10))
                if pool.get("pay_per_use"):
                    continue
                guard_ctx = orch.RankingContext(catalog, {"providers": [pool]}, now,
                                                role="reviewer", complexity="hard", risk="medium")
                rows, notes, _ = orch.rank_candidates(["pool-a:multi-m"], guard_ctx, floor=50, floors=orch.FLOORS,
                                                      pick_top=True, order="score")
                self.assertEqual((rows[0]["effort"], rows[0]["score"]), ("xhigh", 61))
                self.assertFalse(any("downshifted" in n for n in notes), notes)

        rows, notes, _ = orch.rank_candidates(["pool-a:multi-m"], ctx, floor=0, floors=orch.FLOORS,
                                              pick_top=True, task_floor=50, order="score")
        self.assertEqual((rows[0]["effort"], rows[0]["score"]), ("xhigh", 61))
        self.assertFalse(any("downshifted" in n for n in notes), notes)

    def test_pace_aware_advisory_skips_false_preferred_on_routes_measured_cost_and_bands(self):
        catalog = {
            "version": 1,
            "models": [
                {"id": "multi-m", "name": "Multi", "family": "alpha", "cost": "normal",
                 "rating": "rated", "scores": {"medium": 51, "high": 58}},
            ],
        }
        now = orch.get_now("2026-11-20T21:00:00Z")
        reset_7d = "2026-11-22T21:00:00Z"
        over_a = {"id": "pool-a", "policy": "normal", "status": "ok",
                  "window": "7d", "used_percent": 87, "resets_at": reset_7d, "observed_at": "2026-11-20T21:00:00Z"}
        over_b = {**over_a, "id": "pool-b"}
        ctx_route = orch.RankingContext(catalog, {"providers": [over_a]}, now,
                                        role="implementer", complexity="hard", risk="medium")
        rows, notes, _ = orch.rank_candidates(["pool-a:vendor/multi-m", "pool-a:multi-m"], ctx_route,
                                              floor=50, floors=orch.FLOORS)
        self.assertEqual(rows[0]["pair"], "pool-a:multi-m")
        self.assertFalse(any("preferred " in n for n in notes), notes)

        with tempfile.TemporaryDirectory() as tmp:
            ledger = Path(tmp) / "ledger.jsonl"
            entries = []
            for prefix, pool, rounds, outcome in (("r", "pool-b", 0, "ok"), ("a", "pool-a", 2, "rework")):
                for i in range(5):
                    ref = f"{prefix}-{i}"
                    entries.append({"event": "select", "ts": "2026-11-20T11:00:00Z", "repo": "demo", "ref": ref,
                                    "role": "implementer", "complexity": "hard", "risk": "medium",
                                    "effective": f"{pool}:multi-m@medium"})
                    for r in range(rounds):
                        entries.append({"event": "review-round", "ts": "2026-11-20T11:30:00Z", "repo": "demo", "ref": ref,
                                        "run_id": f"{ref}-rev-{r}", "result": "findings"})
                    entries.append({"event": "complete", "ts": "2026-11-20T12:00:00Z", "repo": "demo", "ref": ref,
                                    "role": "implementer", "outcome": outcome, "complexity": "hard", "risk": "medium",
                                    "effective": f"{pool}:multi-m@medium"})
            ledger.write_text("\n".join(json.dumps(e) for e in entries) + "\n", encoding="utf-8")
            ctx_mc = orch.RankingContext(catalog, {"providers": [over_a, over_b]}, now,
                                         role="implementer", complexity="hard", risk="medium")
            history = (str(ledger), lambda: [(i, e) for i, e in enumerate(entries)])
            rows, notes, _ = orch.rank_candidates(["pool-a:multi-m", "pool-b:multi-m"], ctx_mc,
                                                  floor=50, floors=orch.FLOORS, history=history, lines=[],
                                                  measured_cost=True, detail=lambda _: None)
            self.assertEqual(rows[0]["provider"], "pool-b")
            self.assertFalse(any("preferred " in n for n in notes), notes)

        adjustment = orch._sibling_module("orch_ranking").Adjustment
        over_low = {**over_b, "status": "ok", "window": "7d", "used_percent": 90}
        ctx_band = orch.RankingContext(
            catalog,
            {"preferences": {"quota": {"pacing": "on"}}, "providers": [over_a, over_low]},
            now, role="implementer", complexity="hard", risk="medium",
        )
        scores = {"pool-a": 1.0, "pool-b": 0.2}
        def adjust(row, *_args, **_kwargs):
            return adjustment(calibration=0.0, pacing=scores[row["provider"]])
        with patch.object(orch, "bounded_adjustment", side_effect=adjust):
            rows, notes, _ = orch.rank_candidates(["pool-a:multi-m", "pool-b:multi-m"], ctx_band,
                                                  floor=50, floors=orch.FLOORS)
        self.assertEqual(rows[0]["provider"], "pool-a")
        self.assertFalse(any("preferred " in n for n in notes), notes)

        in_pace_b = {"id": "pool-b", "policy": "normal", "status": "ok",
                     "window": "7d", "used_percent": 20, "resets_at": reset_7d, "observed_at": "2026-11-20T21:00:00Z"}
        ctx_collision = orch.RankingContext(catalog, {"providers": [over_a, in_pace_b]}, now,
                                            role="implementer", complexity="hard", risk="medium")
        collision_scores = {"pool-a": 0.0, "pool-b": 1.0}
        def collision_adjust(row, *_args, **_kwargs):
            return adjustment(calibration=0.0, pacing=collision_scores[row["provider"]])
        with patch.object(orch, "bounded_adjustment", side_effect=collision_adjust):
            rows, notes, _ = orch.rank_candidates(["pool-a:multi-m", "pool-b:multi-m"], ctx_collision,
                                                  floor=50, floors=orch.FLOORS)
        self.assertEqual(rows[0]["provider"], "pool-b")
        self.assertFalse(any("preferred " in n for n in notes), notes)
