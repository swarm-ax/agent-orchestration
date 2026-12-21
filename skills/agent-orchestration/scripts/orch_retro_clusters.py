"""Read-only signature clusters and per-skill_version rate trends over ledger rows."""

import re

_VERSION = re.compile(r"(\d+)\.(\d+)\.(\d+)")


def _version(row):
    match = _VERSION.fullmatch(row["skill_version"]) if isinstance(row.get("skill_version"), str) else None
    return tuple(map(int, match.groups())) if match else None


def _repo(row):
    repo = row.get("repo")
    return repo if isinstance(repo, str) and repo not in ("", "unknown") and repo.isprintable() else None


def _trend(by_version, min_samples):
    """Compare the newest observed version with the nearest older one; both need `min_samples` selects."""
    seen = by_version
    if not seen or seen[-1][1]["total"] < min_samples:
        return "insufficient", None
    older = [item for item in seen[:-1] if item[1]["total"] >= min_samples]
    if not older:
        return "insufficient", None
    (before, past), (after, now) = older[-1], seen[-1]
    left, right = now["count"] * past["total"], past["count"] * now["total"]
    return ("regressed" if left > right else "improved" if left < right else "unchanged"), (before, after)


def cluster_signatures(core, entries, *, repo=None, min_samples=3):
    """Group canonical friction signatures; `entries` are ledger rows (as `retro-check` collects them), never mutated.

    Rows repeating an `idempotency_key` (or, without one, signature/repo/ref/run_id/ts) count once. Per version,
    `total` counts `select` rows. A trend is `improved`/`regressed`/`unchanged` only with `min_samples` selects in
    the newest version and in an older one, else `insufficient`.
    """
    seen, hits, totals = set(), {}, {}
    for row in entries:
        event, signature = row.get("event"), row.get("signature")
        if event not in ("friction", "select") or repo is not None and row.get("repo") != repo:
            continue
        if event == "friction" and not core._sibling_module("orch_friction_signal").valid_signature(signature):
            continue
        key = row.get("idempotency_key")
        identity = (event, key) if isinstance(key, str) and key else tuple(row.get(name) for name in ("event", "signature", "repo", "ref", "run_id", "ts"))
        if identity in seen:
            continue
        seen.add(identity)
        version = _version(row)
        if event == "select":
            if version:
                totals[version] = totals.get(version, 0) + 1
        else:
            hits.setdefault(signature, []).append((version, _repo(row)))
    clusters = []
    for signature, found in hits.items():
        counts = {}
        for version, _ in found:
            if version:
                counts[version] = counts.get(version, 0) + 1
        by_version = [(version, {"count": counts.get(version, 0), "total": totals.get(version, 0)})
                      for version in sorted(counts.keys() | totals.keys())]
        for _, cell in by_version:
            cell["rate"] = round(cell["count"] / cell["total"], 3) if cell["total"] else None
        trend, compare = _trend(by_version, min_samples)
        clusters.append({"signature": signature, "count": len(found),
                         "repos": sorted({name for _, name in found if name}), "trend": trend, "compare": compare,
                         "by_version": {".".join(map(str, version)): cell for version, cell in by_version}})
    return sorted(clusters, key=lambda item: (-item["count"], -len(item["repos"]), item["signature"]))


def format_advisories(core, clusters, *, limit=3, min_count=2):
    """One `advisory:` line per recurring signature; nothing when no cluster reaches `min_count`."""
    shown = [item for item in clusters if item["count"] >= min_count]
    lines = []
    for item in shown[:limit]:
        trend = item["trend"]
        if item["compare"]:
            trend += " " + " -> ".join(core._shown(".".join(map(str, v)), 20) for v in item["compare"])
        lines.append(f"advisory: signature {core._shown(item['signature'], 120)}: {item['count']} deduplicated hit(s) "
                     f"across {len(item['repos'])} repo(s); {trend}")
    if len(shown) > limit:
        lines.append(f"advisory: {len(shown) - limit} more recurring signature(s) not shown")
    return lines
