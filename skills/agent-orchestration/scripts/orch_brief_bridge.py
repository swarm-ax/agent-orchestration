"""Adapt launch inputs for the TypeScript brief compiler."""

import argparse
from collections import deque
from datetime import datetime, timezone
import hashlib
import json
import math
import os
from pathlib import Path
import shlex
import subprocess
import sys

_ANTIBODY_BLOCKING_CLASSES = ("regression-vs-base", "security", "data-loss", "false-pass", "hang")


def _normalized_antibody_path(raw):
    if not isinstance(raw, str) or not raw or not raw.isprintable():
        return ""
    if "\0" in raw or "\\" in raw or raw.startswith(("/", "~")) or ":" in raw:
        return ""
    parts = raw.split("/")
    if ".." in parts:
        return ""
    return "/".join(part for part in parts if part and part != ".")


def _parse_iso_ms(ts):
    if not isinstance(ts, str) or not ts.strip():
        return None
    text = ts.strip()
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    try:
        return int(dt.timestamp() * 1000)
    except (OverflowError, OSError, ValueError):
        return None


def recent_path_antibodies(core, ledger_path, repo, *, aliases=None, now_ms=None, limit=200):
    """Read-only projection of recent hard blocking review findings into PathAntibody dicts."""
    if os.environ.get("AO_NO_DAEMON") == "1" or os.environ.get("AO_ENGINE") == "python":
        return []
    if not ledger_path or not repo or not isinstance(limit, int) or limit <= 0:
        return []
    items = deque(maxlen=limit)
    select_paths = {}
    try:
        alias_map = aliases or {}
        names = {core._alias_repo(repo, alias_map)}
        ref_key_fn = getattr(core, "_ledger_ref_key", None)
        with open(os.path.expanduser(str(ledger_path)), encoding="utf-8", errors="replace") as stream:
            for line in stream:
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(row, dict):
                    continue
                event = row.get("event")
                if event not in ("select", "select-receipt", "review-round"):
                    continue
                if not core._repo_identity.matches_row(core, row, names, alias_map):
                    continue
                raw_ref = row.get("ref")
                norm_ref = (ref_key_fn(raw_ref) if (callable(ref_key_fn) and isinstance(raw_ref, str))
                            else (raw_ref.strip() if isinstance(raw_ref, str) else ""))
                canon_repo = core._alias_repo(row.get("repo"), alias_map) or ""
                cache_key = (canon_repo, norm_ref) if norm_ref else None
                if event in ("select", "select-receipt"):
                    sel_paths = row.get("paths")
                    if cache_key and isinstance(sel_paths, list) and sel_paths:
                        select_paths[cache_key] = sel_paths
                    continue
                classes = row.get("finding_classes")
                raw_paths = row.get("paths")
                if not isinstance(raw_paths, list) or not raw_paths:
                    raw_paths = select_paths.get(cache_key) if cache_key else None
                if not isinstance(classes, dict) or not isinstance(raw_paths, list) or not raw_paths:
                    continue
                recorded_at_ms = _parse_iso_ms(row.get("ts"))
                if recorded_at_ms is None:
                    continue
                paths = [norm for raw in raw_paths if (norm := _normalized_antibody_path(raw))]
                if not paths:
                    continue
                ref = row.get("ref") if isinstance(row.get("ref"), str) and row.get("ref").strip() else "review"
                for cls in _ANTIBODY_BLOCKING_CLASSES:
                    count = classes.get(cls)
                    if isinstance(count, bool) or not isinstance(count, (int, float)):
                        continue
                    try:
                        weight = float(count)
                    except OverflowError:
                        continue
                    if not math.isfinite(weight) or weight <= 0:
                        continue
                    invariant = f"Avoid {cls} regression (from {ref})"
                    for path in paths:
                        items.append({
                            "path": path,
                            "invariant": invariant,
                            "weight": weight,
                            "recordedAtMs": recorded_at_ms,
                        })
    except (OSError, UnicodeError, TypeError):
        return []
    return list(items)


def brief_engine(core):
    root = Path(__file__).resolve().parents[3] / "engine"
    if core._check_module.source_available() and (root / "src/brief.ts").is_file():
        return [root / "node_modules/.bin/node", root / "src/cli.ts"]
    if native := core._sibling_module("orch_native_entry").trusted_native_entry():
        return [native]
    raise ValueError("use a hand-written brief (set brief in SPEC) with references/brief-template.md, "
                     "or use a prepared checkout or install the matching orch-native beside orch.py")


def _engine(entry, request):
    fix = "restore the matching brief engine and rerun launch"
    try:
        child = subprocess.run(entry, env={"AO_INTERNAL_STREAM": "brief"}, input=json.dumps({key: value for key, value in request.items() if value is not None}),
                               encoding="utf-8", capture_output=True, timeout=15)
        result = json.loads(child.stdout)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise ValueError(fix) from exc
    except ValueError:
        result = None
    if child.stderr:
        print(child.stderr.rstrip(), file=sys.stderr)
    if child.returncode or not isinstance(result, dict):
        raise ValueError(fix)
    if isinstance(error := result.get("error"), str) and error:
        raise ValueError(error)
    if request["mode"] == "check":
        missing = result.get("missing")
        valid = isinstance(missing, list) and all(isinstance(field, str) for field in missing)
    else:
        brief, digest = result.get("brief"), result.get("brief_sha")
        valid = isinstance(brief, str) and bool(brief.strip()) and digest == hashlib.sha256(brief.encode()).hexdigest()
    if not valid:
        raise ValueError(fix)
    return result


def check_brief_file(core, a):
    path = Path(a.check_brief).expanduser()
    try:
        if a.spec or a.print_brief:
            raise ValueError("run launch --check-brief FILE [--brief-role ROLE] by itself")
        result = _engine(brief_engine(core), {"mode": "check", "text": path.read_text(encoding="utf-8"), "role": a.brief_role})
    except (OSError, UnicodeError, ValueError) as exc:
        core._action("restore read access to the brief and rerun launch --check-brief" if isinstance(exc, OSError) else str(exc))
        return 1
    for field in result["missing"]:
        print(f"error: missing or empty {field}")
    if result["missing"]:
        command = shlex.join(["orch.py", "launch", "--check-brief", str(path),
                              *(("--brief-role", a.brief_role) if a.brief_role else ())])
        core._action(f"add these non-empty FIELD: blocks and run {command}")
        return 1
    print("ok: brief fields present")
    return 0


def _review(core, a, gate, root, repo, ref, policy):
    rounds = core._sibling_module("orch_review_rounds")
    head = rounds._review_commit(core, root, a.head or "HEAD")
    if not head:
        raise ValueError("pass --head with a full review commit SHA available in the target checkout")
    entries = rounds._review_rows(core, gate.path, repo, core._review_checkout_ref(root, ref),
                                  aliases=core._repo_aliases(gate.assets), strict=True, validate=True)
    options = rounds._review_options(core, gate.assets, policy)
    scope = core._map(policy.get("Review-options"))
    rerun = core._process_option(scope, "reviewer_runs_ci_suites",
                                 core._preference(gate.assets, "review.reviewer_runs_ci_suites"), False, core._BOOL)
    command = shlex.join(["orch.py", "review-round", "--brief", "--ref", ref, "--repo-dir", ".", "--head", head])
    item = core.ForgeItem.parse(ref)
    checks, unavailable = rounds._passed_github_checks(core, item, head) if (
        item and item.repo.startswith("github.com/") and item.item_id.isdecimal()
        and core._checkout_has_forge_repo(root, item.repo)
    ) else ([], None)
    if unavailable and unavailable.startswith("stale head "):
        print(f"warning: reviewed head differs from the forge PR head ({unavailable}); fetch the intended head and rerun launch with --head SHA")
    return {"head": head, "checks": checks, "rerun": rerun, "command": command,
            "blocking": options["after_cap_blocking"], "rounds": [
                {"base": row["base"], "head": row["head"],
                 "result": row.get("result") if row.get("result") in rounds.REVIEW_RESULTS else None,
                 "finding_classes": row["finding_classes"] if rounds._valid_finding_classes(core, row.get("finding_classes")) else {}}
                for row in entries if row.get("base")
            ]}


def brief_paths(core, paths):
    paths = [path.replace("\\", "/").removeprefix("./") for path in paths]
    for path in paths:
        reason = core._policy_parser_module._path_glob_error(path)
        if reason or not path.isprintable() or path.startswith(("/", "~")) or ".." in path.split("/") or ":" in path:
            raise ValueError(f"replace the --paths entry {path!r} with a normalized repo-relative glob"
                             + (f" ({reason})" if reason else ""))
    return paths


def compile_payload(core, a, gate, policy, parsed, root, ref, selection, header):
    if not ref.strip() or not ref.isprintable():
        raise ValueError("pass a non-empty single-line item label with --ref")
    aliases = core._repo_aliases(gate.assets)
    repo = core._log_repo(None, aliases, root)
    if not repo:
        raise ValueError("set Repo-name in repository policy before compiling a dispatch brief")
    role = parsed["role"]
    _, loaded = core._policy_module._selected_repo_policy(core, root, check_fs=False)
    if {"Publish-mode", "Review-options"}.intersection(loaded["invalid_fields"]):
        raise ValueError("repair publication or review settings with orch.py policy --check")
    acks = core._preference(gate.assets, "report_acks", False)
    skill = Path(__file__).resolve().parents[1]
    wait_table = skill / "references/harnesses.md"
    review = _review(core, a, gate, root, repo, ref, policy) if role == "reviewer" else None
    paths = core._opt_list(a, "paths")
    payload = {
        "mode": "compile", "text": parsed["brief_text"], "role": role, "header": header,
        "harness": a.harness, "textPayload": a.harness not in ("t3", "codex"), "parent": a.parent,
        "waitTable": wait_table.read_text(encoding="utf-8"), "selection": selection,
        "acks": policy.get("Report-acks", acks is True), "ref": shlex.quote(ref), "paths": paths,
        "docs": a.doc_review, "phase": a.phase, "reviewRequired": a.review_required != "no",
        "selfReview": core._worker_self_review(core._map(gate.assets), policy),
        "policy": {key: policy[key] for key in ("Implement", "Review", "PR", "Land", "Evidence", "Checkpoints", "Verification") if key in policy},
        "publishMode": policy.get("Publish-mode"), "review": review,
    }
    if paths and gate.path and Path(os.path.expanduser(str(gate.path))).is_file():
        now_ms = int(gate.now.timestamp() * 1000)
        antibodies = recent_path_antibodies(core, gate.path, repo, aliases=aliases, now_ms=now_ms)
        if antibodies:
            payload["antibodies"] = antibodies
            payload["nowMs"] = now_ms
    data = _engine(a.brief_engine, payload)
    return data, repo


def record_brief_selection(core, a, gate, meta, repo, ref, role, complexity, risk, rubric, offer):
    receipts = core._sibling_module("orch_selection_receipts")
    run_id, _ = receipts.selection_inputs(core, argparse.Namespace(run_id=a.run_id or "auto"), gate.path)
    scope = argparse.Namespace(ref=ref, role=role, complexity=complexity, risk=risk)
    result = {"candidate": offer.candidate, "provisional": False}
    row = receipts.receipt_row(core, scope, gate.assets, gate.now, repo, result, run_id, rubric)
    row.update(brief_sha=meta["brief_sha"], paths=core._opt_list(a, "paths"))
    receipts.append(core, gate.path, row)
    return run_id
