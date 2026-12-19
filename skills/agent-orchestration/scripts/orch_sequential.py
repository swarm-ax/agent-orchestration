"""Pure anytime-valid sequential statistics kernel (zero I/O, stdlib only)."""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from fractions import Fraction
import math
from typing import Any

DEFAULT_ALPHA = 0.10
DEFAULT_ETAS = (0.15, 0.35, 0.60)
DEFAULT_ROLLBACK_THRESHOLD = 50.0
DEFAULT_KELLY_FRACTIONS = (0.25, 0.50, 0.75)
DEFAULT_SR_THRESHOLD = 200.0
MIN_SCALE = 1e-9
_MAX_EXP_ARG = 709.0


def _num(value: Any, name: str, lo: float | None = None, hi: float | None = None, *, strict: bool = False) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be finite real, got {value!r}")
    try:
        out = float(value)
    except OverflowError as exc:
        raise ValueError(f"{name} out of float range: {value!r}") from exc
    if not math.isfinite(out) or (lo is not None and (out <= lo if strict else out < lo)) or (hi is not None and (out >= hi if strict else out > hi)):
        raise ValueError(f"{name} out of bounds: {value!r}")
    return out


def _int(value: Any, name: str, minimum: int = 0) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise ValueError(f"{name} must be int >= {minimum}, got {value!r}")
    return value


def _ts(value: Any) -> Any:
    if value is None or isinstance(value, str) or (isinstance(value, int) and not isinstance(value, bool)):
        return value
    if isinstance(value, float) and math.isfinite(value):
        return value
    raise ValueError(f"ts must be None, str, int, or finite float, got {value!r}")


def _open_tuple(values: Sequence[float], name: str) -> tuple[float, ...]:
    out = tuple(_num(v, name, 0.0, 1.0, strict=True) for v in values)
    if not out:
        raise ValueError(f"{name} must be non-empty")
    return out


def _arms(values: Sequence[Any], expected: int, name: str, *, allow_none: bool = False) -> list[Any]:
    out = [None if allow_none and v is None else _num(v, name) for v in values]
    if len(out) != expected:
        raise ValueError(f"{name} arm count {len(out)} != {expected}")
    return out


def _log_mean_exp(values: Sequence[float | None]) -> float | None:
    present = [v for v in values if v is not None]
    if not present:
        return None
    top = max(present)
    return top + math.log(sum(math.exp(v - top) for v in present) / len(values))


def _safe_exp(log_val: float | None, *, default: float) -> float:
    return default if log_val is None else (float("inf") if log_val > _MAX_EXP_ARG else math.exp(log_val))


def _advance_sr(sr_log_r: list[float | None], log_factors: Sequence[float]) -> None:
    for i, lf in enumerate(log_factors):
        prev = sr_log_r[i]
        sr_log_r[i] = lf if prev is None else (prev + math.log1p(math.exp(-prev)) if prev >= 0.0 else math.log1p(math.exp(prev))) + lf


def _bet(log_wealth: list[float], etas: Sequence[float], unit_gain: float) -> None:
    for i, eta in enumerate(etas):
        log_wealth[i] += math.log1p(eta * unit_gain)


class ConfidenceSequence:
    """Predictable plug-in empirical Bernstein CS (Waudby-Smith & Ramdas 2024, Thm 2)."""

    def __init__(self, alpha: float = DEFAULT_ALPHA) -> None:
        self.alpha, self.n = _num(alpha, "alpha", 0.0, 1.0, strict=True), 0
        self.sum_y = self.sum_sq_dev = self.sum_lam = self.sum_lam_y = self.sum_v_psi = 0.0
        self.lower, self.upper = 0.0, 1.0

    def update(self, y: float) -> tuple[float, float]:
        val = _num(y, "y", 0.0, 1.0)
        mu_prev, var_prev, t = (0.5 + self.sum_y) / (self.n + 1), (0.25 + self.sum_sq_dev) / (self.n + 1), self.n + 1
        log_term = math.log(2.0 / self.alpha)
        lam = min(0.5, math.sqrt(2.0 * log_term / (var_prev * t * math.log(t + 1.0))))
        self.n, self.sum_y = t, self.sum_y + val
        self.sum_sq_dev += (val - (0.5 + self.sum_y) / (t + 1)) ** 2
        self.sum_lam, self.sum_lam_y = self.sum_lam + lam, self.sum_lam_y + lam * val
        self.sum_v_psi += ((val - mu_prev) ** 2) * (-math.log1p(-lam) - lam)
        radius = log_term + self.sum_v_psi
        self.lower = max(self.lower, min(1.0, max(0.0, (self.sum_lam_y - radius) / self.sum_lam)))
        self.upper = min(self.upper, min(1.0, max(0.0, (self.sum_lam_y + radius) / self.sum_lam)))
        return (self.lower, self.upper)

    bounds = property(lambda self: (self.lower, self.upper))
    raw_mean = property(lambda self: None if self.n == 0 else self.sum_y / self.n)

    def to_dict(self) -> dict[str, Any]:
        return {k: getattr(self, k) for k in ("alpha", "n", "sum_y", "sum_sq_dev", "sum_lam", "sum_lam_y", "sum_v_psi", "lower", "upper")}

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ConfidenceSequence:
        obj = cls(alpha=data["alpha"])
        obj.n = _int(data["n"], "n")
        for attr in ("sum_y", "sum_sq_dev", "sum_lam", "sum_lam_y", "sum_v_psi"):
            setattr(obj, attr, _num(data[attr], attr))
        obj.lower, obj.upper = _num(data["lower"], "lower", 0.0, 1.0), _num(data["upper"], "upper", 0.0, 1.0)
        return obj


def prpl_eb_cs(values: Iterable[float], alpha: float = DEFAULT_ALPHA) -> tuple[float, float]:
    cs = ConfidenceSequence(alpha=alpha)
    for y in values:
        cs.update(y)
    return cs.bounds


class PairedLossEProcess:
    """Scale-normalized squared-loss mixture e-process with SR rollback detector."""

    def __init__(self, etas: Sequence[float] = DEFAULT_ETAS, rollback_threshold: float = DEFAULT_ROLLBACK_THRESHOLD) -> None:
        self.etas = _open_tuple(etas, "etas")
        self.rollback_threshold = _num(rollback_threshold, "rollback_threshold", 0.0, strict=True)
        self.n = self.n_used = self.n_since_rollback = self.rollback_cycles = 0
        self.log_wealth: list[float] = [0.0] * len(self.etas)
        self.sr_log_r: list[float | None] = [None] * len(self.etas)

    def update(self, y: float, q_base: float, q_cand: float) -> tuple[float, float]:
        yv, qb, qc = _num(y, "y", 0.0, 1.0), _num(q_base, "q_base", 0.0, 1.0), _num(q_cand, "q_cand", 0.0, 1.0)
        d_obs = (yv - qb) ** 2 - (yv - qc) ** 2
        d0, d1 = qb * qb - qc * qc, (1.0 - qb) ** 2 - (1.0 - qc) ** 2
        m_pos, m_neg = max(0.0, -d0, -d1), max(0.0, d0, d1)
        self.n, self.n_since_rollback = self.n + 1, self.n_since_rollback + 1
        if m_pos > MIN_SCALE:
            self.n_used += 1
            _bet(self.log_wealth, self.etas, max(-1.0, d_obs / m_pos))
        if m_neg > MIN_SCALE:
            u_neg = max(-1.0, -d_obs / m_neg)
            _advance_sr(self.sr_log_r, [math.log1p(eta * u_neg) for eta in self.etas])
        return (self.e_value, self.r_drop)

    log_e_value = property(lambda self: _log_mean_exp(self.log_wealth) or 0.0)
    e_value = property(lambda self: _safe_exp(_log_mean_exp(self.log_wealth), default=1.0))
    r_drop = property(lambda self: _safe_exp(_log_mean_exp(self.sr_log_r), default=0.0))
    rollback_triggered = property(lambda self: self.r_drop >= self.rollback_threshold)

    def restart_on_rollback(self) -> None:
        self.log_wealth, self.sr_log_r = [0.0] * len(self.etas), [None] * len(self.etas)
        self.rollback_cycles, self.n_since_rollback = self.rollback_cycles + 1, 0

    def to_dict(self) -> dict[str, Any]:
        return {"etas": list(self.etas), "rollback_threshold": self.rollback_threshold, "n": self.n, "n_used": self.n_used, "n_since_rollback": self.n_since_rollback, "rollback_cycles": self.rollback_cycles, "log_wealth": list(self.log_wealth), "sr_log_r": list(self.sr_log_r)}

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> PairedLossEProcess:
        obj = cls(etas=data["etas"], rollback_threshold=data["rollback_threshold"])
        for attr in ("n", "n_used", "n_since_rollback", "rollback_cycles"):
            setattr(obj, attr, _int(data[attr], attr))
        obj.log_wealth, obj.sr_log_r = _arms(data["log_wealth"], len(obj.etas), "log_wealth"), _arms(data["sr_log_r"], len(obj.etas), "sr_log_r", allow_none=True)
        return obj


def paired_loss_eprocess(observations: Iterable[tuple[float, float, float]], *, etas: Sequence[float] = DEFAULT_ETAS, rollback_threshold: float = DEFAULT_ROLLBACK_THRESHOLD) -> PairedLossEProcess:
    proc = PairedLossEProcess(etas=etas, rollback_threshold=rollback_threshold)
    for row in observations:
        proc.update(*row)
    return proc


def global_e_value(e_values: Iterable[float]) -> float:
    vals: list[float] = []
    for val in e_values:
        if isinstance(val, bool) or not isinstance(val, (int, float)) or (isinstance(val, float) and math.isnan(val)) or val < 0.0:
            raise ValueError(f"e_value must be non-negative real, got {val!r}")
        try:
            vals.append(float(val))
        except OverflowError as exc:
            raise ValueError(f"e_value out of float range: {val!r}") from exc
    if not vals:
        return 1.0
    return float("inf") if any(math.isinf(v) for v in vals) else float(sum((Fraction(v) for v in vals), Fraction(0)) / len(vals))


class PageCUSUM:
    """O(1)-space Page-CUSUM suffix-start change-point tracker (Page 1954)."""

    def __init__(self, arms: int = 3) -> None:
        self.arms = _int(arms, "arms", 1)
        self.cusum_logs, self.start_ts = [0.0] * self.arms, [None] * self.arms

    def update(self, log_factors: Sequence[float], ts: Any) -> None:
        vals, ts_val = _arms(log_factors, self.arms, "log_factors"), _ts(ts)
        for i, val in enumerate(vals):
            if self.cusum_logs[i] <= 0.0:
                self.cusum_logs[i], self.start_ts[i] = val, ts_val
            else:
                self.cusum_logs[i] += val

    def change_point(self, arm_scores: Sequence[float | None] | None = None, *, require_positive: bool = True) -> Any:
        scores = self.cusum_logs if arm_scores is None else arm_scores
        if len(scores) != self.arms:
            raise ValueError(f"expected {self.arms} arm scores, got {len(scores)}")
        best = max(((s, i) for i, s in enumerate(scores) if s is not None and (not require_positive or self.cusum_logs[i] > 0.0)), default=None, key=lambda p: p[0])
        return None if best is None else self.start_ts[best[1]]

    max_cusum = property(lambda self: max(0.0, max(self.cusum_logs)))

    def reset(self) -> None:
        self.cusum_logs, self.start_ts = [0.0] * self.arms, [None] * self.arms

    def to_dict(self) -> dict[str, Any]:
        return {"arms": self.arms, "cusum_logs": list(self.cusum_logs), "start_ts": list(self.start_ts)}

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> PageCUSUM:
        obj = cls(arms=data["arms"])
        obj.cusum_logs = _arms(data["cusum_logs"], obj.arms, "cusum_logs")
        obj.start_ts = [_ts(v) for v in data["start_ts"]]
        if len(obj.start_ts) != obj.arms:
            raise ValueError("start_ts arm count mismatch")
        return obj


class PairedDiffEProcess:
    """Scale-normalized 1-to-1 paired residual e-process (C2)."""

    def __init__(self, etas: Sequence[float] = DEFAULT_ETAS) -> None:
        self.etas, self.n, self.n_used = _open_tuple(etas, "etas"), 0, 0
        self.log_wealth: list[float] = [0.0] * len(self.etas)

    def update(self, y_high: float, b_high: float, y_base: float, b_base: float) -> float:
        yh, bh = _num(y_high, "y_high", 0.0, 1.0), _num(b_high, "b_high", 0.0, 1.0)
        yb, bb = _num(y_base, "y_base", 0.0, 1.0), _num(b_base, "b_base", 0.0, 1.0)
        scale = max(1.0 + bh - bb, MIN_SCALE)
        self.n, self.n_used = self.n + 1, self.n_used + 1
        _bet(self.log_wealth, self.etas, max(-1.0, ((yh - bh) - (yb - bb)) / scale))
        return self.e_value

    e_value = property(lambda self: _safe_exp(_log_mean_exp(self.log_wealth), default=1.0))

    def to_dict(self) -> dict[str, Any]:
        return {"etas": list(self.etas), "n": self.n, "n_used": self.n_used, "log_wealth": list(self.log_wealth)}

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> PairedDiffEProcess:
        obj = cls(etas=data["etas"])
        obj.n, obj.n_used = _int(data["n"], "n"), _int(data["n_used"], "n_used")
        obj.log_wealth = _arms(data["log_wealth"], len(obj.etas), "log_wealth")
        return obj


def paired_diff_eprocess(pairs: Iterable[tuple[float, float, float, float]], *, etas: Sequence[float] = DEFAULT_ETAS) -> PairedDiffEProcess:
    proc = PairedDiffEProcess(etas=etas)
    for pair in pairs:
        proc.update(*pair)
    return proc


class BettingSREDetector:
    """Kelly-grid SR e-detector; change_point is profile-MLE k* = argmax_{1<=k<=t} max_j prod_{s=k}^t e_s^(j)."""

    def __init__(self, theta0: float, fractions: Sequence[float] = DEFAULT_KELLY_FRACTIONS, threshold: float = DEFAULT_SR_THRESHOLD) -> None:
        self.theta0, self.fractions = _num(theta0, "theta0", 0.0, 1.0, strict=True), _open_tuple(fractions, "fractions")
        self.threshold = _num(threshold, "threshold", 0.0, strict=True)
        self.etas = tuple(min(0.8 / self.theta0, f / max(self.theta0, 0.25)) for f in self.fractions)
        self.n, self.sr_log_r, self.cusum = 0, [None] * len(self.etas), PageCUSUM(arms=len(self.etas))

    def update(self, z: float, ts: Any = None) -> float:
        zv, step_ts = _num(z, "z", 0.0, 1.0), _ts(self.n + 1 if ts is None else ts)
        log_factors = [math.log1p(eta * (zv - self.theta0)) for eta in self.etas]
        self.cusum.update(log_factors, step_ts)
        _advance_sr(self.sr_log_r, log_factors)
        self.n += 1
        return self.stat

    stat = property(lambda self: _safe_exp(_log_mean_exp(self.sr_log_r), default=0.0))
    triggered = property(lambda self: self.stat >= self.threshold)
    change_point = property(lambda self: None if self.n == 0 else self.cusum.change_point(require_positive=False))

    def reset(self) -> None:
        self.n, self.sr_log_r = 0, [None] * len(self.etas)
        self.cusum.reset()

    def to_dict(self) -> dict[str, Any]:
        return {"theta0": self.theta0, "fractions": list(self.fractions), "threshold": self.threshold, "n": self.n, "sr_log_r": list(self.sr_log_r), "cusum": self.cusum.to_dict()}

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> BettingSREDetector:
        obj = cls(theta0=data["theta0"], fractions=data["fractions"], threshold=data["threshold"])
        obj.n, obj.sr_log_r = _int(data["n"], "n"), _arms(data["sr_log_r"], len(obj.etas), "sr_log_r", allow_none=True)
        obj.cusum = PageCUSUM.from_dict(data["cusum"])
        if obj.cusum.arms != len(obj.etas):
            raise ValueError("cusum arm count mismatch")
        return obj


def betting_sr_edetector(values: Iterable[float], theta0: float, *, fractions: Sequence[float] = DEFAULT_KELLY_FRACTIONS, threshold: float = DEFAULT_SR_THRESHOLD) -> BettingSREDetector:
    det = BettingSREDetector(theta0=theta0, fractions=fractions, threshold=threshold)
    for z in values:
        det.update(z)
    return det


def fixed_n_betting_lcb(values: Sequence[float], alpha: float = 0.05, steps: int = 30) -> float:
    """Fixed-N betting lower confidence bound (Waudby-Smith & Ramdas 2024, Thm 3)."""
    alpha_v, n_steps = _num(alpha, "alpha", 0.0, 1.0, strict=True), _int(steps, "steps", 1)
    xs = [_num(x, "value", 0.0, 1.0) for x in values]
    if not xs or (mean := sum(xs) / len(xs)) <= 0.0:
        return 0.0
    log_inv, base_lams, sum_x, sum_sq = math.log(1.0 / alpha_v), [], 0.0, 0.0
    for i, x in enumerate(xs):
        base_lams.append(math.sqrt(2.0 * log_inv / (len(xs) * ((0.25 + sum_sq) / (i + 1)))))
        sum_x += x
        sum_sq += (x - (0.5 + sum_x) / (i + 2)) ** 2
    def _log_wealth(m: float) -> float:
        cap = 0.75 / max(m, 1e-6)
        return sum(math.log1p(min(cap, bl) * (x - m)) for x, bl in zip(xs, base_lams))
    if _log_wealth(0.0) < log_inv:
        return 0.0
    lo, hi = 0.0, mean
    for _ in range(n_steps):
        mid = 0.5 * (lo + hi)
        lo, hi = (mid, hi) if _log_wealth(mid) >= log_inv else (lo, mid)
    return lo


def _kaplan_meier_exact(times: list[float], grouped: dict[float, tuple[list[float], list[float]]]) -> tuple[float, bool]:
    events = [sum((Fraction(w) for w in grouped[t][0]), Fraction(0)) for t in times]
    at_risk, running = [Fraction(0)] * len(times), Fraction(0)
    for i in range(len(times) - 1, -1, -1):
        running += events[i] + sum((Fraction(w) for w in grouped[times[i]][1]), Fraction(0))
        at_risk[i] = running
    surv, half = Fraction(1), Fraction(1, 2)
    for i, t in enumerate(times):
        if events[i] > 0 and at_risk[i] > 0:
            surv *= (at_risk[i] - events[i]) / at_risk[i]
        if surv <= half:
            return (t, False)
    return (times[-1], True)


def _sum_bounds(ws: list[float]) -> tuple[float, float]:
    val = math.fsum(ws)
    return (val, val) if len(ws) <= 1 else (0.0 if val <= 0.0 else math.nextafter(val, 0.0), math.nextafter(val, math.inf))


def kaplan_meier_median(observations: Iterable[tuple[float, bool, float]]) -> tuple[float | None, bool]:
    """Weighted Kaplan-Meier censored median returning (median, is_censored)."""
    grouped: dict[float, tuple[list[float], list[float]]] = {}
    for duration, observed, weight in observations:
        t, w = _num(duration, "duration", 0.0), _num(weight, "weight", 0.0)
        if not isinstance(observed, bool):
            raise ValueError(f"observed must be bool, got {observed!r}")
        if w > 0.0:
            grouped.setdefault(t, ([], []))[0 if observed else 1].append(w)
    if not grouped:
        return (None, False)
    times = sorted(grouped)
    try:
        ev_bounds = [_sum_bounds(grouped[t][0]) for t in times]
        tot_bounds = [_sum_bounds(grouped[t][0] + grouped[t][1]) for t in times]
    except OverflowError:
        return _kaplan_meier_exact(times, grouped)
    r_lo_list, r_hi_list, lo, hi = [0.0] * len(times), [0.0] * len(times), 0.0, 0.0
    for i in range(len(times) - 1, -1, -1):
        w_lo, w_hi = tot_bounds[i]
        lo = w_lo if lo == 0.0 else math.nextafter(lo + w_lo, 0.0)
        hi = w_hi if hi == 0.0 else math.nextafter(hi + w_hi, math.inf)
        if not math.isfinite(hi) or lo <= 0.0:
            return _kaplan_meier_exact(times, grouped)
        r_lo_list[i], r_hi_list[i] = lo, hi
    surv_lo = surv_hi = 1.0
    for i, t in enumerate(times):
        d_lo, d_hi = ev_bounds[i]
        if d_hi > 0.0:
            q_hi = math.nextafter(d_hi / r_lo_list[i], math.inf)
            q_lo = 0.0 if d_lo <= 0.0 else math.nextafter(d_lo / r_hi_list[i], 0.0)
            f_lo = 0.0 if q_hi >= 1.0 else math.nextafter(1.0 - q_hi, 0.0)
            f_hi = min(1.0, math.nextafter(1.0 - q_lo, math.inf))
            surv_lo = 0.0 if surv_lo * f_lo <= 0.0 else math.nextafter(surv_lo * f_lo, 0.0)
            surv_hi = min(1.0, math.nextafter(surv_hi * f_hi, math.inf))
        if surv_hi < 0.5:
            return (t, False)
        if surv_lo <= 0.5:
            return _kaplan_meier_exact(times, grouped)
    return (times[-1], True)
