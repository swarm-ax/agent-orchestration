"""Replay attributable capability evidence and compare discovery snapshots.

The betting grid limits drift on long clean runs while detecting a burst
of mismatches. Each bet uses the same null.

D2b (#541) uses live dispatch and failure evidence (#1202), exposes active
quarantines in probe --capabilities and selection advisories, and compares
captures in check --available @discovery.json.
"""

from collections.abc import Mapping
from datetime import datetime, timezone
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path

_spec = spec_from_file_location("orch_sequential", Path(__file__).with_name("orch_sequential.py"))
_seq = module_from_spec(_spec)
_spec.loader.exec_module(_seq)

CAPABILITY_FIELDS = ("executed_model", "effort", "service_tier", "tool_use")
THETA_CAP = 0.10
THRESHOLD = 100.0
CLEAN_TO_CLEAR = 5
_FRACTIONS = (0.15, 0.35, 0.60)
_EARLIEST = datetime.min.replace(tzinfo=timezone.utc)


def _capability_label(value):
    return value if isinstance(value, str) and value.strip() and value.isprintable() else None


def _evidence_time(row):
    value = row.get("ts")
    if isinstance(value, str):
        try:
            stamp = datetime.fromisoformat(value[:-1] + "+00:00" if value.endswith("Z") else value)
            return stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)
        except ValueError:
            pass
    return _EARLIEST


def _evidence_names(value):
    return {item for item in value if _capability_label(item)} if isinstance(value, (list, tuple)) else set()


def _dispatch_observations(row):
    """Read checks whose ok result covers effort and tier.

    Executed model and tool use require their own evidence in the receipt.
    """
    result = row.get("result")
    if result not in ("ok", "verified", "mismatch", "unverified"):
        if result is not None or not isinstance(row.get("verified"), bool):
            return
        result = "ok" if row["verified"] is True else "unverified"
    bad = _evidence_names(row.get("mismatches")) | _evidence_names(row.get("missing"))
    for field in CAPABILITY_FIELDS:
        if field in bad or field == "executed_model" and "model" in bad:
            yield field, 1
        elif result in ("ok", "verified") and row.get("verified") is not False:
            value = row.get(field)
            if field in ("effort", "service_tier") or _capability_label(value) or field == "tool_use" and value is True:
                yield field, 0


def _observations(row):
    if row.get("event") == "dispatch-check":
        yield from _dispatch_observations(row)
    elif row.get("event") == "failure":
        fields = _evidence_names(row.get("mismatches")) | _evidence_names(row.get("missing"))
        for field in CAPABILITY_FIELDS:
            if field in fields or row.get("field") == field:
                yield field, 1
    elif row.get("event") == "friction" and row.get("failure_class") in ("tool", "unknown"):
        field = row.get("capability_field")
        if field in CAPABILITY_FIELDS:
            yield field, 1


def _stratum(row):
    harness = _capability_label(row.get("harness"))
    provider = _capability_label(row.get("provider_instance")) or _capability_label(row.get("provider"))
    if provider is None and (effective := _capability_label(row.get("effective"))):
        if ":" in effective and "@" in effective:
            provider = _capability_label(effective.partition(":")[0])
    return (harness, provider) if harness and provider else None


def capability_state(rows, *, as_of=None):
    """Return active quarantines keyed by (harness, provider, field).

    Rows with equal timestamps keep ledger order. Unattributed records and
    unrelated failures do not provide evidence about a capability.
    """
    evidence = []
    for row in rows:
        if not isinstance(row, Mapping) or row.get("event") not in ("dispatch-check", "failure", "friction"):
            continue
        if stratum := _stratum(row):
            stamp = _evidence_time(row)
            if as_of is None or stamp <= as_of:
                evidence.append((stamp, stratum, row))
    detectors, state = {}, {}
    for _, (harness, provider), row in sorted(evidence, key=lambda entry: entry[0]):
        observations = dict(_observations(row))
        for field in CAPABILITY_FIELDS:
            key = harness, provider, field
            indicator = observations.get(field)
            if key in state:
                entry = state[key]
                if indicator == 0:
                    entry["clean_streak"] += 1
                    if entry["clean_streak"] == CLEAN_TO_CLEAR:
                        del state[key]
                        detectors[key].reset()
                elif indicator == 1 or row.get("event") == "dispatch-check":
                    entry["clean_streak"] = 0
            elif indicator is not None:
                if key not in detectors:
                    detectors[key] = _seq.betting_sr_edetector(
                        (), THETA_CAP, fractions=_FRACTIONS, threshold=THRESHOLD,
                    )
                detector = detectors[key]
                detector.update(indicator, _capability_label(row.get("ts")))
                if detector.triggered:
                    state[key] = {
                        "harness": harness, "provider": provider, "field": field,
                        "change_point": detector.change_point, "clean_streak": 0,
                        "advisory": f"{harness}/{provider} {field} quarantined until five consecutive verified checks",
                    }
    return state


def quarantines(core, path, *, as_of, checks=None, strata=None):
    """Use the shared ledger projections, replaying failures first on timestamp ties."""
    reader = core._sibling_module("orch_selection_history")
    if checks is None:
        checks = reader.ranking_rows(core, path, strict=True)
    backlog = reader.ranking_rows(core, path, backlog=True, strict=True)
    rows = (row for source, events in ((backlog, ("failure", "friction")), (checks, ("dispatch-check",)))
            for _, row in source if row["event"] in events and (strata is None or _stratum(row) in strata))
    return capability_state(rows, as_of=as_of)


def is_quarantined(state, harness, provider, field):
    """Check an active quarantine without changing replay state."""
    return (harness, provider, field) in state


def capability_advisories(rows, *, limit=1):
    """Return at most one advisory line for the supplied evidence."""
    if limit <= 0:
        return []
    state = capability_state(rows)
    return [f"advisory: {state[min(state)]['advisory']}"] if state else []


def _mapping(value):
    return value if isinstance(value, Mapping) else {}


def _options(record, *keys, item_key=None):
    for key in keys:
        if key in record:
            values = record[key]
            if isinstance(values, (tuple, list)):
                return sorted(_evidence_names([
                    item.get(item_key) if item_key and isinstance(item, Mapping) else item for item in values
                ]))
    return None


class DiscoveryUsageError(ValueError):
    """An unreadable or invalid discovery input."""


def load_discovery(path):
    """Read a local JSON capture, accepting a bare array of model entries."""
    if not path.strip():
        raise DiscoveryUsageError("@")
    try:
        snapshot = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, UnicodeError) as exc:
        raise DiscoveryUsageError(path) from exc
    except (ValueError, RecursionError) as exc:
        raise DiscoveryUsageError(f"{path} (not valid JSON)") from exc
    if not isinstance(snapshot, (dict, list)):
        raise DiscoveryUsageError(f"{path} (expected a JSON object or array)")
    return snapshot


def discovery_pairs(snapshot, *, provider_allowed):
    """Convert a capture into the provider:model offers accepted by check."""
    payload, outer = _discovery_payload(snapshot)
    providers = payload.get("providers")
    models, _ = _discovery(snapshot)
    if isinstance(providers, list):
        allowed = {entry.get("providerInstanceId") or entry.get("id") for entry in providers
                   if isinstance(entry, Mapping) and _capability_label(entry.get("providerInstanceId") or entry.get("id"))
                   and provider_allowed(entry)}
        return [pair for pair in models if pair.partition(":")[0] in allowed]
    provider = _capability_label(payload.get("provider") or outer.get("provider")) or "codex"
    return [f"{provider}:{model}" for model in models]


def _discovery_payload(snapshot):
    outer = _mapping(snapshot)
    payload = outer.get("discovery", snapshot)
    return ({"models": payload} if isinstance(payload, list) else _mapping(payload)), outer


def _discovery(snapshot):
    payload, snapshot = _discovery_payload(snapshot)
    fields = _mapping(payload.get("fields", snapshot.get("fields")))
    if "providers" in payload:
        groups = [
            (provider.get("providerInstanceId") or provider.get("id"), provider.get("models"))
            for provider in payload["providers"] if isinstance(provider, Mapping)
        ] if isinstance(payload["providers"], list) else []
    else:
        groups = [(None, _mapping(payload.get("result", payload)).get("data", payload.get("models")))]
    models = {}
    for provider, entries in groups:
        if not isinstance(entries, (list, tuple)):
            continue
        for entry in entries:
            record = _mapping(entry)
            model = _capability_label(record.get("id") or record.get("model") if record else entry)
            if model and record.get("hidden") is not True:
                name = f"{provider}:{model}" if _capability_label(provider) else model
                efforts = _options(record, "efforts", "supportedReasoningEfforts", item_key="reasoningEffort")
                tiers = _options(record, "service_tiers", "serviceTiers", item_key="id")
                models[name] = efforts, tiers
    return models, fields


def diff_discovery(expected, live):
    """Compare fixture manifests or bare discovery payloads by model identity.

    T3 identities include the provider instance. Codex identities come from
    model/list. Optional fields maps record capabilities supported by a capture.
    Changed lists contain model identities and sorted before/after options.
    """
    before, expected_fields = _discovery(expected)
    after, live_fields = _discovery(live)
    changed_efforts, changed_tiers = [], []
    for model in sorted(before.keys() & after.keys()):
        for index, changes in enumerate((changed_efforts, changed_tiers)):
            if before[model][index] != after[model][index]:
                changes.append({"model": model, "before": before[model][index], "after": after[model][index]})
    return {
        "new_models": sorted(after.keys() - before.keys()),
        "removed_models": sorted(before.keys() - after.keys()),
        "changed_efforts": changed_efforts,
        "changed_tiers": changed_tiers,
        "broken_fields": sorted(field for field in CAPABILITY_FIELDS
                                if expected_fields.get(field) is True and live_fields.get(field) is not True),
    }
