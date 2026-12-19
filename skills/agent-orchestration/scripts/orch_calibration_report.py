"""Read-only implementer calibration and chronological predictive checks."""

from collections import defaultdict
from math import isfinite, log


def _replay_rows(core, receipt, canonical, catalog):
    candidates, scores = receipt.get("candidates"), receipt.get("score_breakdown")
    if not isinstance(candidates, list) or len(candidates) < 2 or not isinstance(scores, dict):
        return []
    rows = []
    for rung in candidates:
        parsed = core._parse_pme(rung, allow_slash=True)
        if not parsed:
            return []
        provider, model, effort = parsed
        model = catalog.get(canonical(model))
        detail = core._map(core._map(scores.get(rung)).get("calibration_replay"))
        hard, tail, pacing, emergency = (detail.get(f) for f in ("hard", "tail", "pacing", "emergency"))
        if (model is None or not isinstance(hard, list) or len(hard) != 6 or any(type(x) is not int for x in hard)
                or hard[0] not in (0, 1) or type(tail) is not int or tail < 0 or type(emergency) is not bool
                or type(pacing) not in (int, float) or not 0 <= pacing <= 2.5):
            return []
        rows.append({"model": model, "provider": provider, "pair": f"{provider}:{model['id']}",
                     "effort": effort, "rung": rung, "handback_demoted": bool(hard[0]),
                     "key": (*hard[1:], -pacing, tail), "emergency": emergency,
                     "apply_quota_pacing": True, "quota_surplus": pacing})
    return rows


def _replay_receipts(core, dataset, rows, catalog, now):
    outcomes = core._sibling_module("orch_outcomes")
    canonical = outcomes._outcome_resolver(core, catalog)
    by_stamp = defaultdict(list)
    skipped = 0
    for _, receipt in rows:
        stamp = core._ts(receipt) if receipt["event"] == "select-receipt" and core._entry_role(receipt) == "implementer" else None
        complexity, risk = receipt.get("complexity"), receipt.get("risk")
        if stamp is None or stamp > now or not isinstance(complexity, str) or complexity not in core.TIER or risk not in ("low", "medium", "high"):
            continue
        offers = _replay_rows(core, receipt, canonical, dataset.models)
        if not offers or offers[0]["rung"] != receipt.get("rung"):
            skipped += 1
            continue
        for row in offers:
            row["calibration_options"] = dataset.options
        by_stamp[stamp].append((offers, complexity, risk))
    return by_stamp, skipped


def _eval_replay(core, ranking, dataset, assets, catalog, stamp, complexity, risk, offers, fit):
    ctx = core.RankingContext(catalog, assets, stamp, role="implementer", complexity=complexity, risk=risk)
    key = lambda row: row["key"]  # noqa: E731
    original = offers[0]
    trial, changed = (ranking._calibrated_rows(core, ctx, offers, fit, dataset.options, key, "precedence")
                      if fit.covered else (offers, False))
    flipped = int(bool(changed and trial[0]["rung"] != original["rung"]))
    hard = lambda row: (row["handback_demoted"], row["key"][:5])  # noqa: E731
    violations = int(sorted(row["rung"] for row in trial) != sorted(row["rung"] for row in offers)
                     or any(hard(left) > hard(right) for left, right in zip(trial, trial[1:])))
    violations += int(any(abs(sum(row["adjustment"])) > dataset.options.total_cap + 1e-9 for row in trial)) if changed else 0
    return flipped, violations


def _flip_check(core, dataset, rows, assets, catalog, now, fit_at):
    ranking = core._sibling_module("orch_ranking")
    by_stamp, skipped = _replay_receipts(core, dataset, rows, catalog, now)
    flips = decisions = violations = 0
    for stamp, entries in by_stamp.items():
        fit = fit_at(stamp)
        for offers, complexity, risk in entries:
            decisions += 1
            flipped, entry_violations = _eval_replay(core, ranking, dataset, assets, catalog, stamp, complexity, risk, offers, fit)
            flips += flipped
            violations += entry_violations
    return flips, decisions, skipped, violations


def _log_loss(actual, prediction):
    prediction = min(1 - 1e-9, max(1e-9, prediction))
    return -actual * log(prediction) - (1 - actual) * log(1 - prediction)


def walk_forward(core, dataset, rows, assets, catalog, now):
    calibration = core._sibling_module("orch_calibration")
    ranking = core._sibling_module("orch_ranking")
    preds_by_stamp = defaultdict(list)
    for sample, revert in sorted(dataset.samples, key=lambda pair: pair[0].started):
        if sample.qualified and (sample.state is not None or revert is not None):
            preds_by_stamp[sample.started].append((sample, revert))
    receipts_by_stamp, skipped = _replay_receipts(core, dataset, rows, catalog, now)
    # Single chronological strict left fold over both predictions and receipt replays.
    # Predictions sharing a timestamp observe the exact same prior state and cannot train on one another.
    fold = calibration.IncrementalFold(dataset)
    losses = [0., 0., 0., 0.]
    predicted = violations = flips = decisions = 0
    total_weight = 0.
    rungs = set()
    for stamp in sorted(preds_by_stamp.keys() | receipts_by_stamp.keys()):
        current = fold.advance(stamp)
        for sample, revert in preds_by_stamp.get(stamp, ()):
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
                      _log_loss(actual, score), _log_loss(actual, baseline))
            for i, value in enumerate(values):
                losses[i] += sample_weight * value
        for offers, complexity, risk in receipts_by_stamp.get(stamp, ()):
            decisions += 1
            flipped, entry_violations = _eval_replay(
                core, ranking, dataset, assets, catalog, stamp, complexity, risk, offers, current)
            flips += flipped
            violations += entry_violations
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


def calibration_history_report(core, a, assets_path):
    path = core._opt_str(a, "ledger") or core.def_ledger(assets_path)
    raw_now = core._opt_str(a, "now")
    now = core.get_now() if raw_now is None else core._ts({"ts": raw_now}, require_offset=True)
    if now is None:
        core._action("pass an ISO timestamp with UTC offset for --now")
        return 1
    role = core._opt_str(a, "role") or "implementer"
    if role != "implementer":
        print(f"ok: calibration evidence unavailable for {role}; pass --role implementer")
        return 0
    assets = core._assets_at(assets_path, validate="providers")
    catalog = core.load_catalog_with_local(core._opt_str(a, "catalog") or core.DEF_CATALOG, assets_path)
    rows = core._sibling_module("orch_selection_history").ranking_rows(core, path)
    module = core._sibling_module("orch_calibration")
    dataset = module.Dataset(core, rows, catalog, assets, now)
    fit = dataset.fit(now)
    coverage = "; ".join(f"{field} {fit.coverage[field]}/{fit.total_items}" for field in ("complexity", "risk", "effort", "quality"))
    print(f"coverage: {coverage}; joint context {fit.known_items}/{fit.total_items}")
    lines, covered_efforts = [], []
    for (model, effort), strata in sorted(fit.rungs.items()):
        by_complexity = {}
        for stratum, counts in sorted(strata.items()):
            estimate = fit.estimate(model, effort, stratum)
            complexity, risk = stratum
            lines.append(f"{core._shown(model, 80)}@{core._shown(effort, 24)} {complexity}/{risk}: "
                         f"n={counts.n}, weight {counts.weight:.1f}; shrunk clean {estimate.rates[0]:.0%}/"
                         f"severe {estimate.rates[1]:.0%}; score {estimate.score:.0%} vs "
                         f"stratum {module.quality(estimate.baseline):.0%}")
            weight, escalated = by_complexity.get(complexity, (0, 0))
            by_complexity[complexity] = weight + counts.weight, escalated + counts.escalated
        covered_efforts.extend(f"{core._shown(model, 80)}@{core._shown(effort, 24)} {cx} ({n} escalated)"
                               for cx, (weight, n) in sorted(by_complexity.items()) if weight >= dataset.options.min_items)
    for line in core._capped(lines):
        print(line)
    for (pool, model), count in sorted(fit.discounts.items(), key=lambda entry: (entry[0][0] or "", entry[0][1])):
        print(f"snapshot discount: {core._shown(pool or 'unknown', 40)}:{core._shown(model, 80)} "
              f"{count} attempt(s) weighted x{module.VERSION_WEIGHT:.2f}")
    print("effort-evidence coverage: " + ("; ".join(core._capped(covered_efforts)) if covered_efforts else "none"))
    if core._opt_bool(a, "check"):
        return walk_forward(core, dataset, rows, assets, catalog, now)
    print(f"ok: calibration {dataset.options.mode}; {fit.total_items} finished attempts")
    return 0


SIBLING_SCORE_MARGIN = 10.0


def _sorted_score_items(scores, effort_order):
    if not isinstance(scores, dict):
        return []
    order = effort_order or {}
    return sorted(
        ((e, v) for e, v in scores.items() if not isinstance(v, bool) and isinstance(v, (int, float))),
        key=lambda item: (order.get(item[0], 99), str(item[0])),
    )


def _sibling_score_pair(model, sibling, effort_order=None):
    scores_s = sibling.get("scores") if isinstance(sibling.get("scores"), dict) else {}
    vals_m = _sorted_score_items(model.get("scores"), effort_order)
    vals_s = _sorted_score_items(scores_s, effort_order)
    best = None
    for effort, value in vals_m:
        other = scores_s.get(effort)
        if isinstance(other, bool) or not isinstance(other, (int, float)):
            continue
        gap = abs(value - other)
        if gap <= SIBLING_SCORE_MARGIN and (best is None or gap < best[0]):
            best = (gap, effort, value, other)
    if best is not None:
        return best
    for em, vm in vals_m:
        for es, vs in vals_s:
            gap = abs(vm - vs)
            if gap <= SIBLING_SCORE_MARGIN and (best is None or gap < best[0]):
                best = (gap, f"{em}/{es}", vm, vs)
    return best


def _model_residuals(fit, module):
    stats = {}
    for (model_id, effort), strata in sorted(fit.rungs.items()):
        total_n = 0
        total_w = 0.0
        weighted_delta = 0.0
        for stratum, counts in sorted(strata.items()):
            if not counts.weight:
                continue
            est = fit.estimate(model_id, effort, stratum)
            total_n += counts.n
            total_w += counts.weight
            weighted_delta += counts.weight * (est.score - module.quality(est.baseline))
        if total_w:
            entry = stats.setdefault(model_id, {"n": 0, "weight": 0.0, "weighted_delta": 0.0, "efforts": {}})
            entry["n"] += total_n
            entry["weight"] += total_w
            entry["weighted_delta"] += weighted_delta
            entry["efforts"][effort] = (total_n, weighted_delta / total_w)
    return stats


def models_history_report(core, a, assets_path):
    path = core._opt_str(a, "ledger") or core.def_ledger(assets_path)
    raw_now = core._opt_str(a, "now")
    now = core.get_now() if raw_now is None else core._ts({"ts": raw_now}, require_offset=True)
    if now is None:
        core._action("pass an ISO timestamp with UTC offset for --now")
        return 1
    assets = core._assets_at(assets_path, validate="providers")
    catalog = core.load_catalog_with_local(core._opt_str(a, "catalog") or core.DEF_CATALOG, assets_path)
    rows = core._sibling_module("orch_selection_history").ranking_rows(core, path)
    module = core._sibling_module("orch_calibration")
    fit = core._sibling_module("orch_calibration_cache").selection_fit(core, module, path, rows, catalog, assets, now)
    residuals = _model_residuals(fit, module)
    models = sorted((m for m in catalog.get("models") or [] if isinstance(m, dict) and m.get("id")), key=lambda m: m["id"])
    lineage_lines, hint_lines = [], []
    for model in models:
        mid = model["id"]
        rep = model.get("replaces")
        if isinstance(rep, str) and rep.strip():
            pred = residuals.get(rep)
            detail = (f"predecessor residual {pred['weighted_delta'] / pred['weight']:+.1%}, n={pred['n']}"
                      if pred else "no predecessor outcomes yet; prior 0.0")
            lineage_lines.append(
                f"lineage: {core._shown(mid, 80)} replaces {core._shown(rep, 80)} "
                f"(discount x{module.VERSION_WEIGHT:.2f}; {detail})"
            )
            continue
        if mid in residuals:
            continue
        family = core.review_family(model)
        if not family:
            continue
        matches = []
        for sibling in models:
            sid = sibling["id"]
            if sid == mid or sid not in residuals or core.review_family(sibling) != family:
                continue
            pair = _sibling_score_pair(model, sibling, core.EFFORT_ORDER)
            if pair is None:
                continue
            gap, effort, score_m, score_s = pair
            sib = residuals[sid]
            matches.append((gap, sid, effort, score_m, score_s, sib["weighted_delta"] / sib["weight"], sib["n"]))
        for _, sid, effort, score_m, score_s, delta, n in sorted(matches):
            hint_lines.append(
                f"sibling hint: {core._shown(mid, 80)} (family {family}, {effort} {score_m:g}) "
                f"near {core._shown(sid, 80)} ({score_s:g}, residual {delta:+.1%}, n={n}); "
                f"non-binding, add replaces: {core._shown(sid, 80)} only if it supersedes it"
            )
    for line in core._capped([*lineage_lines, *hint_lines]):
        print(line)
    print(f"ok: {len(models)} catalog model(s); {len(hint_lines)} sibling hint(s)")
    return 0
