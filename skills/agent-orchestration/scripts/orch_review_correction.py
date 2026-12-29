"""Replay the scoped final review cycle and propose one atomic ledger mutation."""

from typing import NamedTuple
from uuid import uuid4


class Cycle(NamedTuple):
    facts: object
    spend: dict
    slot: dict
    final: dict
    changed: bool


def enabled(options):
    return options.get("on_cap") == "final-review" and options.get("post_cap_fix_review") == "once"


def policy(core, a, root, assets, options, *, target=None):
    reader = core._sibling_module("orch_gate_target")
    target = target or reader.gather(core, a, root, assets)
    if target.skill_hold and core._opt_str(a, "cmd") in ("review-round", "dispatch-check"):
        raise core._sibling_module("orch_policy_version").SkillVersionHold(target.skill_hold)
    verified = core._sibling_module("orch_review_policy").cap_target_options(core, assets, target)
    if verified.get("post_cap_fix_review") == "once":
        a._target_policy = target.policy
        a._review_target = target
        return verified
    return dict(options, post_cap_fix_review="never")


def coordinates(core, a, root, repo, ref):
    target = getattr(a, "_review_target", None)
    head = core._opt_str(a, "head")
    retry = core._orch_command(a, "land-check", "--repo", root, "--repo-name", repo, "--ref", ref,
                               "--risk", core._opt_str(a, "risk") or "high", preserve=("assets", "catalog", "ledger"))
    if (not head or (target and target.kind == "head") or not core.COMMIT_SHA.fullmatch(head) or getattr(a, "_missing_pr_head", False)
            or (target and target.tip and core._landing_preflight._landing_merge_base(core, root, head, target.tip) == head)):
        raise ValueError(f'local checkout cannot establish PR freshness; run {retry} --head "$PR_HEAD" with the current PR SHA')
    if not target or not target.reviewable or target.moved or not target.tip:
        fetch = core.shlex.join(("git", "-C", root, "fetch", "--all"))
        raise ValueError(f'run {fetch}, repair target Review-options and rerun {retry} --head {head}')
    base = core._landing_preflight._landing_merge_base(core, root, target.tip, head)
    supplied = core._opt_str(a, "base")
    if (not base or (supplied and (not core.COMMIT_SHA.fullmatch(supplied)
                                   or core._landing_preflight._landing_merge_base(core, root, supplied, head) != base))):
        raise ValueError(f"recover the full PR range with {retry} --head {head}")
    return base, head


def _changed(observation, prior, base, head):
    result = observation.transition(prior, base, head, allow_union_conflict=True)
    if result.error:
        raise ValueError(f"missing {result.error.missing} for {' '.join(result.error.endpoints)}; {result.error.recovery} and retry")
    return result.kind == "patch-changed"


def _nonblocking_correction_only(core, row, options):
    if row.get("unexecuted"):
        return False
    result = row.get("result")
    if result not in ("clean", "findings"):
        return False
    projected = core._sibling_module("orch_review_adjudicate").projected(row, options) or {}
    if not projected:
        return result == "clean"
    nonblocking = set(options.get("after_cap_nonblocking", ()))
    return all(kind in nonblocking for kind in projected)


def _checked(rule, result):
    if isinstance(result, rule.c.CapRejected):
        raise ValueError("restore consistent review-cap reservations and their original reviewer receipts, then rerun land-check")
    return result


def replay_cycle(core, a, root, repo, ref, rounds, snapshots, options, *, propose=True):
    cap = core._sibling_module("orch_review_cap")
    rule = core._sibling_module("orch_gate_rule_budget")
    c = rule.c
    base, head = coordinates(core, a, root, repo, ref)
    spend = next((row for n, row in cap.numbered_rounds(rounds, options)
                  if n >= options["max_rounds"] and not row.get("cap_decision")), {})
    if not core._runs.key(spend.get("run_id")) or not all(spend.get(k) for k in ("base", "head", "implementer")):
        raise ValueError("restore the ordinary review that exhausted max_rounds with its full range and implementer, then retry")
    witness = c.CapSpendWitness(core._runs.key(spend["run_id"]), c.CapRange(spend["base"], spend["head"]),
                                spend.get("patch_id") or spend["head"], str(spend.get("version_target") or spend["base"]))
    observation = core._sibling_module("orch_gate_version_io").VersionObservation(core, root, ref, a._review_target)
    events, slots = [], {}
    active = origin = None
    cycle = None
    versioned = False

    def emit(kind, value):
        events.append(c.CapEvidence(len(events), str(len(events)), c.CapIntent(kind, value)))

    for row in snapshots:
        if row.get("decision") != "final-review":
            raise ValueError("honor the existing cap decision and rerun review-round --cap")
        if versioned and "cap_v1" not in row:
            continue
        if "cap_v1" in row:
            if type(row["cap_v1"]) is not int or row["cap_v1"] != 1:
                raise ValueError("restore version 1 review-cap snapshots and rerun land-check")
            versioned = True
        cycle = cycle or row.get("cycle") or row.get("ts")
        if not cycle or row.get("cycle", cycle) != cycle or not row.get("base") or not row.get("head"):
            raise ValueError("restore the original review-cap cycle and pinned range, then rerun land-check")
        coords = c.CapRange(row["base"], row["head"])
        if active is None or active.coordinates != coords:
            prior = dict(base=origin.base, head=origin.head) if origin else spend
            if _changed(observation, prior, coords.base, coords.head):
                if origin:
                    raise ValueError("restore the first corrected range in the review ledger and rerun land-check")
                origin = coords
            active = c.CapReservation(cycle, coords, c.CapCandidate.FIX if origin else c.CapCandidate.ORIGINAL)
            emit(c.CapEvent.RESERVE_NEW, active)
        if row.get("cap_v1") and (row["cap_v1"] != 1 or not core._runs.same(row.get("spend_run"), witness.run)
                                  or row.get("candidate") != active.candidate.name
                                  or row.get("fix_origin") != ([origin.base, origin.head] if origin else None)):
            raise ValueError("restore the original spend receipt and matching review-cap snapshots, then rerun land-check")
        previous = slots.get(coords, {})
        if worker := row.get("worker_run"):
            if not core._runs.key(worker) or (row.get("selection") is not None and not core._runs.key(row["selection"])):
                raise ValueError("restore the exact worker and selection IDs, then rerun land-check")
            selection = core._runs.key(row.get("selection")) or "legacy:" + core._runs.key(worker)
            binding = c.CapBinding(active, selection, core._runs.key(worker))
            emit(c.CapEvent.REPLAY_BINDING if previous.get("worker_run") else c.CapEvent.BIND, binding)
        elif previous.get("worker_run"):
            continue
        slots[coords] = row
    facts = _checked(rule, rule.fold_cap(witness, tuple(events)))
    slot = slots.get(active.coordinates, {}) if active else {}
    if any(r.get("cap_cycle") and (r["cap_cycle"] != cycle or not core._runs.same(r.get("run_id"), slot.get("worker_run")))
           for r in rounds):
        raise ValueError("restore the bound final verdict and its original reservation, then rerun land-check")
    final = next((r for r in rounds if r.get("cap_decision") and not cap.cap_rebase_receipt(r)
                  and core._runs.same(r.get("run_id"), slot.get("worker_run"))), {})
    if final:
        if origin and final.get("cap_decision") == "land" and not _nonblocking_correction_only(core, final, options):
            raise ValueError("corrected review has findings; run " + cap.close_cap_command(core, a, ref, repo, root))
        if ((final.get("base"), final.get("head")) != (slot["base"], slot["head"]) or final.get("unexecuted")
                or (slot.get("cap_v1") and (final.get("cap_cycle"), final.get("cap_selection")) != (cycle, slot.get("selection")))):
            raise ValueError("restore the verdict for the exact bound review and rerun land-check")
        verdict = c.CapVerdict(rule._active_cap_binding(facts), final["run_id"], final["cap_decision"] == "land")
        facts = _checked(rule, rule.transition_cap(facts, c.CapIntent(c.CapEvent.RECORD, verdict)))
    coords = c.CapRange(base, head)
    if final or not propose or (active and active.coordinates == coords):
        return Cycle(facts, spend, slot, final, False)
    prior = dict(base=origin.base, head=origin.head) if origin else spend
    changed = _changed(observation, prior, base, head)
    if origin and changed:
        close = cap.close_cap_command(core, a, ref, repo, root)
        raise ValueError(f"restore PR head {origin.head} and rerun land-check, or run {close}")
    cycle = cycle or uuid4().hex
    reservation = c.CapReservation(cycle, coords, c.CapCandidate.FIX if origin or changed else c.CapCandidate.ORIGINAL)
    facts = _checked(rule, rule.transition_cap(facts, c.CapIntent(c.CapEvent.RESERVE_NEW, reservation)))
    if stored := rule._active_cap_binding(facts):
        facts = _checked(rule, rule.transition_cap(facts, c.CapIntent(c.CapEvent.BIND, stored)))
    fix = facts.fix_origin
    slot = slots.get(coords) or dict(event="review-cap", repo=repo, ref=ref, decision="final-review", cycle=cycle,
                                    cap_v1=1, spend_run=witness.run, candidate=reservation.candidate.name,
                                    fix_origin=[fix.base, fix.head] if fix else None, base=base, head=head)
    return Cycle(facts, spend, slot, {}, True)


def pending(core, a, root, repo, ref, cycle):
    report = core._sibling_module("orch_review_cap_report")
    return report.pending_correction(core, a, root, repo, ref, cycle)


def dispatch_correction(core, a, root, repo, ref, path, assets, rounds, cycle, run, now, bind):
    cap = core._sibling_module("orch_review_cap")
    update = core._sibling_module("orch_cap_update")
    slot = cycle.slot
    base, head = slot["base"], slot["head"]
    selection = core._opt_str(a, "selection")
    if not a.base or not a.head or (cycle.changed and slot.get("worker_run")):
        return pending(core, a, root, repo, ref, cycle)
    if slot.get("worker_run") and (selection != slot.get("selection") or
                                  (run and not core._runs.same(run, slot["worker_run"]))):
        return pending(core, a, root, repo, ref, cycle)
    if core._opt_str(a, "available") and not selection:
        if slot.get("worker_run") or not core._opt_str(a, "run_id"):
            return pending(core, a, root, repo, ref, cycle)
        authors, _ = update.authors(core, root, path, repo, ref, core._repo_aliases(assets), cycle.spend, base, head, a=a)
        a.review_cycle = slot["cycle"]
        a._cap_reservation = dict(slot, ts=core.get_now(core._opt_str(a, "now")).isoformat(timespec="seconds"))
        return cap._filter_authors(core, a, assets, root, repo, ref, authors)
    if not bind:
        return None
    if not run or ((cycle.facts.fix_origin or slot.get("selection")) and not selection):
        return pending(core, a, root, repo, ref, cycle)
    if selection:
        receipt, bound = core._sibling_module("orch_selection_receipts").lookup(core, selection, assets, path, now)
        if (receipt.get("cycle") != slot["cycle"] or receipt.get("role") != "reviewer"
                or (receipt.get("base"), receipt.get("head")) != (base, head)
                or (bound and not slot.get("worker_run"))):
            return pending(core, a, root, repo, ref, cycle)
    if (any(core._runs.same(row.get("run_id"), run) for row in rounds)
            or core._runs.key(run) in core._review_author_runs(path, ref, {repo}, core._repo_aliases(assets), strict=True,
                key=lambda label: cap.cap_ref_key(core, label), roles=("implementer", "orchestrator"))):
        return "dispatch an independent reviewer and rerun dispatch-check with a fresh --worker-run"
    rule = core._sibling_module("orch_gate_rule_budget")
    c = rule.c
    binding = c.CapBinding(cycle.facts.active, core._runs.key(selection) or "legacy:" + core._runs.key(run), core._runs.key(run))
    kind = c.CapEvent.REPLAY_BINDING if slot.get("worker_run") else c.CapEvent.BIND
    if isinstance(rule.transition_cap(cycle.facts, c.CapIntent(kind, binding)), c.CapRejected):
        return "rerun select --final-review and dispatch-check with fresh selection and worker IDs"
    companion = core._runs.claim(slot, selection, run, base, head, now.isoformat(timespec="seconds"))
    if companion is None:
        a._cap_replay = True
    bind(companion)
    return None


DISABLED = "restore post_cap_fix_review to once and rerun land-check, or run review-round --cap --close-and-redesign"


def validate(core, a, path, root, assets, options, row, cycle, *, landing=False):
    slot = cycle.slot
    selection = slot.get("selection")
    if row.get("unexecuted"):
        missing = ", ".join(row["unexecuted"])
        raise ValueError(f"hold required verification ({missing}); complete it on the bound run; " +
                         pending(core, a, root, row["repo"], row["ref"], cycle))
    if (cycle.changed or row.get("dirty") is not False or row.get("delta_from") or row.get("scope")
            or not core._runs.same(row.get("run_id"), slot.get("worker_run"))
            or (not landing and selection != core._opt_str(a, "selection"))
            or (row.get("base"), row.get("head")) != (slot["base"], slot["head"])):
        raise ValueError(pending(core, a, root, row["repo"], row["ref"], cycle))
    if landing:
        author_runs = core._review_author_runs(path, row["ref"], {row["repo"]}, core._repo_aliases(assets), strict=True,
                                                roles=("implementer", "orchestrator"))
        if (core._runs.key(row["run_id"]) in author_runs or not core._review_ranges._identified_review_run(core, row)
                or not (row.get("evidence") or row.get("report"))):
            raise ValueError("restore the independent full review and its original evidence, then rerun land-check")
    if not selection:
        if cycle.facts.fix_origin:
            raise ValueError("restore the corrected candidate's selection receipt and rerun land-check")
        return
    receipts = core._sibling_module("orch_selection_receipts")
    receipt, bound = receipts.lookup(core, selection, assets, path, core.get_now(core._opt_str(a, "now")))
    if not all(row.get(k) for k in ("provider", "effort", "model", "implementer")):
        raise ValueError("restore the bound reviewer's model, provider, effort and author, then rerun land-check")
    update = core._sibling_module("orch_cap_update")
    authors, primary = update.authors(core, root, path, row["repo"], row["ref"], core._repo_aliases(assets),
                                      cycle.spend, slot["base"], slot["head"], a=a)
    catalog = core.load_catalog_with_local(core._opt_str(a, "catalog") or core.DEF_CATALOG, core._opt_str(a, "assets") or core.def_assets())
    resolve = core._catalog_model_resolver(catalog)
    required = options["cross_family_high_risk"] and (receipt.get("risk") == "high" or row.get("risk") == "high")
    excluded, blocked = update.exclusions(core, catalog, authors, required, options, a._review_target.policy,
                                          set(receipt.get("review_families", ())),
                                          usable_families=set(receipt.get("usable_review_families", ())))
    reviewer = resolve(row["model"])[0]
    if (not bound or not receipts._valid_binding(core, bound, receipt) or not core._runs.same(bound["worker_run"], row["run_id"])
            or any(slot[k] != receipt.get(k) or slot[k] != bound.get(k) for k in ("cycle", "base", "head"))
            or receipt["rung"] != bound.get("requested") or not reviewer or reviewer != resolve(bound["model"])[0]
            or resolve(row["implementer"])[0] != resolve(primary)[0]
            or any(row.get(k) != bound.get(k) for k in ("provider", "effort"))
            or reviewer["id"] in excluded or core.review_family(reviewer) in blocked):
        raise ValueError("restore the original eligible reviewer receipt and rerun review-round --selection " + core.shlex.quote(selection))


def accept_verdict(core, cycle, row, options):
    rule = core._sibling_module("orch_gate_rule_budget")
    c = rule.c
    binding = rule._active_cap_binding(cycle.facts)
    if not binding:
        raise ValueError("restore the final review binding and rerun land-check")
    nonblocking = _nonblocking_correction_only(core, row, options)
    if cycle.facts.fix_origin and not nonblocking:
        row["cap_decision"] = "close-and-redesign"
    carb = core._sibling_module("orch_review_carb")
    if cycle.facts.fix_origin:
        hard_blocking = 0 if nonblocking else 1
        effective_clean = nonblocking and row.get("cap_decision") != "close-and-redesign"
        decision = carb.evaluate_carb_decision({
            "state": "surgical_bound",
            "round": options.get("max_rounds", 3),
            "maxRounds": options.get("max_rounds", 3),
            "verdict": "clean" if effective_clean else "findings",
            "isDelta": False,
            "hardBlocking": hard_blocking,
            "resolvedBlocking": 0,
            "newBlocking": hard_blocking,
            "consecutiveDivergingRounds": 0,
            "designGap": row.get("result") == "design-gap",
            "structuralRegression": row.get("result") == "regression",
            "surgicalSlotsRemaining": 0,
        })
        if decision is not None:
            row["carb_state"] = decision["nextState"]
            if decision["action"] == "redesign-required":
                row["cap_decision"] = "close-and-redesign"
    verdict = c.CapVerdict(binding, row["run_id"], row["cap_decision"] == "land")
    _checked(rule, rule.transition_cap(cycle.facts, c.CapIntent(c.CapEvent.RECORD, verdict)))


def reconcile_adjudicated_verdict(core, command_args, repo_dir, assets, options, row, previous):
    if previous or not row.get("cap_cycle") or row.get("cap_decision") != "close-and-redesign":
        return
    current = policy(core, command_args, repo_dir, assets, options, target=getattr(command_args, "_review_target", None))
    if _nonblocking_correction_only(core, row, current):
        row["cap_decision"] = "land"
        if "carb_state" in row or row.get("cap_cycle"):
            row["carb_state"] = "landed_review"


def revalidate(core, args, root, repo, path, assets, options):
    """Check a cached success against the current cycle without replaying the mutation."""
    cap = core._sibling_module("orch_review_cap")
    snapshots = []
    rounds, decision, _ = cap.history(core, path, repo, args.ref, assets, snapshots=snapshots)
    if not any(r.get("cap_v1") for r in snapshots):
        return None
    current = policy(core, args, root, assets, options)
    if decision.get("decision") == "close-and-redesign" or not enabled(current):
        return "honor the close decision and rerun land-check" if decision.get("decision") == "close-and-redesign" else DISABLED
    cap.ordinary_budget(core, rounds, current)
    cycle = replay_cycle(core, args, root, repo, args.ref, rounds, snapshots, current)
    if cycle.changed or (args.base, args.head) != (cycle.slot["base"], cycle.slot["head"]):
        return "rerun land-check for the current PR head and follow its action"
    if args.cmd == "select" and cycle.slot.get("worker_run"):
        return pending(core, args, root, repo, args.ref, cycle)
    if args.cmd == "dispatch-check" and (cycle.final or cycle.slot.get("selection") != args.selection):
        return pending(core, args, root, repo, args.ref, cycle)
    if args.cmd == "review-round" and not args.cap:
        if not cycle.final:
            return pending(core, args, root, repo, args.ref, cycle)
        validate(core, args, path, root, assets, current, cycle.final, cycle)
    return None
