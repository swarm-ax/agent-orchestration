"""Regression tests for U2 r1 review blockers (B1-B7)."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import unittest

from tests._isolation import PROCESS_HANG_TIMEOUT, isolate_module
from tests._landing_adapter_fixture import LandingAdapterFixture
from tests._orch_test_support import orch, run_cli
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


class LandingU2HardeningTests(GitHubDoubleMixin, LandingAdapterFixture, unittest.TestCase):
    def _advance_main(self, parent_sha, filename="unrelated.txt", content="change\n"):
        self.git("checkout", "--quiet", "--detach", parent_sha)
        target = self.checkout / filename
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
        self.git("add", filename)
        self.git("commit", "--quiet", "-m", f"advance {filename}")
        tip = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", tip)
        self.git("checkout", "--quiet", "--detach", self.head)
        return tip

    def _enable_status(self):
        (self.root / "status-enabled").write_text("1\n")

    def test_b1_concurrent_blocking_finding_during_read_holds_enqueue(self):
        self._enable_status()
        self.set_forge(merge_queue=True)
        existing_review = next(
            row for row in map(json.loads, self.ledger.read_text().splitlines())
            if row.get("event") == "review-round"
        )
        finding_row = {
            **existing_review,
            "run_id": "later-finding",
            "result": "findings",
            "finding_classes": {"other": 1},
        }
        finding_row.pop("idempotency_key", None)
        inject_adapter = self.root / "inject-finding-adapter"
        inject_adapter.write_text(f"#!{sys.executable}\n" + f"""
import json, sys
from pathlib import Path
req = json.load(sys.stdin)
state = json.loads(Path("forge.json").read_text())
counter = Path("inject-reads.txt")
n = int(counter.read_text()) if counter.exists() else 0
if req["operation"] == "read":
    n += 1
    counter.write_text(str(n))
    if n == 2:
        with Path({str(self.ledger)!r}).open("a") as fh:
            fh.write(json.dumps({finding_row!r}) + "\\n")
    print(json.dumps(state))
elif req["operation"] == "status":
    print(json.dumps({{"status": "not admitted"}}))
elif req["operation"] == "queue":
    Path("should-not-enqueue").write_text("queued")
""")
        inject_adapter.chmod(0o700)
        out = self.cli(
            "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
            "--adapter", str(inject_adapter), "--target", self.ref, "--operation", "merge", rc=3,
        )
        self.assertIn("held:", out)
        self.assertFalse((self.root / "should-not-enqueue").exists())

    def test_b1_concurrent_finding_during_wait_checks_holds_enqueue(self):
        self._enable_status()
        self.set_forge(merge_queue=True)
        existing_review = next(
            row for row in map(json.loads, self.ledger.read_text().splitlines())
            if row.get("event") == "review-round"
        )
        finding_row = {
            **existing_review,
            "run_id": "wait-finding",
            "result": "findings",
            "finding_classes": {"security": 1},
        }
        finding_row.pop("idempotency_key", None)
        wait_inject = self.root / "wait-inject-adapter"
        wait_inject.write_text(f"#!{sys.executable}\n" + f"""
import json, sys
from pathlib import Path
req = json.load(sys.stdin)
state = json.loads(Path("forge.json").read_text())
counter = Path("wait-inject-reads.txt")
n = int(counter.read_text()) if counter.exists() else 0
if req["operation"] == "read":
    n += 1
    counter.write_text(str(n))
    if n == 3:
        with Path({str(self.ledger)!r}).open("a") as fh:
            fh.write(json.dumps({finding_row!r}) + "\\n")
    st = "pending" if n < 3 else "passed"
    print(json.dumps({{**state, "checks": [{{"name": "CI", "status": st, "required": True}}]}}))
elif req["operation"] == "status":
    print(json.dumps({{"status": "not admitted"}}))
elif req["operation"] == "queue":
    Path("wait-should-not-enqueue").write_text("queued")
""")
        wait_inject.chmod(0o700)
        prev_env = self.env
        self.env = {
            **prev_env,
            "AO_WAIT_CHECKS_BASE_SECONDS": "0.01",
            "AO_WAIT_CHECKS_MAX_SECONDS": "0.02",
            "AO_WAIT_CHECKS_BUDGET_SECONDS": "5",
        }
        try:
            out = self.cli(
                "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                "--adapter", str(wait_inject), "--target", self.ref, "--operation", "merge", "--wait-checks", rc=3,
            )
        finally:
            self.env = prev_env
        self.assertIn("held:", out)
        self.assertFalse((self.root / "wait-should-not-enqueue").exists())

    def test_b1_concurrent_cap_decision_during_read_holds_enqueue(self):
        self._enable_status()
        self.set_forge(merge_queue=True)
        cap_row = {
            "event": "review-cap",
            "repo": "example",
            "ref": self.ref,
            "decision": "close-and-redesign",
            "base": self.base,
            "head": self.head,
        }
        inject_cap = self.root / "inject-cap-adapter"
        inject_cap.write_text(f"#!{sys.executable}\n" + f"""
import json, sys
from pathlib import Path
req = json.load(sys.stdin)
state = json.loads(Path("forge.json").read_text())
counter = Path("cap-reads.txt")
n = int(counter.read_text()) if counter.exists() else 0
if req["operation"] == "read":
    n += 1
    counter.write_text(str(n))
    if n == 2:
        with Path({str(self.ledger)!r}).open("a") as fh:
            fh.write(json.dumps({cap_row!r}) + "\\n")
    print(json.dumps(state))
elif req["operation"] == "status":
    print(json.dumps({{"status": "not admitted"}}))
elif req["operation"] == "queue":
    Path("cap-should-not-enqueue").write_text("queued")
""")
        inject_cap.chmod(0o700)
        out = self.cli(
            "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
            "--adapter", str(inject_cap), "--target", self.ref, "--operation", "merge", rc=3,
        )
        self.assertIn("held:", out)
        self.assertFalse((self.root / "cap-should-not-enqueue").exists())

    def test_b1_concurrent_non_invalidating_resolution_still_allows_enqueue(self):
        self._enable_status()
        self.set_forge(merge_queue=True)
        existing_review = next(
            row for row in map(json.loads, self.ledger.read_text().splitlines())
            if row.get("event") == "review-round"
        )
        clean_row = {
            **existing_review,
            "run_id": "concurrent-clean",
            "result": "clean",
        }
        clean_row.pop("idempotency_key", None)
        inject_clean = self.root / "inject-clean-adapter"
        inject_clean.write_text(f"#!{sys.executable}\n" + f"""
import json, sys
from pathlib import Path
req = json.load(sys.stdin)
state = json.loads(Path("forge.json").read_text())
counter = Path("clean-reads.txt")
n = int(counter.read_text()) if counter.exists() else 0
if req["operation"] == "read":
    n += 1
    counter.write_text(str(n))
    if n == 2:
        with Path({str(self.ledger)!r}).open("a") as fh:
            fh.write(json.dumps({clean_row!r}) + "\\n")
    print(json.dumps(state))
elif req["operation"] == "status":
    print(json.dumps({{"status": "not admitted"}}))
elif req["operation"] == "queue":
    Path("clean-enqueued").write_text("queued")
""")
        inject_clean.chmod(0o700)
        out = self.cli(
            "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
            "--adapter", str(inject_clean), "--target", self.ref, "--operation", "merge",
        )
        self.assertEqual(out.splitlines()[-1], "queued")
        self.assertTrue((self.root / "clean-enqueued").exists())

    def test_b2_receipt_missing_or_empty_policy_blob_oid_fails_closed_on_moved_base(self):
        self.set_forge(merge_queue=True)
        self.prepare()
        m2 = self._advance_main(self.target["base"])
        self.set_forge(merge_queue=True, base=m2)
        original = json.loads(self.receipt.read_text())
        for mutated in (
            {k: v for k, v in original.items() if k != "policy_blob_oid"},
            {**original, "policy_blob_oid": ""},
            {**original, "policy_blob_oid": "not-a-sha256"},
        ):
            with self.subTest(oid=mutated.get("policy_blob_oid")):
                self.receipt.write_text(json.dumps(mutated) + "\n")
                out = self.execute("merge", rc=3)
                self.assertIn("hold landing", out)
                self.assertEqual(self.operations().count("queue"), 0)

    def test_b3_receipt_binds_linked_issues_same_and_moved_base(self):
        self.set_forge(merge_queue=True, linked_issues=[])
        self.prepare()
        added_issue = ["forge.example/team/example#9"]
        self.set_forge(merge_queue=True, linked_issues=added_issue)
        out_same = self.execute("merge", rc=3)
        self.assertIn("hold landing", out_same)
        m2 = self._advance_main(self.target["base"])
        self.set_forge(merge_queue=True, base=m2, linked_issues=added_issue)
        out_moved = self.execute("merge", rc=3)
        self.assertIn("hold landing", out_moved)
        self.assertEqual(self.operations().count("queue"), 0)

    def test_b3_github_receipt_binds_closing_issues(self):
        self.install_github_double()
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head))
        self.github_gate("--write-receipt", str(self.receipt))
        receipt = json.loads(self.receipt.read_text())
        self.assertEqual(receipt.get("linked_issues"), [])
        self.set_forge(
            pr_base=self.base,
            queue={"id": "Q"},
            status=_status_payload(self.head, issues=("forge.example/team/example#9",)),
        )
        out = self.github_gate("--receipt", str(self.receipt), "--operation", "merge", rc=3)
        self.assertIn("hold landing", out)
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 0)

    def test_b4_github_graphql_detects_rest_to_graphql_rewrite_and_omitted_fields(self):
        self.install_github_double()
        m1 = self.target["base"]
        m2_policy = self._advance_main(
            m1,
            filename=".agents/orchestration.md",
            content=self.base_policy() + "- High risk: index.txt\n",
        )
        self.set_forge(
            pr_base=self.base,
            queue={"id": "Q"},
            status=_status_payload(self.head),
            graphql_base_override=m2_policy,
        )
        self.assertIn("held:", self.github_gate("--operation", "merge", rc=3))
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 0)
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
                       omit_policy_blobs=True)
        self.assertIn("held:", self.github_gate("--operation", "merge", rc=3))
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 0)
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
                       omit_base_ref=True)
        self.assertIn("held:", self.github_gate("--operation", "merge", rc=3))
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 0)

    def test_b4_symlink_policy_file_mode_120000_fails_closed(self):
        landing_base = orch._sibling_module("orch_landing_base")
        m1 = self.target["base"]
        self.git("checkout", "--quiet", "--detach", m1)
        os.symlink(".agents/orchestration.md", self.checkout / "AGENTS.md")
        self.git("add", "AGENTS.md")
        self.git("commit", "--quiet", "-m", "symlink AGENTS.md")
        sym_tip = self.git("rev-parse", "HEAD")
        self.git("checkout", "--quiet", "--detach", self.head)
        self.assertIsNone(landing_base.policy_blob_oid_local(orch, str(self.checkout), sym_tip))
        ok, reason = landing_base.is_base_invariant(
            orch, str(self.checkout),
            old_tip=m1, new_tip=sym_tip, head=self.head, reviewed_base=self.base,
            expected_policy_blob=landing_base.policy_blob_oid_local(orch, str(self.checkout), m1),
        )
        self.assertFalse(ok)
        self.assertIn("policy blob", reason)

    def test_b5_concurrent_same_target_with_lagging_status_enqueues_once(self):
        self._enable_status()
        lag_adapter = self.root / "lag-adapter"
        lag_adapter.write_text(f"#!{sys.executable}\n" + """
import json, sys, time
from pathlib import Path
req = json.load(sys.stdin)
state = json.loads(Path("forge.json").read_text())
if req["operation"] == "read":
    print(json.dumps(state))
elif req["operation"] == "status":
    print(json.dumps({"status": "not admitted"}))
elif req["operation"] == "queue":
    with Path("lag-queues.txt").open("a") as fh:
        fh.write("queued\\n")
    time.sleep(0.15)
""")
        lag_adapter.chmod(0o700)
        self.set_forge(merge_queue=True)

        def run_same():
            return run_cli(
                str(Path(orch.__file__).with_name("orch.py")),
                "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                "--adapter", str(lag_adapter), "--target", self.ref, "--operation", "merge",
                "--ledger", str(self.ledger), "--assets", self.env["AGENT_ORCHESTRATION_ASSETS"], "--catalog", str(self.catalog),
                cwd=self.root, env=self.env, capture_output=True, text=True, timeout=PROCESS_HANG_TIMEOUT,
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(run_same)
            f2 = pool.submit(run_same)
            r1, r2 = f1.result(timeout=PROCESS_HANG_TIMEOUT), f2.result(timeout=PROCESS_HANG_TIMEOUT)
        self.assertEqual(r1.returncode, 0, r1.stdout + r1.stderr)
        self.assertEqual(r2.returncode, 0, r2.stdout + r2.stderr)
        queue_count = len((self.root / "lag-queues.txt").read_text().splitlines())
        self.assertEqual(queue_count, 1, f"expected at most 1 enqueue under lagging status, got {queue_count}")

    def test_b5_lost_mutation_response_reconciles_without_duplicate_enqueue(self):
        self._enable_status()
        status_mode = self.root / "lost-status-mode.txt"
        status_mode.write_text("not_admitted")
        lost_adapter = self.root / "lost-once-adapter"
        lost_adapter.write_text(f"#!{sys.executable}\n" + f"""
import json, sys
from pathlib import Path
req = json.load(sys.stdin)
state = json.loads(Path("forge.json").read_text())
mode = Path({str(status_mode)!r}).read_text().strip()
if req["operation"] == "read":
    print(json.dumps(state))
elif req["operation"] == "status":
    if mode == "fail":
        sys.exit(1)
    if mode == "pending":
        print(json.dumps({{"status": "pending", "head": state["head"], "base_ref": state["base_ref"]}}))
    else:
        print(json.dumps({{"status": "not admitted"}}))
elif req["operation"] == "queue":
    with Path("lost-queues.txt").open("a") as fh:
        fh.write("attempt\\n")
    Path({str(status_mode)!r}).write_text("fail")
    print("HTTP/1.1 502 Bad Gateway", file=sys.stderr)
    sys.exit(1)
""")
        lost_adapter.chmod(0o700)
        self.set_forge(merge_queue=True)
        args = (
            "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
            "--adapter", str(lost_adapter), "--target", self.ref, "--operation", "merge",
        )
        out1 = self.cli(*args, rc=3)
        self.assertIn("queue outcome unknown", out1)
        self.cli(*args, rc=3)
        self.assertEqual(len((self.root / "lost-queues.txt").read_text().splitlines()), 1)
        status_mode.write_text("pending")
        out3 = self.cli(*args)
        self.assertEqual(out3.splitlines()[-1], "queued")
        self.assertEqual(len((self.root / "lost-queues.txt").read_text().splitlines()), 1)

    def test_b6_is_pending_checks_rejection_strict_negative_cases(self):
        landing = orch._sibling_module("orch_landing")
        positives = (
            subprocess.CalledProcessError(1, "adapter", "", "HTTP/1.1 422 Unprocessable Entity: Required status check CI is pending"),
            ValueError("Required status checks are expected — waiting for status"),
        )
        for exc in positives:
            with self.subTest(positive=str(exc)):
                self.assertTrue(landing.is_pending_checks_rejection(exc, known_pending=("CI",)))
        negatives = (
            subprocess.CalledProcessError(1, "adapter", "", "HTTP/1.1 403 Forbidden: merge queue access denied"),
            subprocess.CalledProcessError(1, "adapter", "", "HTTP/1.1 409 Conflict: pull request is not mergeable"),
            subprocess.CalledProcessError(1, "adapter", "", "HTTP/1.1 422 Unprocessable Entity: Required status check CI failed"),
            subprocess.CalledProcessError(1, "adapter", "", "HTTP/1.1 422 Unprocessable Entity: Required status check"),
            subprocess.CalledProcessError(1, "adapter", "", "HTTP/1.1 503 Service Unavailable: required status check CI is pending"),
            subprocess.CalledProcessError(
                1, "gh",
                json.dumps({"data": {"enqueuePullRequest": {"mergeQueueEntry": {"id": "E"}}},
                            "errors": [{"message": "Required status check CI is pending"}]}),
                "",
            ),
            ValueError("merge queue access denied"),
            ValueError("Required status check CI failed"),
        )
        for exc in negatives:
            with self.subTest(negative=str(exc)):
                self.assertFalse(landing.is_pending_checks_rejection(exc, known_pending=("CI",)))

    def test_b7_wait_checks_budget_bounds_lock_subprocess_and_post_sleep(self):
        self._enable_status()
        slow_poll = self.root / "hang-poll-adapter"
        slow_poll.write_text(f"#!{sys.executable}\n" + """
import json, sys, time
from pathlib import Path
req = json.load(sys.stdin)
state = json.loads(Path("forge.json").read_text())
counter = Path("hang-reads.txt")
n = int(counter.read_text()) if counter.exists() else 0
if req["operation"] == "read":
    n += 1
    counter.write_text(str(n))
    if n >= 3:
        time.sleep(2.0)
    print(json.dumps({**state, "checks": [{"name": "CI", "status": "pending", "required": True}]}))
elif req["operation"] == "status":
    print(json.dumps({"status": "not admitted"}))
""")
        slow_poll.chmod(0o700)
        self.set_forge(merge_queue=True)
        prev_env = self.env
        self.env = {
            **prev_env,
            "AO_WAIT_CHECKS_BASE_SECONDS": "0.15",
            "AO_WAIT_CHECKS_MAX_SECONDS": "0.15",
            "AO_WAIT_CHECKS_BUDGET_SECONDS": "0.10",
        }
        try:
            t0 = time.monotonic()
            out = self.cli(
                "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                "--adapter", str(slow_poll), "--target", self.ref, "--operation", "merge", "--wait-checks", rc=3,
            )
            elapsed = time.monotonic() - t0
        finally:
            self.env = prev_env
        self.assertIn("held:", out)
        self.assertLess(elapsed, 1.5, f"wait-checks exceeded budget: {elapsed:.2f}s")
        self.assertLessEqual(int((self.root / "hang-reads.txt").read_text()), 2)

    def test_b7_wait_checks_bounds_per_target_lock_wait(self):
        self._enable_status()
        self.set_forge(merge_queue=True)
        landing_base = orch._sibling_module("orch_landing_base")
        lock_file = landing_base.target_lock_path(str(self.ledger), self.ref)
        self.assertTrue(lock_file.endswith(".lock.sqlite"), lock_file)
        prev_env = self.env
        self.env = {
            **prev_env,
            "AO_WAIT_CHECKS_BASE_SECONDS": "0.05",
            "AO_WAIT_CHECKS_MAX_SECONDS": "0.05",
            "AO_WAIT_CHECKS_BUDGET_SECONDS": "0.15",
        }
        try:
            with orch._sqlite_lock(lock_file):
                t0 = time.monotonic()
                out = self.cli(
                    "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                    "--adapter", str(self.adapter), "--target", self.ref, "--operation", "merge", "--wait-checks", rc=3,
                )
                elapsed = time.monotonic() - t0
        finally:
            self.env = prev_env
        self.assertIn("held:", out)
        self.assertLess(elapsed, 1.5, f"lock wait exceeded --wait-checks budget: {elapsed:.2f}s")

    def test_r2_1_finding_during_github_blob_query_holds_one_call_and_receipt(self):
        self.install_github_double()
        existing_review = next(
            row for row in map(json.loads, self.ledger.read_text().splitlines())
            if row.get("event") == "review-round"
        )
        finding_row = {
            **existing_review,
            "run_id": "later-blob-finding",
            "result": "findings",
            "finding_classes": {"other": 1},
        }
        finding_row.pop("idempotency_key", None)
        ledger_backup = self.ledger.read_bytes()

        self.set_forge(
            pr_base=self.base,
            queue={"id": "Q"},
            status=_status_payload(self.head),
            blob_query_append_ledger={"path": str(self.ledger), "row": finding_row},
        )
        out_once = self.github_gate("--operation", "merge", rc=3)
        self.assertIn("held:", out_once)
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 0)

        self.ledger.write_bytes(ledger_backup)
        self.github_calls.unlink(missing_ok=True)
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head))
        self.github_gate("--write-receipt", str(self.receipt))
        self.set_forge(
            pr_base=self.base,
            queue={"id": "Q"},
            status=_status_payload(self.head),
            blob_query_append_ledger={"path": str(self.ledger), "row": finding_row},
        )
        out_receipt = self.github_gate("--receipt", str(self.receipt), "--operation", "merge", rc=3)
        self.assertIn("hold landing", out_receipt)
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 0)

    def test_r2_1_recheck_loops_when_writer_appends_during_revalidation(self):
        landing_base = orch._sibling_module("orch_landing_base")
        store = orch._ledger.backend(str(self.ledger))
        def note(seq):
            with self.ledger.open("a") as fh:
                fh.write(json.dumps({"event": "note", "seq": seq}) + "\n")
        rev1 = landing_base.ledger_revision(store)
        note(1)
        calls = []
        def rev_fn1():
            calls.append(len(calls) + 1)
            if len(calls) == 1:
                note(2)
                return None
            return 3
        ns = argparse.Namespace(_landing_evidence_revision=rev1, _revalidate_ledger_decision=rev_fn1)
        self.assertEqual(landing_base.recheck_ledger_before_execution(orch, ns, str(self.ledger)), 3)
        self.assertEqual(calls, [1, 2])
        appended, calls2, rev2 = [], [], landing_base.ledger_revision(store)
        note(3)
        def rev_fn2():
            calls2.append(len(calls2) + 1)
            if len(calls2) == 1:
                note(4)
            return None
        ns2 = argparse.Namespace(_landing_evidence_revision=rev2, _revalidate_ledger_decision=rev_fn2)
        self.assertIsNone(landing_base.recheck_ledger_before_execution(
            orch, ns2, str(self.ledger), on_stable=lambda: appended.append(landing_base.ledger_revision(store))))
        self.assertEqual(calls2, [1, 2])
        self.assertEqual(appended, [landing_base.ledger_revision(store)])

    def test_r2_2_incomplete_graphql_responses_fail_closed(self):
        landing_base = orch._sibling_module("orch_landing_base")
        for bad_blob in ({"oid": "a" * 40}, {"__typename": "Tree", "oid": "a" * 40}):
            with self.subTest(bad_blob=bad_blob):
                complete, digest = landing_base.policy_blob_oid_from_graphql(
                    {"orchestrationBlob": bad_blob, "agentsBlob": None}
                )
                self.assertTrue(complete)
                self.assertIsNone(digest)

        self.install_github_double()
        self.set_forge(
            pr_base=self.base,
            queue={"id": "Q"},
            status=_status_payload(self.head),
            omit_closing_page_info=True,
        )
        self.assertIn("held:", self.github_gate("--operation", "merge", rc=3))
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 0)
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
                       policy_blobs_override={"orchestrationBlob": {"oid": "a" * 40}, "agentsBlob": None})
        self.assertIn("held:", self.github_gate("--operation", "merge", rc=3))
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 0)
        self.set_base_policy(self.base_policy() + '- Merged-result check: ["true"]\n')
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head), omit_base_ref=True)
        self.assertIn("held:", self.github_gate("--operation", "merge", rc=3))
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 0)

    def test_r2_3_lost_502_with_lagging_not_admitted_never_duplicates_enqueue(self):
        self._enable_status()
        lag_lost = self.root / "lag-lost-adapter"
        lag_lost.write_text(f"#!{sys.executable}\n" + """
import json, sys
from pathlib import Path
req = json.load(sys.stdin)
state = json.loads(Path("forge.json").read_text())
if req["operation"] == "read":
    print(json.dumps(state))
elif req["operation"] == "status":
    print(json.dumps({"status": "not admitted"}))
elif req["operation"] == "queue":
    with Path("lag-lost-queues.txt").open("a") as fh:
        fh.write("attempt\\n")
    print("HTTP/1.1 502 Bad Gateway", file=sys.stderr)
    sys.exit(1)
""")
        lag_lost.chmod(0o700)
        self.set_forge(merge_queue=True)
        args = (
            "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
            "--adapter", str(lag_lost), "--target", self.ref, "--operation", "merge",
        )
        self.cli(*args, rc=3)
        out2 = self.cli(*args, rc=3)
        self.assertIn("queue outcome unknown", out2)
        self.assertEqual(len((self.root / "lag-lost-queues.txt").read_text().splitlines()), 1)

        self.install_github_double()
        self.set_forge(
            pr_base=self.base,
            queue={"id": "Q"},
            status=_status_payload(self.head),
            lost_response="not admitted",
        )
        self.github_gate("--operation", "merge", rc=3)
        out_gh2 = self.github_gate("--operation", "merge", rc=3)
        self.assertIn("queue outcome unknown", out_gh2)
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_r2_4_is_pending_checks_rejection_cross_channel_negatives(self):
        landing = orch._sibling_module("orch_landing")
        negatives = (
            ValueError("HTTP 403 Required status check CI pending"),
            ValueError("optional status check is pending"),
            subprocess.CalledProcessError(
                1, "gh",
                json.dumps({"data": {"enqueuePullRequest": {"id": "E"}},
                            "errors": [{"message": "Required status check is pending"}]}),
                "HTTP 422 Required status check is pending",
            ),
        )
        for exc in negatives:
            with self.subTest(negative=repr(exc)):
                self.assertFalse(landing.is_pending_checks_rejection(exc, known_pending=("CI",)))

    def test_r2_5_global_deadline_bounds_github_blob_query_and_mutation(self):
        self.install_github_double()
        self.set_forge(
            pr_base=self.base,
            queue={"id": "Q"},
            status=_status_payload(self.head),
            blob_query_delay=0.28,
            enqueue_delay=0.32,
        )
        prev_env = self.env
        self.env = {
            **prev_env,
            "AO_WAIT_CHECKS_BASE_SECONDS": "0.10",
            "AO_WAIT_CHECKS_MAX_SECONDS": "0.10",
            "AO_WAIT_CHECKS_BUDGET_SECONDS": "0.45",
        }
        try:
            t0 = time.monotonic()
            out = self.github_gate("--operation", "merge", "--wait-checks", rc=3)
            elapsed = time.monotonic() - t0
        finally:
            self.env = prev_env
        self.assertIn("held:", out)
        self.assertNotIn("queued", out.splitlines()[-1])
        self.assertLess(elapsed, 0.9, f"global --wait-checks budget exceeded: {elapsed:.2f}s")

    def test_r3_1a_merged_result_rejects_invalid_policy_blob_typename(self):
        self.install_github_double()
        self.set_base_policy(self.base_policy() + '- Merged-result check: ["true"]\n')
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
                       policy_blobs_override={"orchestrationBlob": {"oid": "a" * 40}, "agentsBlob": None})
        out = self.github_gate("--operation", "merge", rc=3)
        self.assertIn("held:", out)
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 0)

    def test_r3_1b_before_enqueue_requires_checks_page_info_and_handles_last_page(self):
        self.install_github_double()
        self.set_base_policy(self.base_policy() + "- Merge-queue-checks: before-enqueue\n")
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
                       omit_checks_page_info=True)
        out = self.github_gate("--operation", "merge", rc=3)
        self.assertIn("held:", out)
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 0)
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
                       required_checks=[{"name": "Lint", "conclusion": "SUCCESS", "isRequired": True}],
                       required_checks_next=[{"name": "Build", "conclusion": "SUCCESS", "isRequired": True}])
        self.assertEqual(self.github_gate("--operation", "merge").splitlines()[-1], "queued")

    def test_r3_2_retry_removed_without_live_event_keeps_pending(self):
        self.install_github_double()
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
                       lost_response="not admitted")
        self.github_gate("--operation", "merge", rc=3)
        out = self.github_gate("--operation", "merge", "--retry-removed", "R1", rc=3)
        self.assertIn("queue outcome unknown", out)
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)
        landing_base = orch._sibling_module("orch_landing_base")
        markers = list(self.ledger.parent.glob("land-attempt.*.json"))
        self.assertEqual(len(markers), 1)
        self.assertEqual(landing_base.read_attempt_marker(orch, markers[0]).get("state"), "pending")

    def _assert_single_pending_unknown(self, out_fn):
        self.github_calls.unlink(missing_ok=True)
        for p in self.ledger.parent.glob("land-attempt.*.json"):
            p.unlink()
        self.assertIn("queue outcome unknown", out_fn())
        markers = list(self.ledger.parent.glob("land-attempt.*.json"))
        self.assertEqual([json.loads(p.read_text()).get("state") for p in markers], ["pending"])
        self.assertIn("queue outcome unknown", out_fn())
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_r3_3_uncertain_json_and_contradictory_channels_keep_pending(self):
        self.install_github_double()
        for label, extra in (
            ("truncated", {"enqueue_raw_stdout": "{", "enqueue_rc": 0}),
            ("contradictory", {"enqueue_stdout": "HTTP 502", "enqueue_stderr": "HTTP 422 rejected", "enqueue_rc": 1}),
        ):
            with self.subTest(case=label):
                self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head), **extra)
                self._assert_single_pending_unknown(lambda: self.github_gate("--operation", "merge", rc=3))

    def test_r3_4_is_pending_checks_rejection_rejects_ambiguous_wording(self):
        landing = orch._sibling_module("orch_landing")
        for msg in ("Expected — Waiting for status", "Required checks passed. Waiting for approval",
                    "Required check is not pending", "Not a required check. Deployment pending"):
            with self.subTest(msg=msg):
                self.assertFalse(landing.is_pending_checks_rejection(ValueError(msg)))

    def test_r3_5a_wait_checks_deadline_bounds_merged_result_check(self):
        self.install_github_double()
        tip = self.set_base_policy(self.base_policy() + '- Merged-result check: ["sleep", "4"]\n')
        self.set_forge(base=tip, pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head))
        prev_env = self.env
        self.env = {**prev_env, "AO_WAIT_CHECKS_BASE_SECONDS": "0.05",
                    "AO_WAIT_CHECKS_MAX_SECONDS": "0.05", "AO_WAIT_CHECKS_BUDGET_SECONDS": "2.0"}
        try:
            t0 = time.monotonic()
            out = self.github_gate("--operation", "merge", "--wait-checks", rc=3)
            elapsed = time.monotonic() - t0
        finally:
            self.env = prev_env
        self.assertIn("held:", out)
        self.assertLess(elapsed, 3.5, f"Merged-result check exceeded deadline: {elapsed:.2f}s")
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 0)

    def test_r3_5b_timeout_inside_mutation_preserves_pending_and_blocks_duplicate(self):
        self.install_github_double()
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
                       blob_query_delay=0.05, enqueue_delay=3.0)
        once = orch._sibling_module("orch_landing_once")
        overrides = {"PATH": self.env["PATH"], "AO_WAIT_CHECKS_BUDGET_SECONDS": "1.5",
                     "AO_WAIT_CHECKS_BASE_SECONDS": "0.05", "AO_WAIT_CHECKS_MAX_SECONDS": "0.05"}
        saved_env = {k: os.environ.get(k) for k in overrides}
        os.environ.update(overrides)
        cwd = os.getcwd()
        os.chdir(self.root)
        try:
            args = argparse.Namespace(
                repo=str(self.checkout), repo_name="example", ref=self.ref, target=self.ref, adapter="github",
                operation="merge", risk="high", base=self.base, head=self.head, ledger=str(self.ledger),
                assets=self.env["AGENT_ORCHESTRATION_ASSETS"], catalog=str(self.catalog), merge_method="squash",
                forge_state=None, receipt=None, write_receipt=None, retry_removed=None, wait_checks=True,
                queue_confirmation=None, _admission_path=str(self.ledger.parent / "adm.json"),
                _linked_issues=(), _wait_checks_deadline=time.monotonic() + 1.5)
            current = {"repo": "forge.example/team/example", "target": self.ref, "base": self.target["base"],
                       "base_ref": "main", "head": self.head, "draft": False, "linked_issues": []}
            gate = type("G", (), {"inputs": None, "hold": staticmethod(lambda *a, **k: 3), "passed": staticmethod(lambda: None)})()
            rc1 = once._execute_one_call(orch, args, current, True, None, gate)
        finally:
            os.chdir(cwd)
            for k, v in saved_env.items():
                os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
        self.assertEqual(rc1, 3)
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1, "timeout must fire inside mutation")
        markers = list(self.ledger.parent.glob("land-attempt.*.json"))
        self.assertEqual([json.loads(p.read_text()).get("state") for p in markers], ["pending"])
        self.assertIn("queue outcome unknown", self.github_gate("--operation", "merge", rc=3))
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)


if __name__ == "__main__":
    unittest.main()
