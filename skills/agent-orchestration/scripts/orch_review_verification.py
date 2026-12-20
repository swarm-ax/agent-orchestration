"""Enforce required verification independently of findings and review budgets."""

import json


def hold(core, a, gate, repo_dir, repo, ref, base, head, pending, options, *, waiver_ref=None):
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
        entry = json.dumps(dict(repo=repo, ref=waiver_ref or ref, base=base, head=head, approval="OWNER_WAIVER_REF", verification=items))
        action += (f'; or have the owner run "${{EDITOR:-vi}}" {core.shlex.quote(assets)} and append '
                   f'{entry} to preferences.review.authorized_exceptions using the waiver link')
        if not options["allow_authorized_exception"]:
            action += " after the owner enables Review-options.allow_authorized_exception on the target"
    return gate.hold("required-verification", action)


def pending_verification(core, rows, accepted, qualifies):
    """Project gaps in ledger order using only verified, cross-family reviews."""
    accepted_rows = dict(accepted)
    pending = {}
    for n, row in enumerate(rows, 1):
        if "unexecuted" in row:
            if not core._runs.key(row.get("run_id")) or not core._review_row_shape(row):
                raise ValueError("repair the malformed required verification in the review ledger")
            pending[row["run_id"]] = row
        elif pending and (review := accepted_rows.get(n)) and review.get("base") and qualifies(review, rows[:n]):
            if review.get("result") == "clean" and not review.get("delta_from") and not core._has_range_diff(review):
                pending.clear()
            else:
                for run in review.get("resolves", ()):
                    pending.pop(run, None)
    return list(pending.values())


def valid_waiver(core, row):
    keys = {"repo", "ref", "base", "head", "approval"}
    return (isinstance(row, dict) and set(row).difference({"verification"}) == keys
            and all(isinstance(row[key], str) for key in keys)
            and ("verification" not in row or core._sibling_module("orch_review_report").valid_unexecuted(row["verification"]))
            and core._typed_process_field("Repo-name", row["repo"]) and core._valid_policy_ref(row["ref"])
            and core.COMMIT_SHA.fullmatch(row["base"]) and core.COMMIT_SHA.fullmatch(row["head"])
            and core._review_report(row["approval"]))


def check_landing(core, a, preflight, policy, rows, accepted, catalog, author_for, author_runs, head, matches_waiver):
    qualifies = core._review_deltas._contained_fix_qualifier(
        core, catalog, author_for, lambda family: False, author_runs,
    )
    pending = pending_verification(core, rows, accepted, qualifies)
    if not pending:
        return None
    gate = preflight.gate
    base = core._opt_str(a, "base")
    approvals = core._preference(policy.approval_assets, "review.authorized_exceptions")
    items = list(dict.fromkeys(item for row in pending for item in row["unexecuted"]))
    if policy.options["allow_authorized_exception"] and isinstance(approvals, list):
        for waiver in approvals:
            if (valid_waiver(core, waiver)
                    and set(items).issubset(waiver.get("verification", ()))
                    and matches_waiver(core, waiver, policy.repo, {policy.ref}, policy.aliases, base, head)):
                gate.inputs["waived_verification"] = {"items": items, "waiver": waiver,
                                                       "evidence": "same-family-only"}
                if not preflight.clearing:
                    print(f"required verification waiver: same-family-only evidence for {', '.join(items)}; "
                          f"owner waiver {waiver['approval']}")
                return None
    ref = core._review_checkout_ref(preflight.repo_dir, a.ref)
    return hold(core, a, gate, preflight.repo_dir, policy.repo, ref, base, head, pending, policy.options,
                waiver_ref=policy.ref)


def applicable_approvals(approvals, inputs):
    if not isinstance(approvals, list):
        return approvals
    waived = inputs.get("waived_verification", {}).get("waiver")
    return [row for row in approvals if not isinstance(row, dict) or "verification" not in row or row == waived]
