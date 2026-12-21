"""Validate inline dispositions under the review lock and replay their audit trail."""

from collections import Counter
import hashlib
from io import BytesIO
import json
import os
import re
import subprocess

EVENT = "ReviewFindingAdjudicated"
REASONS = {"contrived_input", "unreachable_guard", "trusted_boundary_only",
           "fault_injection_only", "duplicate_of_fixed"}
EXAMPLE = ('--adjudicate \'{"finding_id":"F1","original_class":"security",'
           '"adjudicated_class":"accepted-risk","reason_code":"unreachable_guard",'
           '"evidence_ref":"src/app.py:12","note":"Guard rejects this input"}\'')
HEADER = "## Orchestrator adjudications"


def parse_items(value, counts, allowed):
    items, errors, seen = [], [], set()
    for token in value.split():
        match = re.fullmatch(r"([A-Za-z0-9][\w.-]*):([a-z-]+)(?::(real|ci|contrived))?", token, re.ASCII)
        if not match or match[2] not in allowed:
            errors.append("invalid " + token)
            continue
        key, kind, reach = match.groups()
        if key in seen:
            errors.append("duplicate " + key)
        seen.add(key)
        items.append(dict(finding_id=key, original_class=kind, original_reach=reach or "real"))
    actual = Counter(item["original_class"] for item in items)
    errors.extend(f"{kind}={actual[kind]} expected {counts.get(kind, 0)}"
                  for kind in allowed if actual[kind] != counts.get(kind, 0))
    if errors:
        raise ValueError("correct ITEMS: F1:class[:reach] in --from-report: " + ", ".join(errors))
    return items


def _is_lineage_ratchet(row):
    depth = row.get("lineage_depth")
    if not (isinstance(depth, int) and not isinstance(depth, bool) and depth >= 1):
        return False
    return os.environ.get("AO_NO_DAEMON") != "1" and os.environ.get("AO_ENGINE") != "python"


def projected(row, options):
    counts = row.get("finding_classes")
    if not isinstance(counts, dict) or not counts:
        return counts
    delta = row.get("scope") == "delta" or row.get("delta_from")
    ratchet = delta or _is_lineage_ratchet(row)
    if not row.get("items") and not (ratchet and "other" in counts):
        return counts
    result = counts.copy()
    changes = {d["finding_id"]: d["adjudicated_class"] for d in row.get("_adjudications", ())}
    for item in row.get("items", ()):
        kind = item["original_class"]
        target = changes.get(item["finding_id"])
        if not target and kind == "other" and item["original_reach"] == "contrived":
            target = "accepted-risk"
        if target:
            result[kind] -= 1
            if not result[kind]:
                del result[kind]
            result[target] = result.get(target, 0) + 1
    if ratchet and options.get("block_other_in_delta") is not True and "other" in result:
        result["follow-up"] = result.get("follow-up", 0) + result.pop("other")
    return result


def verify_proofs(root, head, refs):
    if not refs:
        return True
    if not re.fullmatch(r"[a-f0-9]{40}(?:[a-f0-9]{24})?", head or ""):
        return False
    paths = {}
    for ref in refs:
        match = re.fullmatch(r"([^:\\\x00-\x1f]+)(?::([1-9][0-9]{0,8})|::([\w.-]+))", ref)
        if not match or any(part in ("", ".", "..") for part in match[1].split("/")):
            return False
        paths.setdefault(match[1], []).append(match)
    # One process per round, one blob per path, independent of the checkout.
    query = head + "\n" + "".join(f"{head}:{path}\n" for path in paths)
    try:
        proc = subprocess.run(["git", "--no-replace-objects", "cat-file", "--batch"],
                              cwd=root, input=query.encode(), capture_output=True, timeout=5)
        stream = BytesIO(proc.stdout)
        oid, kind, size = stream.readline().split()
        if proc.returncode or oid != head.encode() or kind != b"commit":
            return False
        stream.seek(int(size) + 1, 1)
        for matches in paths.values():
            _, kind, size = stream.readline().split()
            blob = stream.read(int(size))
            if kind != b"blob" or stream.read(1) != b"\n":
                return False
            lines = blob.count(b"\n") + int(bool(blob) and not blob.endswith(b"\n"))
            for match in matches:
                if match[2]:
                    if int(match[2]) > lines:
                        return False
                elif not re.search(rb"(?<!\w)" + re.escape(match[3].encode()) + rb"(?!\w)", blob):
                    return False
        return True
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return False


def unique_object(pairs):
    if len(dict(pairs)) != len(pairs):
        raise ValueError
    return dict(pairs)


def specs(values):
    fields = {"finding_id", "original_class", "adjudicated_class", "reason_code", "evidence_ref", "note"}
    seen = set()
    for value in values:
        try:
            raw = json.loads(value, object_pairs_hook=unique_object)
        except (ValueError, TypeError, RecursionError):
            raw = None
        for spec in (raw or [None]) if isinstance(raw, list) else [raw]:
            if (not isinstance(spec, dict) or not fields <= spec.keys() <= fields | {"actor_role"}
                    or any(not isinstance(v, str) or not v.strip() or not v.isprintable() for v in spec.values())
                    or spec.get("actor_role", "orchestrator") != "orchestrator"
                    or spec["reason_code"] not in REASONS or len(spec["note"].strip()) < 12
                    or spec["adjudicated_class"] not in ("accepted-risk", "follow-up")
                    or spec["finding_id"] in seen):
                raise ValueError("invalid or duplicate disposition; use " + EXAMPLE)
            seen.add(spec["finding_id"])
            yield spec


def adjudication_history(core, path):
    reader = core._sibling_module("orch_selection_history")
    for _, event in reader.ranking_rows(core, path, strict=True):
        if event.get("event") == EVENT:
            data = event.get("data")
            if (not isinstance(data, dict) or not isinstance(data.get("adjudication_id"), str)
                    or not all(isinstance(v, str) for v in data.values())):
                raise ValueError("restore malformed adjudication evidence and rerun land-check")
            yield data


def identifier(data, row):
    payload = dict(data, repo=row["repo"], ref=row["ref"], round_run_id=row["run_id"],
                   fencing_token=row.get("head") or row["run_id"])
    payload.pop("adjudication_id", None)
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()


def attach(core, path, rows):
    if any("_adjudications" in row for row in rows):
        raise ValueError("remove injected dispositions from the raw review ledger and rerun land-check")
    if not any(row.get("adjudication_ids") for row in rows):
        return rows
    events = {d["adjudication_id"]: d for d in adjudication_history(core, path)}
    for i, row in enumerate(rows):
        if ids := row.get("adjudication_ids"):
            if (not isinstance(ids, list) or not all(isinstance(k, str) for k in ids)
                    or not isinstance(row.get("items"), list)):
                raise ValueError("restore the original review items and rerun land-check")
            linked = []
            for key in ids:
                d = events.get(key)
                if (not d or identifier(d, row) != key or not core._runs.same(d.get("round_run_id"), row["run_id"])
                        or d.get("actor_role") != "orchestrator" or d.get("original_class") == "ci-fail"
                        or d.get("adjudicated_class") not in ("follow-up", "accepted-risk")
                        or any(old["finding_id"] == d.get("finding_id") for old in linked)
                        or not any(item["finding_id"] == d["finding_id"] and item["original_class"] == d["original_class"]
                                   for item in row["items"])):
                    raise ValueError("restore the missing adjudication ledger evidence and rerun land-check")
                linked.append(d)
            rows[i] = dict(row, _adjudications=linked)
    return rows


def prepare_adjudications(core, args, path, root, row, previous, options, snapshot, authors, retry):
    values = getattr(args, "adjudicate", None)
    if not values:
        return []
    try:
        requests = list(specs(values))
        if not row.get("items") or previous:
            raise ValueError("use a fresh --from-report with ITEMS: F1:security and " + EXAMPLE)
        run = row["run_id"]
        if core._runs.key(run) in authors or core._runs.same(run, row.get("implementer_run")):
            raise ValueError("implementer cannot adjudicate; dispatch an independent review")
        cap = core._sibling_module("orch_review_cap")
        limit = options.get("max_orchestrator_hard_adjudications", 2)
        if type(limit) is not int or limit < 0:
            limit = 2
        prior = {d["adjudication_id"]: d for old in snapshot[0] for d in old.get("_adjudications", ())}
        outcomes, refs = [], []
        has_hard = False
        for spec in requests:
            item = next((i for i in row["items"] if i["finding_id"] == spec["finding_id"]), None)
            kind = spec["original_class"]
            if not item or item["original_class"] != kind or kind in ("follow-up", "accepted-risk"):
                raise ValueError("match the original ITEMS entry; use " + EXAMPLE)
            if kind == "ci-fail":
                raise ValueError("fix ci-fail and rerun CI")
            if kind != "other":
                if row.get("cap_decision") or snapshot[1] or cap.ordinary_rounds([*snapshot[0], row], options) >= options["max_rounds"]:
                    raise ValueError("hard downgrade at cap or final-review requires --needs-owner or a fix")
                has_hard = True
            refs.append(spec["evidence_ref"])
            data = dict(**item, repo=row["repo"], ref=row["ref"], round_run_id=run,
                        actor_run_id=run, actor_model=row.get("model") or "unknown", actor_role="orchestrator",
                        fencing_token=row.get("head") or run)
            data.update(spec)
            data["adjudication_id"] = identifier(data, row)
            prior[data["adjudication_id"]] = data
            outcomes.append(data)
        if has_hard and sum(
                d["original_class"] != "other" and d["actor_role"] == "orchestrator" for d in prior.values()) > limit:
            raise ValueError(f"hard adjudication limit {limit} reached; fix findings or request --needs-owner")
        if not verify_proofs(root, row.get("head"), refs):
            raise ValueError("verify evidence_ref path:line or path::test at --head; use " + EXAMPLE)
        row["adjudication_ids"] = [d["adjudication_id"] for d in outcomes]
        return outcomes
    except ValueError as exc:
        raise ValueError(f"hold review recording: {exc}; record original findings with {retry(row, ())}") from None


def emit(core, path, outcomes, now):
    for data in outcomes:
        core._append_ledger(path, dict(schema=1, event=EVENT, ts=now.isoformat(timespec="seconds"), data=data),
                            ("event", "data"))


def render_adjudications_block(events):
    lines = [HEADER]
    for event in events:
        d = event.get("data", event)
        lines.append(f"- {d['finding_id']} ({d['original_class']} → {d['adjudicated_class']}): "
                     f"{d['reason_code']} — {d['note']} ({d['evidence_ref']})")
    return "\n".join(lines)


def missing_block(core, rows, prepared):
    resolved = {core._runs.key(run) for row in rows for run in row.get("resolves", ())}
    active = [d for row in rows if core._runs.key(row.get("run_id")) not in resolved for d in row.get("_adjudications", ())
              if d["actor_role"] == "orchestrator" and d["original_class"] != "other"]
    if not active:
        return
    body = prepared.state.get("body") if prepared else None
    body = re.sub(r"<!--.*?(?:-->|\Z)", "", body, flags=re.S) if isinstance(body, str) else ""
    section = re.search(r"^## Orchestrator adjudications[ \t]*\r?\n(.*?)(?=^#{1,2}\s|\Z)", body, re.M | re.S)
    if not section or any(not re.search(r"(?<![\w.-])" + re.escape(d["finding_id"]) + r"(?![\w.-])",
                                        section[1]) for d in active):
        return render_adjudications_block(active)
