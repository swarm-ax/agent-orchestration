"""Read-only model evidence views and resumable sequential statistics."""

from bisect import bisect_right
from collections import defaultdict
from contextlib import suppress
from datetime import datetime, timezone
from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
import json
from math import isfinite
import os
from pathlib import Path
from statistics import median

_spec = spec_from_file_location("orch_sequential", Path(__file__).with_name("orch_sequential.py"))
_seq = module_from_spec(_spec)
_spec.loader.exec_module(_seq)

_OPEN_E = 10
_OPEN_N = 15
_FORMAT = 6
_SCORES = (1.0, 0.5, 0.0)


class Cell:
    def __init__(self):
        self.raw = _seq.ConfidenceSequence()
        self.residual = _seq.ConfidenceSequence()
        self.loss = _seq.PairedLossEProcess()
        self.down = _seq.BettingSREDetector(0.5)
        self.up = _seq.BettingSREDetector(0.5)
        self.ready = False
        self.last_event = None
        self.counts = [0, 0, 0]
        self.weight = self.total = 0.0
        self.stamp = None

    def update(self, state, stamp, baseline, candidate):
        """Start the rollback detector at the opening crossing."""
        y = _SCORES[state]
        self.counts[state] += 1
        self.raw.update(y)
        residual = (y - baseline + 1.0) / 2.0
        self.residual.update(residual)
        self.down.update(1.0 - residual, stamp)
        self.up.update(residual, stamp)
        if self.ready:
            self.loss.update(y, baseline, candidate)
            if self.loss.rollback_triggered:
                self.loss.restart_on_rollback()
                self.ready = False
                self.last_event = stamp, "model-rollback"
        else:
            self.loss.update(y, baseline, candidate)
            if self.loss.n_since_rollback >= _OPEN_N and self.loss.e_value >= _OPEN_E:
                self.ready = True
                self.loss.sr_log_r = [None] * len(self.loss.etas)
                self.last_event = stamp, "model-open"

    def pack(self):
        return dict(vars(self), raw=self.raw.to_dict(), residual=self.residual.to_dict(),
                    loss=self.loss.to_dict(), down=self.down.to_dict(), up=self.up.to_dict())

    @classmethod
    def unpack(cls, payload):
        cell = cls()
        cell.__dict__.update(payload, raw=_seq.ConfidenceSequence.from_dict(payload["raw"]),
                             residual=_seq.ConfidenceSequence.from_dict(payload["residual"]),
                             loss=_seq.PairedLossEProcess.from_dict(payload["loss"]),
                             down=_seq.BettingSREDetector.from_dict(payload["down"]),
                             up=_seq.BettingSREDetector.from_dict(payload["up"]))
        return cell


def _digest(h, rows):
    for row in rows:
        h.update(json.dumps(row, separators=(",", ":"), allow_nan=False).encode())
        h.update(b"\n")


def _advance(weights, stamp, half_life):
    old_stamp, weight, total = weights
    if old_stamp is not None:
        days = (stamp - old_stamp) / 86400
        factor = 2 ** (-days / half_life)
        weight, total = weight * factor, total * factor
    return weight, total


def _fold(records, options, old):
    cells, strata, offset = {}, {}, 0
    digest = sha256()
    if old and 0 <= old["offset"] <= len(records):
        count = old["offset"]
        _digest(digest, records[:count])
        if old["digest"] == digest.hexdigest():
            cells = {tuple(key): Cell.unpack(value) for key, value in old["cells"]}
            strata = {tuple(key): value for key, value in old["strata"]}
            offset = count
    if not offset:
        digest = sha256()
    appended = records[offset:]
    _digest(digest, appended)
    for stamp, key, epoch, state in appended:
        stratum = key[2:4]
        cell_key = (*key, epoch)
        if cell_key not in cells:
            cells[cell_key] = Cell()
        cell = cells[cell_key]
        weight, total = _advance(strata.get(stratum, (None, 0., 0.)), stamp, options.half_life)
        local_w, local_y = _advance((cell.stamp, cell.weight, cell.total), stamp, options.half_life)
        baseline = (total + 0.5) / (weight + 1.0)
        candidate = (local_y + options.prior * baseline) / (local_w + options.prior)
        cell.update(state, _iso(stamp), baseline, candidate)
        y = _SCORES[state]
        strata[stratum] = stamp, weight + 1.0, total + y
        cell.stamp, cell.weight, cell.total = stamp, local_w + 1.0, local_y + y
    return {
        "offset": len(records), "digest": digest.hexdigest(),
        "cells": [(key, value.pack()) for key, value in cells.items()],
        "strata": list(strata.items()),
    }


def _iso(stamp):
    return datetime.fromtimestamp(stamp, timezone.utc).isoformat()


def _boundaries(core, dataset, rows, canonical, now):
    epochs = defaultdict(list)
    for stamp, identity in dataset.snapshots:
        if stamp <= now:
            epochs[identity].append(stamp)
    for _, row in rows:
        if (row["event"] == "model-snapshot" and isinstance(model := row.get("model"), str) and model
                and (stamp := core._ts(row)) and stamp <= now):
            provider = row.get("provider")
            epochs[provider if isinstance(provider, str) else None, canonical(model)].append(stamp)
    return {key: sorted(set(stamps)) for key, stamps in epochs.items()}


def _epoch(dataset, epochs, provider, model, stamp):
    candidates = [dataset.epochs.get(model)]
    for key in {(provider, model), (None, model)}:
        observed = epochs.get(key, ())
        if pos := bisect_right(observed, stamp):
            candidates.append(observed[pos - 1])
    return max((value for value in candidates if value is not None and value <= stamp), default=None)


def _sequential_observations(dataset, epochs, now, severe):
    records = []
    for sample, reverted in dataset.samples:
        if sample.observed > now or not sample.qualified:
            continue
        state = severe if reverted is not None and reverted <= now else sample.state
        if state is None or sample.soft_value is not None and state != severe:
            continue
        version_at = sample.version_at or sample.started
        epoch = _epoch(dataset, epochs, sample.provider, sample.model, version_at)
        key = sample.model, sample.effort, sample.complexity, sample.risk, sample.provider
        records.append((sample.observed.timestamp(), key, epoch.isoformat() if epoch else None, state))
    return sorted(records, key=lambda record: record[0])


def _usage(core, rows, now):
    observations = defaultdict(list)
    value = core._usage_module()._value
    for _, row in rows:
        if (row["event"] == "usage" and core._entry_role(row) == "implementer"
                and isinstance(run := row.get("run_key"), str)
                and (stamp := core._ts({"ts": row.get("observed_at") or row.get("ts")})) and stamp <= now):
            observed = core._map(row.get("usage"))
            counts = [value(observed, field) for field in ("input_tokens", "output_tokens")]
            duration = value(observed, "duration_ms")
            active = duration / 1000 if duration is not None else None
            observations[run].append((stamp, row.get("model"), sum(counts) if None not in counts else None,
                                      value(observed, "usd"), active))
    return observations


def _telemetry(core, lookup, canonical, attempt, start):
    module = core._usage_module()
    observations = []
    for run in sorted(attempt.worker_runs):
        if not module._runs.key(run):
            return None, None, None
        matches = (entry for source in module.SOURCES
                   for entry in lookup.get(module._run_key(source, run), ())
                   if (start is None or start <= entry[0])
                   and (entry[1] is None or isinstance(entry[1], str) and canonical(entry[1]) == attempt.model))
        if (latest := max(matches, default=None, key=lambda entry: entry[0])) is None:
            return None, None, None
        observations.append(latest[2:])
    return tuple(sum(items) if None not in items else None for items in zip(*observations)) if observations else (None,) * 3


def _model_usage_metrics(core, rows, attempts, canonical, since, now, dataset, epochs):
    result = defaultdict(list)
    lookup = _usage(core, rows, now)
    for attempt in attempts:
        key = (*attempt.rung()[1:], attempt.complexity, attempt.risk, attempt.provider)
        finish = attempt.complete[0] if attempt.complete else attempt.outcome_time()
        if not all(key[:4]) or finish is None or since and finish < since:
            continue
        if attempt.complete and attempt.complete[1].get("outcome") in ("blocked-design", "quota"):
            continue
        start = attempt.dispatch or attempt.start
        epoch = _epoch(dataset, epochs, attempt.provider, attempt.model, now)
        if epoch and (attempt.version_at or start or finish) < epoch:
            continue
        wall = max(0.0, (finish - start).total_seconds()) if start else None
        tokens, usd, active = _telemetry(core, lookup, canonical, attempt, attempt.start)
        result[key].append((wall, attempt.close_reason != "stall", tokens, usd, active, bool(attempt.complete)))
    return result


def _finite(value):
    return value if isfinite(value) else None


def _summary(calibration, fit, key, cell, measured):
    model, effort, complexity, risk, provider = key
    stratum = complexity, risk
    counts = fit.rungs.get((model, effort), {}).get(stratum, calibration.Counts())
    estimate = fit.estimate(model, effort, stratum)
    baseline = calibration.quality(estimate.baseline)
    wall, censored = _seq.kaplan_meier_median((seconds, complete, 1.0) for seconds, complete, *_ in measured if seconds is not None)
    observations = [[row[index] for row in measured if row[index] is not None] for index in (2, 3, 4)]
    tokens, usd, active = [median(values) if values else None for values in observations]
    falling = cell.down.stat >= cell.up.stat
    detector = cell.down if falling else cell.up
    trend = ("down" if falling else "up") if detector.triggered else "steady"
    return {
        "provider": provider, "model": model, "effort": effort, "complexity": complexity, "risk": risk,
        "n": cell.raw.n, "n_eff": counts.weight, "recorded": sum(row[5] for row in measured),
        "derived": sum(not row[5] for row in measured), "quality": estimate.score if counts.n else None,
        "baseline": baseline if counts.n else None, "delta": estimate.score - baseline if counts.n else None,
        "raw_mean": cell.raw.raw_mean, "raw_cs": cell.raw.bounds, "residual_cs": cell.residual.bounds,
        "clean": cell.counts[0], "fixed": cell.counts[1], "severe": cell.counts[2],
        "wall_seconds_median": wall, "wall_censored": censored, "active_seconds_median": active,
        "active_known": len(observations[2]), "tokens_median": tokens, "usd_median": usd,
        "gate": {
            "status": "ready" if cell.ready else "advisory", "e_value": _finite(cell.loss.e_value),
            "rollback_stat": _finite(cell.loss.r_drop), "cycles": cell.loss.rollback_cycles,
            "n_since_rollback": cell.loss.n_since_rollback, "min_n": _OPEN_N, "open_e": _OPEN_E,
        },
        "trend": trend, "change_point": detector.change_point,
    }


def _event_rows(core, rows, epochs, cells, now):
    reader = core._sibling_module("orch_selection_history")
    events = [(stamp.astimezone(timezone.utc).isoformat(), row["event"], row["model"] if isinstance(row.get("model"), str) else "")
              for _, row in rows if row["event"] in reader.MODEL_EVENTS and (stamp := core._ts(row)) and stamp <= now]
    events.extend((stamp.astimezone(timezone.utc).isoformat(), "model-snapshot", model) for (_, model), stamps in epochs.items() for stamp in stamps)
    events.extend((*cell.last_event, _label(key)) for key, cell in cells.items() if cell.last_event)
    return sorted(set(events), reverse=True)


def _label(key):
    model, effort, complexity, risk, *providers = key
    provider = providers[0] if providers else None
    return f"{provider + ':' if provider else ''}{model}@{effort} {complexity}/{risk}"


def _compute(core, rows, catalog, assets, now, since, old):
    calibration = core._sibling_module("orch_calibration")
    reader = core._sibling_module("orch_selection_history")
    evidence = [(pos, row) for pos, row in rows if row["event"] not in reader._MODEL_VIEW_EVENTS]
    cache = core._sibling_module("orch_calibration_cache")
    def view(dataset, attempts):
        return _summarize_models(core, rows, catalog, now, since, old, dataset, attempts)

    return cache.selection_fit(core, calibration, None, evidence, catalog, assets, now, dataset_view=view)


def _summarize_models(core, rows, catalog, now, since, old, dataset, attempts):
    calibration = core._sibling_module("orch_calibration")
    outcomes = core._sibling_module("orch_outcomes")
    canonical = outcomes._outcome_resolver(core, catalog)
    epochs = _boundaries(core, dataset, rows, canonical, now)
    if since is not None:
        dataset.samples = [(sample, rev) for sample, rev in dataset.samples if sample.observed >= since]
    records = _sequential_observations(dataset, epochs, now, calibration.SEVERE)
    try:
        checkpoint = _fold(records, dataset.options, old)
    except (ValueError, KeyError, TypeError, AttributeError, OverflowError):
        checkpoint = _fold(records, dataset.options, None)
    cells = {}
    for key, payload in checkpoint["cells"]:
        model, _, _, _, provider, epoch = key
        current = _epoch(dataset, epochs, provider, model, now)
        if epoch == (current.isoformat() if current else None):
            cells[tuple(key[:5])] = Cell.unpack(payload)
    fit = dataset.fit(now)
    measured = _model_usage_metrics(core, rows, attempts, canonical, since, now, dataset, epochs)
    summaries = [_summary(calibration, fit, key, cells.get(key) or Cell(), measured.get(key, ()))
                 for key in sorted(cells.keys() | measured.keys(), key=lambda key: (*key[:4], key[4] or ""))]
    events = _event_rows(core, rows, epochs, cells, now)
    lineage = (core._sibling_module("orch_calibration_report").model_lineage_lines(core, catalog, calibration, fit)
               if summaries else [])
    return checkpoint, summaries, events, lineage


def _read_model_checkpoint(path):
    with suppress(OSError, ValueError, RecursionError):
        with open(path, encoding="utf-8") as stream:
            payload = json.load(stream)
            if isinstance(payload, dict):
                return payload
    return {}


def _load(core, args, path, catalog, assets, now, since):
    """Load the model view, replaying failures before checks on timestamp ties."""
    reader = core._sibling_module("orch_selection_history")
    writable = not getattr(args, "_read_only_query", False)
    cache_path = os.path.realpath(path) + ".model-views-cache.json"
    key = sha256(json.dumps((_FORMAT, catalog, assets, since), sort_keys=True, default=str).encode()).hexdigest()
    enabled = os.getenv("AO_LEDGER_CACHE") != "0"
    old = _read_model_checkpoint(cache_path) if enabled else {}
    identity = reader.ranking_rows(core, path, model_views=True, identity_only=True) if enabled else None
    query = [identity, now.isoformat(), since.isoformat() if since else None] if identity else None
    if old.get("key") == key and query is not None and old.get("query") == query:
        result = old.get("result")
        if isinstance(result, list) and len(result) == 4:
            return result
    rows = reader.ranking_rows(core, path, model_views=True, cache_writes=writable, strict=True)
    checkpoint, *result = _compute(core, rows, catalog, assets, now, since,
                                   old.get("checkpoint") if old.get("key") == key else None)
    backlog = reader.ranking_rows(core, path, backlog=True, cache_writes=writable, strict=True)
    capability_rows = (row for source, events in ((backlog, ("failure", "friction")), (rows, ("dispatch-check",)))
                       for _, row in source if row["event"] in events)
    state = core._sibling_module("orch_capabilities").capability_state(capability_rows, as_of=now)
    result.append([state[key] for key in sorted(state)])
    if enabled and writable and (rows or backlog):
        if identity != reader.ranking_rows(core, path, model_views=True, identity_only=True):
            query = None
        with suppress(OSError):
            core._atomic_text(cache_path, json.dumps(
                {"key": key, "query": query, "checkpoint": checkpoint, "result": result},
                allow_nan=False, separators=(",", ":")) + "\n", mode=0o600)
    return result


def board_model_event_lines(core, args, events):
    command = core._orch_command(args, "history", "--models", preserve=("assets", "ledger", "now"))
    return [f"models: {kind.removeprefix('model-')} {core._shown(model, 60)} | {command}" for _, kind, model in events[:2]]


def _board_lines(core, args, rows, events, now):
    display = core._sibling_module("orch_board_display")
    cutoff = display.model_event_cutoff(now).isoformat()
    lines = board_model_event_lines(core, args, [event for event in events if event[0] >= cutoff])
    movers = sorted((row for row in rows if row["delta"] is not None), key=lambda row: row["delta"])
    if movers:
        for label, row in [("top", movers[-1]), *([("bottom", movers[0])] if len(movers) > 1 else [])]:
            lines.append(f"models: {label} {_row_label(row)} | Δ {row['delta']:+.1%}")
    if rows:
        lines.append(f"models: {len(rows)} strata | {sum(row['gate']['status'] == 'ready' for row in rows)} ready")
    return lines


def _row_label(row):
    return _label(tuple(row[field] for field in ("model", "effort", "complexity", "risk", "provider")))


def _history_line(row):
    def fmt(value, spec=".2f"):
        return "-" if value is None else format(value, spec)

    low, high = row["raw_cs"]
    gate = row["gate"]
    wall = fmt(row["wall_seconds_median"])
    if row["wall_censored"]:
        wall = "≥" + wall
    glyph = {"up": "↗", "down": "↘", "steady": "→"}[row["trend"]]
    return (f"{_row_label(row)} | n={row['n']} (eff {row['n_eff']:.2f}, {row['recorded']} recorded, "
            f"{row['derived']} derived) | q={fmt(row['quality'], '.1%')} Δ={fmt(row['delta'], '+.1%')} | "
            f"raw={fmt(row['raw_mean'], '.1%')} [{low:.1%}, {high:.1%}] "
            f"(clean/fixed/severe {row['clean']}/{row['fixed']}/{row['severe']}) "
            f"{glyph} | wall {wall}s "
            f"active {fmt(row['active_seconds_median'])}s ({row['active_known']}/{row['recorded'] + row['derived']}) "
            f"tokens {fmt(row['tokens_median'], '.0f')} USD {fmt(row['usd_median'], '.4f')} | "
            f"{gate['status']} (n={gate['n_since_rollback']}/{gate['min_n']}, "
            f"e={fmt(gate['e_value'])}/{gate['open_e']}, cycles={gate['cycles']})")


def _empty_rows(core, rows, catalog, complexity, risk):
    present = {(row["model"], row["effort"], row["complexity"], row["risk"]) for row in rows}
    for model in catalog.get("models", ()):
        for effort in sorted(set(core.EFFORT_ORDER) & core._map(model.get("scores")).keys()):
            for tier in (complexity,) if complexity else core.TIER:
                for level in (risk,) if risk else ("low", "medium", "high"):
                    if (model["id"], effort, tier, level) not in present:
                        yield {"model": model["id"], "effort": effort, "complexity": tier, "risk": level,
                               "provider": None, "n": 0}


def model_report(core, args, assets_path):
    path = core._opt_str(args, "ledger") or core.def_ledger(assets_path)
    stamp = core._opt_str(args, "now")
    now = core.get_now() if stamp is None else core._ts({"ts": stamp}, require_offset=True)
    since_arg = core._opt_str(args, "since")
    since = core._ts({"ts": since_arg}, require_offset=True) if since_arg else None
    if now is None or since_arg and since is None:
        core._action("pass ISO timestamps with UTC offsets for --now and --since")
        return 1
    role = core._opt_str(args, "role")
    if role not in (None, "implementer"):
        core._action("use --role implementer with --models; use history --by model,effort for other roles")
        return 1
    now = now.astimezone(timezone.utc)
    complexity, risk = core._opt_str(args, "complexity"), core._opt_str(args, "risk")
    assets = core._assets_at(assets_path)
    catalog = core.load_catalog_with_local(core._opt_str(args, "catalog") or core.DEF_CATALOG, assets_path)
    try:
        rows, events, lineage, capabilities = _load(core, args, path, catalog, assets, now, since)
    except OSError:
        core._action("restore read access to the ledger and rerun with --models")
        return 1
    rows = [row for row in rows if (not complexity or complexity == row["complexity"]) and (not risk or risk == row["risk"])]
    omnibus = _finite(_seq.global_e_value(float("inf") if row["gate"]["e_value"] is None else row["gate"]["e_value"]
                                     for row in rows if row["n"]))
    empty = list(_empty_rows(core, rows, catalog, complexity, risk)) if core._opt_bool(args, "all") else []
    if capabilities and not core._opt_bool(args, "json"):
        print(f"advisory: {capabilities[0]['advisory']}")
    if core._opt_bool(args, "json"):
        print(json.dumps({"schema": 1, "as_of": now.isoformat(), "global_e_value": omnibus, "strata": rows,
                          "empty_strata": empty, "events": [{"ts": ts, "kind": kind, "model": model}
                                                           for ts, kind, model in events],
                          **({"capabilities": capabilities} if capabilities else {})}, allow_nan=False))
    elif args.cmd == "board":
        for line in _board_lines(core, args, rows, events, now):
            print(line)
        if empty:
            print(f"models: {len(empty)} empty strata | run history --models --all to list them")
    else:
        lines = [_history_line(row) for row in rows]
        if core._FULL:
            lines = [f"{line} | residual CS={row['residual_cs']} | change point={row['change_point'] or '-'}"
                     for line, row in zip(lines, rows)]
        for line in core._capped([*lines, *lineage, *(f"{_row_label(row)} | n=0" for row in empty)]):
            print(line)
    return 0
