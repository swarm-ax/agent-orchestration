"""Review evidence, recording, and round limits."""

from contextlib import ExitStack, redirect_stdout
import io
import os
import shlex
from types import SimpleNamespace


try:
    from orch_review_identity_reporting import (
        _review_pointer as _review_pointer,
        _receipt_family as _receipt_family,
        _review_finding_counts as _review_finding_counts,
        _passed_github_checks as _passed_github_checks,
        _review_brief as _review_brief,
        _pr_text_review as _pr_text_review,
        _review_effective as _review_effective,
        _review_relation as _review_relation,
        _review_model as _review_model,
        _review_identity as _review_identity,
        _review_report as _review_report,
        _print_review_range as _print_review_range,
        _report_review_round as _report_review_round,
    )
except ModuleNotFoundError:
    from importlib.util import module_from_spec, spec_from_file_location
    from pathlib import Path

    _spec = spec_from_file_location("orch_review_identity_reporting", Path(__file__).with_name("orch_review_identity_reporting.py"))
    _module = module_from_spec(_spec)
    _spec.loader.exec_module(_module)
    _review_pointer = _module._review_pointer
    _receipt_family = _module._receipt_family
    _review_finding_counts = _module._review_finding_counts
    _passed_github_checks = _module._passed_github_checks
    _review_brief = _module._review_brief
    _pr_text_review = _module._pr_text_review
    _review_effective = _module._review_effective
    _review_relation = _module._review_relation
    _review_model = _module._review_model
    _review_identity = _module._review_identity
    _review_report = _module._review_report
    _print_review_range = _module._print_review_range
    _report_review_round = _module._report_review_round

try:
    from orch_review_policy import (
        DEFAULT_REVIEW_RESULT as DEFAULT_REVIEW_RESULT,
        REVIEW_BLOCKING_CLASSES as REVIEW_BLOCKING_CLASSES,
        REVIEW_FINDING_CLASSES as REVIEW_FINDING_CLASSES,
        REVIEW_NONBLOCKING_CLASSES as REVIEW_NONBLOCKING_CLASSES,
        REVIEW_CAP_BLOCKING_CLASSES as REVIEW_CAP_BLOCKING_CLASSES,
        REVIEW_RESULTS as REVIEW_RESULTS,
        _valid_finding_classes as _valid_finding_classes,
        _text_only_paths as _text_only_paths,
        _review_blocking_classes as _review_blocking_classes,
        _review_nonblocking_classes as _review_nonblocking_classes,
        _review_options as _review_options,
        _review_outcome as _review_outcome,
    )
except ModuleNotFoundError:
    from importlib.util import module_from_spec, spec_from_file_location
    from pathlib import Path

    _spec = spec_from_file_location("orch_review_policy", Path(__file__).with_name("orch_review_policy.py"))
    _module = module_from_spec(_spec)
    _spec.loader.exec_module(_module)
    DEFAULT_REVIEW_RESULT = _module.DEFAULT_REVIEW_RESULT
    REVIEW_BLOCKING_CLASSES = _module.REVIEW_BLOCKING_CLASSES
    REVIEW_FINDING_CLASSES = _module.REVIEW_FINDING_CLASSES
    REVIEW_NONBLOCKING_CLASSES = _module.REVIEW_NONBLOCKING_CLASSES
    REVIEW_CAP_BLOCKING_CLASSES = _module.REVIEW_CAP_BLOCKING_CLASSES
    REVIEW_RESULTS = _module.REVIEW_RESULTS
    _valid_finding_classes = _module._valid_finding_classes
    _text_only_paths = _module._text_only_paths
    _review_blocking_classes = _module._review_blocking_classes
    _review_nonblocking_classes = _module._review_nonblocking_classes
    _review_options = _module._review_options
    _review_outcome = _module._review_outcome


def _review_rows(core, path, repo, ref=None, *, event="review-round", aliases=None, strict=False,
                 validate=False, legacy=False, defer_range_diff_validation=False, names=None, row_filter=None, entries=None, ref_key=None,
                 candidate=None, peers=None):
    """Collect equivalent reviews before projecting the incoming turn onto the local history."""
    rounds = {}
    prescoped = entries is not None and ref is None
    if entries is None:
        entries = core._ledger.backend(path).iter_entries(strict=strict, validate=validate)
    matched = []
    if candidate:
        cap_key = core._sibling_module("orch_review_cap").cap_ref_key
        target = cap_key(core, ref)
    for pos, row in entries:
        if row.get("event") != event or (row_filter is not None and not row_filter(row)):
            continue
        named = core._repo_identity.matches_row(core, row, names if names is not None else {repo}, aliases or {})
        row_ref = ref_key(row.get("ref")) if ref_key else (core._ledger_ref_key(row.get("ref")) if legacy else row.get("ref"))
        if prescoped or (named if ref is None else core._refs.shadow_match(
                row, named and row_ref == ref, event, repo, aliases=aliases)):
            matched.append(((pos, row_ref), row))
        if candidate and core._refs.shadow_match(row, named and cap_key(core, row_ref) == target, "peers", repo, aliases=aliases):
            peers[(row_ref, core._runs.key(row.get("run_id")))] = row
    if ref is not None:
        matched = core._runs.historical(matched, evidence=_round_evidence, candidate=candidate)
    for (pos, row_ref), row in matched:
        remember_round(core, rounds, row_ref, pos, row, validate, defer_range_diff_validation)
    return core._sibling_module("orch_review_adjudicate").attach(core, path, list(rounds.values()))


def remember_round(core, rounds, row_ref, pos, row, validate=False, defer_range_diff_validation=False):
    validate_row = not defer_range_diff_validation if _has_range_diff(row) else validate
    if validate_row and not _review_row_shape(core, row):
        raise ValueError("repair the malformed review round in the review ledger")
    key = (str(row_ref), core._runs.key(row.get("run_id")) or pos)
    rounds[key] = row  # an evidence update preserves the round's original position


def _review_author_runs(core, path, ref, names, aliases, *, strict, roles=("implementer",), key=None):
    key = key or core._ledger_ref_key
    ref_key = key(ref)
    return {
        run for _, row in core._ledger.backend(path).iter_entries(strict=strict)
        for field in ("run_id", "worker_run")
        if (run := core._runs.key(row.get(field)))
        and (("implementer" in roles and row.get("event") == "self-review") or (
            row.get("event") in ("complete", "select") and core._entry_role(row) in roles
        ))
        and core._refs.shadow_match(row, core._repo_identity.matches_row(core, row, names, aliases)
                                    and key(row.get("ref")) == ref_key, "author", row.get("repo"), aliases=aliases)
    }


def _review_commit(core, root, revision):
    if not isinstance(revision, str):
        return None
    value = revision if revision == "HEAD" else revision.lower()
    if value != "HEAD" and not core.COMMIT_SHA.fullmatch(value):
        return None
    rc, out = core._git(root, "--no-replace-objects", "rev-parse", "--verify", "--end-of-options", value + "^{commit}")
    commit = out.strip()
    return commit if rc == 0 and core.COMMIT_SHA.fullmatch(commit) and value in ("HEAD", commit) else None


def _has_range_diff(row):
    return any(key in row for key in ("scope", "old_base", "old_head"))


def _review_row_shape(core, row):
    def sha(value):
        return isinstance(value, str) and core.COMMIT_SHA.fullmatch(value)

    if "unexecuted" in row and not core._sibling_module("orch_review_report").valid_unexecuted(row["unexecuted"]):
        return False
    if ("candidate_manifest_sha256" in row
            and not core._sibling_module("orch_review_manifest").valid_digest(row["candidate_manifest_sha256"])):
        return False
    resolves = row.get("resolves", [])
    if not isinstance(resolves, list) or not all(isinstance(run, str) and core._runs.key(run) for run in resolves):
        return False
    if _has_range_diff(row) and not (
        row.get("scope") in ("range-diff", "merge-resolution") and sha(row.get("old_base")) and sha(row.get("old_head"))
        and row.get("base") and row["old_base"] not in (row["base"], row["old_head"])
        and row["old_head"] != row.get("head")
        and (row.get("scope") == "range-diff" or row.get("delta_from") is None)
    ):
        return False
    if row.get("base") is None:
        return row.get("delta_from") is None
    return (sha(row["base"]) and sha(row.get("head")) and isinstance(row.get("dirty"), bool)
            and (row.get("delta_from") is None or sha(row["delta_from"])))


def _unresolved_reviews(core, reviews):
    resolved = {run for _, row in reviews if not _has_range_diff(row) or row.get("delta_from") for run in row.get("resolves", ())}
    return [(n, row) for n, row in reviews if core._runs.key(row.get("run_id")) not in resolved]


def _rebase_review_range(core, value, row, earlier, *, flag="--rebase-from"):
    old_base, sep, old_head = value.lower().partition("..")
    if not sep:
        old_head = old_base
    if not core.COMMIT_SHA.fullmatch(old_head) or old_head == row["head"]:
        raise ValueError(f"pass a distinct full old head SHA or OLD_BASE..OLD_HEAD with {flag}")
    bases = {prior["base"] for prior in earlier if prior.get("head") == old_head
             and prior.get("base") not in (None, row["base"])}
    if not sep:
        if len(bases) != 1:
            raise ValueError(f"pass the earlier reviewed OLD_BASE..OLD_HEAD with {flag}, or use --delta-from on the same base")
        old_base = next(iter(bases))
    return {"scope": "range-diff", "old_base": old_base, "old_head": old_head}


def _review_history_context(core, path, aliases, record, now, catalog, assets, command_args, emit):
    """Return the implementer context, or warn and return none so the review row is still written."""
    try:
        return core._sibling_module("orch_outcomes").review_context(core, path, aliases, record, now, catalog, assets)
    except Exception:
        command = core._orch_command(command_args, "ledger-check", "--ledger", path, preserve=("assets",))
        emit(f"advisory: implementer history context unavailable. Run {command}")
        return {}


def _merge_request(core, repo_dir, record, command_args):
    merge_review = core._sibling_module("orch_merge_review")
    old = record["old_base"], record["old_head"]
    requested = record["base"], record["head"]
    try:
        source, merge_range = merge_review._merge_review_endpoints(core, repo_dir, old, requested)
    except ValueError as exc:
        raise merge_review._full_merge_review_error(
            core, command_args, repo_dir, record["repo"], record["ref"], requested, exc,
        ) from exc
    record["old_base"], record["old_head"] = source
    if merge_range != requested:
        core._sibling_module("orch_review_inputs").require_full_review(
            core, repo_dir, record, command_args, "review the merge and subsequent commits")
    return requested


_EVIDENCE = ("base", "head", "delta_from", "scope", "old_base", "old_head", "result", "finding_classes", "unexecuted", "items")


def _round_evidence(row):
    return [(row.get(field) or DEFAULT_REVIEW_RESULT) if field == "result" else (row.get(field) or None) for field in _EVIDENCE]


def _moved_review(core, peers, record, aliases):
    """Check the incoming spelling against the latest evidence for each equivalent ref and run."""
    projected = core._runs.historical(list(peers.items()), candidate=record["run_id"])
    for (ref, original), row in projected:
        if not core._runs.same(row.get("run_id"), record["run_id"]):
            continue
        stored, incoming = _round_evidence(row), _round_evidence(record)
        if core._runs.same(original, record["run_id"]):
            if (core._refs.shadow_match(row, ref == record["ref"], "moved", record["repo"], aliases=aliases)
                    or all(old in (None, new) for old, new in zip(stored, incoming))):
                continue
        elif stored == incoming:
            continue
        return original, row
    return None


def _record_review(core, path, record, now, self_limit, aliases, repo_dir, *, rebase_from, merge_from, catalog, assets, options, command_args, retry, prepared):
    event, run_id = record["event"], record["run_id"]
    change = core._refs.current_change()
    core._sibling_module("orch_review_history").publish_lookup(core, change, prepared)
    change.checkout_names.update(prepared.lookup.checkout_names)
    names, peers, rows = prepared.names, prepared.peers, prepared.rows
    n = next((i for i, row in enumerate(rows, 1) if core._runs.same(row.get("run_id"), run_id)), len(rows) + 1)
    ci_lines = []
    failed_checks, ci_fixes = [], []
    if event == "self-review" and (n <= len(rows) or len(rows) >= self_limit):
        return len(rows), record, (ci_lines, failed_checks, ci_fixes), (None, 0, None), False, False
    previous = rows[n - 1] if n <= len(rows) else {}
    earlier = rows[:n - 1]
    if previous.get("cap_decision"):
        core._sibling_module("orch_cap_update").require_coordinates(core, command_args, previous, retry)
    if record.pop("_candidate", False):
        core._sibling_module("orch_review_candidate").bind_staged(core, repo_dir, record, previous)
    elif not previous.get("checkout_head") and (checkout_head := _review_commit(core, repo_dir, "HEAD")):
        record["checkout_head"] = checkout_head
    requested = None
    if rebase_from is not None or merge_from is not None:
        scope = "merge-resolution" if merge_from is not None else "range-diff"
        if previous and previous.get("scope") != scope:
            raise ValueError(f"pass a new reviewer turn ID for the {scope}")
        record.update(_rebase_review_range(core, merge_from if merge_from is not None else rebase_from,
                                           record, earlier, flag="--merge-from" if merge_from is not None else "--rebase-from"))
        record["scope"] = scope
        if merge_from is not None and options.get("chain_automatic_merges"):
            requested = _merge_request(core, repo_dir, record, command_args)
    if peers and (moved := _moved_review(core, peers, record, aliases)):
        original, prior = moved
        spelling = "" if core._runs.same(original, run_id) else f" as {original}"
        classify = (f"classify it with --run-id {original} and --finding-class CLASS; "
                    if prior.get("result") == "findings" and not prior.get("finding_classes") else "")
        raise ValueError(f"review turn {run_id} is already recorded{spelling} for {prior.get('repo')} {prior.get('ref')} "
                         f"at head {prior.get('head') or '(none)'} with other evidence; {classify}replay it only with that "
                         f"record's range and result, or dispatch a fresh reviewer turn and record it with {retry(record, ())}")

    explicit = record.get("resolves", [])
    saved = previous.get("resolves") or []
    added = [run for run in explicit if core._runs.key(run) not in saved]
    changes = {k: v for k, v in record.items() if k not in ("repo", "resolves", "checkout_head")}
    if previous and (any(previous.get(k) not in (None, val) for k, val in changes.items())
                     or (added and any(previous.get(k) != val for k, val in changes.items()))):
        message = f"use the original result and evidence for review {run_id} or pass a new reviewer turn ID"
        if explicit:
            message += "; record the new report with " + retry(previous, explicit)
        raise ValueError(message)
    effective = dict(previous) if previous and added else {**previous, **record}
    snapshot = None
    outcomes = []
    if event == "review-round":
        if previous.get("cap_cycle") or options.get("post_cap_fix_review") == "once":
            target = core._sibling_module("orch_gate_target").gather(core, command_args, repo_dir, assets)
            if target != getattr(command_args, "_review_target", None):
                raise ValueError("target changed; fetch the current target and rerun review-round")
        if not previous:
            effective.update(_review_history_context(core, path, aliases, record, now, catalog, assets, command_args,
                                                     ci_lines.append))
        if record.get("risk") == "high":
            effective["risk"] = "high"
        implementer_runs = (_review_author_runs(core, path, record["ref"], names, aliases, strict=True)
                            if explicit or getattr(command_args, "adjudicate", None) or _has_range_diff(effective) else set())
        if explicit and core._runs.key(run_id) in implementer_runs:
            raise ValueError(f"implementer run {run_id} cannot record --resolves; "
                             f"request an independent review and record with {retry(effective, explicit)}")
        delta = effective.get("delta_from")
        if delta and not _has_range_diff(effective) and not core._review_deltas._has_full_coverage(
            list(enumerate(earlier, 1)), effective["base"], delta,
        ):
            raise ValueError(f"record the review of {delta} first with clean-tree evidence on this base, "
                             "or record a full review with "
                             + retry({**effective, "delta_from": None}, ()))
        result = effective.get("result") or DEFAULT_REVIEW_RESULT
        if (result == "clean" and previous and "finding_classes" not in previous
                and "finding_classes" in record):
            raise ValueError("pass --finding-class for a review with findings")
        if result == "clean" and any(k not in REVIEW_NONBLOCKING_CLASSES for k in effective.get("finding_classes", {})):
            raise ValueError("pass only follow-up or accepted-risk --finding-class for a clean review")
        effective["result"] = result
        cap = core._sibling_module("orch_review_cap")
        if previous:
            snapshots = []
            snapshot = cap.history(core, path, record["repo"], record["ref"], assets, snapshots=snapshots)
            if previous.get("cap_cycle"):
                correction = core._sibling_module("orch_review_correction")
                current = correction.policy(core, command_args, repo_dir, assets, options)
                if not correction.enabled(current):
                    raise ValueError(correction.DISABLED)
                cap.ordinary_budget(core, snapshot[0], current)
                cycle = correction.replay_cycle(core, command_args, repo_dir, record["repo"], record["ref"], snapshot[0], snapshots, current)
                correction.validate(core, command_args, path, repo_dir, assets, current, effective, cycle)
            else:
                core._sibling_module("orch_review_carb").check_divergence(core, effective, snapshot[0], options)
        else:
            snapshot = cap.validate_new_round(
                core, path, effective, assets, command_args, repo_dir, retry, names, aliases, options,
            )
        adjudicate = core._sibling_module("orch_review_adjudicate")
        outcomes = adjudicate.prepare_adjudications(
            core, command_args, path, repo_dir, effective, previous, options, snapshot, implementer_runs, retry)
        if outcomes:
            effective["_adjudications"] = outcomes
            core._sibling_module("orch_review_correction").reconcile_adjudicated_verdict(core, command_args, repo_dir, assets, options, effective, previous)
        core._sibling_module("orch_review_receipts").validate_review_evidence(
            core, effective, n, rows, explicit, repo_dir, catalog, options, path, names,
            aliases, implementer_runs, command_args, retry, requested,
        )
        if not previous and effective.get("dirty") is True:
            core._sibling_module("orch_review_manifest").attach_manifest(core, repo_dir, effective)
        reporting = core._sibling_module("orch_review_identity_reporting")
        failed_checks, ci_fixes = reporting._record_review_ci(core, command_args, effective, ci_lines.append)
        if explicit:
            effective["resolves"] = [*saved, *added]
        if result != "clean":
            # A null map lets a later call classify this round with the same ID.
            effective.setdefault("finding_classes", None)
    report = _report_inputs(core, path, record, effective, previous, aliases, assets, snapshot)
    written = effective != previous
    if written:
        if outcomes:
            adjudicate.emit(core, path, outcomes, now)
        _append_review(core, path, effective, previous, added, now)
    fix_round = bool(event == "review-round" and not previous and earlier
                     and earlier[-1].get("result") in ("findings", "regression"))
    return n, effective, (ci_lines, failed_checks, ci_fixes), report, written, fix_round


def _report_inputs(core, path, record, effective, previous, aliases, assets, snapshot):
    """Gather reporting inputs under the review lock before the new row is visible."""
    if not snapshot:
        return None, 0, None
    repo, ref, author = record["repo"], record["ref"], effective.get("implementer")
    if effective.get("cap_decision"):
        if effective["cap_decision"] == "close-and-redesign":
            # The compact cap projection intentionally omits report and evidence.
            evidence = core._sibling_module("orch_review_cap").redesign_rounds(core, path, assets, repo, ref)
            snapshot = evidence, snapshot[1], snapshot[2]
        return snapshot, 0, None
    pending = effective if effective != previous else None
    total = _finding_total(core, path, repo, ref, author, aliases, pending)
    return snapshot, total, _selected_rung(core, path, repo, ref, author, aliases)


def _append_review(core, path, effective, previous, added, now):
    if previous:
        effective["ref_identity"] = core._refs.inherited_ref(core, previous)
    effective["exact_run"] = True
    effective["ts"] = previous.get("ts") or now.isoformat(timespec="seconds")
    effective.pop("resolves_added", None)
    effective.pop("resolves_amended_at", None)
    if previous and added:
        effective["resolves_added"] = added
        effective["resolves_amended_at"] = now.isoformat(timespec="seconds")
    core._append_ledger(path, {k: v for k, v in effective.items() if k not in ("idempotency_key", "_adjudications")})


def _resolution_issue(core, source, target, n, options):
    if source.get("result") == "clean" or (target.get("result") == "clean" and target.get("unexecuted")):
        return None
    result = target.get("result")
    if result in ("regression", "design-gap"):
        return f"result {result} requires a clean independent review"
    if _review_outcome(core, target, n, options) == "redesign":
        return "outcome redesign requires a clean independent review"
    counts = target.get("finding_classes")
    if not _valid_finding_classes(core, counts):
        return "unclassified findings require a clean independent review"
    if set(counts).intersection(REVIEW_BLOCKING_CLASSES):
        remaining = core._sibling_module("orch_review_adjudicate").projected(source, options)
        if (source.get("result") != "findings" or not _valid_finding_classes(core, remaining)
                or not set(remaining).issubset(REVIEW_NONBLOCKING_CLASSES)):
            return "blocking findings require a clean verdict or findings with only follow-up or accepted-risk"
    return None


def _resolution_source_ready(core, row, n, options):
    return (bool(row.get("base")) and "unexecuted" not in row and row.get("dirty") is False and row.get("role") != "implementer"
            and _review_row_shape(core, row) and _review_outcome(core, row, n, options) in ("clean", "nonblocking"))


def _resolution_target(core, row):
    run = row.get("run_id")
    return (isinstance(run, str) and core._runs.key(run) and row.get("base")
            and row.get("dirty") is False and (row.get("result") in REVIEW_RESULTS[1:] or row.get("unexecuted"))
            and _review_row_shape(core, row))


def _review_resolution_rows(core, rows, options, implementer_runs, repo_dir):
    """Use only recorded resolutions from eligible reviews of earlier findings."""
    earlier = {}
    checked = []
    cap = core._sibling_module("orch_review_cap")
    for n, (count, row) in enumerate(cap.numbered_rounds(rows, options), 1):
        run = row.get("run_id")
        row = {**row, "_cap_round": count, "_implementer_run": isinstance(run, str) and core._runs.key(run) in implementer_runs}
        if "resolves" in row and (not _has_range_diff(row) or row.get("delta_from")):
            independent = not row["_implementer_run"] and _resolution_source_ready(core, row, n, options)
            row["resolves"] = [
                target_run for target_run in row["resolves"] if target_run in earlier
                and not _resolution_issue(core, row, *earlier[target_run], options)
            ] if independent else []
            if row.get("delta_from"):
                row["resolves"] = core._review_deltas._filter_delta_resolutions(
                    core, repo_dir, row, earlier, checked, options,
                )
        checked.append(row)
        if isinstance(run, str) and _resolution_target(core, row):
            earlier[run] = (row, n)
    return checked


def _text_review_range(core, a, repo_dir, repo, ref, path, aliases, command):
    commits = []
    for flag, value in (("base", a.base), ("head", a.head), ("delta-from", a.delta_from)):
        if not value or not core.COMMIT_SHA.fullmatch(value.lower()):
            raise ValueError(f"--{flag} {value or '(missing)'!r} needs a full commit ID; run {command}")
        commit = core._review_commit(repo_dir, value)
        if not commit:
            raise ValueError(f"cannot resolve {flag} {value}; fetch that commit and run {command}")
        commits.append(commit)
    base, head, prior = commits
    if head == prior:
        raise ValueError(f"head {head} equals the prior head; supply the edited commit and run {command}")
    if core._git(repo_dir, "--no-replace-objects", "merge-base", "--is-ancestor", prior, head)[0]:
        raise ValueError(f"head {head} is not a descendant of {prior}; select a recorded ancestor and run {command}")
    inputs = core._sibling_module("orch_review_inputs")
    resolved = inputs.review_merge_base(core, a, repo_dir, base, head)
    inputs.print_review_base(base, resolved)
    base = resolved
    rows = _review_rows(core, path, repo, ref, aliases=aliases, strict=True, validate=True)
    if not core._review_deltas._has_full_coverage(list(enumerate(rows, 1)), base, prior):
        retry = core._review_fix_command(a, repo_dir, repo, ref, base, head)
        raise ValueError(f"no prior review row for {base}..{prior} on {ref}; review the full range and run {retry}")
    return base, head, prior


def _text_only_round(core, a, repo_dir, repo, ref, policy, path, aliases):
    args = ("--ref", ref, "--repo-dir", repo_dir, "--repo", repo)
    command = core._orch_command(a, "review-round", *args, "--text-only",
                                 preserve=("assets", "catalog", "ledger"))
    command += ' --base "$REVIEW_BASE" --head "$REVIEW_HEAD" --delta-from "$PRIOR_HEAD"'
    base, head, prior = _text_review_range(core, a, repo_dir, repo, ref, path, aliases, command)
    paths = _text_only_paths(core, policy)
    if not paths:
        project = core._map(policy.get("Review-options"))
        reason = ("text_only_paths is explicitly set to []" if "text_only_paths" in project
                  else "neither text_only_paths nor a changelog fragment directory is configured")
        retry = core._review_fix_command(a, repo_dir, repo, ref, base, head, delta=prior)
        source = shlex.quote(os.path.join(repo_dir, ".agents/orchestration.md"))
        raise ValueError(f"{prior}..{head}: {reason}; set Review-options to "
                         f'{{"text_only_paths":["docs/"]}} or {{"changelog_fragment_dir":"changes"}} in {source}; '
                         f"otherwise review the delta and run {retry}")
    if bad := core._review_deltas._non_text_delta(core, repo_dir, prior, head, paths):
        retry = core._review_fix_command(a, repo_dir, repo, ref, base, head, delta=prior)
        names = ", ".join(repr(name) if not name.isprintable() else name for name in bad)
        raise ValueError(f"{names} outside the text-only allowance for {prior}..{head}; review the delta and run {retry}")
    core._action(f"diff-check {prior}..{head} and record the result in the PR")
    return 0


def _inspect_review(core, a, receipt_fields, repo_dir, repo, ref, assets, policy, path, aliases):
    if a.close_and_redesign:
        cap = core._sibling_module("orch_review_cap")
        core._action("run " + cap.close_cap_command(core, a, ref, repo, repo_dir))
        return 1
    head = core._review_commit(repo_dir, a.head or "HEAD") if a.brief else None
    diff = a.brief and not head and core._sibling_module("orch_review_candidate").brief_diff(core, a, repo_dir)
    if any((a.run_id, a.self_review, *receipt_fields)) or (a.brief and (a.text_only or a.delta_from or (a.base and not diff))):
        flag = "--brief" if a.brief else "--text-only"
        raise ValueError(f"{flag} cannot record a review for {ref}; "
                         f"run {core._review_fix_command(a, repo_dir, repo, ref)}")
    if a.brief:
        return _review_brief(core, a, assets, policy, head, diff)
    return _text_only_round(core, a, repo_dir, repo, ref, policy, path, aliases)


def _report_review_record_error(core, exc):
    if isinstance(exc, core._sibling_module("orch_merge_review").MergeChainVerificationError):
        print(f"advisory: {exc.diagnostic}")
    if isinstance(exc, core._sibling_module("orch_review_report").ReportFormatError):
        print("Corrected headers (example counts; use actual counts):", *exc.example, sep="\n")
    core._action(str(exc))
    return 1


def _selection_review_range(core, a, bound):
    if not (bound.get("base") or bound.get("head")) or (bound.get("base"), bound.get("head")) == (a.base, a.head):
        return True
    if not a.base or not a.head or a.head != bound.get("head"):
        return False
    root = core._opt_str(a, "repo_dir") or core._default_repo_dir()
    if core._review_commit(root, a.base) != a.base or core._review_commit(root, a.head) != a.head:
        return False
    inputs = core._sibling_module("orch_review_inputs")
    return inputs.review_merge_base(core, a, root, a.base, a.head) == bound.get("base")


def _load_selection(core, a):
    if selection := core._opt_str(a, "selection"):
        ap = core._opt_str(a, "assets") or core.def_assets()
        path = core._opt_str(a, "ledger") or core.def_ledger(ap)
        try:
            receipts = core._sibling_module("orch_selection_receipts")
            receipt, bound = receipts.lookup(
                core, selection, core._assets_at(ap), path, core.get_now(a.now))
            if receipt["role"] != "reviewer" or (bound and bound["role"] != "reviewer"):
                raise ValueError(receipts.fresh_reviewer(core, a, receipt, bound))
            if (not bound or a.run_id or a.reviewer
                    or not core._refs.shadow_match(bound, bound["ref"] == core._ledger_ref_key(a.ref), "binding", bound["repo"])
                    or not _selection_review_range(core, a, bound)):
                dispatch = receipts.retry_dispatch(core, a, receipt)
                retry = core._orch_command(a, "review-round", "--repo-name", receipt["repo"],
                                           *receipts.retry_args(core, a, receipt, "ref", "base", "head"),
                                           "--selection=" + selection, "--from-report", a.from_report or selection + ".md",
                                           "--evidence", selection, preserve=("repo_dir", "implementer", "assets", "catalog", "ledger"))
                raise ValueError(f"run {dispatch}, then run {retry}")
            a.run_id = bound["worker_run"]
            a.reviewer = core._sibling_module("orch_review_models").bound_reviewer(core, a, ap, bound)
        except (OSError, ValueError) as exc:
            core._action(str(exc))
            return 1


def _round_revision(core, a, root):
    """Pin local review inputs without repeating target discovery or contacting a remote."""
    admission = core._sibling_module("orch_identity_admission")
    assets = core._opt_str(a, "assets") or core.def_assets()
    checkout = admission.checkout_revision(core, a, root, assets, {}, tips=True)
    files = (assets, core._opt_str(a, "catalog") or core.DEF_CATALOG,
             os.path.join(os.path.dirname(assets), "catalog.local.yaml"),
             os.path.join(root, "AGENTS.md"), os.path.join(root, ".agents/orchestration.md"))
    checkout = checkout, tuple(map(admission._identity_file_stamp, files))
    request = (a.ref, a.repo, a.repo_dir, a.ledger, a.selection, a.cap, a.self_review, tuple(a.resolves or ()),
               a.delta_from, a.rebase_from, a.merge_from, a.dirty, None if a.selection else a.run_id)
    if not a.base:
        return checkout, request
    state = core._sibling_module("orch_gate_target")._review_state(core, a, _review_commit(core, root, a.head), a.ref)
    refs = ["refs/remotes/*/HEAD"]
    if state:
        refs.append("refs/remotes/*/" + state["base_ref"])
    targets = core._git(root, "for-each-ref", "--format=%(refname) %(symref) %(objectname)", *refs)
    merge = core._git(root, "--no-replace-objects", "merge-base", "--all", "--", a.base, a.head) if a.head else None
    clean = core._git(root, "--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=no") if not a.dirty else None
    return checkout, request, state, targets, merge, clean


def _prepare_round(core, a, root, stack, original):
    """Stage the command's reads. The caller owns the lock through its last effect."""
    admission = core._sibling_module("orch_identity_admission")
    router = core._sibling_module("orch_identity_shadow_router")
    change = core._refs.current_change()
    ap = core._opt_str(a, "assets") or core.def_assets()
    path = core._opt_str(a, "ledger") or core.def_ledger(ap)
    assets = core._assets_at(ap)
    aliases = core._repo_aliases(assets)
    repo = core._log_repo(a, aliases, root)
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    snap = stack.enter_context(core._sibling_module("orch_ledger_snapshot").ledger_snapshot(path))
    # Invalidate on write as usual, but free the accepted rows after unlocking.
    retained = []
    stack.callback(retained.clear)
    locality = core._sibling_module("orch_identity_locality_io")
    objects = {}
    tail = None

    def inputs():
        return (_round_revision(core, a, root) == original
                and all(locality.batch_check_present_commits(root, commits) == present
                        for commits, present in objects.values()))

    def prepare():
        nonlocal tail
        ref = core._review_checkout_ref(root, a.ref)
        router.configure_context(core, repo_name=repo, repo_dir=root, assets_path=ap)
        bundle = router.ensure_bundle(core, reader="review-round", path=path, repo=repo)
        if not bundle and change.raw:
            router._state(change).context["prepared_failure"] = True
            return None
        if bundle:
            commits, _ = router.prepared_evidence(core, change, aliases)
            objects["bundle"] = commits, bundle.present_commits & commits
        cap = core._sibling_module("orch_review_cap")
        if a.cap:
            cap.prepare_history(core, path, repo, ref, assets, fresh_bundle=True)
            return None

        # Checkout aliases affect both round and cap matching. Stage the observations
        # separately so neither an admission hold nor a discarded attempt emits them.
        staged = SimpleNamespace(error=None, peers={})
        output = io.StringIO()
        with core._refs.change_input(core, a), redirect_stdout(output):
            lookup = staged.lookup = core._refs.current_change()
            lookup.defer_cache = []
            router._state(lookup).bundle = bundle
            router._state(lookup).effects.update(router._state(change).effects)
            try:
                head = _review_commit(core, root, a.head) if a.head else None
                revision = head or (a.base if a.base and a.head else "HEAD")
                names = staged.names = core._repo_identity.checkout_identity(
                    core, root, base_tip=None, aliases=aliases, revision=revision) | {repo}
                evidence = {}
                core._repo_identity.ref_rows(core, path, ref, names, root, None, strict=True, evidence=evidence)
                if evidence:
                    objects["checkout"] = evidence["commits"], evidence["present"]
                names.update(core._alias_repo(name, aliases) for name in tuple(names))
                if not a.self_review:
                    cap.prepare_history(core, path, repo, ref, assets, fresh_bundle=True)
                    change.prepared_history = lookup.prepared_history
                    lookup.preparing = True
                run = a.run_id
                if a.selection:
                    # Only the candidate spelling is needed here. Validate the receipt
                    # and bind the reviewer with the live clock under the lock.
                    receipts = core._sibling_module("orch_selection_receipts")
                    run = next((r["worker_run"] for r in receipts._rows(core, path, a.selection)
                                if r.get("event") == "select" and "worker_run" in r), None)
                staged.rows = _review_rows(
                    core, path, repo, ref, event="self-review" if a.self_review else "review-round",
                    aliases=aliases, strict=True, names=names, candidate=None if a.self_review else run, peers=staged.peers)
                tail = admission.tail_invalidates(
                    core, repos=names, refs=(ref,), nums=core.re.findall(r"\d+", ref), aliases=aliases,
                    assets=assets, runs=(run, a.selection, *(a.resolves or ())))
            except (OSError, ValueError) as exc:
                staged.error = exc.with_traceback(None)
        staged.output = output.getvalue()
        return staged

    def reset():
        nonlocal tail
        tail = None
        objects.clear()
        vars(change).clear()
        vars(change).update(vars(core._refs.Change(core, a)))

    def invalidates(row):
        # H still checks the full identity. For the additional round readers an
        # exact local echo contributes no keys beyond the repo and ref. Keep
        # the run, number, links, aliases and all other conservative checks.
        if (not a.self_review and row.get("event") == "review-round"
                and row.get("ref_identity") == dict(version=1, kind="local", namespace=row.get("repo"),
                                                    local_id=row.get("ref"), external="unverified")):
            row = dict(row, ref_identity=None)
        return tail is None or tail(row)

    accepted = stack.enter_context(admission.prepared_lock(
        core, path, inputs=inputs, prepare=prepare, reset=reset,
        invalidates=None if a.cap else invalidates,
        retry="identity evidence changed before admission; repeat the original command"))
    retained.extend((snap._entries, snap._decisions))
    return accepted


def review_round_cmd(core, a):
    a._coordinates = core._sibling_module("orch_gate_version").Coordinates(a.base, a.head)
    core._begin(a)
    root = os.path.expanduser(a.repo_dir) if a.repo_dir is not None else core._default_repo_dir()
    a._checkout_policy_warnings = set()
    policy = core._sibling_module("orch_policy")
    if hold := policy.report_compatibility(core, root, gate=True, seen=a._checkout_policy_warnings):
        core._action(f"hold review-round; {hold}")
        return 3
    try:
        with ExitStack() as stack:
            writing = a.cap or not (a.text_only or a.brief or a.close_and_redesign)
            original = _round_revision(core, a, root) if writing else None
            # Selection is the first ledger consumer. Other calls can validate the
            # arguments and gather the target before they start preparing evidence.
            prepared = _prepare_round(core, a, root, stack, original) if writing and a.selection else None
            return _load_selection(core, a) or _review_round(core, a, stack, prepared, original)
    except (OSError, UnicodeError) as exc:
        core._action(str(exc) if getattr(exc, "is_action", False) else "restore ledger access before recording the review round")
        return 1
    except ValueError as exc:
        return _report_review_record_error(core, exc)
    except core._sibling_module("orch_policy_version").SkillVersionHold as exc:
        core._action(f"hold review-round; {exc}")
        return 3


def _round_policy(core, a, target, root, aliases, repo, assets):
    local = a.repo_dir is not None or a.repo is None or repo == core._log_repo(None, aliases, root)
    fresh = local and target is not None and target.reviewable
    checkout = core._project_options(root, strict_review=a.text_only and not fresh) if local else {}
    policy = target.policy if fresh else checkout
    options = _review_options(core, assets, policy)
    if fresh and options["post_cap_fix_review"] != "once":
        # Preserve legacy budget ownership for default configurations until #910.
        budget = _review_options(core, assets, checkout)
        for key in ("max_rounds", "on_cap"):
            options[key] = budget[key]
    return policy, options


def _review_round(core, a, stack, prepared, original):
    if (err := core._sibling_module("orch_review_land").validate_land_args(core, a)) is not None:
        return err
    receipt_fields = (getattr(a, "adjudicate", None), a.result, a.reviewer, a.implementer, a.report, a.finding_class,
                      a.rebase_from is not None, a.merge_from is not None, a.evidence, a.dirty, a.resolves, a.from_report,
                      core._opt_str(a, "forge_state"))
    review_fields = (*receipt_fields, a.base, a.head, a.delta_from)
    if a.text_only and not any((a.base, a.head, a.delta_from)):
        return _pr_text_review(core, (a.run_id, a.self_review, a.brief, *receipt_fields))
    if a.self_review and a.resolves:
        pass_id = a.run_id if a.run_id and core._runs.key(a.run_id) else None
        args = ("--ref", a.ref, "--self", *(("--run-id", pass_id) if pass_id else ()))
        command = core._orch_command(a, "review-round", *args, preserve=("repo", "repo_dir", "assets", "ledger"))
        if not pass_id:
            command += ' --run-id "$SELF_RUN_ID"'
        core._action(f"implementer pass {pass_id or '(missing ID)'} cannot record --resolves; record the pass with {command} "
                     "and request an independent review")
        return 1
    if a.self_review and a.from_report:
        core._action("use --from-report for an independent review round; record --self with a pass ID")
        return 1
    if a.self_review and any(review_fields):
        core._action("record --self with a pass ID or record the independent review with its result and evidence")
        return 1
    inspection = a.text_only or a.brief or a.cap or a.close_and_redesign
    if not inspection and not core._runs.key(a.run_id or ""):
        source = "the self-review pass" if a.self_review else "the independent reviewer run"
        core._action(f"pass --run-id from {source}")
        return 1
    ap = core._opt_str(a, "assets") or core.def_assets()
    assets = core._assets_at(ap)
    aliases = core._repo_aliases(assets)
    if a.repo is not None and not core._typed_process_field("Repo-name", a.repo.strip()):
        core._action("pass a canonical name with --repo-name and a checkout with --repo-dir")
        return 1
    repo_dir = os.path.expanduser(a.repo_dir) if a.repo_dir is not None else core._default_repo_dir()
    if a.repo_dir is not None and not os.path.isdir(repo_dir):
        core._action("pass a readable repository directory with --repo-dir")
        return 1
    reader = core._sibling_module("orch_gate_target")
    target = reader.round_target(core, a, repo_dir, assets)
    if target and target.skill_hold:
        core._action(f"hold review-round; {target.skill_hold}")
        return 3
    repo = core._log_repo(a, aliases, repo_dir)
    if not repo:
        core._action("pass --repo-name with the canonical repository name")
        return 1
    path = core._opt_str(a, "ledger") or core.def_ledger(ap)
    if original is not None and not a.selection:
        prepared = _prepare_round(core, a, repo_dir, stack, original)
    with core._sibling_module("orch_ledger_snapshot").ledger_snapshot(path):
        router = core._sibling_module("orch_identity_shadow_router")
        if hold := router.admission_hold(core, repo=repo, path=path, reader="review-round"):
            core._action(hold)
            return 3
        now = core.get_now(core._opt_str(a, "now"))
        gate = core._Gate(a, "review-round", a.ref, assets=assets, repo=repo, now=now)
        try:
            policy, options = _round_policy(core, a, target, repo_dir, aliases, repo, assets)
            self_limit = options["max_self_passes"]
            ref = core._review_checkout_ref(repo_dir, a.ref)
            if a.cap:
                return core._sibling_module("orch_review_cap").decide(
                    core, a, repo_dir, repo, ref, path, assets, options, now, receipt_fields, stack,
                )
            if inspection:
                return _inspect_review(core, a, receipt_fields, repo_dir, repo, ref, assets, policy, path, aliases)

            def retry(review, runs, *, fix=False):
                rebase = ((review["old_base"], review["old_head"])
                          if not fix and review.get("scope") == "range-diff" and review.get("delta_from") else None)
                return core._review_fix_command(a, repo_dir, repo, ref, review.get("base"),
                                                None if fix else review.get("head"),
                                                delta=review.get("head") if fix else review.get("delta_from"),
                                                rebase=rebase, resolves=runs)

            row = {"repo": repo, "ref": ref, "run_id": a.run_id}
            review_catalog = None
            if a.self_review:
                row.update(event="self-review", role="implementer")
            else:
                items = []
                result, counts, unexecuted = core._sibling_module("orch_review_report").review_result(core, a, items)
                if items:
                    row["items"] = items
                identity, review_catalog = _review_identity(core, a, ap, repo_dir, repo, ref)
                row.update(event="review-round", role="reviewer", **identity)
                row.update(core._review_range(a, repo_dir, result, counts))
                if reader.promote(core, a, repo_dir, target, row.get("base"), row.get("head")):
                    row["risk"] = "high"
                if result is not None:
                    row["result"] = result
                if counts:
                    row["finding_classes"] = counts
                if unexecuted:
                    row["unexecuted"] = unexecuted
                if a.resolves:
                    row["resolves"] = list(dict.fromkeys(a.resolves))
            n, recorded, ci, report, written, fix_round = _record_review(
                core, path, row, now, self_limit, aliases, repo_dir,
                rebase_from=a.rebase_from, merge_from=a.merge_from, assets=assets, options=options, command_args=a, retry=retry, prepared=prepared,
                catalog=lambda: review_catalog if review_catalog is not None else
                core._range_diff_catalog(core._opt_str(a, "catalog") or core.DEF_CATALOG, ap),
            )
        except (OSError, UnicodeError) as exc:
            core._action(str(exc) if getattr(exc, "is_action", False) else "restore ledger access before recording the review round")
            return 1
        except ValueError as exc:
            return _report_review_record_error(core, exc)
    stack.close()
    if not written and recorded.get("candidate_sha256") and not recorded.get("unexecuted"):
        core._action("candidate already recorded for this reviewer run")
        return 0
    _store_imported_report(core, a, assets, aliases, repo, repo_dir, ref, written, path)
    if recorded.get("full_rebase") is True and recorded.get("cap_decision") == "close-and-redesign":
        return core._sibling_module("orch_cap_update").report_closed_rebase(core, a, ref, repo, repo_dir)
    if recorded.get("unexecuted"):
        verification = core._sibling_module("orch_review_verification")
        return verification.hold(core, a, gate, repo_dir, repo, ref,
                                 recorded.get("base"), recorded.get("head"), [recorded], options)
    if core._opt_bool(a, "land"):
        return core._sibling_module("orch_review_land").finish_and_land(
            core, a, path, repo_dir, repo, ref, options, gate, self_limit,
            n, recorded, row, retry, ci, report, fix_round, _finish_recording,
        )
    return _finish_recording(core, a, path, repo_dir, repo, ref, options, gate, self_limit, n, recorded, row, retry, ci, report, fix_round)


def _store_imported_report(core, a, assets, aliases, repo, repo_dir, ref, written, ledger_path):
    # Import is best-effort. Replaying an unchanged review does not retry a failed put.
    if not (a.from_report and written):
        return
    local = a.repo is None or a.repo_dir is not None or repo == core._log_repo(None, aliases, repo_dir)
    core._sibling_module("orch_evidence_sink").put_file(
        core, assets, a.from_report, ledger_path=ledger_path, checkout=repo_dir if local else None, repo=repo,
        identity=("review-round", ref, a.run_id))


def _finding_total(core, path, repo, ref, implementer, aliases, pending=None):
    if not implementer or not repo:
        return 0
    rounds = {}
    router = core._sibling_module("orch_identity_shadow_router")
    change = core._refs.current_change()
    scoped = [(pos, row) for pos, row in core._ledger.backend(path).iter_entries(strict=True)
              if row.get("event") in ("review-round", "escalate")
              and router.compare_row(change, row, core._alias_repo(row.get("repo"), aliases) == repo
                                     and core._ledger_ref_key(row.get("ref")) == core._ledger_ref_key(ref),
                                     "finding_total", repo, aliases=aliases)]
    if pending:
        scoped.append((scoped[-1][0] + 1 if scoped else 0, dict(pending, exact_run=True)))
    start = max((i for i, (_, row) in enumerate(scoped, 1)
                 if row.get("event") == "escalate" and core._entry_role(row) == "implementer"), default=0)
    current = [(pos, row) for pos, row in scoped[start:] if row.get("event") == "review-round"]
    for pos, row in core._runs.historical(current, evidence=_round_evidence):
        rounds[core._runs.key(row.get("run_id")) or pos] = row
    return sum(value for row in rounds.values() if row.get("implementer") == implementer
               for kind, value in (row.get("finding_classes") or {}).items()
               if kind in REVIEW_BLOCKING_CLASSES and type(value) is int and value > 0)

def _selected_rung(core, path, repo, ref, implementer, aliases):
    rung = None
    router = core._sibling_module("orch_identity_shadow_router")
    change = core._refs.current_change()
    for _, row in core._ledger.backend(path).iter_entries(strict=True):
        if (row.get("event") == "select" and core._entry_role(row) == "implementer"
                and router.compare_row(change, row, core._alias_repo(row.get("repo"), aliases) == repo
                                       and row.get("ref") == ref, "rounds", repo, aliases=aliases)):
            candidate = row.get("effective") or row.get("requested")
            parsed = core._parse_pme(candidate, allow_slash=True) if isinstance(candidate, str) else None
            if parsed and (not implementer or parsed[1] == implementer):
                rung = candidate
    return rung or "<provider:model@effort>"

def _finish_recording(core, a, path, repo_dir, repo, ref, options, gate, self_limit, n, recorded, row, retry, ci, report, fix_round):
    def counterexample(decision):
        if fix_round and core._preference(gate.assets, "review.counterexample_advisory", "warn") == "warn":
            return _counterexample_advisory(decision)
        return None

    snapshot, total, rung = report
    try:
        if not a.self_review:
            cap = core._sibling_module("orch_review_cap")
            n, handled = cap.report_recorded_cap(core, a, repo_dir, repo, ref, path, gate.assets, n, recorded, options, snapshot)
            if handled:
                return 0
    except (OSError, UnicodeError, ValueError):
        core._action("restore ledger access before reading review findings")
        return 1
    return _report_review_round(core, a, self_limit, ref, n, recorded, options, gate, row,
                                total, rung, core._escalation_prefs(gate.assets)["findings"], retry, ci, counterexample)


def _counterexample_advisory(decision):
    return ("for each reviewer-prescribed rule, add a missing counterexample test using a real input "
            "that the wrong rule would accept or reject")
