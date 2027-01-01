"""Admission decisions and recovery for projected identity facts."""

from contextlib import contextmanager
from enum import Enum
import os
import shlex


def exact_shorthand(core, value):
    """Identify bare receipt labels that survive the ledger formatter byte for byte."""
    return bool(value and value.startswith("#") and core._refs._ITEM.fullmatch(value[1:])
                and core._clean_ref(value) == value)


def require_shorthand_receipt_scope(core, a, assets, receipt, ref):
    if a.cmd == "dispatch-check" and receipt.get("exact_shorthand") is True:
        root = core._default_repo_dir(core._opt_str(a, "repo_dir"))
        project = core._log_repo(a, core._repo_aliases(assets), root)
        if project != receipt["repo"] or ref != receipt["ref"]:
            raise ValueError("pass the same --ref and repository used for select")


def receipt_ref_retry(core, a, receipt, ref):
    if (a.cmd == "dispatch-check" and receipt.get("exact_shorthand") is not True
            and receipt["ref"] == ref and exact_shorthand(core, ref)):
        return "rerun select with a fresh --run-id, then bind with the same --ref and repository"
    return "pass the same --ref used for select"


def exact_subject(core, change, item):
    entry = item.entry
    if item.failed_component in ("route", "prefix", "duplicate_digest") or item.reason_code in ("label_conflict", "move_hold"):
        return False
    if entry.raw_ref == change.raw:
        return True
    d = entry.row.derivation
    return bool(change.claim and d and change.claim[0] and change.claim[2]
                and entry.raw_ref == core._clean_ref(change.raw)
                and change.claim[2] in {w.value for w in d.witnesses}
                and getattr(d.authority, "safe_hint", None) is None)


def _manual_claim(core, change):
    if not change.claim or not change.claim[2] or "://" in change.raw:
        return False
    name = change.claim[0]
    if "/" not in name:
        return True
    if "@" in name.partition("/")[0]:
        name = core._landing_remote_repo(name)
    if not name:
        return False
    first, _, path = name.partition("/")
    return bool(core._refs._repository(f"{first.lower()}/{path}"))


def followup_scope(core, edges, item, owner, linked, label, repo, aliases):
    if label == item.ref:
        return "canonical"
    if owner and owner.matched and edges.match_legacy_owner_edge(
            core._sibling_module("orch_gate_contract"), owner.edge, consumer="followup",
            candidate_repo=repo, candidate_ref=label, aliases=aliases).matched:
        return "canonical"
    if linked:
        issues = core._sibling_module("orch_gate_identity_issue_edges")
        url = issues._issue_parse_web_url(label)
        for authority, path, number, target, key in issues._issue_parse_live_links(linked)[1]:
            if key[0] != item.policy_key[0]:
                continue
            spelling = label.lower() if authority == "github.com" else label
            if spelling == target or spelling in issues._issue_flattened_spellings(authority, path, number):
                return "canonical"
            if url == (authority, path, "issues", number):
                return "possible"
    # Alternate spellings can require owner confirmation, never authorize a followup.
    target = edges._edge_canonical_target(item.ref.casefold(), allow_opaque=True)
    if not target:
        return "unscoped"
    scope = edges._edge_owner_scope(target, label.casefold().replace(".git#", "#"))
    return "possible" if scope == "canonical" else scope


def eligible(core, change, bundle, reader, row, item, shd_label, digest, aliases):
    if reader == "exception":
        owner = bundle.snapshot.owner_match
        if owner and owner.matched and row.get("ref") != bundle.snapshot.request.raw_ref:
            edges = core._sibling_module("orch_gate_identity_edges")
            return edges.match_legacy_owner_edge(
                core._sibling_module("orch_gate_contract"), owner.edge, consumer="approval_ref",
                candidate_repo=row.get("repo"), candidate_ref=row.get("ref"), aliases=aliases,
                candidate_range=(row.get("base"), row.get("head")),
                request_range=(bundle.snapshot.request.supplied_base, bundle.snapshot.request.supplied_head),
            ).matched
        return row.get("ref") == bundle.snapshot.request.raw_ref
    if item is None:
        return False
    same_project = bool(bundle.snapshot.resolved_project and
                        core._alias_repo(item.entry.project, aliases or {}) == bundle.snapshot.resolved_project)
    if change.args.cmd == "review-round" and reader == "review-round" and shd_label == "same" and not item.denial_only:
        return True
    if shd_label == "unresolved" and reader in ("review-round", "checkout") and item.entry.blocking and change.args.cmd == "land-check":
        return True
    if item.edge_kind == "linked_issue" and reader not in ("scope", "review-round", "author"):
        return False
    if (change.args.cmd == "escalate" and shd_label == "unresolved" and reader in ("cap", "finding_total", "review-round")
            and item.entry.raw_ref == change.raw and item.reason_code == "missing_project"):
        return True
    if shd_label == "unresolved" and item.reason_code not in ("label_conflict", "move_hold"):
        # A receipt can bind an exact local label without establishing forge identity.
        if (change.args.cmd == "dispatch-check" and reader in ("dispatch", "binding") and same_project
                and item.outcome.value == "unresolved_missing_proof" and not item.denial_only
                and item.entry.event in ("select-receipt", "select") and row.get("exact_shorthand") is True
                and exact_shorthand(core, change.raw) and item.entry.raw_ref == change.raw
                and exact_subject(core, change, item)):
            return True
        if reader in ("review-round", "self-review") and change.args.cmd == "review-round" and (
                same_project and item.entry.raw_ref == change.raw
                and item.failed_component not in ("route", "prefix", "duplicate_digest")):
            return True
        if reader == "peers" and same_project:
            return True
        if change.args.cmd == "scope" and reader == "scope":
            return same_project and exact_subject(core, change, item)
        if reader == "moved":
            return same_project and item.entry.raw_ref == change.raw
        if reader in ("finding_total", "rounds", "attempt", "self-review") and same_project:
            return item.entry.raw_ref == change.raw or item.entry.blocking
        if (reader == "cap" or (reader == "review-round" and change.args.cmd == "review-round")) and same_project:
            return exact_subject(core, change, item)
        if (reader in ("scope", "review-round") and not bundle.snapshot.request.require_implementation and bundle.snapshot.request.operation == "land"
                and not bundle.snapshot.request.target and exact_subject(core, change, item)
                and same_project and not item.denial_only
                and _manual_claim(core, change)
                and not bundle.count_view.controlling and item.failed_component in ("authority", "kind", "path")
                and (item.entry.base, item.entry.head) == (bundle.snapshot.request.supplied_base, bundle.snapshot.request.supplied_head)):
            return True
    if reader in ("author", "escalation") and shd_label == "unresolved":
        return True
    return shd_label == "same" and not item.denial_only and digest not in bundle.permission_view.excluded_same_digests


def decide_admission(core, *, repo, path, reader):
    router = core._sibling_module("orch_identity_shadow_router")
    change = core._refs.current_change()
    if not change or not change.admission or not change.raw:
        return None
    bundle = router.ensure_bundle(core, repo=repo, path=path, reader=reader)
    landing = change.args.cmd == "land-check"
    verb = "landing" if landing else "review"
    if bundle is None:
        if error := router._state(change).ledger_error:
            return f"hold {verb}; {error}"
        return f"hold {verb}; restore access to the review ledger and repeat the command"
    snap = bundle.snapshot
    config = change.argv_options
    root = config.get("_identity_checkout") or config.get("repo_dir") or (config.get("repo") if config.get("_checkout_option") else None) or change.root
    if change.args.cmd == "launch":
        root = router._state(change).context.get("repo_dir") or root
    ledger = config.get("ledger") or path
    catalog = config.get("catalog") or core.DEF_CATALOG
    if landing and snap.request.target and snap.unresolved_items and config.get("forge_state") and not snap.same_items and not change.raw.lower().startswith("github.com/"):
        if not any(it.move_hold or it.reason_code == "label_conflict" for it in snap.unresolved_items):
            retry = core._sibling_module("orch_identity_corrections").retry(change, repo)
            return "hold landing; " + retry
    if not bundle.transfers.valid:
        message = f"hold {verb}; repair preferences.review.repo_transfers in {router._resolve_assets_path(core, change, {}, None)}"
        if change.args.cmd == "select":
            raise ValueError(message)
        return message
    for item in snap.unresolved_items:
        if item.move_hold:
            hold = item.move_hold
            for line in hold.data_lines:
                print(line)
            return hold.action_line.removeprefix("action: ")
    if snap.plan_refsw and snap.plan_refsw.hold_action:
        state = router._state(change)
        if state.effects.get("plan_only"):
            # An obsolete overlap would otherwise stop the round before it reaches the lock.
            try:
                refresh_revision(core, *state.effects["revision"])
            except (OSError, ValueError):
                return _DRIFT
        action = snap.plan_refsw.hold_action.removeprefix("action: ")
        plan, request = snap.plan_refsw.plan_scope, snap.request
        if landing and config.get("adapter") and request.target and plan and plan.canonical_project == snap.resolved_project:
            retry = core._land_check_command(change.args, "--plan-ref", plan.local_id, omit=("plan_ref",))
            if (plan.base, plan.chain_tip) != (request.supplied_base, request.supplied_head):
                return f"{action}; then run {retry}"
            # The cap command could pin another review of a range that is already reviewed.
            change.args._landing_recovery = retry
            return f"hold landing; local plan {shlex.quote(plan.local_id)} overlaps {shlex.quote(change.raw)}; run {retry}"
        return action
    label = core._opt_str(change.args, "plan_ref") if landing else None
    if label is not None and not (snap.plan_refsw and snap.plan_refsw.binding_verified):
        return (f"hold landing; --plan-ref {shlex.quote(label)} is not the one plan reviewed for this range; "
                "find it with " + core._land_check_command(change.args, "--plan", omit=("operation", "receipt", "write_receipt", "adapter", "forge_state", "target", "merge_method")))
    if any(it.outcome.value == "unresolved_label_conflict" for it in snap.unresolved_items):
        loc = core._sibling_module("orch_gate_identity_locality")
        spent = bundle.count_view.possible_spend >= bundle.count_view.spend_limit or "cap_decision" in bundle.count_view.controlling_reasons
        foreign = landing and not spent
        fmt = loc.format_foreign_land_hold if foreign else loc.format_label_conflict_hold
        hold = fmt(root, change.raw, ledger=ledger, catalog=catalog,
                   **({"risk": config.get("risk") or "low"} if foreign else {"operation": verb}),
                   authoritative_projects=snap.verified_candidates)
        for line in hold.data_lines:
            print(line)
        return hold.action_line.removeprefix("action: ")
    cv = bundle.count_view
    if snap.unresolved_items:
        from_url = "://" in change.raw
        unresolved_clean = any(it.entry.eligible_review for it in snap.unresolved_items)
        uncertain_external = change.claim and "/" in change.claim[0] and any(
            it.failed_component == "authority" or it.failed_component == "project" and not snap.same_items
            for it in snap.unresolved_items)
        inconsistent = any(it.entry.blocking and it.entry.raw_ref != core._clean_ref(change.raw) for it in snap.unresolved_items)
        if (landing and (unresolved_clean or inconsistent) or from_url and (config.get("cap") or change.args.cmd in ("select", "dispatch-check"))
                and not config.get("final_review") and any(it.entry.cap_decision for it in snap.unresolved_items)) and (
                cv.possible_spend >= cv.spend_limit and (uncertain_external or any(
                    it.entry.raw_ref != core._clean_ref(change.raw) and it.entry.blocking for it in snap.unresolved_items))
                and (snap.resolved_project or config.get("base") or unresolved_clean and not core._suspicious_repo(core._repo_key(root)))
                and len({it.entry.project for it in snap.unresolved_items}) == 1):
            command = shlex.join(("orch.py", "correct-identity", "--repo-dir", root, "--ledger", ledger, "--dry-run"))
            return f"hold {verb}; inspect identity with {command}"
        if (landing and snap.resolved_project is None and not config.get("base") and not config.get("target")
                and (bundle.fetch_remotes or not core._suspicious_repo(core._repo_key(root))) and cv.possible_spend >= cv.spend_limit
                and len({it.entry.project for it in snap.unresolved_items}) == 1):
            loc = core._sibling_module("orch_gate_identity_locality")
            hold = loc.format_foreign_land_hold(root, change.raw, risk=config.get("risk") or "low",
                                                ledger=ledger, catalog=catalog, authoritative_projects=snap.verified_candidates)
            for line in hold.data_lines:
                print(line)
            return hold.action_line.removeprefix("action: ")
        if landing and snap.resolved_project is None and cv.possible_spend == 0 and all(
                it.entry.event == "implementation" and not it.entry.blocking and not it.entry.has_disputed_authorship for it in snap.unresolved_items):
            return None
        if landing and snap.resolved_project is None:
            verified = snap.verified_candidates
            if verified:
                print("verified projects: " + ", ".join(map(shlex.quote, verified)))
            retry = core._orch_command(change.args, "land-check", "--repo", root, "--ref", change.raw,
                                       preserve=("risk", "base", "head", "plan", "ledger", "catalog", "assets"))
            return f'hold landing; name the canonical project and run {retry} --repo-name "$CANONICAL_PROJECT"'
        uncertain = [it for it in snap.unresolved_items if not exact_subject(core, change, it) or it.denial_only]
        if change.args.cmd == "review-round" and config.get("result") == "findings" and not config.get("cap") and any(
                core._runs.same(it.entry.run_id, config.get("run_id")) and it.entry.raw_ref == core._clean_ref(change.raw)
                for it in snap.candidates):
            return None
        if (uncertain and cv.lower_display_count >= cv.spend_limit and not config.get("cap")
                and change.args.cmd in ("dispatch-check", "select") and not config.get("final_review")
                and not any(it.entry.cap_decision for it in snap.candidates)):
            cap = core._sibling_module("orch_review_cap")
            ref = next((slot.latest_entry.raw_ref for slot in reversed(cv.dedup_slots)
                        if slot.legacy_hit and slot.latest_entry.raw_ref), None)
            if ref and snap.resolved_project:
                return "run " + cap.cap_command(core, change.args, ref, snap.resolved_project, config.get("repo_dir"))
        if uncertain and (cv.possible_spend >= cv.spend_limit or any(
                (landing and it.entry.blocking) or it.entry.has_pin or it.entry.has_disputed_authorship or it.entry.cap_decision
                or it.entry.event == "review-cap" for it in uncertain)):
            command = shlex.join(("orch.py", "correct-identity", "--repo-dir", root, "--ledger", ledger, "--dry-run"))
            return f"hold {verb}; inspect identity with {command}"
    return None


def policy_revision(assets):
    import hashlib
    import json

    policy = {k: v for k, v in (assets or {}).items() if k not in ("updated", "followups") and v is not None}
    return hashlib.sha256(json.dumps(policy, sort_keys=True, default=str).encode()).digest()


def _identity_file_stamp(name):
    try:
        stat = os.stat(name)
        return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns
    except (FileNotFoundError, NotADirectoryError):
        return None


def _asset_values(core, name, stamps, *, tips):
    """Cache the parsed admission settings by file identity within one command.

    Parse the file again only when its stamp changes. Preparation reports a read error, so None later means drift.
    """
    stamp = _identity_file_stamp(name)
    if stamp not in stamps:
        try:
            raw = core._read_assets(name)
            view = core._asset_view(raw)
            review = core._review_options(view, {})
            stamps[stamp] = (core._repo_aliases(view), policy_revision(raw) if tips else None, review["max_rounds"], review["round_counting"],
                             core._sibling_module("orch_identity_locality_io").read_base_repo_transfers(core, raw))
        except Exception:
            return None
    return stamps[stamp]


def checkout_revision(core, a, root, assets, stamps, *, tips=True):
    """Sample the values that preparation reads, independently of the command's memoized Git reads.

    Worktrees share the Git config, refs and packed refs, so file stamps would report unrelated writes as drift.
    Pass `tips=False` only when the command reads the merge-base, which the caller must check, and never the base tip or a ref name.
    """
    core._landing_base._clear_git_cache(core)
    values = _asset_values(core, assets, stamps, tips=tips)
    if not root:
        return values, None
    try:
        policy = core._project_options(root)
    except core._policy_module.PolicyReadError as error:
        policy = {"Repo-name": type(error)}
    project = core._log_repo(None, values[0] if values else {}, root)

    commit = ("--no-replace-objects", "rev-parse", "--verify", "--quiet", "--end-of-options")

    if not tips:
        try:
            remotes = frozenset(repo for _, repo in core._forge.fetch_repositories(core, root))
        except (OSError, ValueError):
            remotes = frozenset()
        return values, remotes, policy.get("Repo-name"), project, core._git(root, *commit, "HEAD^{commit}")

    # Preserve advisory failures as comparable states. Error output includes localized
    # diagnostics and warnings, even for Git's ordinary "not found" exit status.
    def read(*args, missing=False):
        try:
            status, out = core._git(root, *args)
            if status == 129 and "--no-recurse" in args:
                status, out = core._git(root, "symbolic-ref", "--quiet", "--", args[-1])
        except (OSError, UnicodeError):
            return _UNREADABLE
        if status == 1 and missing:
            return None
        return _UNREADABLE if status else out.strip()

    listing = read("remote")
    remote_names = listing.splitlines() if isinstance(listing, str) else ()
    remotes = tuple((name, read("remote", "get-url", "--", name)) for name in remote_names)

    def resolve(name):
        chain = []
        ref = name
        while ref == "HEAD" or ref.startswith("refs/"):
            ref = read("symbolic-ref", "--quiet", "--no-recurse", "--", ref, missing=True)
            if not ref:
                break
            if ref is _UNREADABLE or ref in chain:
                return tuple(chain), _UNREADABLE
            chain.append(ref)
        return tuple(chain), read(*commit, name + "^{commit}", missing=True)

    names = {"HEAD"}
    change = core._refs.current_change()
    scope = core._sibling_module("orch_identity_shadow_router")._state(change)
    ctx = scope.context
    names.update(change.argv_options.get(key) for key in ("base", "head"))
    # Landing observers also project the live tip as a base. Keep checking the original reviewed range.
    names.update(scope.effects.setdefault("checkout_range", tuple(ctx.get(key) for key in ("base", "head", "base_tip"))))
    branch = ctx.get("base_ref")
    forge = ()
    if path := core._opt_str(a, "forge_state"):
        try:
            state = core._read_json(os.path.expanduser(path))
            if not isinstance(state, dict):
                raise ValueError
            if a.cmd == "land-check":
                forge = tuple(state.get(k) for k in ("repo", "target", "base_ref", "base", "head", "linked_issues"))
            elif (state.get("target") == change.raw and isinstance(state.get("base_ref"), str)
                  and state.get("head") == (core._opt_str(a, "head") or core._review_commit(root, "HEAD"))):
                forge = state["base_ref"], core._sibling_module("orch_gate_target")._forge_base(core, state)
                branch = state["base_ref"]
        except (OSError, ValueError, RecursionError):
            if a.cmd == "land-check":
                raise ValueError(_DRIFT) from None
            forge = _UNREADABLE
    item = core.ForgeItem.parse(ctx.get("target") or change.raw)
    selected = remote_names
    if item and remote_names:
        readable = "\n".join(name for name, url in remotes if url is not _UNREADABLE)
        matches = tuple(core._checkout_forge_remotes(root, item.repo, readable))
        # With no URL match, review may still select the configured or sole remote.
        selected = matches or remote_names
    if branch:
        names.update(f"refs/remotes/{remote}/{branch}" for remote in selected)
    defaults = ()
    if not any(names - {"HEAD", None}) and not branch:
        # Local plan discovery considers every remote HEAD, including unconfigured refs.
        refs = read("for-each-ref", "--format=%(refname)", "refs/remotes")
        defaults = tuple(ref for ref in refs.splitlines() if ref.endswith("/HEAD")) if isinstance(refs, str) else _UNREADABLE
        if defaults is not _UNREADABLE:
            names.update(defaults)
    if not branch:
        names.update(f"refs/remotes/{remote}/HEAD" for remote in selected)
    names.discard(None)
    commits = {name for name in names if core.COMMIT_SHA.fullmatch(name.lower())}
    bundle = scope.bundle
    consulted = scope.effects.get("consulted", frozenset()) if bundle else frozenset()
    locality = core._sibling_module("orch_identity_locality_io")
    prior, known = scope.effects.get("prior_objects", (frozenset(), frozenset()))
    present = locality.batch_check_present_commits(root, commits | consulted | prior)
    if present & prior != known:
        raise ValueError(_DRIFT)
    if bundle and present & consulted != bundle.present_commits & consulted:
        raise ValueError(_DRIFT)
    return values, listing, remotes, policy, project, forge, defaults, present & commits, tuple(
        (name, resolve(name)) for name in sorted(names - commits) if name)


@contextmanager
def prepared_lock(core, path, *, inputs, prepare, reset, retry, invalidates=None):
    """Prepare without either lock. Only the accepted attempt may decide or write."""
    store = core._ledger.backend(path)
    change = core._refs.current_change()

    def manifest():
        return (store.stream_revision(store.path), store.stream_revision(store.usage),
                _identity_file_stamp(store.order), store._mode())

    def current():
        if os.path.realpath(path) != store.path or not inputs():
            raise ValueError(retry)
        now = manifest()
        if now == before:
            return True
        if invalidates is None or not before[0][-1][1] or before[3] != now[3]:
            return False
        old, new = before[2], now[2]
        if old != new:
            if not old or not new or old[:2] != new[:2] or not 0 < (size := new[2] - old[2]) <= 262144:
                return False
            with open(store.order, "rb") as order:
                order.seek(old[2])
                if now[3] not in (b"S", b"M") or order.read(size) != now[3] * size:
                    return False
        if not old and bool(before[1][-1][1]) != bool(now[1][-1][1]):
            return False
        for i, target in enumerate((store.path, store.usage)):
            prior, latest = before[i], now[i]
            if len(latest) == len(prior) + 1 and prior[-1][1] and latest[-1][1]:
                rotated = latest[-2][1]
                if rotated and rotated[:4] == prior[-1][1][:4] and latest[-2][0].startswith(target + ".archive-"):
                    prior = (*prior[:-1], latest[-2], (target, None))
            if not store._unaffected(prior, latest, target, invalidates, validate=True):
                return False
        return True

    def attempt():
        # Another writer can be between the two steps of a rotation. The projection must still read the archives.
        change.ledger_present = bool(before[0][-1][1])
        try:
            return prepare()
        finally:
            vars(change).pop("ledger_present", None)

    def files(streams):
        return [(name, stamp and stamp[:2]) for stream in streams[:2] for name, stamp in stream]

    def guard():
        if change._scope_state is not state or state.bundle is not bundle or not current():
            raise ValueError(retry)

    before = manifest()
    result = attempt()
    stable = files(manifest()) == files(before) and current()
    with core._reviews_lock(path) as hold:
        if hold is not None:
            raise ValueError(retry)
        if not stable or not current():
            result = None
            reset()
            core._sibling_module("orch_ledger_snapshot").invalidate_active(path)
            core._landing_base._clear_git_cache(core)
            before = manifest()
            if not inputs() or (len(before[0]) > 1 and not before[0][-1][1]):
                raise ValueError(retry)
            result = attempt()
            if not current():
                raise ValueError(retry)
        state = change._scope_state
        bundle = state.bundle
        change.prepared_guard = guard
        try:
            yield result
        finally:
            del change.prepared_guard


_UNREADABLE = object()
_DRIFT = "identity evidence changed before admission; repeat the original command"


def revision(core, path, root, assets):
    change = core._refs.current_change()
    # Prepared scope owns its narrower merge-base comparison and writer guard.
    checkout = None
    if change.args.cmd != "scope":
        state = core._sibling_module("orch_identity_shadow_router")._state(change)
        checkout = checkout_revision(core, change.args, root, assets, state.effects.setdefault("asset_cache", {}))
    return core._ledger.backend(path).stream_revision(path), checkout


def record_inputs(core, state, bundle, raw_assets, assets_view):
    state.effects["policy"] = policy_revision(raw_assets)
    _, root, _, (_, checkout) = state.effects["revision"]
    if checkout is not None:
        # A ledger reload can replace the bundle, never the authority under which the command began.
        state.effects.setdefault("authority", (root, checkout))
    if root and checkout is not None:
        scope_io = core._sibling_module("orch_identity_scope_io")
        state.effects["consulted"] = scope_io.consulted_commits(core, bundle.snapshot, core._repo_aliases(assets_view))


class CheckoutDecision(Enum):
    STABLE = "stable"
    REPEAT = "repeat"
    HOLD = "hold"


def checkout_decision(core, root, before, after, *, plan_only, bundle):
    """Only a proven forward move can be irrelevant or require fresh plan inference."""
    if before == after:
        return CheckoutDecision.STABLE
    if not plan_only or not bundle or not root or before[:-1] != after[:-1]:
        return CheckoutDecision.HOLD
    request = bundle.snapshot.request
    if request.supplied_base or request.supplied_head or request.target:
        return CheckoutDecision.HOLD
    defaults = before[6]
    if not defaults or defaults is _UNREADABLE or len(before[-1]) != len(after[-1]):
        return CheckoutDecision.HOLD
    for (ref, (chain, old)), (name, (links, new)) in zip(before[-1], after[-1]):
        if name != ref or links != chain or old is _UNREADABLE or new is _UNREADABLE:
            return CheckoutDecision.HOLD
        if old == new:
            continue
        if (ref not in defaults or not isinstance(old, str) or not isinstance(new, str)
                or not core.COMMIT_SHA.fullmatch(old) or not core.COMMIT_SHA.fullmatch(new)
                or core._git(root, "--no-replace-objects", "merge-base", "--is-ancestor", old, new)[0]):
            return CheckoutDecision.HOLD
    return CheckoutDecision.REPEAT if bundle.inferred_plan else CheckoutDecision.STABLE


class RepeatPreparation(Exception):
    """Unwind the lock and snapshot before starting the single outside repeat."""


def repeat_preparation(state, root, checkout):
    if state.effects.get("entered") or state.effects.get("outside_repeats") or state.effects.get("ledger_reload"):
        raise ValueError(_DRIFT)
    raise RepeatPreparation(root, checkout)


def refresh_revision(core, path, root, assets, original, *, preparing=True):
    current = revision(core, path, root, assets)
    state = core._sibling_module("orch_identity_shadow_router")._active_state(core)
    if state.effects.get("authority", (root, original[1])) != (root, original[1]):
        raise ValueError(_DRIFT)
    decision = checkout_decision(core, root, original[1], current[1],
                                 plan_only=state.effects.get("plan_only"), bundle=state.bundle)
    if decision is CheckoutDecision.REPEAT and preparing:
        repeat_preparation(state, root, current[1])
    if decision is not CheckoutDecision.STABLE:
        raise ValueError(_DRIFT)
    return current[0], original[1]


def run_round(core, a, load_selection, run):
    """Only the local plan can have read a default tip before a plain round takes the lock."""
    if (a.base or a.head or a.brief or a.cap or a.text_only or a.close_and_redesign
            or a.selection or a.from_report or a.land or a.forge_state or a._checkout_policy_warnings):
        return load_selection(core, a) or run(core, a)
    router = core._sibling_module("orch_identity_shadow_router")
    change = core._refs.current_change()
    if not change:
        return run(core, a)
    state = router._state(change)
    state.effects["plan_only"] = True
    original = vars(a).copy()
    try:
        return run(core, a)
    except RepeatPreparation as repeat:
        # Both context managers have exited. No decision, report or ledger write has escaped.
        path = state.effects["revision"][0]
        core._sibling_module("orch_ledger_snapshot").invalidate_active(path)
        core._landing_base._clear_git_cache(core)
        vars(a).clear()
        vars(a).update(original)
        vars(change).clear()
        vars(change).update(vars(core._refs.Change(core, a)))
        fresh = router._state(change)
        commits = state.effects.get("consulted", frozenset())
        fresh.effects.update(plan_only=True, outside_repeats=1, authority=repeat.args,
                             prior_objects=(commits, state.bundle.present_commits & commits),
                             lock_deadline=state.effects.get("lock_deadline"))
        return run(core, a)


@contextmanager
def round_lock(core, path, record, snap, store, inv):
    router = core._sibling_module("orch_identity_shadow_router")
    state = router._active_state(core)
    plan_only = state and state.effects.get("plan_only")
    deadline = None
    if plan_only:
        deadline = state.effects.get("lock_deadline") or core._landing_base._lock_ceiling()
        state.effects["lock_deadline"] = deadline

    def reload():
        if plan_only:
            if state.effects.get("outside_repeats"):
                raise ValueError(_DRIFT)
            state.effects["ledger_reload"] = True
        router.configure_context(core, force_refresh=True, repo_name=record["repo"])

    pinned = (snap, store, lambda: inv, reload)
    with core._reviews_lock(path, deadline, pinned):
        if plan_only:
            state.effects["entered"] = True
        yield


def validate_effect(core, *, live=None, verified_base=None):
    """Only verify_live_range may prove that a queue's new base is equivalent to its admitted base."""
    router = core._sibling_module("orch_identity_shadow_router")
    change = core._refs.current_change()
    if not change or not change.admission or not change.raw:
        return
    state = router._state(change)
    if not state.bundle:
        if hold := decide_admission(core, repo=None, path=None, reader="scope"):
            raise ValueError(hold)
    path, root, assets, original = state.effects["revision"]
    if guard := getattr(change, "prepared_guard", None):
        guard()
        if live is None:
            return
    current = refresh_revision(core, path, root, assets, original, preparing=False)
    request = state.bundle.snapshot.request
    links = state.context.get("linked_issue_live_links")
    drift = live is not None and (
        (request.supplied_head and live.get("head") != request.supplied_head)
        or (state.context.get("base_tip") and (verified_base or live.get("base")) != state.context["base_tip"])
        or any(state.context.get(key) and live.get(key) != state.context[key] for key in ("base_ref", "target"))
        or (links is not None and tuple(live.get("linked_issues", ())) != tuple(links))
    )
    drift = drift or state.effects.get("authority", (root, original[1])) != (root, original[1])
    if current == original and not drift:
        return
    for key in ("raw_assets", "shadow_rows", "fetch_remotes"):
        state.context.pop(key, None)
    for key in ("remotes", "fact", "corrections"):
        vars(change).pop(key, None)
    change.source_requests.clear()
    before = state.bundle
    policy = state.effects["policy"]
    router.configure_context(core, force_refresh=True)
    updated = router.ensure_bundle(core, reader=before.snapshot.reader, path=path, repo=request.project, repo_dir=root, assets_path=assets)

    def evidence(snapshot):
        return tuple((it.entry.digest, it.outcome, it.denial_only, it.entry.metadata.get("correction"))
                     for it in snapshot.candidates if it.entry.event in (
                         "implementation", "review-round", "review-cap", "self-review", "select", "complete", "select-receipt",
                     ))

    if (drift or not updated or current[1] != original[1] or current != state.effects["revision"][3]
            or policy != state.effects["policy"] or revision(core, path, root, assets) != current
            or evidence(before.snapshot) != evidence(updated.snapshot)
            or before.transfers != updated.transfers or before.fetch_remotes != updated.fetch_remotes):
        raise ValueError(_DRIFT)


_TAIL_IRRELEVANT = frozenset(("usage", "gate", "quota-sample"))
_TAIL_REPO_REF_OPTIONAL = frozenset(("stalled-tick", "board-nudge", "runtime-evidence"))
_TAIL_SCOPED = frozenset(("review-round", "review-cap", "implementation", "self-review", "merge-review-chain", "select", "select-receipt", "select-floor", "dispatch-check", "dispatch", "dispatch-hold", "dispatch-exempt", "escalate", "retro", "complete", "friction", "failure", "filing", "report", "retro-upstream", "revert", "handback-receipt")) | _TAIL_REPO_REF_OPTIONAL
def tail_invalidates(core, *, repos, refs, nums, aliases, assets, runs=()):
    import re
    num_re = re.compile(r"^(?:(?:#|(?:pr|pull|issue|mr|gh)[-_ #]?)?\d+|[^/\s]+(?:/[^/\s]+)*#\d+|https?://\S+/(?:pulls?|pull-requests|issues|merge_requests)/\d+(?:[/?#].*)?)$", re.I)
    aliases = aliases or {}
    t_repos = {core._alias_repo(r, aliases) for r in repos if isinstance(r, str) and r}
    t_refs = {k for r in refs if isinstance(r, str) and r for x in (r.strip(), core._clean_ref(r), core._ledger_ref_key(r)) if isinstance(x, str) and x for k in (x, x.lower())}
    t_nums, t_runs = {str(n).lstrip("0") or "0" for n in nums if str(n).isdigit()}, {k for r in runs if (k := core._runs.key(r))}
    t_strict_num = bool(t_nums) and all(isinstance(r, str) and bool(num_re.match(r.strip())) for r in refs if r)
    fail_all = bool(assets and (core._preference(assets, "review.repo_transfers") or core._preference(assets, "review.legacy_item_refs"))) or not t_repos or not (t_refs or t_nums) or any("%" in r for r in refs if isinstance(r, str))
    def invalidates(row):
        ev, repo, ref, ri, li = row.get("event"), row.get("repo"), row.get("ref"), row.get("ref_identity"), row.get("linked_issues")
        if isinstance(ev, str) and ev in _TAIL_IRRELEVANT:
            return False
        if fail_all or not isinstance(ev, str) or ev not in _TAIL_SCOPED or (ref is not None and not isinstance(ref, str)) or (ri is not None and not isinstance(ri, dict)) or (li is not None and not isinstance(li, (list, tuple))) or any(row.get(k) for k in ("parent_row_id", "amendment_of", "amends", "parent_digest", "parent_conflict")) or any(core._runs.key(v) in t_runs for v in (*(row.get(k) for k in ("run_id", "worker_run", "selection", "selection_run_id", "review_run")), *(row["resolves"] if isinstance(row.get("resolves"), list) else ()))):
            return True
        ref_s = ref.strip() if isinstance(ref, str) else ""
        if ev in _TAIL_REPO_REF_OPTIONAL and not ref_s and ri is None and not li:
            return False
        if not isinstance(repo, str) or not repo.strip() or (not ref_s and ev not in ("select-receipt", "select", "retro") and ev not in _TAIL_REPO_REF_OPTIONAL):
            return True
        vals = [v for v in (ref_s, *(str(ri[k]) for k in ("item_id", "local_id", "claim", "ref") if isinstance(ri, dict) and ((isinstance(ri.get(k), str) and ri[k]) or (k == "item_id" and type(ri.get(k)) is int))), *(li or ())) if isinstance(v, str) and v]
        row_keys = {k for v in vals for x in (v.strip(), core._clean_ref(v), core._ledger_ref_key(v)) if isinstance(x, str) and x for k in (x, x.lower())}
        same_repo = core._alias_repo(repo, aliases) in t_repos or (isinstance(ri, dict) and isinstance(ri.get("namespace"), str) and core._alias_repo(ri["namespace"], aliases) in t_repos)
        return any("%" in v for v in vals) or (bool(t_nums) and any((m.lstrip("0") or "0") in t_nums for v in vals for m in re.findall(r"\d+", v))) or bool(row_keys & t_refs) or (not t_strict_num and any(a in b or b in a for a in row_keys for b in t_refs)) or (same_repo and (ev == "retro" or not t_strict_num or not num_re.match(ref_s) or (isinstance(ri, dict) and ri.get("kind") in ("local", "unverified"))))
    return invalidates
