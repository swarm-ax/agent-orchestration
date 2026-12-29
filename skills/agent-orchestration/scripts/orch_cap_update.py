"""Patch identity and independent authorship for a review after the cap."""


def patch_hold(core, a, root, repo, ref, final, base, head):
    blocked = patch_hold_detail(core, a, root, repo, ref, final, base, head)
    return blocked[1] if blocked else None


def patch_hold_detail(core, a, root, repo, ref, final, base, head):
    cap = core._sibling_module("orch_review_cap")
    if (base and head and base != final["base"] and core._review_commit(root, base) == base
            and core._landing_preflight._landing_merge_base(core, root, final["head"], base) == final["head"]):
        retry = core._orch_command(a, "land-check", "--repo", root, "--repo-name", repo, "--ref", ref,
                                   "--risk", core._opt_str(a, "risk") or "high", "--head", head,
                                   preserve=("assets", "catalog", "ledger", "available"))
        return "post-cap-base-includes-reviewed-head", f"the supplied base includes the reviewed head, so recover the full range with {retry}"
    observation = core._sibling_module("orch_gate_version_io").VersionObservation(core, root, ref)
    result = observation.transition(final, base, head, allow_union_conflict=True)
    if result.error:
        retry = cap.cap_command(core, a, ref, repo, root, "--base", base, "--head", head)
        return ("post-cap-range-unavailable",
                f"missing {result.error.missing} for {' '.join(result.error.endpoints)}; {result.error.recovery}; retry {retry}")
    if result.kind in ("base-update-preserving-patch", "base-update-union-conflict") and result.head_moved:
        return None
    before, after = {}, {}
    original = core._review_patch_id(root, final["base"], final["head"], files=before)
    current = core._review_patch_id(root, base, head, files=after)
    close = cap.close_cap_command(core, a, ref, repo, root)
    if original != current:
        changed = sorted(key for key in before.keys() | after.keys() if before.get(key) != after.get(key))
        paths = ", ".join(key.decode("utf-8", "backslashreplace") for key in changed)
        if paths:
            return "post-cap-patch-changed", f"the PR patch changed after the cap ({paths}), so run {close}"
        return "post-cap-patch-changed", "run " + close
    return "post-cap-range-ineligible", "run " + close


def _commits(core, root, base, head):
    rc, output = core._git(root, "--no-replace-objects", "rev-list", "--reverse", "--parents", f"{base}..{head}", "--")
    if rc:
        raise ValueError("restore the review history with " + core.shlex.join(("git", "-C", root, "fetch", "--all")))
    return {sha: parents for sha, *parents in map(str.split, output.splitlines())}


def _verified_automatic_merge(core, root, merge, parents):
    try:
        return len(parents) == 2 and core._sibling_module("orch_merge_review")._remerge_empty(core, root, merge)
    except ValueError:
        return False


def authors(core, root, path, repo, ref, aliases, final, base, head, *, a=None, include_rebases=False):
    original = _commits(core, root, final["base"], final["head"])
    current = _commits(core, root, base, head)
    commits = original.keys() | current.keys()
    scope = core._sibling_module("orch_scope")
    cap = core._sibling_module("orch_review_cap")
    rows = list(scope._scope_receipts(core, path, repo, ref, aliases, legacy=False, ref_key=cap.cap_ref_key,
                                      events=("implementation", "review-round", "select", "complete", "self-review")))
    core._sibling_module("orch_identity_shadow_router").observe_rows(
        core, "cap_update", rows, path=path, repo=repo, ref=ref, repo_dir=root,
    )
    models = {final["implementer"]}
    if include_rebases:
        seen_ranges = {(final["base"], final["head"]), (base, head)}
        for row in rows:
            if (row["event"] == "review-round" and row.get("full_rebase") is True
                    and row.get("cap_decision") in ("land", "close-and-redesign")):
                models.add(row.get("implementer"))
                rb, rh = row.get("base"), row.get("head")
                if (isinstance(rb, str) and isinstance(rh, str)
                        and core.COMMIT_SHA.fullmatch(rb) and core.COMMIT_SHA.fullmatch(rh)
                        and (rb, rh) not in seen_ranges):
                    seen_ranges.add((rb, rh))
                    commits |= _commits(core, root, rb, rh).keys()
    scoped = {}
    for row in rows:
        event = row["event"]
        anchor = row.get("head")
        if not isinstance(anchor, str) or anchor not in commits:
            continue
        if event == "implementation" and row.get("model") and row.get("role") in ("implementer", "orchestrator"):
            scoped.setdefault((row.get("base"), anchor), []).append(row)
        if event == "review-round":
            models.add(row.get("implementer"))
        elif event in ("implementation", "self-review") or core._entry_role(row) in ("implementer", "orchestrator"):
            models.add(row.get("model"))
            if effective := core._parse_pme(row.get("effective"), allow_slash=True):
                models.add(effective[1])
    models.discard(None)
    for merge, parents in current.items():
        if len(parents) < 2 or merge in original or (parents[1], merge) in scoped:
            continue
        if not _verified_automatic_merge(core, root, merge, parents):
            command = scope._committed_scope_command(core, a, root, ref, parents[1], merge)
            raise ValueError("run " + command)
    author = scope._unique_scope_receipt(scoped.get((base, head), ()))
    return models, author.get("model", final["implementer"])


def exclusions(core, catalog, models, required, options, policy, families, *, usable_families=None):
    review = core._sibling_module("orch_review_policy")
    explicit = review.explicit_cross_family(core, policy)
    ids, author_families = set(), set()
    for name in models:
        author = core.resolve_implementer(catalog, name)
        if not author:
            raise ValueError(f"restore model {name!r} in the catalog and run orch.py check")
        ids.update(model["id"] for model in catalog["models"] if not review.fresh_context_eligible(author, model))
        author_families.add(core.review_family(author))
    exposed = families if len(author_families) == 1 else families | author_families
    usable = (None if usable_families is None
              else usable_families if len(author_families) == 1 else usable_families | author_families)
    return ids, {family for family in author_families
                 if not review.same_family_allowed(required, options, explicit, exposed, family, usable_families=usable)}


def pin_range(core, a, root, repo, ref, assets, decision):
    current = _current_range(core, a, root, ref, assets)
    if not current:
        cap = core._sibling_module("orch_review_cap")
        retry = cap.cap_command(core, a, ref, repo, root)
        core._action(f'run {retry} --base "$REVIEW_BASE" --head "$REVIEW_HEAD" with the current PR range')
    elif decision and current[0] != decision["base"]:
        hold = patch_hold(core, a, root, decision["repo"], ref, decision, *current)
        if hold:
            core._action(hold)
            return None
    return current


def _current_range(core, a, root, ref, assets):
    witness = a._coordinates
    if not all(value and core.COMMIT_SHA.fullmatch(value.lower()) for value in (witness.base, witness.head)):
        return None
    start, head = witness.base.lower(), witness.head.lower()
    observation = core._sibling_module("orch_gate_version_io").VersionObservation(core, root, ref)
    row = dict(base=start, head=head)
    observation.load_objects(row, {})
    current = observation.read(row, observation.v.VersionSource("manual", head))
    if isinstance(current, observation.v.Unavailable) or current.base == head:
        return None
    target = core._sibling_module("orch_gate_target").gather(core, a, root, assets)
    if target.tip and observation.git("merge-base", "--is-ancestor", current.base, target.tip)[0]:
        return None
    return current.base, head


def claim_final_range(core, a, root, decision, run, now):
    """Bind an explicitly selected preserved range before spending the final review."""
    base, head = core._opt_str(a, "base"), core._opt_str(a, "head")
    selection = core._opt_str(a, "selection")
    if (selection and base and head and not decision.get("worker_run")
            and base != decision["base"] and head != decision["head"]):
        hold = patch_hold(core, a, root, decision["repo"], decision["ref"], decision, base, head)
        if hold:
            raise ValueError(hold)
        decision = dict(decision, base=base, head=head)
    return core._runs.claim(decision, selection, decision.get("worker_run") or run,
                            base, head, now.isoformat(timespec="seconds"))


def require_coordinates(core, args, row, retry):
    core._sibling_module("orch_review_inputs").review_head(core, args._coordinates.head)
    if not args._coordinates.base:
        raise ValueError("record the complete final range with " + retry(row, ()))


def blocking_rebase(row, blocking_classes):
    return bool(row.get("unexecuted")) or (
        row["result"] != "clean" and (row["result"] in ("regression", "design-gap")
                                      or not row.get("finding_classes")
                                      or any(k in blocking_classes for k in row["finding_classes"]))
    )


def report_closed_rebase(core, a, ref, repo, root):
    cap = core._sibling_module("orch_review_cap")
    core._action("review findings require redesign; run " + cap.close_cap_command(core, a, ref, repo, root))
    return 1


def recover_pin(core, a, root, repo, ref, decision, pending):
    if decision.get("worker_run") or not a.head or not a.base or a.base == decision["base"]:
        return pending
    cap = core._sibling_module("orch_review_cap")
    return "run " + cap.cap_command(core, a, ref, repo, root, "--base", a.base, "--head", a.head)
