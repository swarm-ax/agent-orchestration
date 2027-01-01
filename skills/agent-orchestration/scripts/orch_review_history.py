"""Review history of one subject, read live or prepared before the reviews lock."""

import copy
import io
import os
from contextlib import redirect_stdout
from types import SimpleNamespace


def history(core, path, repo, ref, assets, entries=None, *, snapshots=None):
    aliases = core._repo_aliases(assets)
    change = core._refs.current_change()
    held = change and getattr(change, "prepared_history", None)
    if (held and hasattr(change, "prepared_guard") and (entries is None or entries is held.rows)
            and held.key == _history_key(core, change, path, repo, ref, aliases)):
        rounds, moved, caps = _accept_history(core, change, held)
    else:
        if entries is None:
            entries = core._sibling_module("orch_selection_history").ranking_rows(core, path, strict=True)
        rounds, moved, caps = _scan_history(core, path, repo, ref, aliases, entries)
    if snapshots is not None:
        snapshots.extend(caps)
    close_cap = next((row for row in caps if row.get("decision") == "close-and-redesign"), None)
    decision = (close_cap or next(row for row in reversed(caps) if "cap_v1" in row)) if (
        close_cap is not None or any("cap_v1" in row for row in caps)) else (caps[-1] if caps else {})
    final = core._sibling_module("orch_review_cap")._closed_round(rounds) or (
        {} if decision.get("cap_v1") and snapshots is not None else next((
            row for row in rounds if row.get("cap_decision")
            and core._runs.same(row.get("run_id"), decision.get("worker_run"))), {}))
    return moved, decision, final


def _scan_history(core, path, repo, ref, aliases, rows):
    """Match the ledger rows of one subject. Reads evidence and decides nothing."""
    cap = core._sibling_module("orch_review_cap")
    bundle = core._sibling_module("orch_identity_shadow_router").ensure_bundle(core, reader="cap", path=path, repo=repo)
    claims = _claims(core, repo, ref, aliases)
    scoped = [(pos, row) for pos, row in rows if claims(row)]
    scoped = core._runs.historical(scoped, evidence=core._review_rounds._round_evidence)
    rounds = core._review_rows(path, repo, entries=scoped, aliases=aliases, ref_key=lambda value: cap.cap_ref_key(core, value),
                               defer_range_diff_validation=True)
    caps = [row for _, row in scoped if row.get("event") == "review-cap"]
    core._sibling_module("orch_identity_shadow_router").observe_rows(core, "cap", rounds, path=path, repo=repo, ref=ref)
    moved = rounds
    if bundle and any(it.reason_code == "verified_transfer" for it in bundle.snapshot.same_items):
        moved = [dict(row, _transferred=bundle.snapshot.request.raw_ref) for row in rounds]
    return rounds, moved, caps


def _claims(core, repo, ref, aliases):
    """Admit the review rows of one subject and record the identity diagnostics of every review row."""
    cap = core._sibling_module("orch_review_cap")
    ref_key = cap.cap_ref_key(core, ref)
    return lambda row: row.get("event") in ("review-round", "review-cap") and core._refs.shadow_match(
        row, core._repo_identity.matches_row(core, row, {repo}, aliases) and cap.cap_ref_key(core, row.get("ref")) == ref_key,
        "cap", repo, aliases=aliases)


def _history_key(core, change, path, repo, ref, aliases):
    return os.path.realpath(path), repo, core._sibling_module("orch_review_cap").cap_ref_key(core, ref), aliases, frozenset(change.checkout_names)


def prepare_history(core, path, repo, ref, assets, *, fresh_bundle=False):
    """Call from `prepare` of `prepared_lock`, so that `history` and strict `ranking_rows` read nothing under the lock.

    Output, diagnostics and errors wait for the first `history` call of the accepted attempt. A ledger tail
    keeps the attempt only when the projection rule of `scope` clears every row and `_extend_prepared` can add
    the rows to the prepared view. A consumer that derives anything else from the ledger, such as its own
    ranking, passes `invalidates`, and both must clear a row.
    """
    change = core._refs.current_change()
    router = core._sibling_module("orch_identity_shadow_router")
    aliases = core._repo_aliases(assets)
    held = SimpleNamespace(key=_history_key(core, change, path, repo, ref, aliases), path=os.path.realpath(path),
                           rows=None, parts=None, error=None, output="", lookup=None, end=None, appended=[],
                           claims=(repo, ref, aliases))
    state = router._state(change)
    for name in ("shadow_rows", "shadow_strict_invalid"):
        state.context.pop(name, None)
    # A projection built inside this same attempt already shares its manifest.
    # Only an inherited projection needs a separate freshness check here.
    if not fresh_bundle and state.bundle and state.effects["revision"][3] != core._sibling_module("orch_identity_admission").revision(
            core, *state.effects["revision"][:3]):
        state.bundle = None
    try:
        held.rows = core._sibling_module("orch_selection_history").ranking_rows(core, path, strict=True)
    except (ValueError, OSError) as exc:
        held.error = exc.with_traceback(None)
    if state.context.get("shadow_strict_invalid"):
        for name in ("shadow_rows", "shadow_strict_invalid"):
            state.context.pop(name, None)
    failed = not router.ensure_bundle(core, reader="cap", path=path, repo=repo)
    if failed:
        state.context["prepared_failure"] = True
    held.end = _continuous(core, held, state)
    bundle = state.bundle
    held.invalidates = router.prepared_evidence(core, change, aliases)[1] if bundle else lambda row: True
    held.extend = lambda manifest: _extend_prepared(core, held, manifest)
    if held.error is None:
        output = io.StringIO()
        with core._refs.change_input(core, change.args), redirect_stdout(output):
            lookup = held.lookup = core._refs.current_change()
            lookup.preparing, lookup.prepared_history, lookup.defer_cache = True, held, []
            lookup.checkout_names.update(change.checkout_names)
            vars(lookup).update({k: v for k, v in vars(change).items() if k in ("fact", "remotes", "corrections", "_target")})
            staged = router._state(lookup)
            staged.bundle = state.bundle
            staged.context["prepared_failure"] = failed
            try:
                held.parts = _scan_history(core, path, repo, ref, aliases, held.rows)
            except (ValueError, OSError) as exc:
                held.error = exc.with_traceback(None)
        held.output = output.getvalue()
    change.prepared_history = held


def _continuous(core, held, state):
    """The end of the view, if the projection and the view saw the same active file and no rotation followed."""
    end = getattr(held.rows, "end", None)
    if not end or not state.bundle:
        return None
    seen = state.effects["revision"][3][0][-1][1]
    now = core._ledger.backend(held.path).stream_revision(held.path)[-1][1]
    return end if seen and now and tuple(seen[:2]) == tuple(now[:2]) == end[:2] else None


def _appended(path, end, manifest):
    """Bytes of `manifest` after `end`, across at most one rotation, and the new end. None when they are unknown."""
    device, inode, offset = end
    segments, left, chunks = [manifest[-1]], 262144, []
    if not segments[0][1]:
        return None
    if tuple(segments[0][1][:2]) != (device, inode):
        if len(manifest) < 2 or not manifest[-2][1] or tuple(manifest[-2][1][:2]) != (device, inode):
            return None
        segments = [manifest[-2], manifest[-1]]
    for name, stamp in segments:
        size = stamp[2] - offset
        if not 0 <= size <= left:
            return None
        with open(name, "rb") as stream:
            info = os.fstat(stream.fileno())
            if (info.st_dev, info.st_ino) != tuple(stamp[:2]):
                return None
            stream.seek(offset)
            chunks.append(stream.read(size))
        if len(chunks[-1]) != size:
            return None
        left, offset, end = left - size, 0, (stamp[0], stamp[1], stamp[2])
    if any(chunk and (not chunk.endswith(b"\n") or b"\r" in chunk) for chunk in chunks):
        return None
    return b"".join(chunks), end


def _extend_prepared(core, held, manifest):
    """Add the rows of a validated `manifest` of the active stream to the prepared view. False means prepare again.

    The caller has already cleared every appended row against the projection. The view then grows through the
    reader of a fresh read, and `_accept_history` matches the appended review rows.
    """
    if held.end is None or held.error is not None or core._ledger.backend(held.path).ordered():
        return False
    if not (tail := _appended(held.path, held.end, manifest)):
        return False
    delta, end = tail
    if not delta:
        held.end = end
        return True
    lines = delta.splitlines(keepends=True)
    try:
        decoded = ((held.path, n, line.decode("utf-8")) for n, line in enumerate(lines, 1))
        appended = [row for _, row in core._ledger._decode_lines(decoded, True, True)]
    except (ValueError, RecursionError):
        return False
    if any(row.get("event") == "ReviewFindingAdjudicated" for row in appended):
        return False
    core._sibling_module("orch_selection_history").extend_rows(core, held.rows, lines)
    core._sibling_module("orch_identity_shadow_router").configure_context(
        core, shadow_rows=held.rows.shadow_rows, shadow_strict_invalid=held.rows.shadow_strict_invalid)
    held.appended += [row for row in appended if row.get("event") in ("review-round", "review-cap")]
    held.end = end
    return True


def publish_lookup(core, change, held):
    """Publish the staged diagnostics at the original read site."""
    if lookup := held.lookup:
        while lookup.defer_cache:
            lookup.defer_cache.pop(0)()
        router = core._sibling_module("orch_identity_shadow_router")
        state, staged = router._state(change), router._state(lookup)
        if not change.reported:
            print(held.output, end="")
        change.reported = change.reported or lookup.reported
        change.differences.extend(d for d in lookup.differences if d not in change.differences)
        change.source_observations.update(lookup.source_observations)
        for name in ("source_history", "source_requests"):
            for key, value in getattr(lookup, name).items():
                getattr(change, name).setdefault(key, value)
        for key in ("fact", "remotes", "corrections"):
            if key in vars(lookup):
                vars(change).setdefault(key, vars(lookup)[key])
        for target, source in ((state.mismatches, staged.mismatches), (state.errors, staged.errors)):
            for rec in source:
                key = (rec.reader, rec.digest, rec.failed_component, rec.current, rec.shadow, rec.reason)
                if key not in state.mismatch_keys:
                    state.mismatch_keys.add(key)
                    target.append(rec)
        for name in staged.readers:
            router._record_reader(state, name)
    if held.error is not None:
        raise held.error


def _accept_history(core, change, held):
    publish_lookup(core, change, held)
    if held.appended:
        state = core._sibling_module("orch_identity_shadow_router")._state(change)
        count, keys = len(state.mismatches), set(state.mismatch_keys)
        admitted = list(filter(_claims(core, *held.claims), held.appended))
        del state.mismatches[count:]
        state.mismatch_keys.intersection_update(keys)
        if admitted:
            raise ValueError("review history changed; rerun the command")
    return tuple([copy.copy(row) for row in part] for part in held.parts)
