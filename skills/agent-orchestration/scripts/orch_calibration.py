"""Estimate implementer quality from outcome residuals."""

import re
from collections import defaultdict
from dataclasses import dataclass, replace
from datetime import date, datetime, time, timedelta, timezone
from heapq import heappop, heappush


MODES = ("off", "advisory", "auto", "on")
CROSS_COST = ("surcharge", "never", "free")
BASELINE_WEIGHT = 5
VERSION_WEIGHT = .30
ADVISORY_PREFIX = "note: calibration "
SNAPSHOT_DATE = re.compile(r"-(\d{4}-?\d{2}-?\d{2})$")
CLEAN, FIXED, SEVERE = range(3)
RISKS = ("low", "medium", "high")


def _number(lo, hi):
    return lambda value: type(value) in (int, float) and lo <= value <= hi


def _positive(value):
    return type(value) in (int, float) and 0 < value < float("inf")


def _calibration_selectors(value):
    return isinstance(value, list) and all(isinstance(x, str) and x.strip() and x.isprintable() for x in value)


@dataclass(frozen=True)
class CalibrationSettings:
    mode: str
    prior: float
    half_life: float
    scale: float
    max_points: float
    margin: float
    total_cap: float
    coverage: float
    cross_cost: str
    surcharge: float
    exclude: tuple
    min_items: int
    unreviewed_ok_weight: float = .5

    @property
    def emergency_margin(self):
        return self.margin + {"surcharge": self.surcharge, "never": float("inf"), "free": 0}[self.cross_cost]


def _calibration_settings_fields(core, assets):
    # Attribute, key, configured value, default, validator, validation message.
    return (
        ("mode", "selection.calibration", core._preference(assets, "selection.calibration"),
         "advisory", MODES.__contains__, "off, advisory, auto, or on"),
        ("prior", "selection.calibration_prior_weight", core._preference(assets, "selection.calibration_prior_weight"),
         10, _positive, "positive number"),
        ("half_life", "selection.calibration_half_life_days", core._preference(assets, "selection.calibration_half_life_days"),
         30, _positive, "positive days"),
        ("scale", "selection.calibration_scale_per_pct", core._preference(assets, "selection.calibration_scale_per_pct"),
         .20, _positive, "positive points per percentage point"),
        ("max_points", "selection.calibration_max_points", core._preference(assets, "selection.calibration_max_points"),
         5, _number(0, 15), "number from 0 to 15"),
        ("margin", "selection.tie_margin", core._preference(assets, "selection.tie_margin"),
         1, _number(0, 5), "number from 0 to 5"),
        ("total_cap", "selection.total_max_points", core._preference(assets, "selection.total_max_points"),
         7, _number(0, 20), "number from 0 to 20"),
        ("coverage", "selection.min_coverage", core._preference(assets, "selection.min_coverage"),
         .60, _number(0, 1), "ratio from 0 to 1"),
        ("cross_cost", "selection.calibration_cross_cost", core._preference(assets, "selection.calibration_cross_cost"),
         "surcharge", CROSS_COST.__contains__, "surcharge, never, or free"),
        ("surcharge", "selection.calibration_emergency_surcharge", core._preference(assets, "selection.calibration_emergency_surcharge"),
         2, _number(0, 5), "number from 0 to 5"),
        ("exclude", "selection.calibration_exclude", core._preference(assets, "selection.calibration_exclude"),
         (), _calibration_selectors, "list of model or provider:model selectors"),
        ("unreviewed_ok_weight", "selection.calibration_unreviewed_ok_weight",
         core._preference(assets, "selection.calibration_unreviewed_ok_weight"),
         .5, _number(0, 1), "ratio from 0 to 1"),
    )


def calibration_preference_fields(core, assets):
    return [(key, value, valid, expected) for _, key, value, _, valid, expected in _calibration_settings_fields(core, assets)]


def calibration_settings(core, assets):
    fallback = {
        "mode": "off" if core._preference(assets, "select.measured_cost.enabled") is False else None,
        "half_life": core._preference(assets, "select.measured_cost.window_days"),
        "margin": core._preference(assets, "select.tie_margin"),
    }
    values = {}
    for attribute, _, value, default, valid, _ in _calibration_settings_fields(core, assets):
        if value is None:
            value = fallback.get(attribute)
        values[attribute] = value if valid(value) else default
    values["exclude"] = tuple(values["exclude"])
    minimum = core._preference(assets, "select.measured_cost.min_items")
    return CalibrationSettings(**values, min_items=minimum if core._POSITIVE_INT(minimum) else 5)


def epoch_date(value):
    if isinstance(value, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        try:
            return datetime.combine(date.fromisoformat(value), time.min, timezone.utc)
        except ValueError:
            pass
    return None


def _dated_snapshot(raw):
    if isinstance(raw, str) and (match := SNAPSHOT_DATE.search(raw)):
        digits = match[1].replace("-", "")
        if epoch_date(f"{digits[:4]}-{digits[4:6]}-{digits[6:]}"):
            return digits
    return None


@dataclass(frozen=True)
class Sample:
    observed: datetime
    started: datetime
    provider: str | None
    model: str | None
    effort: str | None
    complexity: str | None
    risk: str | None
    state: int | None
    rounds: int | None
    escalated: bool
    version_at: datetime | None = None
    weight_factor: float = 1.0
    soft_value: float | None = None

    @property
    def stratum(self):
        return self.complexity, self.risk

    @property
    def qualified(self):
        return bool(self.model and self.effort and self.complexity and self.risk)


def _is_unreviewed_ok(attempt, rounds, result, away):
    completed = attempt.complete[1] if attempt.complete else {}
    return (
        not rounds
        and result == "ok"
        and not away
        and not attempt.rework
        and attempt.close_reason != "stall"
        and completed.get("failure_class") not in ("regression", "design-gap", "context-cap")
        and attempt.risk in ("low", "medium")
    )


def _classification(outcomes, core, attempt, rounds, result, away, *, unreviewed_ok_weight=0.0):
    completed = attempt.complete[1] if attempt.complete else {}
    if result in ("failed", "stall", "incomplete", "rework") or attempt.rework or away or attempt.close_reason == "stall":
        return SEVERE
    if completed.get("failure_class") in ("regression", "design-gap", "context-cap"):
        return SEVERE
    if rounds and (result == "ok" or attempt.close_reason == "review"):
        review = core._sibling_module("orch_review_rounds")
        first_clean = outcomes._first_round_clean(rounds, review.REVIEW_BLOCKING_CLASSES, review.REVIEW_RESULTS)
        if first_clean:
            return FIXED if any(row.get("red_ci") is True for row in rounds[0]) else CLEAN
        if first_clean == 0:
            return FIXED
    if unreviewed_ok_weight > 0 and _is_unreviewed_ok(attempt, rounds, result, away):
        return FIXED
    return None


def _samples(core, outcomes, attempts, unreviewed_ok_weight=0.0):
    for attempt in attempts:
        result = attempt.complete[1].get("outcome") if attempt.complete else None
        if result in ("blocked-design", "quota"):
            continue
        reviews = sorted(attempt.reviews.values(), key=lambda review: review[0])
        rounds = outcomes._implementation_rounds(reviews)
        away = any(target[1] is not None and target != attempt.rung() for target in attempt.escalations)
        state = _classification(outcomes, core, attempt, rounds, result, away,
                                unreviewed_ok_weight=unreviewed_ok_weight)
        if not attempt.complete and attempt.close_reason not in ("review", "stall") and not away:
            continue
        finished = attempt.outcome_time() or (attempt.activity if state == SEVERE else None)
        if finished is None:
            continue
        unreviewed_ok = (
            state == FIXED
            and unreviewed_ok_weight > 0
            and _is_unreviewed_ok(attempt, rounds, result, away)
        )
        observed = max(finished, attempt.evidence_at or finished,
                       attempt.complete[0] if attempt.complete else finished,
                       reviews[-1][0] if reviews else finished)
        sample = Sample(observed, attempt.dispatch or attempt.start or finished,
                        attempt.provider, attempt.model, attempt.effort,
                        attempt.complexity if attempt.complexity in core.TIER else None,
                        attempt.risk if attempt.risk in RISKS else None, state,
                        max(0, len(rounds) - 1) if rounds else None, bool(attempt.escalations), attempt.version_at,
                        weight_factor=unreviewed_ok_weight if unreviewed_ok else 1.0,
                        soft_value=0.75 if unreviewed_ok else None)
        yield attempt.item, finished, sample


def _assign_causal_soft_values(samples, revisions):
    """Assign causal pseudo-scores to unreviewed ok samples from prior reviewed non-severe attempts."""
    if not any(sample.soft_value is not None for _, _, sample in samples):
        return [(sample, revisions.get(i)) for i, (_, _, sample) in enumerate(samples)]
    result = [None] * len(samples)
    by_time = defaultdict(list)
    for i, (_, _, sample) in enumerate(samples):
        by_time[sample.observed].append(i)
    clean_counts = defaultdict(int)
    nonsevere_counts = defaultdict(int)
    pending_reverts = []
    for stamp in sorted(by_time):
        if pending_reverts:
            remaining = []
            for rev_ts, stratum, is_clean in pending_reverts:
                if rev_ts < stamp:
                    nonsevere_counts[stratum] -= 1
                    clean_counts[stratum] -= is_clean
                else:
                    remaining.append((rev_ts, stratum, is_clean))
            pending_reverts = remaining
        batch = by_time[stamp]
        for i in batch:
            sample = samples[i][2]
            rev = revisions.get(i)
            if sample.soft_value is not None:
                if sample.complexity and sample.risk and nonsevere_counts[sample.stratum]:
                    p_clean = clean_counts[sample.stratum] / nonsevere_counts[sample.stratum]
                else:
                    p_clean = 0.5
                sample = replace(sample, soft_value=0.5 + 0.5 * p_clean)
            result[i] = (sample, rev)
        for i in batch:
            sample = samples[i][2]
            rev = revisions.get(i)
            if sample.soft_value is None and sample.state in (CLEAN, FIXED) and sample.complexity and sample.risk:
                is_clean = int(sample.state == CLEAN)
                if rev is not None and rev < stamp:
                    continue
                nonsevere_counts[sample.stratum] += 1
                clean_counts[sample.stratum] += is_clean
                if rev is not None:
                    pending_reverts.append((rev, sample.stratum, is_clean))
    return result


def _snapshot_boundaries(core, outcomes, canonical, rows):
    events = []
    for pos, row in rows:
        verified = (row["event"] == "select" and row.get("verified") is not False
                    or row["event"] == "dispatch-check" and row.get("result") == "ok")
        if verified and (snapshot := _dated_snapshot(row.get("executed_model"))) and (stamp := core._ts(row)):
            provider, model, _ = outcomes._outcome_identity(core, canonical, row)
            if provider and model:
                events.append((stamp, pos, (provider, model), snapshot))
    previous, boundaries = {}, []
    for stamp, _, key, snapshot in sorted(events):
        if key in previous and previous[key] != snapshot:
            boundaries.append((stamp, key))
        previous[key] = snapshot
    return boundaries


class Dataset:
    def __init__(self, core, rows, catalog, assets, now, *, attempts=None):
        outcomes = core._sibling_module("orch_outcomes")
        self.options = calibration_settings(core, assets)
        self.models = {model["id"]: model for model in catalog.get("models", ())}
        self.epochs = {model_id: epoch for model_id, model in self.models.items()
                       if (epoch := epoch_date(model.get("prior_epoch")))}
        canonical = outcomes._outcome_resolver(core, catalog)
        aliases = core._repo_aliases(assets)
        evidence = outcomes.Evidence(core, aliases, canonical, rows, now, outcomes._continuation_hours(core, assets))
        if attempts is not None:
            attempts.extend(evidence.attempts)
        samples = list(_samples(core, outcomes, evidence.attempts,
                                unreviewed_ok_weight=self.options.unreviewed_ok_weight))
        reverts = defaultdict(list)
        for _, row in rows:
            if row["event"] == "revert" and (stamp := core._ts(row)) and stamp <= now:
                if item := outcomes._item(core, aliases, row):
                    reverts[item].append(stamp)
        # Attribute a revert to the latest finished attempt on that item.
        revisions = {}
        for index in sorted(range(len(samples)), key=lambda i: (samples[i][1], i), reverse=True):
            item, finish, _ = samples[index]
            for stamp in tuple(reverts.get(item, ())):
                if timedelta(0) <= stamp - finish <= timedelta(days=14):
                    revisions[index] = min(revisions.get(index, stamp), stamp)
                    reverts[item].remove(stamp)
        self.samples = _assign_causal_soft_values(samples, revisions)
        self.snapshots = _snapshot_boundaries(core, outcomes, canonical, rows)

    def fit(self, now, *, strict=False):
        boundaries = {}
        for stamp, key in self.snapshots:
            if stamp < now or (stamp == now and not strict):
                boundaries[key] = stamp
        fit = Fit(self, boundaries, now)
        for sample, rev in self.samples:
            if sample.observed > now or (strict and sample.observed == now):
                continue
            reverted = rev is not None and (rev < now or (rev == now and not strict))
            if reverted:
                sample = replace(sample, state=SEVERE, weight_factor=1.0, soft_value=None)
            fit.add(sample)
        return fit


_REANCHOR_HALF_LIVES = 256.0


@dataclass(slots=True)
class _FoldEntry:
    sample: Sample
    reverted: bool
    discounted: bool
    scaled_w: float
    added: bool = False
    key: tuple | None = None


@dataclass
class Counts:
    weight: float = 0
    clean: float = 0
    severe: float = 0
    round_weight: float = 0
    rounds: float = 0
    n: int = 0
    escalated: int = 0

    def _delta(self, sample, weight, *, reverted=False):
        effective = weight if reverted else weight * sample.weight_factor
        if reverted:
            clean = 0.0
            severe = effective
        elif sample.soft_value is not None:
            p_clean = max(0., min(1., 2. * (sample.soft_value - .5)))
            clean = effective * p_clean
            severe = 0.0
        else:
            clean = effective * (sample.state == CLEAN)
            severe = effective * (sample.state == SEVERE)
        if sample.rounds is not None:
            return effective, clean, severe, effective, effective * sample.rounds
        return effective, clean, severe, 0.0, 0.0

    def add(self, sample, weight):
        dw, dc, ds, drw, dr = self._delta(sample, weight)
        self.weight += dw
        self.clean += dc
        self.severe += ds
        self.round_weight += drw
        self.rounds += dr
        self.n += 1
        self.escalated += sample.escalated

    def replace(self, sample, old_weight, old_reverted, new_weight, new_reverted):
        ow, oc, os_, orw, or_ = self._delta(sample, old_weight, reverted=old_reverted)
        nw, nc, ns, nrw, nr = self._delta(sample, new_weight, reverted=new_reverted)
        self.weight = max(0., self.weight - ow + nw)
        self.clean = max(0., self.clean - oc + nc)
        self.severe = max(0., self.severe - os_ + ns)
        self.round_weight = max(0., self.round_weight - orw + nrw)
        self.rounds = max(0., self.rounds - or_ + nr)

    def scale(self, factor):
        self.weight *= factor
        self.clean *= factor
        self.severe *= factor
        self.round_weight *= factor
        self.rounds *= factor

    def rates(self, prior, weight=0):
        denom = self.weight + weight
        clean, severe, rounds = prior
        return (
            (self.clean + weight * clean) / denom if denom else clean,
            (self.severe + weight * severe) / denom if denom else severe,
            (self.rounds + weight * rounds) / (self.round_weight + weight) if self.round_weight + weight else rounds,
        )


@dataclass(frozen=True)
class Estimate:
    n: int
    weight: float
    raw: tuple
    rates: tuple
    baseline: tuple
    secondary: tuple
    lineage_from: str | None = None

    @property
    def score(self):
        return quality(self.rates)


def quality(rates):
    return .5 * (1 + rates[0] - rates[1])


def _probability_rates(clean, severe, rounds):
    # Preserve clean - severe while projecting the residual estimate into the three-state simplex.
    difference = min(1., max(-1., clean - severe))
    mass = min(1., max(abs(difference), clean + severe))
    return (mass + difference) / 2, (mass - difference) / 2, max(0., rounds)


class Fit:
    def __init__(self, dataset, boundaries, now):
        self.dataset = dataset
        self.now = now
        self.boundaries = boundaries
        self.discounts = defaultdict(int)
        self.total = Counts()
        self.strata = defaultdict(Counts)
        self.rungs = defaultdict(lambda: defaultdict(Counts))
        self.coverage = defaultdict(int)
        self.total_items = 0
        self.known_items = 0
        self._scale = 1.0

    def add(self, sample):
        self.total_items += 1
        for label, known in (("complexity", sample.complexity), ("risk", sample.risk), ("effort", sample.effort),
                             ("quality", sample.state is not None)):
            self.coverage[label] += bool(known)
        self.known_items += bool(sample.effort and sample.complexity and sample.risk)
        if not sample.qualified or sample.state is None:
            return
        age = (self.now - sample.observed).total_seconds() / 86400
        weight = 2 ** (-age / self.dataset.options.half_life)
        key = sample.provider, sample.model
        observed_epoch = self.boundaries.get(key)
        catalog_epoch = self.dataset.epochs.get(sample.model)
        version_at = sample.version_at or sample.started
        if any(version_at < epoch <= self.now for epoch in (observed_epoch, catalog_epoch) if epoch):
            self.discounts[key] += 1
            weight *= VERSION_WEIGHT
        self.total.add(sample, weight)
        self.strata[sample.stratum].add(sample, weight)
        self.rungs[sample.model, sample.effort][sample.stratum].add(sample, weight)

    @property
    def covered(self):
        return not self.total_items or self.known_items / self.total_items >= self.dataset.options.coverage

    def baseline(self, stratum):
        scale = self._scale
        weight = BASELINE_WEIGHT if scale == 1. else BASELINE_WEIGHT / scale
        return self.strata.get(stratum, Counts()).rates(self.total.rates((0., 0., 0.)), weight)

    def _lineage_prior(self, model, effort, stratum):
        entry = self.dataset.models.get(model, {})
        pred = entry.get("replaces")
        if not isinstance(pred, str) or not pred.strip() or pred == model or pred not in self.dataset.models:
            return (0., 0., 0.), None
        old_cells = self.rungs.get((pred, effort), {})
        if not old_cells:
            return (0., 0., 0.), None
        scale = self._scale
        old_res, old_w = [0., 0., 0.], [0., 0., 0.]
        for cell, counts in old_cells.items():
            if cell[0] != stratum[0]:
                continue
            anchor = self.baseline(cell)
            for i, (total, weight) in enumerate(zip((counts.clean, counts.severe, counts.rounds),
                                                    (counts.weight, counts.weight, counts.round_weight))):
                if scale == 1.:
                    old_res[i] += total - weight * anchor[i]
                    old_w[i] += weight
                else:
                    old_res[i] += (total - weight * anchor[i]) * scale
                    old_w[i] += weight * scale
        if not any(old_w):
            return (0., 0., 0.), None
        k_old = self.dataset.options.prior
        old_entry = self.dataset.models.get(pred, {})
        if old_entry.get("confidence") == "low" or old_entry.get("rating") == "estimated":
            k_old = max(1., k_old / 2)
        return tuple(VERSION_WEIGHT * (old_res[i] / (k_old + old_w[i])) for i in range(3)), pred

    def estimate(self, model, effort, stratum):
        options = self.dataset.options
        scale = self._scale
        baseline = self.baseline(stratum)
        cells = self.rungs.get((model, effort), {})
        k = options.prior
        entry = self.dataset.models.get(model, {})
        if entry.get("confidence") == "low" or entry.get("rating") == "estimated":
            k = max(1., k / 2)
        prior, lineage_from = self._lineage_prior(model, effort, stratum)
        residuals = [[0., 0., 0.], [0., 0., 0.]]
        weights = [[0., 0., 0.], [0., 0., 0.]]
        local = Counts()
        for cell, counts in cells.items():
            level = int(cell[0] == stratum[0])
            anchor = self.baseline(cell)
            for i, (total, weight) in enumerate(zip((counts.clean, counts.severe, counts.rounds),
                                                    (counts.weight, counts.weight, counts.round_weight))):
                if scale == 1.:
                    residuals[level][i] += total - weight * anchor[i]
                    weights[level][i] += weight
                else:
                    residuals[level][i] += (total - weight * anchor[i]) * scale
                    weights[level][i] += weight * scale
            if level:
                local.n += counts.n
                local.weight += counts.weight
                local.clean += counts.clean
                local.severe += counts.severe
        if scale != 1.:
            local.weight *= scale
            local.clean *= scale
            local.severe *= scale
        delta = [(residuals[1][i] + k * ((residuals[0][i] + k * prior[i]) / (k + weights[0][i]))) / (k + weights[1][i])
                 for i in range(3)]
        rates = (_probability_rates(*(value + change for value, change in zip(baseline, delta)))
                 if (cells or lineage_from is not None) else baseline)
        secondary_rates = rates if local.weight >= options.min_items else baseline
        secondary = (round(secondary_rates[2] / .05), round(secondary_rates[1] / .02))
        return Estimate(local.n, local.weight, local.rates(baseline), rates, baseline, secondary, lineage_from)


class IncrementalFold:
    """Chronological strict left fold over a Dataset.

    At each non-decreasing cutoff ``stamp``, ``advance(stamp)`` returns a
    ``Fit`` whose ``covered``, ``discounts``, and ``estimate(...)`` match
    ``dataset.fit(stamp, strict=True)``. Raw count maps stay scaled to the
    internal reference timestamp; query through ``estimate(...)``.
    """

    def __init__(self, dataset):
        self.dataset = dataset
        self.half_life = dataset.options.half_life
        self.boundaries = {}
        self.fit = Fit(dataset, self.boundaries, None)
        self._ref = None
        self._now = None
        self._seq = 0
        self._samples = sorted(dataset.samples, key=lambda pair: pair[0].observed)
        self._sample_pos = 0
        self._snapshots = dataset.snapshots
        self._snapshot_pos = 0
        self._pending_reverts = []
        self._pending_catalog = []
        self._undiscounted_by_key = defaultdict(list)
        self._mutable = []

    def _ensure_ref(self, stamp):
        if self._ref is None:
            self._ref = stamp
            return
        elapsed_hl = (stamp - self._ref).total_seconds() / 86400 / self.half_life
        if elapsed_hl > _REANCHOR_HALF_LIVES:
            factor = 2 ** (-elapsed_hl)
            self.fit.total.scale(factor)
            for counts in self.fit.strata.values():
                counts.scale(factor)
            for cells in self.fit.rungs.values():
                for counts in cells.values():
                    counts.scale(factor)
            if self._mutable:
                kept = []
                for entry in self._mutable:
                    entry.scaled_w *= factor
                    if (entry.added and not entry.discounted) or not entry.reverted:
                        kept.append(entry)
                self._mutable = kept
            self._ref = stamp

    def _add_to_counts(self, entry, stamp):
        sample = entry.sample
        key = sample.provider, sample.model
        version_at = sample.version_at or sample.started
        observed_epoch = self.boundaries.get(key)
        catalog_epoch = self.dataset.epochs.get(sample.model)
        discounted = bool(
            (observed_epoch is not None and version_at < observed_epoch)
            or (catalog_epoch is not None and version_at < catalog_epoch <= stamp)
        )
        if discounted:
            self.fit.discounts[key] += 1
        age_hl = (sample.observed - self._ref).total_seconds() / 86400 / self.half_life
        scaled_w = 2 ** age_hl if age_hl else 1.0
        weight = scaled_w * VERSION_WEIGHT if discounted else scaled_w
        eff_sample = (replace(sample, state=SEVERE, weight_factor=1.0, soft_value=None)
                      if entry.reverted else sample)
        self.fit.total.add(eff_sample, weight)
        self.fit.strata[sample.stratum].add(eff_sample, weight)
        self.fit.rungs[sample.model, sample.effort][sample.stratum].add(eff_sample, weight)
        entry.scaled_w = scaled_w
        entry.discounted = discounted
        entry.added = True
        entry.key = key
        if not discounted:
            self._seq += 1
            heappush(self._undiscounted_by_key[key], (version_at, self._seq, entry))
            if catalog_epoch is not None and version_at < catalog_epoch:
                self._seq += 1
                heappush(self._pending_catalog, (catalog_epoch, self._seq, entry))

    def _replace_in_counts(self, entry, old_w, old_rev, new_w, new_rev):
        sample = entry.sample
        self.fit.total.replace(sample, old_w, old_rev, new_w, new_rev)
        self.fit.strata[sample.stratum].replace(sample, old_w, old_rev, new_w, new_rev)
        self.fit.rungs[sample.model, sample.effort][sample.stratum].replace(sample, old_w, old_rev, new_w, new_rev)

    def _apply_discount(self, entry):
        if entry.discounted or not entry.added:
            return
        old_w = entry.scaled_w
        new_w = old_w * VERSION_WEIGHT
        self._replace_in_counts(entry, old_w, entry.reverted, new_w, entry.reverted)
        entry.discounted = True
        self.fit.discounts[entry.key] += 1

    def _discount_before(self, key, boundary):
        heap = self._undiscounted_by_key.get(key)
        while heap and heap[0][0] < boundary:
            _, _, entry = heappop(heap)
            self._apply_discount(entry)

    def _apply_revert(self, entry, stamp):
        if entry.reverted:
            return
        entry.reverted = True
        if entry.sample.state is None:
            self.fit.coverage["quality"] += 1
            if entry.sample.qualified:
                self._add_to_counts(entry, stamp)
            return
        old_w = entry.scaled_w * VERSION_WEIGHT if entry.discounted else entry.scaled_w
        self._replace_in_counts(entry, old_w, False, old_w, True)

    def _add_sample(self, sample, rev, stamp):
        fit = self.fit
        fit.total_items += 1
        for label, known in (("complexity", sample.complexity), ("risk", sample.risk), ("effort", sample.effort)):
            fit.coverage[label] += bool(known)
        fit.known_items += bool(sample.effort and sample.complexity and sample.risk)
        reverted = rev is not None and rev < stamp
        eff_state = SEVERE if reverted else sample.state
        fit.coverage["quality"] += bool(eff_state is not None)
        pending_rev = not reverted and rev is not None
        if not sample.qualified:
            if sample.state is None and pending_rev:
                entry = _FoldEntry(sample, False, False, 0.0)
                self._seq += 1
                heappush(self._pending_reverts, (rev, self._seq, entry))
            return
        entry = _FoldEntry(sample, reverted, False, 0.0)
        if eff_state is not None:
            self._add_to_counts(entry, stamp)
        if pending_rev:
            self._seq += 1
            heappush(self._pending_reverts, (rev, self._seq, entry))
        if (entry.added and not entry.discounted) or pending_rev:
            self._mutable.append(entry)

    def advance(self, stamp):
        if self._now is not None:
            if stamp < self._now:
                raise ValueError("IncrementalFold.advance requires non-decreasing timestamps")
            if stamp == self._now:
                return self.fit
        self._ensure_ref(stamp)
        self._now = stamp
        while self._snapshot_pos < len(self._snapshots) and self._snapshots[self._snapshot_pos][0] < stamp:
            b_stamp, key = self._snapshots[self._snapshot_pos]
            self._snapshot_pos += 1
            self.boundaries[key] = b_stamp
            self._discount_before(key, b_stamp)
        while self._pending_catalog and self._pending_catalog[0][0] <= stamp:
            _, _, entry = heappop(self._pending_catalog)
            self._apply_discount(entry)
        while self._pending_reverts and self._pending_reverts[0][0] < stamp:
            _, _, entry = heappop(self._pending_reverts)
            self._apply_revert(entry, stamp)
        while self._sample_pos < len(self._samples) and self._samples[self._sample_pos][0].observed < stamp:
            sample, rev = self._samples[self._sample_pos]
            self._sample_pos += 1
            self._add_sample(sample, rev, stamp)
        self.fit.now = stamp
        age_hl = (stamp - self._ref).total_seconds() / 86400 / self.half_life
        self.fit._scale = 2 ** (-age_hl) if age_hl else 1.0
        return self.fit


def explain(core, row, ctx, adjustment, fit):
    estimate = row["calibration_estimate"]
    rung = f"{row['provider']}:{row['model']['id']}@{row['effort']}"
    text = (f"{ADVISORY_PREFIX}{adjustment:+.1f} for {core._shown(rung, 100)} on {ctx.complexity} "
            f"(n={estimate.n}, clean {estimate.raw[0]:.0%}/severe {estimate.raw[1]:.0%} "
            f"-> score {estimate.score:.0%} vs stratum {quality(estimate.baseline):.0%})")
    if estimate.lineage_from:
        text += f"; lineage prior from {core._shown(estimate.lineage_from, 80)} (x{VERSION_WEIGHT:.2f})"
    discounted = fit.discounts.get((row["provider"], row["model"]["id"]), 0)
    return text + (f"; snapshot discount on {discounted} attempt(s)" if discounted else "")
