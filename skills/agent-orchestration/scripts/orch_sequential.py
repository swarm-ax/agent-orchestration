"""Pure anytime-valid sequential statistics kernel (zero I/O, stdlib only)."""

from __future__ import annotations

from collections.abc import Iterable, Sequence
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
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"{name} must be finite real, got {value!r}")
    out = float(value)
    if (lo is not None and (out <= lo if strict else out < lo)) or (hi is not None and (out >= hi if strict else out > hi)):
        raise ValueError(f"{name} out of bounds: {value!r}")
    return out


def _int(value: Any, name: str, minimum: int = 0) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise ValueError(f"{name} must be int >= {minimum}, got {value!r}")
    return value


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
        p = sr_log_r[i]
        sr_log_r[i] = lf if p is None else (p + math.log1p(math.exp(-p)) if p >= 0.0 else math.log1p(math.exp(p))) + lf


def _bet(log_wealth: list[float], etas: Sequence[float], unit_gain: float) -> None:
    for i, eta in enumerate(etas):
        log_wealth[i] += math.log1p(eta * unit_gain)


class ConfidenceSequence:
    """Predictable plug-in empirical Bernstein CS (Waudby-Smith & Ramdas 2024, Thm 2)."""

    def __init__(self, alpha: float = DEFAULT_ALPHA) -> None:
        self.alpha = _num(alpha, "alpha", 0.0, 1.0, strict=True)
        self.n = 0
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
        return {
            "etas": list(self.etas), "rollback_threshold": self.rollback_threshold, "n": self.n, "n_used": self.n_used,
            "n_since_rollback": self.n_since_rollback, "rollback_cycles": self.rollback_cycles,
            "log_wealth": list(self.log_wealth), "sr_log_r": list(self.sr_log_r),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> PairedLossEProcess:
        obj = cls(etas=data["etas"], rollback_threshold=data["rollback_threshold"])
        for attr in ("n", "n_used", "n_since_rollback", "rollback_cycles"):
            setattr(obj, attr, _int(data[attr], attr))
        obj.log_wealth = _arms(data["log_wealth"], len(obj.etas), "log_wealth")
        obj.sr_log_r = _arms(data["sr_log_r"], len(obj.etas), "sr_log_r", allow_none=True)
        return obj


def paired_loss_eprocess(observations: Iterable[tuple[float, float, float]], *, etas: Sequence[float] = DEFAULT_ETAS, rollback_threshold: float = DEFAULT_ROLLBACK_THRESHOLD) -> PairedLossEProcess:
    proc = PairedLossEProcess(etas=etas, rollback_threshold=rollback_threshold)
    for row in observations:
        proc.update(*row)
    return proc


def global_e_value(e_values: Iterable[float]) -> float:
    total, count = 0.0, 0
    for val in e_values:
        if isinstance(val, bool) or not isinstance(val, (int, float)) or math.isnan(val) or val < 0.0:
            raise ValueError(f"e_value must be non-negative real, got {val!r}")
        total, count = total + float(val), count + 1
    return 1.0 if count == 0 else total / count


class PageCUSUM:
    """O(1)-space Page-CUSUM suffix-start change-point tracker (Page 1954)."""

    def __init__(self, arms: int = 3) -> None:
        self.arms = _int(arms, "arms", 1)
        self.cusum_logs: list[float] = [0.0] * self.arms
        self.start_ts: list[Any] = [None] * self.arms

    def update(self, log_factors: Sequence[float], ts: Any) -> None:
        for i, val in enumerate(_arms(log_factors, self.arms, "log_factors")):
            if self.cusum_logs[i] <= 0.0:
                self.cusum_logs[i], self.start_ts[i] = val, ts
            else:
                self.cusum_logs[i] += val

    def change_point(self, arm_scores: Sequence[float | None] | None = None) -> Any:
        scores = self.cusum_logs if arm_scores is None else arm_scores
        if len(scores) != self.arms:
            raise ValueError(f"expected {self.arms} arm scores, got {len(scores)}")
        best = max(((s, i) for i, s in enumerate(scores) if s is not None and self.cusum_logs[i] > 0.0), default=None, key=lambda p: p[0])
        return None if best is None else self.start_ts[best[1]]

    max_cusum = property(lambda self: max(0.0, max(self.cusum_logs)))

    def reset(self) -> None:
        self.cusum_logs, self.start_ts = [0.0] * self.arms, [None] * self.arms

    def to_dict(self) -> dict[str, Any]:
        return {"arms": self.arms, "cusum_logs": list(self.cusum_logs), "start_ts": list(self.start_ts)}

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> PageCUSUM:
        obj = cls(arms=data["arms"])
        obj.cusum_logs, obj.start_ts = _arms(data["cusum_logs"], obj.arms, "cusum_logs"), list(data["start_ts"])
        if len(obj.start_ts) != obj.arms:
            raise ValueError("start_ts arm count mismatch")
        return obj


class PairedDiffEProcess:
    """Scale-normalized 1-to-1 paired residual e-process (C2)."""

    def __init__(self, etas: Sequence[float] = DEFAULT_ETAS) -> None:
        self.etas = _open_tuple(etas, "etas")
        self.n = self.n_used = 0
        self.log_wealth: list[float] = [0.0] * len(self.etas)

    def update(self, y_high: float, b_high: float, y_base: float, b_base: float) -> float:
        yh, bh, yb, bb = _num(y_high, "y_high", 0.0, 1.0), _num(b_high, "b_high", 0.0, 1.0), _num(y_base, "y_base", 0.0, 1.0), _num(b_base, "b_base", 0.0, 1.0)
        self.n += 1
        scale = 1.0 + bh - bb
        if scale > MIN_SCALE:
            self.n_used += 1
            _bet(self.log_wealth, self.etas, max(-1.0, ((yh - bh) - (yb - bb)) / scale))
        return self.e_value

    e_value = property(lambda self: _safe_exp(_log_mean_exp(self.log_wealth), default=1.0))

    def to_dict(self) -> dict[str, Any]:
        return {"etas": list(self.etas), "n": self.n, "n_used": self.n_used, "log_wealth": list(self.log_wealth)}

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> PairedDiffEProcess:
        obj = cls(etas=data["etas"])
        obj.n, obj.n_used, obj.log_wealth = _int(data["n"], "n"), _int(data["n_used"], "n_used"), _arms(data["log_wealth"], len(obj.etas), "log_wealth")
        return obj


def paired_diff_eprocess(pairs: Iterable[tuple[float, float, float, float]], *, etas: Sequence[float] = DEFAULT_ETAS) -> PairedDiffEProcess:
    proc = PairedDiffEProcess(etas=etas)
    for pair in pairs:
        proc.update(*pair)
    return proc


class BettingSREDetector:
    """Kelly-grid Shiryaev-Roberts betting e-detector with Page-CUSUM change point."""

    def __init__(self, theta0: float, fractions: Sequence[float] = DEFAULT_KELLY_FRACTIONS, threshold: float = DEFAULT_SR_THRESHOLD) -> None:
        self.theta0 = _num(theta0, "theta0", 0.0, 1.0, strict=True)
        self.fractions = _open_tuple(fractions, "fractions")
        self.threshold = _num(threshold, "threshold", 0.0, strict=True)
        self.etas = tuple(min(0.8 / self.theta0, f / max(self.theta0, 0.25)) for f in self.fractions)
        self.n = 0
        self.sr_log_r: list[float | None] = [None] * len(self.etas)
        self.cusum = PageCUSUM(arms=len(self.etas))

    def update(self, z: float, ts: Any = None) -> float:
        zv = _num(z, "z", 0.0, 1.0)
        self.n += 1
        log_factors = [math.log1p(eta * (zv - self.theta0)) for eta in self.etas]
        _advance_sr(self.sr_log_r, log_factors)
        self.cusum.update(log_factors, self.n if ts is None else ts)
        return self.stat

    stat = property(lambda self: _safe_exp(_log_mean_exp(self.sr_log_r), default=0.0))
    triggered = property(lambda self: self.stat >= self.threshold)
    change_point = property(lambda self: self.cusum.change_point(self.sr_log_r))

    def reset(self) -> None:
        self.n, self.sr_log_r = 0, [None] * len(self.etas)
        self.cusum.reset()

    def to_dict(self) -> dict[str, Any]:
        return {
            "theta0": self.theta0, "fractions": list(self.fractions), "threshold": self.threshold,
            "n": self.n, "sr_log_r": list(self.sr_log_r), "cusum": self.cusum.to_dict(),
        }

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


def kaplan_meier_median(observations: Iterable[tuple[float, bool | int, float]]) -> tuple[float | None, bool]:
    """Weighted Kaplan-Meier censored median returning (median, is_censored)."""
    grouped: dict[float, list[float]] = {}
    for duration, observed, weight in observations:
        t, w = _num(duration, "duration", 0.0), _num(weight, "weight", 0.0)
        if w > 0.0:
            grouped.setdefault(t, [0.0, 0.0])[0 if observed else 1] += w
    if not grouped:
        return (None, False)
    at_risk, surv, t_max = sum(d + c for d, c in grouped.values()), 1.0, 0.0
    for t in sorted(grouped):
        t_max, (d_j, c_j) = t, grouped[t]
        if d_j > 0.0 and at_risk > 0.0:
            surv *= max(0.0, 1.0 - d_j / at_risk)
        if surv <= 0.5 + 1e-12:
            return (t, False)
        at_risk -= d_j + c_j
    return (t_max, True)
