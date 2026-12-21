"""Composable `review-round --land` hook: record review, validate gate, enqueue or report structured status."""

from __future__ import annotations

import argparse
from contextlib import redirect_stdout
import io


def validate_land_args(core, a):
    if not core._opt_bool(a, "land"):
        return None
    if a.self_review or a.brief or a.text_only or a.cap or a.close_and_redesign:
        core._action("--land requires an independent review round; remove --land or record the review round first")
        return 1
    if not core._opt_str(a, "adapter"):
        cmd = ["orch.py", "review-round", "--ref", a.ref, "--land", "--adapter", "ADAPTER"]
        if core._opt_str(a, "target"):
            cmd.extend(["--target", a.target])
        print(f"held:adapter-required: --land requires --adapter ADAPTER; action: {core.shlex.join(cmd)}")
        return 3
    return None


def _extract_detail_and_action(lines, fallback_action):
    if not lines:
        return "landing held", fallback_action
    last = lines[-1]
    if last.startswith("held: ") and "; action: " in last:
        detail, action = last.removeprefix("held: ").split("; action: ", 1)
        return detail.strip(), action.strip()
    if last.startswith("action: "):
        body = last.removeprefix("action: ").strip()
        if body.startswith("hold landing; "):
            body = body.removeprefix("hold landing; ")
        if "; retry with " in body:
            detail, action = body.split("; retry with ", 1)
            return detail.strip(), action.strip()
        if "; rerun " in body:
            detail, action = body.split("; rerun ", 1)
            return detail.strip(), action.strip()
        if "; run " in body:
            detail, action = body.split("; run ", 1)
            return detail.strip(), action.strip()
        return body, fallback_action
    return last.strip(), fallback_action


def _emit_hold(lines, reason, detail, action):
    for line in lines:
        print(line)
    if reason == "checks-pending" or "wait for required checks" in detail:
        print(f"waiting_checks: {detail}; action: {action}")
    else:
        print(f"held:{reason}: {detail}; action: {action}")
    return 3


def finish_and_land(
    core, a, path, repo_dir, repo, ref, options, gate, self_limit,
    n, recorded, row, retry, ci, report, fix_round, finish_recording,
):
    """Run review reporting and, when landable, invoke land-check in-process without duplicating gate logic."""
    outcome = core._review_outcome(recorded, n, options)
    _, failed_checks, _ = ci
    warn_ci = (
        recorded.get("result") == "clean"
        and bool(failed_checks)
        and core._preference(gate.assets, "review.warn_red_ci_on_clean", True) is not False
    )
    at_cap_block = n >= options["max_rounds"] and (
        warn_ci or bool(recorded.get("dirty")) or outcome not in ("clean", "nonblocking")
    )
    landable = (
        not recorded.get("unexecuted")
        and not recorded.get("dirty")
        and not recorded.get("candidate_sha256")
        and not warn_ci
        and not at_cap_block
        and outcome in ("clean", "nonblocking")
    )
    captured = io.StringIO()
    with redirect_stdout(captured):
        rc = finish_recording(
            core, a, path, repo_dir, repo, ref, options, gate, self_limit,
            n, recorded, row, retry, ci, report, fix_round,
        )
    lines = captured.getvalue().splitlines()
    if rc != 0 or not landable:
        reason = gate.last_reason or ("ci-failed" if warn_ci else "dirty-range" if recorded.get("dirty") else outcome)
        fallback = retry(recorded, (), fix=(outcome in ("continue", "classify")))
        detail, action = _extract_detail_and_action(lines, fallback)
        return _emit_hold(lines[:-1], reason, detail, action)

    for line in lines[:-1]:
        print(line)
    if outcome == "nonblocking" and lines and lines[-1].startswith("action: "):
        print("advisory: " + lines[-1].removeprefix("action: "))

    adapter = core._opt_str(a, "adapter")
    forge_state = core._opt_str(a, "forge_state")
    target = core._opt_str(a, "target")
    if not target and (parsed := core.ForgeItem.parse(ref)):
        target = parsed.ref
    risk = core._opt_str(a, "risk") or recorded.get("risk") or "low"
    land_args = argparse.Namespace(
        cmd="land-check",
        plan=False,
        status=False,
        ref=ref,
        risk=risk,
        repo=repo_dir,
        repo_name=repo,
        base=recorded.get("base"),
        head=recorded.get("head"),
        available=core._opt_str(a, "available"),
        ledger=path,
        assets=core._opt_str(a, "assets"),
        catalog=core._opt_str(a, "catalog"),
        now=core._opt_str(a, "now"),
        adapter=adapter,
        forge_state=forge_state if not adapter else None,
        target=target if adapter else None,
        write_receipt=None,
        receipt=None,
        operation="merge" if adapter else None,
        wait_checks=core._opt_bool(a, "wait_checks"),
        retry_removed=None,
        queue_confirmation=None,
        merge_method=core._opt_str(a, "merge_method"),
        attestation=core._opt_str(a, "attestation"),
        clear_followup=None,
        entry=None,
        full=core._opt_bool(a, "full"),
        current_harness=core._opt_str(a, "current_harness"),
        _checkout_option=True,
        _identity_checkout=repo_dir,
        _repo_spelling=repo_dir,
    )
    land_buf = io.StringIO()
    with core._refs.change_input(core, land_args), redirect_stdout(land_buf):
        land_rc = core.land_check_cmd(land_args)
    land_lines = land_buf.getvalue().splitlines()
    if land_rc == 0 and land_lines and land_lines[-1] in ("queued", "merged"):
        if land_buf.getvalue():
            print(land_buf.getvalue(), end="")
        return 0
    reason = getattr(land_args, "_last_hold_reason", None) or ("not-landed" if land_rc == 0 else "landing-hold")
    fallback = core._land_check_command(land_args)
    detail, action = _extract_detail_and_action(land_lines, fallback)
    return _emit_hold(land_lines[:-1], reason, detail, action)
