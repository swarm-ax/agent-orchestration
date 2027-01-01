"""Compact, ordered ledger summaries for selection ranking."""

import base64
import json
import os
import zlib
from contextlib import suppress
from datetime import timezone
from hashlib import sha256
from io import StringIO
from time import time_ns


_COMMON_FIELDS = ("event", "repo", "ref", "ref_identity", "ts", "exact_run")
_FIELDS = {
    "ReviewFindingAdjudicated": None,
    "capacity": ("provider", "model", "step", "until", "run_id"),
    "select": ("provider", "model", "effort", "effective", "complexity", "risk", "run_id", "worker_run", "executed_model", "verified"),
    "review-round": ("run_id", "patch_id", "charge_v1", "hygiene_delta", "lineage_depth", "carb_decision", "carb_state", "version_target", "budget_key", "version_diff", "preserved_from", "delta_from", "implementer", "implementer_run", "implementer_effort",
                     "model", "complexity", "risk", "result", "finding_classes", "items", "adjudication_ids", "scope", "base", "head", "red_ci", "cap_decision", "full_rebase", "cap_cycle", "cap_selection", "unexecuted", "provider", "effort", "candidate_manifest_sha256"),
    "review-cap": ("decision", "base", "head", "worker_run", "selection", "cycle", "cap_v1", "spend_run", "candidate", "fix_origin"),
    "escalate": ("from", "to", "run_id", "cause"),
    "complete": ("outcome", "effective", "run_id", "provider", "model", "effort",
                 "complexity", "risk", "failure_class"),
    "friction": ("failure_class", "run_id"),
    "failure": (),
    "stalled-tick": ("classification", "run_id"),
    # Outcome consumers own these payloads. Keep their evidence intact across schema additions.
    "select-receipt": None,
    "dispatch-check": None,
    "revert": None,
    "quota-sample": None,
}
# Bump when parsing, summarization, or the cached entry layout changes.
_SUMMARY_FORMAT = 28
MODEL_EVENTS = ("model-open", "model-rollback", "model-snapshot", "model-drift",
                "capability-quarantine", "effort-promotion")
_MODEL_VIEW_EVENTS = (*MODEL_EVENTS, "usage")
BACKLOG_EVENTS = ("friction", "failure", "complete", "select", "filing", "retro-upstream", "review-round", "review-cap",
                  "escalate", "gate", "dispatch", "dispatch-exempt", "dispatch-hold", *MODEL_EVENTS)
_BACKLOG_BYTES = tuple(f'"{event}"'.encode("ascii") for event in BACKLOG_EVENTS)
_ANCHOR_BYTES = 4096
_VERIFY_EVERY_READS = 32
_VERIFY_MAX_AGE_NS = 24 * 60 * 60 * 10**9
_EVENT_BYTES = tuple(f'"{event}"'.encode("ascii") for event in _FIELDS)
_SHADOW_EXTRA_BYTES = (
    b'"implementation"', b'"identity-correction"', b'"self-review"', b'"select-floor"',
    b'"merge-review-chain"', b'"dispatch"', b'"dispatch-hold"', b'"dispatch-exempt"', b'"scope"', b'"plan"',
)
_PARSED_EVENT_BYTES = _EVENT_BYTES + _SHADOW_EXTRA_BYTES
_SHADOW_SKIP_EVENTS = ("gate", "usage", "quota-sample")
_MODEL_VIEW_BYTES = (*_EVENT_BYTES, *(f'"{event}"'.encode("ascii") for event in MODEL_EVENTS))


def _parsed_rows(stream, pending=None, *, include_usage=False, model_views=False, positions=None):
    events = _MODEL_VIEW_BYTES if model_views else (_PARSED_EVENT_BYTES if positions is not None else _EVENT_BYTES)
    for line in stream:
        if pending is not None and not line.endswith(b"\n"):
            pending.append(line)
            break
        # Validate UTF-8 even on skipped rows so malformed files can use the legacy reader.
        text = None if line.isascii() else line.decode("utf-8")
        # Binary iteration keeps CRLF intact and can also contain legacy CR-separated rows.
        if b"\r" in line:
            # Match the scope ledger text stream: only CR, LF and CRLF terminate records.
            lines = StringIO(text if text is not None else line.decode("ascii"), newline=None).readlines()
        else:
            lines = (text if text is not None else line,)
        if (b"\\u" not in line and not ((include_usage or model_views) and b'"run_key"' in line and b'"usage"' in line)
                and not any(event in line for event in events)):
            if positions is not None:
                if len(positions) >= 3 and not positions[2]:
                    for raw in lines:
                        if raw.strip():
                            try:
                                if not isinstance(json.loads(raw), dict):
                                    positions[2] = True
                                    break
                            except (ValueError, RecursionError):
                                positions[2] = True
                                break
                positions[0] += len(lines)
            continue
        for raw in lines:
            pos = positions[0] if positions is not None else None
            if positions is not None:
                positions[0] += 1
            try:
                row = json.loads(raw)
            except (ValueError, RecursionError):
                if positions is not None and len(positions) >= 3 and raw.strip():
                    positions[2] = True
                continue
            if not isinstance(row, dict):
                if positions is not None and len(positions) >= 3:
                    positions[2] = True
                continue
            if positions is not None:
                positions[1] = pos
            yield row


def _is_ranking_event(event):
    return isinstance(event, str) and (event in _FIELDS or event == "capacity-success")


_CAPABILITY_FAILURE_FIELDS = ("event", "ts", "harness", "provider_instance", "provider", "effective",
                              "field", "capability_field", "failure_class", "mismatches", "missing")


def _compact(core, row):
    if not isinstance(row, dict) or not _is_ranking_event(event := row.get("event")):
        return None
    if event == "capacity-success" or (event == "select" and row.get("base") and row.get("role") == "reviewer"):
        return row
    if event in ("failure", "friction") and any(key in row for key in ("field", "capability_field", "mismatches", "missing")):
        if core._sibling_module("orch_capabilities").capability_failure(row):
            return {key: row[key] for key in _CAPABILITY_FAILURE_FIELDS if key in row}
    if event == "failure":
        return None
    fields = _FIELDS[event]
    if event == "review-round" and row.get("cap_cycle"):
        fields = (*fields, "role", "dirty", "evidence", "report")
    if fields is None:
        return row
    if event == "complete" and core._entry_role(row) != "implementer":
        return {key: row[key] for key in ("event", "ts", "provider", "model", "outcome") if key in row} | {"event": "capacity-success"}
    if event not in ("review-round", "capacity") and core._entry_role(row) != "implementer":
        return None
    if (event == "complete" and row.get("outcome") not in core.VALID_OUTCOMES
            or event == "friction" and row.get("failure_class") != "context-cap"
            or event == "stalled-tick" and row.get("classification") != "stalled"):
        return None
    compact = {key: row[key] for key in (*_COMMON_FIELDS, *fields) if key in row}
    corrections = core._sibling_module("orch_identity_corrections")
    if row.get("ref"):
        compact["_source_digest"] = corrections.digest(row)
    return compact


def _restore_projection(core, row):
    # Only trust metadata produced by the field whitelist above, never raw payloads.
    if ("_source_digest" in row and _FIELDS.get(row["event"]) is not None
            and not (row["event"] == "select" and row.get("base") and row.get("role") == "reviewer")):
        projection = core._sibling_module("orch_identity_corrections").RowProjection(row, row["_source_digest"])
        del projection["_source_digest"]
        return projection
    return row


def _utc_key(stamp):
    return stamp.astimezone(timezone.utc).isoformat(timespec="microseconds")


def _latest_usage(entries, key, observation):
    prior = entries.get(key)
    if prior is None or observation[0] >= prior[0]:
        entries[key] = observation


class _LedgerSummary:
    def __init__(self, usage_until, backlog=False, model_views=False):
        self.rows = []
        self.shadow_rows = []
        self.strict_invalid = False
        self.backlog = backlog
        self.model_views = model_views
        self.line_count = 0
        self.segments = []
        self.end = None
        self.usage_until = usage_until
        self.usage = {} if usage_until is not None else None
        self.next_usage = None

    def add(self, core, row, *, pos=None):
        if not self.backlog and not self.model_views and self.usage is None and isinstance(row, dict):
            ev = row.get("event")
            if ev not in _SHADOW_SKIP_EVENTS and row.get("component") != core._ledger.SKILL_COMPONENT:
                self.shadow_rows.append((self.line_count if pos is None else pos, row))
        if self.usage is not None and isinstance(row, dict) and row.get("event") == "usage":
            self.add_usage(core, row)
        elif self.model_views and isinstance(row, dict) and row.get("event") in _MODEL_VIEW_EVENTS:
            self.rows.append(row)
        elif (compact := _compact(core, row)) is not None:
            self.rows.append(compact)

    def add_usage(self, core, row):
        key = row.get("run_key")
        if not isinstance(key, str) or not key or core._entry_role(row) != "implementer":
            return
        stamp = core._ts({"ts": row.get("observed_at") or row.get("ts")})
        if stamp is None:
            return
        time_key = _utc_key(stamp)
        if time_key > self.usage_until:
            self.next_usage = min(self.next_usage or time_key, time_key)
        else:
            model = row.get("model")
            value = core._usage_module()._value
            usage = core._map(row.get("usage"))
            counts = [value(usage, field) for field in ("input_tokens", "output_tokens")]
            tokens = sum(counts) if None not in counts else None
            _latest_usage(self.usage, key, (time_key, model if isinstance(model, str) else None, tokens))

    def extend(self, entry):
        if self.backlog:
            self.rows.extend((self.line_count + pos, row) for pos, row in entry["rows"])
            self.line_count += entry["line_count"]
        else:
            if not self.model_views and self.usage is None and "shadow_rows" in entry:
                self.shadow_rows.extend((self.line_count + pos, row) for pos, row in entry["shadow_rows"])
                self.line_count += entry.get("line_count", 0)
                if entry.get("strict_invalid"):
                    self.strict_invalid = True
            self.rows.extend(entry["rows"])
        self.segments.append((len(entry["rows"]), entry.get("evidence_digest")))
        if self.usage is not None:
            for key, observation in entry["usage"].items():
                _latest_usage(self.usage, key, observation)
            if next_usage := entry.get("next_usage"):
                self.next_usage = min(self.next_usage or next_usage, next_usage)

    def payload(self, resumed_digest=None):
        fields = {"rows": self.rows}
        if self.backlog:
            fields["line_count"] = self.line_count
        elif self.usage is None:
            if not self.model_views:
                fields["line_count"] = self.line_count
                fields["shadow_rows"] = self.shadow_rows
                if self.strict_invalid:
                    fields["strict_invalid"] = True
            fields["evidence_digest"] = resumed_digest or sha256(json.dumps(self.rows, separators=(",", ":")).encode()).hexdigest()
        else:
            fields.update(usage=self.usage, next_usage=self.next_usage)
        return fields


def _summarize_backlog(stream, summary, pending):
    for line in stream:
        if pending is not None and not line.endswith(b"\n"):
            pending.append(line)
            break
        if not line.isascii():
            line.decode("utf-8")
        for raw in line.splitlines() if b"\r" in line else (line,):
            pos = summary.line_count
            summary.line_count += 1
            if b"\\u" not in raw and not any(event in raw for event in _BACKLOG_BYTES):
                continue
            try:
                row = json.loads(raw)
            except (ValueError, RecursionError):
                continue
            if isinstance(row, dict) and row.get("event") in BACKLOG_EVENTS:
                summary.rows.append((pos, row))


def _summarize(core, stream, summary, *, pending=None):
    """Keep only the evidence requested by the active reader."""
    if summary.backlog:
        return _summarize_backlog(stream, summary, pending)
    positions = (
        [summary.line_count, summary.line_count, summary.strict_invalid]
        if (summary.usage is None and not summary.model_views) else None
    )
    for row in _parsed_rows(
        stream, pending, include_usage=summary.usage is not None, model_views=summary.model_views, positions=positions,
    ):
        summary.add(core, row, pos=positions[1] if positions is not None else None)
    if positions is not None:
        summary.line_count = positions[0]
        summary.strict_invalid = positions[2]


def _cache_version(core, *, backlog=False, model_views=False):
    rules = (
        _SUMMARY_FORMAT, _COMMON_FIELDS, _FIELDS, core.HANDBACK_OUTCOMES,
        core._ledger.VALID_ROLES, core._ledger.MEASURED_FINISH_OUTCOMES, core.VALID_OUTCOMES,
    )
    if backlog:
        rules += ("backlog-1", BACKLOG_EVENTS)
    if model_views:
        rules += ("model-views-1", _MODEL_VIEW_EVENTS)
    return sha256(json.dumps(rules, sort_keys=True).encode("utf-8")).hexdigest()


def _packed(entry):
    if not entry or not entry.get("shadow_rows"):
        return entry
    raw = json.dumps(entry["shadow_rows"], separators=(",", ":")).encode()
    return {**entry, "shadow_rows": base64.b64encode(zlib.compress(raw, 1)).decode("ascii")}


def _write_cache(core, path, version, **fields):
    with suppress(OSError, ValueError, RecursionError):
        if "archives" in fields:
            fields["archives"] = {key: _packed(entry) for key, entry in fields["archives"].items()}
        if "active" in fields:
            fields["active"] = _packed(fields["active"])
        payload = {"version": version, **fields}
        data = json.dumps(payload, separators=(",", ":"))
        core._atomic_text(path, data + "\n", mode=0o600)


def _read_cache(path, version, usage_until, field):
    try:
        with open(path, encoding="utf-8") as stream:
            cache = json.load(stream)
        if cache["version"] != version or field not in cache:
            return {}
        if usage_until is not None:
            previous = cache.get("usage_until")
            next_usage = cache.get("next_usage")
            if (not isinstance(previous, str) or usage_until < previous
                    or (next_usage is not None and (not isinstance(next_usage, str) or usage_until >= next_usage))):
                return {}
        entries = cache[field]
        if not isinstance(cache.get("archives", {}), dict):
            return {}
        for entry in entries.values() if field == "archives" else (entries,):
            if isinstance(entry, dict) and isinstance(raw := entry.get("shadow_rows"), str):
                entry["shadow_rows"] = json.loads(zlib.decompress(base64.b64decode(raw, validate=True)))
        return cache
    except (OSError, ValueError, KeyError, TypeError, RecursionError, zlib.error):
        pass
    return {}


def _archive_identity(stat):
    return [stat.st_size, stat.st_dev, stat.st_ino, stat.st_mtime_ns]


def _valid_cached_entry(entry, include_usage, backlog=False, model_views=False):
    if not isinstance(entry, dict):
        return False
    rows = entry.get("rows")
    if backlog:
        count = entry.get("line_count")
        return (type(count) is int and count >= 0 and isinstance(rows, list)
                and all(isinstance(pair, list) and len(pair) == 2 and type(pair[0]) is int and 0 <= pair[0] < count
                        and isinstance(pair[1], dict) and pair[1].get("event") in BACKLOG_EVENTS for pair in rows))
    if not include_usage and not isinstance(entry.get("evidence_digest"), str):
        return False
    if not isinstance(rows, list) or not all(isinstance(row, dict) and (_is_ranking_event(row.get("event"))
                or model_views and row.get("event") in _MODEL_VIEW_EVENTS) for row in rows):
        return False
    if not include_usage:
        if model_views:
            return True
        count = entry.get("line_count")
        shadow = entry.get("shadow_rows")
        return (
            type(count) is int and count >= 0 and isinstance(shadow, list)
            and isinstance(entry.get("strict_invalid", False), bool)
            and all(isinstance(pair, list) and len(pair) == 2 and type(pair[0]) is int
                    and 0 <= pair[0] < count and isinstance(pair[1], dict) for pair in shadow)
        )
    usage = entry.get("usage")
    next_usage = entry.get("next_usage")
    return (
        (next_usage is None or isinstance(next_usage, str))
        and isinstance(usage, dict)
        and all(isinstance(value, list) and len(value) == 3 and isinstance(value[0], str)
                and isinstance(value[1], (str, type(None)))
                and (value[2] is None or type(value[2]) is int and value[2] >= 0) for value in usage.values())
    )


def _archive_summary(core, path, previous, summary):
    identity = _archive_identity(os.stat(path))
    if _valid_cached_entry(previous, summary.usage is not None, summary.backlog, summary.model_views) and previous.get("identity") == identity:
        summary.extend(previous)
        return previous

    segment = _LedgerSummary(summary.usage_until, summary.backlog, summary.model_views)
    with open(path, "rb") as stream:
        identity = _archive_identity(os.fstat(stream.fileno()))
        _summarize(core, stream, segment)
        entry = {"identity": identity, **segment.payload()}
        summary.extend(entry)
        if _archive_identity(os.fstat(stream.fileno())) == identity:
            return entry
    return None


def _active_identity(stream):
    stat = os.fstat(stream.fileno())
    return [*_archive_identity(stat), stat.st_ctime_ns]


def _anchor(stream, offset):
    length = min(_ANCHOR_BYTES, offset)
    stream.seek(0)
    head = stream.read(length)
    stream.seek(offset - length)
    tail = stream.read(length)
    return sha256(head + tail).hexdigest()


def _verification_due(previous, now):
    reads = previous.get("reads_since_verification")
    verified = previous.get("verified_at_ns")
    last_read = previous.get("read_at_ns")
    return (
        type(reads) is not int or not 0 <= reads < _VERIFY_EVERY_READS - 1
        or type(verified) is not int or type(last_read) is not int
        or not verified <= last_read <= now
        or now - verified > _VERIFY_MAX_AGE_NS
    )


def _resume_offset(stream, previous, identity, now):
    if _verification_due(previous, now):
        return None
    old = previous.get("identity")
    offset = previous.get("offset")
    if not isinstance(old, list) or len(old) != len(identity) or type(offset) is not int:
        return None
    size = identity[0]
    if type(old[0]) is not int or not 0 <= offset <= old[0] <= size or old[1:3] != identity[1:3]:
        return None
    if size == old[0] and old != identity:
        return None
    return offset if _anchor(stream, offset) == previous.get("anchor") else None


def _active_summary(core, stream, previous, summary):
    identity = _active_identity(stream)
    now = time_ns()
    valid = _valid_cached_entry(previous, summary.usage is not None, summary.backlog, summary.model_views)
    offset = _resume_offset(stream, previous, identity, now) if valid else None
    if offset == identity[0]:
        summary.extend(previous)
        return previous

    verification = {"verified_at_ns": now, "read_at_ns": now, "reads_since_verification": 0}
    if offset is not None:
        verification.update(verified_at_ns=previous["verified_at_ns"],
                            reads_since_verification=previous["reads_since_verification"] + 1)

    pending = []
    segment = _LedgerSummary(summary.usage_until, summary.backlog, summary.model_views)
    if offset is not None:
        segment.extend(previous)
    stream.seek(offset or 0)
    _summarize(core, stream, segment, pending=pending)
    next_offset = stream.tell() - sum(map(len, pending))
    if offset is not None and next_offset == offset and identity == previous.get("identity"):
        summary.extend(previous)
        if pending:
            _summarize(core, pending, summary)
        return previous

    unchanged = (
        offset is not None and len(segment.rows) == len(previous["rows"])
        and len(segment.shadow_rows) == len(previous.get("shadow_rows", ()))
        and segment.strict_invalid == bool(previous.get("strict_invalid", False))
    )
    entry = {
        "identity": identity,
        "offset": next_offset,
        "anchor": _anchor(stream, next_offset),
        **segment.payload(previous.get("evidence_digest") if unchanged else None),
        **verification,
    }
    summary.extend(entry)
    if pending:
        _summarize(core, pending, summary)

    return entry if _active_identity(stream) == identity else previous


def _within_window(core, rows, since):
    if since is None:
        return list(rows)
    return [(pos, row) for pos, row in rows if (stamp := core._ts(row)) is not None and stamp >= since]


class _RankingRows(list):
    """Rows and the ordered digests of the complete segments that produced them."""

    def __init__(self, rows, summary):
        super().__init__(rows)
        segments = summary.segments
        self.fingerprint = (tuple(digest for count, digest in segments if count)
                            if segments and len(self) == sum(count for count, _ in segments) else None)
        self.shadow_rows = tuple(summary.shadow_rows)
        self.shadow_strict_invalid = bool(summary.strict_invalid)
        self.end, self.line_count = summary.end, summary.line_count


def _ledger_read_result(core, rows, summary, since, usage, *, legacy=False, path=None):
    shadow_rows = None
    shadow_strict_invalid = False
    if legacy:
        captured = []
        shadow_strict_invalid = True

        def compact_rows():
            for pos, row in rows:
                if (usage is None and isinstance(row, dict)
                        and row.get("event") not in _SHADOW_SKIP_EVENTS
                        and row.get("component") != core._ledger.SKILL_COMPONENT):
                    captured.append((pos, row))
                if summary.usage is not None and row.get("event") == "usage":
                    summary.add_usage(core, row)
                elif summary.model_views and row.get("event") in _MODEL_VIEW_EVENTS:
                    yield pos, row
                elif (compact := _compact(core, row)) is not None:
                    yield pos, _restore_projection(core, compact)

        rows = _within_window(core, compact_rows(), since)
        shadow_rows = tuple(captured)
    else:
        rows = ((pos, _restore_projection(core, row) if "_source_digest" in row and row["event"] not in _MODEL_VIEW_EVENTS else row) for pos, row in rows)
        rows = _RankingRows(rows, summary) if since is None and usage is None else _within_window(core, rows, since)
        shadow_rows = getattr(rows, "shadow_rows", None)
        shadow_strict_invalid = bool(getattr(rows, "shadow_strict_invalid", summary.strict_invalid))
    if usage is not None:
        usage.update(summary.usage)
    if (path is not None and since is None and usage is None and not summary.model_views
            and (change := core._refs.current_change()) and change.admission):
        router = core._sibling_module("orch_identity_shadow_router")
        router.configure_context(
            core, shadow_rows=shadow_rows, shadow_strict_invalid=shadow_strict_invalid, ledger_path=path,
        )
        router._record_reader(router._state(change), "selection_history")
    return rows


def extend_rows(core, rows, lines):
    """Add what a fresh default strict read would add for `lines` appended after `rows` was read."""
    summary = _LedgerSummary(None)
    summary.line_count = rows.line_count
    _summarize(core, lines, summary)
    for row in summary.rows:
        if "_source_digest" in row and row["event"] not in _MODEL_VIEW_EVENTS:
            row = _restore_projection(core, row)
        rows.append((len(rows), row))
        rows.fingerprint = None
    rows.shadow_rows += tuple(summary.shadow_rows)
    rows.shadow_strict_invalid |= bool(summary.strict_invalid)
    rows.line_count = summary.line_count


def ranking_rows(core, path, *, since=None, usage=None, usage_until=None, backlog=False, cache_writes=True, strict=False, model_views=False, identity_only=False):
    """Read ordered evidence or the identity of its JSONL snapshot without projecting rows."""
    path = os.path.realpath(path)
    if strict and since is None and usage is None and not (backlog or model_views or identity_only):
        change = core._refs.current_change()
        held = change and getattr(change, "prepared_history", None)
        if (held and held.path == path and held.rows is not None
                and (getattr(change, "preparing", False) or hasattr(change, "prepared_guard"))):
            return held.rows
    usage_until = _utc_key(usage_until) if usage is not None else None
    suffix = ".backlog-cache.json" if backlog else ".compare-cache.json" if usage is not None else ".selection-cache.json"
    if model_views:
        suffix = ".model-rows-cache.json"
    cache_path = path + suffix
    split = not (backlog or model_views or usage is not None)
    archive_path = path + ".archives" + suffix
    enabled = os.getenv("AO_LEDGER_CACHE") != "0"
    version = _cache_version(core, backlog=backlog, model_views=model_views) if enabled else None
    previous = archived = {}
    if enabled and not identity_only:
        previous = _read_cache(cache_path, version, usage_until, "active")
        archived = _read_cache(archive_path, version, None, "archives") if split else previous
    archives_before = archived.get("archives", {})
    active_before = previous.get("active")
    archives_after, active_after = {}, None
    summary = _LedgerSummary(usage_until, backlog, model_views)
    try:
        store = core._ledger.backend(path)
        if store.ordered():
            if identity_only:
                return None
            _summarize(core, (line.encode("utf-8") for _, _, line in store.lines()), summary)
            if backlog:
                return _within_window(core, summary.rows, since)
            return _ledger_read_result(core, enumerate(summary.rows), summary, since, usage, path=path)
        with core._ledger._ledger_snapshot(path, binary=True) as (archives, active):
            if identity_only:
                return [version, [[archive, _view_identity(os.stat(archive))] for archive in archives],
                        _view_identity(os.fstat(active.fileno())) if active else None]
            for archive in archives:
                entry = _archive_summary(core, archive, archives_before.get(archive), summary)
                if entry is not None:
                    archives_after[archive] = entry
            if active is not None:
                if enabled:
                    active_after = _active_summary(core, active, active_before, summary)
                else:
                    _summarize(core, active, summary)
                info = os.fstat(active.fileno())
                summary.end = info.st_dev, info.st_ino, active.tell()
    except UnicodeError:
        if backlog:
            raise
        summary = _LedgerSummary(usage_until, backlog, model_views)
        return _ledger_read_result(core, core._ledger.backend(path).iter_entries(strict=strict), summary, since, usage, legacy=True, path=path)
    except OSError:
        if identity_only:
            return None
        if backlog or strict:
            raise
        # Keep rows already read, as the general ledger reader does.
        return _ledger_read_result(core, enumerate(summary.rows), summary, since, usage, path=path)
    if enabled and cache_writes:
        archives_changed = archives_after != archives_before
        if split and archives_changed:
            _write_cache(core, archive_path, version, archives=archives_after)
        write_active = (not previous and archives_after) if split else archives_changed
        if active_after is not active_before or write_active:
            fields = {} if split else {"archives": archives_after}
            if usage is not None:
                fields.update(usage_until=usage_until, next_usage=summary.next_usage)
            _write_cache(core, cache_path, version, active=active_after, **fields)
    if backlog:
        return _within_window(core, summary.rows, since)
    return _ledger_read_result(core, enumerate(summary.rows), summary, since, usage, path=path)


def _view_identity(info):
    return [*_archive_identity(info), info.st_ctime_ns]
