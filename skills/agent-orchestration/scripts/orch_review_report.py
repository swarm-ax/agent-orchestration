"""Import reviewer verdicts and finding counts."""

import os


class BlockingReportError(ValueError):
    pass


def _repeat_report_import(core, a):
    identity = ("selection",) if a.selection else ("run_id", "reviewer")
    evidence = [flag for value in a.evidence for flag in ("--evidence", value)]
    return core._orch_command(
        a, "review-round", "--ref", a.ref, "--from-report", a.from_report, *evidence,
        *(("--dirty",) if a.dirty else ()),
        preserve=(*identity, "repo", "repo_dir", "base", "head", "delta_from", "rebase_from", "merge_from",
                  "implementer", "report", "forge_state", "available", "assets", "catalog", "ledger", "now"),
    )


def review_result(core, a, items):
    rounds = core._review_rounds
    if not a.from_report:
        return a.result, rounds._review_finding_counts(a.finding_class), []
    if a.result is not None or a.finding_class:
        raise ValueError("use --from-report or --result and --finding-class")
    try:
        return review_report_result(
            a.from_report, rounds._review_finding_counts, rounds.REVIEW_RESULTS, rounds.REVIEW_FINDING_CLASSES,
            rounds.REVIEW_NONBLOCKING_CLASSES, rounds.REVIEW_CAP_BLOCKING_CLASSES, items=items,
            parse_items=core._sibling_module("orch_review_adjudicate").parse_items,
        )
    except BlockingReportError as exc:
        resolves = "; omit --resolves while blocking findings remain" if a.resolves else ""
        raise ValueError(f"{exc}{resolves}; then run {_repeat_report_import(core, a)}") from None


def review_report_result(path, finding_counts, results, classes_allowed, nonblocking, blocking, *, items=None, parse_items=None):
    headers = {}
    try:
        with open(os.path.expanduser(path), encoding="utf-8") as stream:
            for line in stream:
                key, sep, value = line.partition(":")
                if key.split()[:1] == ["ITEMS"] and (not sep or key != "ITEMS"):
                    raise ValueError("use ITEMS: F1:class[:reach] at the start of a line")
                if key.split()[:1] == ["UNEXECUTED"] and (not sep or key != "UNEXECUTED"):
                    raise ValueError("use UNEXECUTED: item, item at the start of a line")
                if key not in ("VERDICT", "FINDINGS", "ITEMS", "UNEXECUTED"):
                    continue
                if key in headers:
                    raise ValueError(f"use one {key}: line in --from-report")
                headers[key] = value.strip()
    except (OSError, UnicodeError):
        raise ValueError("pass a readable UTF-8 review file with --from-report") from None
    result = headers.get("VERDICT")
    if result not in results:
        raise ValueError("use VERDICT: " + "|".join(results) + " in --from-report")
    classes, severity = [], {}
    for value in headers.get("FINDINGS", "").split():
        kind, sep, number = value.partition("=")
        if kind in ("blocking", "important", "nit"):
            if not sep or not number.isdecimal() or kind in severity:
                raise ValueError("use FINDINGS: blocking=N important=N nit=N with non-negative counts")
            severity[kind] = int(number)
        elif sep and number == "0" and kind in classes_allowed:
            continue
        else:
            classes.append(value)
    counts = finding_counts(classes)
    _require_blocking_classes(result, counts, severity.get("blocking", 0), blocking)
    if counts and severity.get("important", 0):
        print("advisory: severity counts are not added to classes; verify every important finding and edit FINDINGS: CLASS=COUNT to include it")
    if not counts:
        counts = {k: v for k, v in (("other", severity.get("important", 0)),
                                     ("follow-up", severity.get("nit", 0))) if v}
    if "ITEMS" in headers:
        items.extend(parse_items(headers["ITEMS"], counts, classes_allowed))
    if result == "clean" and any(k not in nonblocking for k in counts):
        raise ValueError("use FINDINGS: with only follow-up or accepted-risk for VERDICT: clean")
    if result == "findings" and not counts:
        raise ValueError("include FINDINGS: CLASS=COUNT ... for VERDICT: findings")
    unexecuted = []
    if "UNEXECUTED" in headers:
        unexecuted = [item.strip() for item in headers["UNEXECUTED"].split(",")]
        if not valid_unexecuted(unexecuted):
            raise ValueError("list distinct, nonempty item names in UNEXECUTED: item, item")
    return result, counts, unexecuted


def valid_unexecuted(items):
    return (isinstance(items, list) and bool(items)
            and all(isinstance(item, str) and item and item == item.strip()
                    and "," not in item and item.isprintable() for item in items)
            and len(set(items)) == len(items))


def _require_blocking_classes(result, counts, severity, blocking):
    classified = {kind: counts[kind] for kind in blocking if kind in counts}
    if severity > sum(classified.values()):
        verdict = "use VERDICT: findings and " if result == "clean" else ""
        raise BlockingReportError(
            f"hold review recording: FINDINGS: blocking={severity} needs a blocking class for each finding; "
            f"{verdict}keep blocking={severity} and add the matching CLASS=COUNT entries from {', '.join(blocking)}"
        )
    if result == "clean" and classified:
        findings = " ".join(f"{kind}={count}" for kind, count in classified.items())
        raise BlockingReportError(
            f"hold review recording: VERDICT: clean conflicts with blocking FINDINGS: {findings}; "
            "correct the report to VERDICT: findings"
        )
