"""Red-to-green regressions for PR #1311 r1 review findings (F1-F6)."""

import json
import os
import subprocess
import sys
import time
import unittest

from tests._isolation import isolate_module
from tests._landing_adapter_fixture import LandingAdapterFixture
from tests._orch_test_support import orch
from tests.test_landing_adapter_github import GitHubDoubleMixin

setUpModule = isolate_module


def _status_payload(head, *, issues=()):
    return {
        "headRefOid": head,
        "baseRefName": "main",
        "merged": False,
        "closed": False,
        "mergeQueueEntry": None,
        "timelineItems": {"nodes": []},
        "closingIssuesReferences": {
            "nodes": [
                {"number": int(ref.rsplit("#", 1)[1]), "repository": {"nameWithOwner": ref.split("/", 1)[1].split("#", 1)[0]}}
                for ref in issues
            ],
            "pageInfo": {"hasNextPage": False, "endCursor": None},
        },
    }


class LandingU2R1FixesTests(GitHubDoubleMixin, LandingAdapterFixture, unittest.TestCase):
    def _install_custom_gh(self, body):
        gh = self.root / "gh"
        gh.write_text(f"#!{sys.executable}\n" + body)
        gh.chmod(0o700)
        self.env["PATH"] = str(self.root) + os.pathsep + self.env["PATH"]
        self.set_forge(pr_base=self.base)
        self.github_calls = self.root / "github-calls.jsonl"

    def _base_gh_script(self, extra_graphql):
        return f"""
import json, subprocess, sys, time
from pathlib import Path
from urllib.parse import quote

args = sys.argv[1:]
assert args[:3] == ["api", "--hostname", "forge.example"], args
args = args[3:]
with Path("github-calls.jsonl").open("a") as calls:
    calls.write(json.dumps(args) + "\\n")
path = Path("forge.json")
state = json.loads(path.read_text())
if args == ["repos/team/example/pulls/7"]:
    print(json.dumps(dict(node_id="PR_7", number=7, state="open", draft=False, merged=False,
        base=dict(repo=dict(full_name="team/example"), sha=state["pr_base"], ref=state["base_ref"]),
        head=dict(repo=dict(full_name="fork/example"), sha=state["head"]))))
elif args == ["repos/team/example/git/ref/" + quote("heads/" + state["base_ref"], safe="/")]:
    print(json.dumps(dict(ref="refs/heads/" + state["base_ref"],
                          object=dict(type="commit", sha=state["base"]))))
elif args[0] == "graphql":
    def _blob(base_oid, relpath):
        proc = subprocess.run(["git", "-C", {str(self.checkout)!r}, "ls-tree", base_oid, "--", relpath],
                              capture_output=True, text=True, check=False)
        line = proc.stdout.strip()
        if not line:
            return None
        parts = line.split()
        return {{"__typename": "Blob", "oid": parts[2]}} if len(parts) >= 3 else None
{extra_graphql}
else:
    raise AssertionError(args)
"""

    def test_f1_page2_drift_missing_commits_and_unknown_is_required_hold(self):
        self.set_base_policy(self.base_policy() + "- Merge-queue-checks: before-enqueue\n")
        extra = """    if "enqueuePullRequest" in args[2]:
        print(json.dumps({"data": {"enqueuePullRequest": {"mergeQueueEntry": {"id": "E", "enqueuedAt": "2026-01-02T00:00:00Z"}}}}))
    elif "statusCheckRollup" in args[2]:
        is_page2 = "cursor=next" in args
        variant = state.get("variant")
        base_oid = "b" * 40 if (is_page2 and variant == "base") else state["base"]
        issues = [{"number": 55, "repository": {"nameWithOwner": "team/example"}}] if (is_page2 and variant == "issues") else []
        agents = {"oid": "a" * 40} if (is_page2 and variant == "blob") else _blob(state["base"], "AGENTS.md")
        checks = [{"name": "Build", "conclusion": None}] if variant == "no_is_required" else []
        page_info = {"hasNextPage": False, "endCursor": None} if (is_page2 or variant in ("missing_commits", "no_is_required")) else {"hasNextPage": True, "endCursor": "next"}
        status = {
            "headRefOid": state["head"], "baseRefName": state["base_ref"], "merged": False,
            "mergeQueueEntry": None, "mergeStateStatus": "BLOCKED", "timelineItems": {"nodes": []},
            "closingIssuesReferences": {"nodes": issues, "pageInfo": {"hasNextPage": False, "endCursor": None}},
        }
        if variant != "missing_commits":
            status["commits"] = {"nodes": [{"commit": {"oid": state["head"], "statusCheckRollup": {"contexts": {"nodes": checks, "pageInfo": page_info}}}}]}
        repo_data = {
            "pullRequest": status,
            "baseRef": {"target": {"oid": base_oid}},
            "orchestrationBlob": _blob(state["base"], ".agents/orchestration.md"),
            "agentsBlob": agents,
        }
        print(json.dumps({"data": {"repository": repo_data}}))
    elif "closingIssuesReferences" in args[2]:
        print(json.dumps({"data": {"repository": {"pullRequest": {
            "headRefOid": state["head"], "baseRefName": state["base_ref"], "merged": False, "closed": False,
            "mergeQueueEntry": None, "timelineItems": {"nodes": []},
            "closingIssuesReferences": {"nodes": [], "pageInfo": {"hasNextPage": False, "endCursor": None}},
        }}}}))
    else:
        print(json.dumps({"data": {"repository": {"mergeQueue": {"id": "Q"}}}}))"""
        self._install_custom_gh(self._base_gh_script(extra))
        for variant in ("base", "issues", "blob", "missing_commits", "no_is_required"):
            with self.subTest(variant=variant):
                self.github_calls.unlink(missing_ok=True)
                for p in self.ledger.parent.glob("land-attempt.*.json"):
                    p.unlink()
                self.set_forge(pr_base=self.base, variant=variant)
                out = self.github_gate("--operation", "merge", rc=3)
                self.assertIn("held:", out)
                self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 0)

    def test_f2_page1_removed_page2_added_keeps_pending_no_duplicate(self):
        extra = """    if "enqueuePullRequest" in args[2]:
        if state.pop("lost_response", False):
            path.write_text(json.dumps(state))
            print("gh: Bad Gateway (HTTP 502)", file=sys.stderr)
            sys.exit(1)
        print(json.dumps({"data": {"enqueuePullRequest": {"mergeQueueEntry": {"id": "E", "enqueuedAt": "2026-01-02T00:00:00Z"}}}}))
    elif "ADDED_TO_MERGE_QUEUE_EVENT" in args[2]:
        is_page2 = "cursor=p2" in args
        if state.get("two_page_removed_then_added"):
            events = [{"__typename": "AddedToMergeQueueEvent"}] if is_page2 else [{"__typename": "RemovedFromMergeQueueEvent", "id": "R1", "reason": "CI"}]
            page_info = {"hasNextPage": False, "endCursor": None} if is_page2 else {"hasNextPage": True, "endCursor": "p2"}
        else:
            events = []
            page_info = {"hasNextPage": False, "endCursor": None}
        print(json.dumps({"data": {"repository": {"pullRequest": {
            "headRefOid": state["head"], "baseRefName": state["base_ref"], "merged": False, "closed": False,
            "mergeQueueEntry": None, "timelineItems": {"nodes": events},
            "closingIssuesReferences": {"nodes": [], "pageInfo": page_info},
        }}}}))
    elif "statusCheckRollup" in args[2]:
        print(json.dumps({"data": {"repository": {
            "baseRef": {"target": {"oid": state["base"]}},
            "orchestrationBlob": _blob(state["base"], ".agents/orchestration.md"),
            "agentsBlob": _blob(state["base"], "AGENTS.md"),
            "pullRequest": {
                "headRefOid": state["head"], "baseRefName": state["base_ref"], "merged": False,
                "mergeQueueEntry": None, "mergeStateStatus": "BLOCKED", "timelineItems": {"nodes": []},
                "closingIssuesReferences": {"nodes": [], "pageInfo": {"hasNextPage": False, "endCursor": None}},
                "commits": {"nodes": [{"commit": {"oid": state["head"], "statusCheckRollup": {"contexts": {"nodes": [], "pageInfo": {"hasNextPage": False, "endCursor": None}}}}}]},
            },
        }}}))
    else:
        print(json.dumps({"data": {"repository": {"mergeQueue": {"id": "Q"}}}}))"""
        self._install_custom_gh(self._base_gh_script(extra))
        self.set_forge(pr_base=self.base, lost_response=True, two_page_removed_then_added=False)
        self.github_gate("--operation", "merge", rc=3)
        self.set_forge(pr_base=self.base, two_page_removed_then_added=True)
        out = self.github_gate("--operation", "merge", "--retry-removed", "R1", rc=3)
        self.assertIn("queue outcome unknown", out)
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)
        markers = list(self.ledger.parent.glob("land-attempt.*.json"))
        self.assertEqual([json.loads(p.read_text()).get("state") for p in markers], ["pending"])

    def test_f3_unproven_graphql_errors_and_disagreeing_4xx_keep_pending(self):
        self.install_github_double()
        cases = (
            ("empty_errors", {"enqueue_raw_stdout": '{"errors":[{}]}', "enqueue_rc": 0}),
            ("disagree_403_422", {"enqueue_stdout": "HTTP 403", "enqueue_stderr": "HTTP 422 rejected", "enqueue_rc": 1}),
        )
        for label, extra in cases:
            with self.subTest(case=label):
                self.github_calls.unlink(missing_ok=True)
                for p in self.ledger.parent.glob("land-attempt.*.json"):
                    p.unlink()
                self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head), **extra)
                out1 = self.github_gate("--operation", "merge", rc=3)
                self.assertIn("queue outcome unknown", out1)
                markers = list(self.ledger.parent.glob("land-attempt.*.json"))
                self.assertEqual([json.loads(p.read_text()).get("state") for p in markers], ["pending"])
                out2 = self.github_gate("--operation", "merge", rc=3)
                self.assertIn("queue outcome unknown", out2)
                self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_f4_non_string_or_blank_queue_entry_id_keeps_pending(self):
        self.install_github_double()
        for label, bad_id in (("bool", True), ("dict", {}), ("blank", "   ")):
            with self.subTest(bad_id=label):
                self.github_calls.unlink(missing_ok=True)
                for p in self.ledger.parent.glob("land-attempt.*.json"):
                    p.unlink()
                payload = json.dumps({"data": {"enqueuePullRequest": {"mergeQueueEntry": {"id": bad_id, "enqueuedAt": "2026-01-02T00:00:00Z"}}}})
                self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
                               enqueue_raw_stdout=payload, enqueue_rc=0)
                out1 = self.github_gate("--operation", "merge", rc=3)
                self.assertIn("queue outcome unknown", out1)
                markers = list(self.ledger.parent.glob("land-attempt.*.json"))
                self.assertEqual([json.loads(p.read_text()).get("state") for p in markers], ["pending"])
                out2 = self.github_gate("--operation", "merge", rc=3)
                self.assertIn("queue outcome unknown", out2)
                self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_f5_is_pending_checks_rejection_blocks_subject_change_in_gap(self):
        landing = orch._sibling_module("orch_landing")
        neg = subprocess.CalledProcessError(1, "gh", "", "HTTP 422 Required checks passed and approval is pending")
        self.assertFalse(landing.is_pending_checks_rejection(neg))
        self.assertFalse(landing.is_pending_checks_rejection(ValueError("Required checks green and deploy queued")))
        pos = subprocess.CalledProcessError(1, "gh", "", "HTTP 422 Required check Build is pending")
        self.assertTrue(landing.is_pending_checks_rejection(pos))
        self.assertTrue(landing.is_pending_checks_rejection(ValueError("Required status check build_and_deploy is pending")))

    def test_f6_wait_checks_deadline_bounds_merge_base_is_ancestor(self):
        self.install_github_double()
        tip = self.set_base_policy(self.base_policy() + '- Merged-result check: ["true"]\n')
        self.set_forge(base=tip, pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head))
        real_git = subprocess.check_output(["which", "git"], text=True).strip()
        slow_git_dir = self.root / "slow-git"
        slow_git_dir.mkdir()
        slow_git = slow_git_dir / "git"
        slow_git.write_text(f"""#!{sys.executable}
import os, sys, time
args = sys.argv[1:]
if "merge-base" in args and "--is-ancestor" in args and {tip!r} in args and {self.head!r} in args:
    time.sleep(4.0)
os.execv({real_git!r}, [{real_git!r}, *args])
""")
        slow_git.chmod(0o700)
        prev_env = self.env
        self.env = {
            **prev_env,
            "PATH": str(slow_git_dir) + os.pathsep + prev_env["PATH"],
            "AO_WAIT_CHECKS_BASE_SECONDS": "0.05",
            "AO_WAIT_CHECKS_MAX_SECONDS": "0.05",
            "AO_WAIT_CHECKS_BUDGET_SECONDS": "2.0",
        }
        try:
            t0 = time.monotonic()
            out = self.github_gate("--operation", "merge", "--wait-checks", rc=3)
            elapsed = time.monotonic() - t0
        finally:
            self.env = prev_env
        self.assertIn("held:", out)
        self.assertLess(elapsed, 3.5, f"merge-base --is-ancestor exceeded deadline: {elapsed:.2f}s")
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 0)

    def test_r2_f1_duplicate_check_nodes_missing_is_required_hold(self):
        self.set_base_policy(self.base_policy() + "- Merge-queue-checks: before-enqueue\n")
        extra = """    if "enqueuePullRequest" in args[2]:
        print(json.dumps({"data": {"enqueuePullRequest": {"mergeQueueEntry": {"id": "E", "enqueuedAt": "2026-01-02T00:00:00Z"}}}}))
    elif "statusCheckRollup" in args[2]:
        cross = state.get("cross_page")
        is_page2 = "cursor=next" in args
        if cross:
            checks = [{"name": "Build", "conclusion": "SUCCESS"}] if is_page2 else [{"name": "Build", "conclusion": "SUCCESS", "isRequired": True}]
            page_info = {"hasNextPage": False, "endCursor": None} if is_page2 else {"hasNextPage": True, "endCursor": "next"}
        else:
            checks = [{"name": "Build", "conclusion": "SUCCESS", "isRequired": True}, {"name": "Build", "conclusion": "SUCCESS"}]
            page_info = {"hasNextPage": False, "endCursor": None}
        print(json.dumps({"data": {"repository": {
            "baseRef": {"target": {"oid": state["base"]}},
            "orchestrationBlob": _blob(state["base"], ".agents/orchestration.md"),
            "agentsBlob": _blob(state["base"], "AGENTS.md"),
            "pullRequest": {
                "headRefOid": state["head"], "baseRefName": state["base_ref"], "merged": False,
                "mergeQueueEntry": None, "mergeStateStatus": "BLOCKED", "timelineItems": {"nodes": []},
                "closingIssuesReferences": {"nodes": [], "pageInfo": {"hasNextPage": False, "endCursor": None}},
                "commits": {"nodes": [{"commit": {"oid": state["head"], "statusCheckRollup": {"contexts": {"nodes": checks, "pageInfo": page_info}}}}]},
            },
        }}}))
    elif "closingIssuesReferences" in args[2]:
        print(json.dumps({"data": {"repository": {"pullRequest": {
            "headRefOid": state["head"], "baseRefName": state["base_ref"], "merged": False, "closed": False,
            "mergeQueueEntry": None, "timelineItems": {"nodes": []},
            "closingIssuesReferences": {"nodes": [], "pageInfo": {"hasNextPage": False, "endCursor": None}},
        }}}}))
    else:
        print(json.dumps({"data": {"repository": {"mergeQueue": {"id": "Q"}}}}))"""
        self._install_custom_gh(self._base_gh_script(extra))
        for cross_page in (False, True):
            with self.subTest(cross_page=cross_page):
                self.github_calls.unlink(missing_ok=True)
                self.set_forge(pr_base=self.base, cross_page=cross_page)
                out = self.github_gate("--operation", "merge", rc=3)
                self.assertIn("held:", out)
                self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 0)

    def test_r2_f5_passing_then_signoff_pending_never_retries(self):
        landing = orch._sibling_module("orch_landing")
        for msg in (
            "HTTP 422 Required checks are passing \u2014 sign-off is pending",
            "HTTP 422 Required checks are passing yet sign-off is pending",
        ):
            with self.subTest(msg=msg):
                exc = subprocess.CalledProcessError(1, "gh", "", msg)
                self.assertFalse(landing.is_pending_checks_rejection(exc))
        self.install_github_double()
        self.set_forge(
            pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
            enqueue_stderr="HTTP 422 Required checks are passing \u2014 sign-off is pending", enqueue_rc=1,
        )
        prev_env = self.env
        self.env = {**prev_env, "AO_WAIT_CHECKS_BASE_SECONDS": "0.05",
                    "AO_WAIT_CHECKS_MAX_SECONDS": "0.05", "AO_WAIT_CHECKS_BUDGET_SECONDS": "4"}
        try:
            out = self.github_gate("--operation", "merge", "--wait-checks", rc=3)
        finally:
            self.env = prev_env
        self.assertIn("held:", out)
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_r2_f6_wait_checks_deadline_bounds_base_policy_cat_file_blob(self):
        self.install_github_double()
        tip = self.set_base_policy(self.base_policy() + '- Merged-result check: ["true"]\n')
        self.set_forge(base=tip, pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head))
        real_git = subprocess.check_output(["which", "git"], text=True).strip()
        marker = self.root / "cat-file-blob-hit.txt"
        slow_git_dir = self.root / "slow-cat-file-git"
        slow_git_dir.mkdir()
        slow_git = slow_git_dir / "git"
        slow_git.write_text(f"""#!{sys.executable}
import os, sys, time
from pathlib import Path
args = sys.argv[1:]
if "cat-file" in args and "blob" in args:
    Path({str(marker)!r}).write_text("hit\\n")
    time.sleep(4.0)
os.execv({real_git!r}, [{real_git!r}, *args])
""")
        slow_git.chmod(0o700)
        prev_env = self.env
        self.env = {
            **prev_env,
            "PATH": str(slow_git_dir) + os.pathsep + prev_env["PATH"],
            "AO_WAIT_CHECKS_BASE_SECONDS": "0.05",
            "AO_WAIT_CHECKS_MAX_SECONDS": "0.05",
            "AO_WAIT_CHECKS_BUDGET_SECONDS": "2.0",
        }
        try:
            t0 = time.monotonic()
            out = self.github_gate("--operation", "merge", "--wait-checks", rc=3)
            elapsed = time.monotonic() - t0
        finally:
            self.env = prev_env
        self.assertTrue(marker.exists(), "expected cat-file blob to be invoked")
        self.assertIn("held:", out)
        self.assertLess(elapsed, 3.5, f"cat-file blob exceeded deadline: {elapsed:.2f}s")
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 0)

    def _ledger_gate_reasons(self):
        if not self.ledger.exists():
            return []
        rows = [json.loads(line) for line in self.ledger.read_text().splitlines() if line.strip()]
        return [row.get("reason") for row in rows if row.get("event") == "gate"]

    def test_r3_1_landing_policy_timeout_returns_checks_pending_hold(self):
        from unittest.mock import patch
        import argparse
        import io
        from contextlib import redirect_stdout

        policy_mod = orch._sibling_module("orch_landing_policy")
        orig_load = orch._load_repo_policy
        assets_path = self.env["AGENT_ORCHESTRATION_ASSETS"]
        before = len(self._ledger_gate_reasons())
        args = argparse.Namespace(
            cmd="land-check", repo=str(self.checkout), ref=self.ref, risk="low",
            assets=assets_path, catalog=None, ledger=str(self.ledger),
            base=self.base, head=self.head, target=None, operation=None,
            adapter=None, forge_state=None, receipt=None, write_receipt=None,
            clear_followup=None, entry=None, repo_name=None, now=None,
            attestation=None, plan=False, status=False, text_only=False,
            wait_checks=True, merge_method=None, retry_removed=None,
            queue_confirmation=None,
        )
        preflight = policy_mod._landing_inputs(orch, args)
        self.assertNotIsInstance(preflight, int)

        def fail_on_head(repo_dir, *pargs, base_tip=None, **kwargs):
            if base_tip == "HEAD":
                raise TimeoutError("wait-checks budget expired")
            return orig_load(repo_dir, *pargs, base_tip=base_tip, **kwargs)

        buf = io.StringIO()
        with patch.object(orch, "_load_repo_policy", side_effect=fail_on_head), redirect_stdout(buf):
            rc = policy_mod._landing_policy(orch, args, preflight)
        self.assertEqual(rc, 3)
        self.assertEqual(preflight.gate.last_reason, "checks-pending")
        self.assertIn("wait-checks budget expired", buf.getvalue())
        self.assertIn("checks-pending", self._ledger_gate_reasons()[before:])

    def test_r3_2_wait_checks_deadline_records_checks_pending_for_cat_file_and_ls_tree(self):
        self.install_github_double()
        tip = self.set_base_policy(self.base_policy() + '- Merged-result check: ["true"]\n')
        real_git = subprocess.check_output(["which", "git"], text=True).strip()
        prev_env = self.env
        orig_ledger = self.ledger.read_bytes()
        for label, match_expr in (
            ("cat-file-blob", '"cat-file" in args and "blob" in args'),
            ("ls-tree-z", '"ls-tree" in args and "-z" in args'),
        ):
            with self.subTest(git_cmd=label):
                self.ledger.write_bytes(orig_ledger)
                self.ledger.with_name(self.ledger.name + ".gates.json").unlink(missing_ok=True)
                before = len(self._ledger_gate_reasons())
                self.github_calls.unlink(missing_ok=True)
                self.set_forge(base=tip, pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head))
                marker = self.root / f"{label}-hit.txt"
                slow_git_dir = self.root / f"slow-{label}-git"
                slow_git_dir.mkdir(exist_ok=True)
                slow_git = slow_git_dir / "git"
                slow_git.write_text(f"""#!{sys.executable}
import os, sys, time
from pathlib import Path
args = sys.argv[1:]
if {match_expr}:
    Path({str(marker)!r}).write_text("hit\\n")
    time.sleep(4.0)
os.execv({real_git!r}, [{real_git!r}, *args])
""")
                slow_git.chmod(0o700)
                self.env = {
                    **prev_env,
                    "PATH": str(slow_git_dir) + os.pathsep + prev_env["PATH"],
                    "AO_WAIT_CHECKS_BASE_SECONDS": "0.05",
                    "AO_WAIT_CHECKS_MAX_SECONDS": "0.05",
                    "AO_WAIT_CHECKS_BUDGET_SECONDS": "2.0",
                }
                try:
                    t0 = time.monotonic()
                    out = self.github_gate("--operation", "merge", "--wait-checks", rc=3)
                    elapsed = time.monotonic() - t0
                finally:
                    self.env = prev_env
                self.assertTrue(marker.exists(), f"expected {label} to be invoked")
                self.assertIn("held:", out)
                self.assertLess(elapsed, 3.5, f"{label} exceeded deadline: {elapsed:.2f}s")
                self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 0)
                reasons = self._ledger_gate_reasons()[before:]
                self.assertEqual(reasons, ["checks-pending"], f"{label} recorded wrong gate reasons: {reasons}")

    def test_r3_3_is_pending_checks_rejection_rejects_prose_gaps_and_allows_hyphenated_names(self):
        landing = orch._sibling_module("orch_landing")
        negatives = (
            "HTTP 422 Required checks OK / authorization is pending",
            "HTTP 422 Required checks OK / release is pending",
            "HTTP 422 Required checks look good however authorization is pending",
        )
        for msg in negatives:
            with self.subTest(negative=msg):
                exc = subprocess.CalledProcessError(1, "gh", "", msg)
                self.assertFalse(landing.is_pending_checks_rejection(exc))
                self.assertFalse(landing.is_pending_checks_rejection(ValueError(msg)))
        self.assertFalse(landing.is_pending_checks_rejection(
            ValueError("HTTP 422 CI passed and authorization is pending"), known_pending={"CI"},
        ))
        self.assertFalse(landing.is_pending_checks_rejection(
            ValueError("HTTP 422 Required checks OK / authorization is pending"), known_pending={"CI"},
        ))
        positives = (
            "HTTP 422 Required check build-and-deploy is pending",
            "HTTP 422 Required check ci-gate is pending",
        )
        for msg in positives:
            with self.subTest(positive=msg):
                exc = subprocess.CalledProcessError(1, "gh", "", msg)
                self.assertTrue(landing.is_pending_checks_rejection(exc))
                self.assertTrue(landing.is_pending_checks_rejection(ValueError(msg)))
        self.assertTrue(landing.is_pending_checks_rejection(
            subprocess.CalledProcessError(1, "gh", "", "HTTP 422 build-and-deploy is pending"),
            known_pending={"build-and-deploy"},
        ))
        self.assertTrue(landing.is_pending_checks_rejection(
            subprocess.CalledProcessError(1, "gh", "", "HTTP 422 Required check build-and-deploy is pending"),
            known_pending={"build-and-deploy"},
        ))
        self.install_github_double()
        prev_env = self.env
        for msg in negatives:
            with self.subTest(cli_negative=msg):
                self.github_calls.unlink(missing_ok=True)
                self.set_forge(
                    pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
                    enqueue_stderr=msg, enqueue_rc=1,
                )
                self.env = {**prev_env, "AO_WAIT_CHECKS_BASE_SECONDS": "0.05",
                            "AO_WAIT_CHECKS_MAX_SECONDS": "0.05", "AO_WAIT_CHECKS_BUDGET_SECONDS": "4"}
                try:
                    out = self.github_gate("--operation", "merge", "--wait-checks", rc=3)
                finally:
                    self.env = prev_env
                self.assertIn("held:", out)
                self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_r1_f5_fullmatch_rejects_negated_and_multi_clause_422(self):
        landing = orch._sibling_module("orch_landing")
        cases = (
            ("HTTP 422 No status checks are pending; authorization is pending", "CI"),
            ("HTTP 422 No CI is pending; authorization is pending", "CI"),
            ("HTTP 422 Required checks OK / release is pending", "release"),
            ("HTTP 422 Required checks are expected to pass; authorization is pending", "CI"),
        )
        for msg, pending_name in cases:
            with self.subTest(unit_without_known=msg):
                exc = subprocess.CalledProcessError(1, "gh", "", msg)
                self.assertFalse(landing.is_pending_checks_rejection(exc))
                self.assertFalse(landing.is_pending_checks_rejection(ValueError(msg)))
            with self.subTest(unit_with_known=msg, known=pending_name):
                exc = subprocess.CalledProcessError(1, "gh", "", msg)
                self.assertFalse(landing.is_pending_checks_rejection(exc, known_pending={pending_name}))
                self.assertFalse(landing.is_pending_checks_rejection(ValueError(msg), known_pending={pending_name}))
        self.set_base_policy(self.base_policy() + "- Merge-queue-checks: in-queue\n")
        self.install_github_double()
        prev_env = self.env
        for msg, pending_name in cases:
            with self.subTest(cli_in_queue=msg, known=pending_name):
                self.github_calls.unlink(missing_ok=True)
                self.set_forge(
                    pr_base=self.base,
                    queue={"id": "Q"},
                    status=_status_payload(self.head),
                    required_checks=[{"name": pending_name, "conclusion": None, "isRequired": True}],
                    changes_after_ref_read=[{}, {}, {}, {"required_checks": []}],
                    enqueue_stderr=msg,
                    enqueue_rc=1,
                )
                self.env = {
                    **prev_env,
                    "AO_WAIT_CHECKS_BASE_SECONDS": "0.05",
                    "AO_WAIT_CHECKS_MAX_SECONDS": "0.05",
                    "AO_WAIT_CHECKS_BUDGET_SECONDS": "4",
                }
                try:
                    out = self.github_gate("--operation", "merge", "--wait-checks", rc=3)
                finally:
                    self.env = prev_env
                self.assertIn("held:", out)
                self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_1322_rejects_negated_literal_check_names(self):
        landing = orch._sibling_module("orch_landing")
        cases = (
            ("HTTP 422 Required check not pending", "not"),
            ("HTTP 422 No checks are pending", "No checks"),
            ("HTTP 422 Required checks are not pending", "are not"),
            ("HTTP 422 No CI is pending", "No CI"),
        )
        for msg, pending_name in cases:
            with self.subTest(unit=msg, known=pending_name):
                exc = subprocess.CalledProcessError(1, "gh", "", msg)
                self.assertFalse(landing.is_pending_checks_rejection(exc, known_pending={pending_name}))
                self.assertFalse(landing.is_pending_checks_rejection(ValueError(msg), known_pending={pending_name}))
        for pos in (
            "HTTP 422 Required checks are not yet complete",
            "HTTP 422 Required status check has not passed",
            "HTTP 422 Required check build-and-deploy is pending",
            "HTTP 422 Required check ci-gate is pending",
        ):
            with self.subTest(positive=pos):
                exc = subprocess.CalledProcessError(1, "gh", "", pos)
                self.assertTrue(landing.is_pending_checks_rejection(exc))
                self.assertTrue(landing.is_pending_checks_rejection(ValueError(pos)))
        self.set_base_policy(self.base_policy() + "- Merge-queue-checks: in-queue\n")
        self.install_github_double()
        prev_env = self.env
        for msg, pending_name in cases:
            with self.subTest(cli_in_queue=msg, known=pending_name):
                self.github_calls.unlink(missing_ok=True)
                self.set_forge(
                    pr_base=self.base,
                    queue={"id": "Q"},
                    status=_status_payload(self.head),
                    required_checks=[{"name": pending_name, "conclusion": None, "isRequired": True}],
                    changes_after_ref_read=[{}, {}, {}, {"required_checks": []}],
                    enqueue_stderr=msg,
                    enqueue_rc=1,
                )
                self.env = {
                    **prev_env,
                    "AO_WAIT_CHECKS_BASE_SECONDS": "0.05",
                    "AO_WAIT_CHECKS_MAX_SECONDS": "0.05",
                    "AO_WAIT_CHECKS_BUDGET_SECONDS": "4",
                }
                try:
                    out = self.github_gate("--operation", "merge", "--wait-checks", rc=3)
                finally:
                    self.env = prev_env
                self.assertIn("held:", out)
                self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_1322_accepts_github_and_graphql_pending_wrappers(self):
        landing = orch._sibling_module("orch_landing")
        positives = (
            'gh: Pull request Required status check "validate" is expected.',
            'gh: Pull request Required status check "build-and-deploy" is expected.',
            "gh: Required checks are pending (HTTP 422)",
            "GraphQL: Required checks are pending (enqueuePullRequest)",
        )
        for msg in positives:
            with self.subTest(positive=msg):
                exc = subprocess.CalledProcessError(1, "gh", "", msg)
                self.assertTrue(landing.is_pending_checks_rejection(exc))
                self.assertTrue(landing.is_pending_checks_rejection(ValueError(msg)))
        negatives = (
            'gh: Pull request Required status check "validate" failed.',
            'gh: Pull request Required status check "validate" is expected; authorization is pending',
            'gh: Pull request Required status check "validate" is expected.\nExtra detail',
            'gh: Pull request Required status check "not" is expected.',
            'gh: Pull request Required status check "bad name" is expected.',
            "gh: Required checks are pending (HTTP 500)",
            "GraphQL: Required checks are pending (enqueuePullRequest); authorization is pending",
            "GraphQL: Required checks are pending (otherMutation)",
        )
        for msg in negatives:
            with self.subTest(negative=msg):
                exc = subprocess.CalledProcessError(1, "gh", "", msg)
                self.assertFalse(landing.is_pending_checks_rejection(exc))
                self.assertFalse(landing.is_pending_checks_rejection(ValueError(msg)))
        partial_cases = (
            subprocess.CalledProcessError(
                1, "gh",
                json.dumps({"data": {"enqueuePullRequest": {"id": "E"}}}),
                "GraphQL: Required checks are pending (enqueuePullRequest)",
            ),
            subprocess.CalledProcessError(
                1, "gh",
                json.dumps({"data": {"enqueuePullRequest": {"id": "E"}}}),
                'gh: Pull request Required status check "validate" is expected.',
            ),
            subprocess.CalledProcessError(
                1, "gh",
                "HTTP 500",
                "gh: Required checks are pending (HTTP 422)",
            ),
        )
        for exc in partial_cases:
            with self.subTest(partial=repr(exc)):
                self.assertFalse(landing.is_pending_checks_rejection(exc))

    def _clear_attempt_markers(self):
        self.github_calls.unlink(missing_ok=True)
        for p in self.ledger.parent.glob("land-attempt.*.json"):
            p.unlink()

    def _run_wait_checks(self, *, known=(), changes=None, rc=3, **forge_kwargs):
        prev_env = self.env
        self._clear_attempt_markers()
        kw = dict(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head), **forge_kwargs)
        if known:
            kw["required_checks"] = [{"name": n, "conclusion": None, "isRequired": True} for n in known]
        if changes is not None:
            kw["changes_after_ref_read"] = changes
        self.set_forge(**kw)
        self.env = {**prev_env, "AO_WAIT_CHECKS_BASE_SECONDS": "0.05",
                    "AO_WAIT_CHECKS_MAX_SECONDS": "0.05", "AO_WAIT_CHECKS_BUDGET_SECONDS": "4"}
        try:
            return self.github_gate("--operation", "merge", "--wait-checks", rc=rc)
        finally:
            self.env = prev_env

    def test_1345_r1_ambiguous_gh_response_preserves_attempt_marker(self):
        landing = orch._sibling_module("orch_landing")
        diag = 'gh: Pull request Required status check "validate" is expected.'
        bom_data = '\ufeff' + json.dumps({"data": {"enqueuePullRequest": {"mergeQueueEntry": {"id": "E"}}}})
        err_msg = 'Pull request Required status check "validate" is expected.'
        dup_cases = (
            ("dup_data", '{"data":{"enqueuePullRequest":{"clientMutationId":"x"}},"data":null,"errors":[{"message":' + json.dumps(err_msg) + '}]}', diag),
            ("dup_enqueue", '{"data":{"enqueuePullRequest":{"id":"E"},"enqueuePullRequest":null},"errors":[{"message":' + json.dumps(err_msg) + '}]}', diag),
            ("dup_errors", '{"data":null,"errors":[{"message":"Forbidden"}],"errors":[{"message":' + json.dumps(err_msg) + '}]}', diag),
            ("dup_message", '{"data":null,"errors":[{"message":"Forbidden","message":' + json.dumps(err_msg) + '}]}', diag),
            ("dup_stderr_422", "", '{"errors":[{"message":"HTTP 422"}],"errors":[{"message":"Forbidden"}]}'),
        )
        sep_cases = tuple((f"sep_{ord(s):x}", "", f"GraphQL: Required checks{s}are pending (enqueuePullRequest)")
                          for s in ("\x1c", "\x1d", "\x1e"))
        cases = (
            ("bom_mutation", bom_data, diag),
            ("arbitrary_stdout", "unexpected stdout text", diag),
            ("stderr_internal_lf", "", diag + "\nextra line"),
            ("stderr_u2028", "", diag.replace(" is ", "\u2028is ")),
            ("stderr_u2029", "", diag.replace(" is ", "\u2029is ")),
            ("stderr_x85", "", diag.replace(" is ", "\x85is ")),
            ("stderr_x0b", "", diag.replace(" is ", "\x0bis ")),
            ("stderr_x0c", "", diag.replace(" is ", "\x0cis ")),
            ("stderr_cr", "", diag.replace(" is ", "\ris ")),
            *dup_cases, *sep_cases,
        )
        for label, out, err in cases:
            with self.subTest(unit=label):
                exc = subprocess.CalledProcessError(1, "gh", out, err)
                self.assertFalse(landing.adapter_queue_rejected(exc))
                self.assertFalse(landing.is_pending_checks_rejection(exc))
        self.install_github_double()
        for label, out, err in (*cases[:4], *dup_cases[:4], sep_cases[0]):
            with self.subTest(cli=label):
                self._clear_attempt_markers()
                self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
                               enqueue_stdout=out, enqueue_stderr=err, enqueue_rc=1)
                self.assertIn("queue outcome unknown", self.github_gate("--operation", "merge", rc=3))
                markers = list(self.ledger.parent.glob("land-attempt.*.json"))
                self.assertEqual([json.loads(p.read_text()).get("state") for p in markers], ["pending"])
                self.assertIn("queue outcome unknown", self.github_gate("--operation", "merge", rc=3))
                self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)
        self.assertIn("queue outcome unknown", self._run_wait_checks(
            enqueue_stdout=dup_cases[0][1], enqueue_stderr=dup_cases[0][2], enqueue_rc=1, rc=3))
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_1345_r1_rejects_never_and_contractions(self):
        landing = orch._sibling_module("orch_landing")
        unit_cases = (
            ("gh: Required check never pending (HTTP 422)", ()),
            ("gh: Required checks aren't pending (HTTP 422)", ("aren't",)),
            ("gh: Required checks isn\u2019t pending (HTTP 422)", ("isn\u2019t",)),
            ("gh: Required check isn't pending (HTTP 422)", ("isn't",)),
            ("gh: Required check nor pending (HTTP 422)", ()),
            ("gh: Required check without pending (HTTP 422)", ()),
            ("gh: Required check don't pending (HTTP 422)", ("don't",)),
            ("gh: Required checks aren`t pending (HTTP 422)", ("aren`t",)),
            ("gh: Required checks isn\u02bct pending (HTTP 422)", ("isn\u02bct",)),
        )
        for msg, known in unit_cases:
            with self.subTest(unit=msg, known=known):
                self.assertFalse(landing.is_pending_checks_rejection(subprocess.CalledProcessError(1, "gh", "", msg), known_pending=known))
                self.assertFalse(landing.is_pending_checks_rejection(ValueError(msg), known_pending=known))
        for verb in ("complete", "completed", "finished", "passed", "satisfied"):
            pos = f"HTTP 422 Required checks are not yet {verb}"
            with self.subTest(not_yet=verb):
                self.assertTrue(landing.is_pending_checks_rejection(subprocess.CalledProcessError(1, "gh", "", pos)))
                self.assertTrue(landing.is_pending_checks_rejection(ValueError(pos)))
        self.set_base_policy(self.base_policy() + "- Merge-queue-checks: in-queue\n")
        self.install_github_double()
        for msg, known in (*unit_cases[:3], *unit_cases[-2:]):
            with self.subTest(cli_in_queue=msg, known=known):
                out = self._run_wait_checks(known=known, changes=[{}, {}, {}, {"required_checks": []}],
                                            enqueue_stderr=msg, enqueue_rc=1, rc=3)
                self.assertIn("held:", out)
                self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_1345_r1_preserves_identifier_segments_with_hyphen_or_dot(self):
        landing = orch._sibling_module("orch_landing")
        cases = (
            ("HTTP 422 CI / no-op is pending", "CI / no-op"),
            ("HTTP 422 no-op is pending", "no-op"),
            ("HTTP 422 ci-not-ready is pending", "ci-not-ready"),
            ("HTTP 422 ci.not.ready is pending", "ci.not.ready"),
            ("HTTP 422 no/cache is pending", "no/cache"),
            ("HTTP 422 build/no/cache is pending", "build/no/cache"),
        )
        for msg, name in cases:
            with self.subTest(unit=msg, known=name):
                self.assertTrue(landing.is_pending_checks_rejection(subprocess.CalledProcessError(1, "gh", "", msg), known_pending={name}))
                self.assertTrue(landing.is_pending_checks_rejection(ValueError(msg), known_pending={name}))
        self.set_base_policy(self.base_policy() + "- Merge-queue-checks: in-queue\n")
        self.install_github_double()
        for msg, name in cases:
            with self.subTest(cli_in_queue=msg, known=name):
                out = self._run_wait_checks(known=(name,), changes=[{}, {}, {}, {"required_checks": []}],
                                            enqueue_stderr=msg, enqueue_rc=1, rc=0)
                self.assertIn("queued", out)
                self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 2)

    def test_1345_r1_parses_gh_api_stdout_json_and_stderr_pair(self):
        landing = orch._sibling_module("orch_landing")
        diag = 'gh: Pull request Required status check "validate" is expected.\n'
        err_msg = 'Pull request Required status check "validate" is expected.'
        valid_body = json.dumps({"data": {"enqueuePullRequest": None}, "errors": [{"message": err_msg}]})
        self.assertTrue(landing.is_pending_checks_rejection(subprocess.CalledProcessError(1, "gh", valid_body, diag)))
        for pos in ("GraphQL: Required checks are pending (enqueuePullRequest) \t\n", diag[:-1] + " \t\n"):
            with self.subTest(trailing_ws=repr(pos)):
                self.assertTrue(landing.adapter_queue_rejected(subprocess.CalledProcessError(1, "gh", "", pos)))
                self.assertTrue(landing.is_pending_checks_rejection(subprocess.CalledProcessError(1, "gh", "", pos)))
                self.assertFalse(landing.adapter_queue_rejected(subprocess.CalledProcessError(1, "gh", "", pos + "\n")))
                self.assertFalse(landing.is_pending_checks_rejection(subprocess.CalledProcessError(1, "gh", "", pos + "\n")))
        neg_cases = (
            ("multi_errors", json.dumps({"data": {"enqueuePullRequest": None}, "errors": [{"message": err_msg}, {"message": "Forbidden"}]}), diag),
            ("partial_data", json.dumps({"data": {"enqueuePullRequest": {"mergeQueueEntry": {"id": "E"}}}, "errors": [{"message": err_msg}]}), diag),
            ("conflicting_error_msg", json.dumps({"data": {"enqueuePullRequest": None}, "errors": [{"message": "Forbidden: access denied"}]}), diag),
            ("conflicting_stderr", valid_body, "gh: Forbidden: access denied\n"),
            ("http_500", valid_body, 'gh: Pull request Required status check "validate" is expected. (HTTP 500)\n'),
            *((f"sep_{ord(s):x}_pair", valid_body, diag.replace(" is ", f"{s}is ")) for s in ("\x1c", "\x1d", "\x1e")),
        )
        for label, out, err in neg_cases:
            with self.subTest(negative=label):
                self.assertFalse(landing.is_pending_checks_rejection(subprocess.CalledProcessError(1, "gh", out, err)))
        self.install_github_double()
        self.assertIn("held:", self._run_wait_checks(enqueue_stdout=valid_body, enqueue_stderr=diag.replace(" is ", "\x1cis "), enqueue_rc=1, rc=3))
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)
        out = self._run_wait_checks(enqueue_stdout=valid_body, enqueue_stderr=diag, enqueue_rc=1, rc=0)
        self.assertIn("queued", out)
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 2)


if __name__ == "__main__":
    unittest.main()
