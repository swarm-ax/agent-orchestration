"""Enforce required verification independently of findings and review budgets."""

import json


def hold(core, a, gate, repo_dir, repo, ref, base, head, pending, options):
    items = list(dict.fromkeys(item for row in pending for item in row["unexecuted"]))
    implementer = pending[-1].get("implementer")
    select = core._orch_command(
        a, "select", "--role", "reviewer", "--repo-dir", repo_dir, "--ref", ref,
        *(("--base", base, "--head", head) if base and head else ()),
        *(("--implementer", implementer) if implementer else ()),
        preserve=("assets", "catalog", "ledger"),
    )
    if not implementer:
        select += ' --implementer "$IMPLEMENTER"'
    select += ' --risk "$REVIEW_RISK" --available "$CROSS_FAMILY_OFFERS"'
    review = core._review_fix_command(a, repo_dir, repo, ref, base, head)
    action = (f"hold required verification ({', '.join(items)}); set CROSS_FAMILY_OFFERS to current offers "
              f"outside the implementer's family and run {select}; "
              f"dispatch a full review covering the items and record with {review}")
    if base and head:
        assets = core._opt_str(a, "assets") or core.def_assets()
        entry = json.dumps(dict(repo=repo, ref=ref, base=base, head=head, approval="OWNER_WAIVER_REF", verification=items))
        action += (f'; or have the owner run "${{EDITOR:-vi}}" {core.shlex.quote(assets)} and append '
                   f'{entry} to preferences.review.authorized_exceptions using the waiver link')
        if not options["allow_authorized_exception"]:
            action += " after the owner enables Review-options.allow_authorized_exception on the target"
    return gate.hold("required-verification", action)


def pending_verification(core, repo_dir, landing_range, rows, accepted, qualifies, author_for, options, rebase_errors):
    """Project gaps in ledger order using only verified, cross-family reviews."""
    accepted_rows = dict(accepted)
    pending, missing_scope = {}, {}
    for n, row in enumerate(rows, 1):
        if "unexecuted" in row:
            turn_key = core._runs.key(row.get("run_id"))
            if not turn_key or not core._review_row_shape(row):
                raise ValueError("repair the malformed required verification in the review ledger")
            pending[turn_key] = row
            continue
        if not pending or n in rebase_errors or row.get("_implementer_run"):
            continue
        review = accepted_rows.get(n, row)
        if not core._review_rounds._resolution_source_ready(core, review, n, options):
            continue
        examined = review["base"], review["head"]
        clean_full = (review["result"] == "clean" and not review.get("delta_from") and not core._has_range_diff(review))
        # A historical full review can still cover a gap if its range carries into this landing.
        full_on_lineage = clean_full and (n in accepted_rows or (
            all(landing_range) and _covers_gap(core, repo_dir, landing_range, review)
        ))
        explicit = {core._runs.key(target) for target in review.get("resolves", ())}
        resolved = []
        for turn_key, gap in pending.items():
            same_range = examined == (gap.get("base"), gap.get("head"))
            if turn_key in explicit and (same_range or n in accepted_rows):
                resolved.append(turn_key)
            elif clean_full and (same_range or examined == landing_range
                                 or (full_on_lineage and _covers_gap(core, repo_dir, examined, gap))):
                resolved.append(turn_key)
        if not resolved:
            continue
        if qualifies(review, rows[:n]):
            for turn_key in resolved:
                pending.pop(turn_key)
        elif review.get("relation") != "same-family" and not author_for(*examined):
            missing_scope.update(dict.fromkeys(resolved, examined))
    return list(pending.values()), next((missing_scope[key] for key in pending if key in missing_scope), None)


def _covers_gap(core, repo_dir, examined, gap):
    if not gap.get("base"):
        return True
    base, head = examined
    if base == gap["base"]:
        return core._git(repo_dir, "--no-replace-objects", "merge-base", "--is-ancestor", gap["head"], head)[0] == 0
    observation = core._sibling_module("orch_gate_version_io").VersionObservation(core, repo_dir, gap["ref"])
    return observation.preserves((gap["base"], gap["head"]), examined)


def valid_waiver(core, row):
    keys = {"repo", "ref", "base", "head", "approval"}
    return (isinstance(row, dict) and set(row).difference({"verification"}) == keys
            and all(isinstance(row[key], str) for key in keys)
            and ("verification" not in row or core._sibling_module("orch_review_report").valid_unexecuted(row["verification"]))
            and core._typed_process_field("Repo-name", row["repo"]) and core._valid_policy_ref(row["ref"])
            and core.COMMIT_SHA.fullmatch(row["base"]) and core.COMMIT_SHA.fullmatch(row["head"])
            and core._review_report(row["approval"]))


def check_landing(core, a, preflight, policy, rows, accepted, catalog, author_for, author_runs, head, matches_waiver, rebase_errors):
    qualifies = core._review_deltas._contained_fix_qualifier(
        core, catalog, author_for, lambda family: False, author_runs,
    )
    base = core._opt_str(a, "base")
    base = base.lower() if base else base
    pending, missing_scope = pending_verification(
        core, preflight.repo_dir, (base, head), rows, accepted, qualifies, author_for, policy.options, rebase_errors,
    )
    if not pending:
        return None
    gate = preflight.gate
    ref = preflight.item.ref if preflight.item is not None else core._review_checkout_ref(preflight.repo_dir, a.ref)
    refs = {policy.ref, ref}
    if policy.legacy_item:
        refs.add(policy.legacy_item["ref"])
    approvals = core._preference(policy.approval_assets, "review.authorized_exceptions")
    items = list(dict.fromkeys(item for row in pending for item in row["unexecuted"]))
    if policy.options["allow_authorized_exception"] and isinstance(approvals, list):
        for waiver in approvals:
            if (valid_waiver(core, waiver)
                    and set(items).issubset(waiver.get("verification", ()))
                    and matches_waiver(core, waiver, policy.repo, refs, policy.aliases, base, head)):
                gate.inputs["waived_verification"] = {"items": items, "waiver": waiver,
                                                       "evidence": "same-family-only"}
                if not preflight.clearing:
                    print(f"required verification waiver: same-family-only evidence for {', '.join(items)}; "
                          f"owner waiver {waiver['approval']}")
                return None
    if missing_scope:
        command = core._sibling_module("orch_scope")._committed_scope_command(
            core, a, preflight.repo_dir, ref, *missing_scope,
        )
        return gate.hold("required-verification", f"hold required verification ({', '.join(items)}); "
                         f"record scope with {command}; then rerun land-check")
    return hold(core, a, gate, preflight.repo_dir, policy.repo, ref, base, head, pending, policy.options)


def applicable_approvals(approvals, inputs):
    if not isinstance(approvals, list):
        return approvals
    waived = inputs.get("waived_verification", {}).get("waiver")
    return [row for row in approvals if not isinstance(row, dict) or "verification" not in row or row == waived]
