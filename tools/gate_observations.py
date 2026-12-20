"""Version-controlled exceptions for comparing gate replays.

Declare the exact ledger paths or output forms in the PR that introduces them.
Remove an entry when the corresponding data starts controlling a decision.
The shadow admission emitter reports one comparison with a named ledger reader.
"""

import json
import re


LEDGER_FIELDS = {
    ("ref_shadow",): "Records disagreements with the existing admission predicate.",
    ("ref_identity",): "Stores identity evidence while admission still uses the existing predicate.",
    ("ref_identity", "item_kind"): "Records the item classification inside an existing shadow identity.",
}

CAP_FRICTION_SIGNATURE = re.compile(r"hold:land-check(?:-[a-z0-9_-]+)?:review-cap")
CAP_FRICTION_DETAIL = re.compile(r": reason=[a-z]+(?:-[a-z]+)* rounds=[0-9]+/[1-9][0-9]*")


OUTPUT_FIELD = "shadow advisory output"
SHADOW_ADVISORY = re.compile(
    r"advisory: [^\r\n]{1,160} "
    r"\((?:attempt|author|binding|cap|cap-update|checkout|dispatch|exception|moved|peers|"
    r"review-round|scope|selected-review|self-review)\) "
    r"(?:current=same shadow=(?:distinct|unresolved)|current=distinct shadow=(?:same|unresolved))"
)


def cap_friction_note_change(before, after):
    signature = before.get("signature")
    if (before.get("event") != "friction" or not isinstance(signature, str)
            or not CAP_FRICTION_SIGNATURE.fullmatch(signature) or after.get("signature") != signature):
        return None
    for bare, detailed, direction in ((before, after, "added"), (after, before, "removed")):
        note = detailed["note"]
        if (bare["note"] == signature and isinstance(note, str) and note.startswith(signature)
                and CAP_FRICTION_DETAIL.fullmatch(note[len(signature):])):
            return "review-cap friction note detail", direction
    return None


def ledger_row_changes(before, after, path=()):
    """Return recognized telemetry changes, or None if any other part of the row changed."""
    observations = set()
    for key in before.keys() | after.keys():
        field = (*path, key)
        if key not in before or key not in after:
            if field not in LEDGER_FIELDS:
                return None
            observations.add((key, "added" if key in after else "removed"))
            continue
        left, right = before[key], after[key]
        if isinstance(left, dict) and isinstance(right, dict):
            nested = ledger_row_changes(left, right, field)
            if nested is None:
                return None
            observations.update(nested)
        elif json.dumps(left, sort_keys=True) != json.dumps(right, sort_keys=True):
            if not path and key == "note" and (change := cap_friction_note_change(before, after)):
                observations.add(change)
            else:
                return None
    return observations


def _split_output(lines):
    remaining, shadow = [], []
    for line in lines:
        target = shadow if isinstance(line, str) and SHADOW_ADVISORY.fullmatch(line) else remaining
        target.append(line)
    return remaining, shadow


def output_changes(before, after):
    """Count shadow advisories when the only difference is their appearance or disappearance."""
    if before == after:
        return {}
    old_rest, old_shadow = _split_output(before)
    new_rest, new_shadow = _split_output(after)
    if old_rest != new_rest or (old_shadow and new_shadow):
        return None
    if new_shadow:
        return {(OUTPUT_FIELD, "added"): len(new_shadow)}
    return {(OUTPUT_FIELD, "removed"): len(old_shadow)}
