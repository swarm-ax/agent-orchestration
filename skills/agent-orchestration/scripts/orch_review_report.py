"""Import reviewer verdicts and finding counts."""

import os


def review_report_contract(core):
    policy = core._review_rounds
    return (
        "REVIEWER ONLY: Start the report with these headers, using one verdict and actual counts.",
        "VERDICT: " + "|".join(policy.REVIEW_RESULTS) + " (use findings + regression-vs-base on round 1 or vs base; regression only after a prior fix)",
        "FINDINGS: CLASS=COUNT ... (required for findings; clean permits positive counts only for "
        + " or ".join(policy.REVIEW_NONBLOCKING_CLASSES)
        + "); when VERDICT is not clean, also include a separate line starting with ITEMS: <id>:<class>:<real|ci|contrived> ... (e.g. ITEMS: F1:security:real F2:accepted-risk:contrived)",
        "Finding classes: " + ", ".join(policy.REVIEW_FINDING_CLASSES),
    )


class ReportFormatError(ValueError):
    def __init__(self, message, example=()):
        super().__init__(message)
        self.example = example


class BlockingReportError(ReportFormatError):
    pass


class MissingFindingsError(ValueError):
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
        raise ReportFormatError(
            f"{exc}{resolves}; then run {_repeat_report_import(core, a)}", exc.example,
        ) from None


def review_report_result(path, finding_counts, results, classes_allowed, nonblocking, blocking, *, items=None, parse_items=None):
    headers = {}
    try:
        return _parse_report(path, headers, finding_counts, results, classes_allowed, nonblocking, blocking,
                             items, parse_items)
    except ValueError as exc:
        result = headers.get("VERDICT")
        blocking_error = isinstance(exc, BlockingReportError)
        missing_findings = isinstance(exc, MissingFindingsError)
        if result not in results or (blocking_error and result == "clean"):
            result = "findings"
        positive = blocking[0] if blocking_error or missing_findings or result == "findings" else None
        example = (
            f"VERDICT: {result}",
            "FINDINGS: " + " ".join(f"{kind}={int(kind == positive)}" for kind in classes_allowed),
        )
        message = str(exc)
        if missing_findings:
            message += f"; use actual counts in {example[1]}"
        error = BlockingReportError if blocking_error else ReportFormatError
        raise error(message, example) from None


def _parse_report(path, headers, finding_counts, results, classes_allowed, nonblocking, blocking, items, parse_items):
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
    findings = headers.get("FINDINGS", "")
    zero_findings = findings.casefold() in ("", "none")
    classes, severity = [], {}
    for value in [] if zero_findings else findings.split():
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
        raise ValueError("use FINDINGS: with only " + " or ".join(nonblocking) + " for VERDICT: clean")
    if not counts and (result == "findings" or (result != "clean" and "FINDINGS" in headers and zero_findings)):
        raise MissingFindingsError(f"include FINDINGS: CLASS=COUNT ... for VERDICT: {result}")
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
