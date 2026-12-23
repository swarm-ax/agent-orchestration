"""Red-to-green regressions for #1322 / #1353 enqueue_rc=0 duplicate-key and line-separator checks."""

import json
import os
from pathlib import Path
import subprocess
import unittest

from tests._isolation import isolate_module
from tests._landing_adapter_fixture import LandingAdapterFixture
from tests._landing_lock_holder import land_while_held
from tests._orch_test_support import orch
from tests.test_landing_adapter_github import GitHubDoubleMixin

setUpModule = isolate_module

_SEPARATORS = ("\x1c", "\x1d", "\x1e", "\x0b", "\x0c", "\x85", "\u2028", "\u2029", "\r", "\n")


def _status_payload(head):
    return {
        "headRefOid": head,
        "baseRefName": "main",
        "merged": False,
        "closed": False,
        "mergeQueueEntry": None,
        "timelineItems": {"nodes": []},
        "closingIssuesReferences": {
            "nodes": [],
            "pageInfo": {"hasNextPage": False, "endCursor": None},
        },
    }


class Landing1322PendingRc0Tests(GitHubDoubleMixin, LandingAdapterFixture, unittest.TestCase):
    def _clear_attempt_markers(self):
        self.github_calls.unlink(missing_ok=True)
        for path in self.ledger.parent.glob("land-attempt.*.json"):
            path.unlink()

    def _marker_states(self):
        return [json.loads(p.read_text()).get("state") for p in self.ledger.parent.glob("land-attempt.*.json")]

    def _run_wait_checks(self, *, rc=3, **forge_kwargs):
        prev_env = self.env
        self._clear_attempt_markers()
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head), **forge_kwargs)
        self.env = {
            **prev_env,
            "AO_WAIT_CHECKS_BASE_SECONDS": "0.05",
            "AO_WAIT_CHECKS_MAX_SECONDS": "0.05",
            "AO_WAIT_CHECKS_BUDGET_SECONDS": "4",
        }
        try:
            return self.github_gate("--operation", "merge", "--wait-checks", rc=rc)
        finally:
            self.env = prev_env

    def test_case1_dup_data_pending_error_keeps_pending_and_one_mutation(self):
        body = '{"data":{"enqueuePullRequest":{"id":"Q"}},"data":null,"errors":[{"message":"Required checks are pending"}]}'
        self.install_github_double()

        self._clear_attempt_markers()
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
                       enqueue_stdout=body, enqueue_stderr="", enqueue_rc=0)
        out1 = self.github_gate("--operation", "merge", rc=3)
        self.assertIn("queue outcome unknown", out1)
        self.assertEqual(self._marker_states(), ["pending"])
        out2 = self.github_gate("--operation", "merge", rc=3)
        self.assertIn("queue outcome unknown", out2)
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

        out_wait = self._run_wait_checks(enqueue_stdout=body, enqueue_stderr="", enqueue_rc=0, rc=3)
        self.assertIn("queue outcome unknown", out_wait)
        self.assertEqual(self._marker_states(), ["pending"])
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_case2_dup_data_null_then_entry_does_not_admit(self):
        body = '{"data":null,"data":{"enqueuePullRequest":{"mergeQueueEntry":{"id":"Q"}}}}'
        self.install_github_double()
        self._clear_attempt_markers()
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
                       enqueue_stdout=body, enqueue_stderr="", enqueue_rc=0)
        out = self.github_gate("--operation", "merge", rc=3)
        self.assertIn("queue outcome unknown", out)
        self.assertNotIn("queued", out)
        self.assertNotIn("admitted", out)
        self.assertEqual(self._marker_states(), ["pending"])
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_case3_dup_nested_keys_return_unknown_and_one_mutation(self):
        cases = (
            ("dup_enqueue_pull_request", '{"data":{"enqueuePullRequest":{"id":"Q"},"enqueuePullRequest":null},"errors":[{"message":"Required checks are pending"}]}'),
            ("dup_errors", '{"data":null,"errors":[{"message":"Forbidden"}],"errors":[{"message":"Required checks are pending"}]}'),
            ("dup_message", '{"data":null,"errors":[{"message":"Forbidden","message":"Required checks are pending"}]}'),
            ("dup_extensions", '{"data":null,"errors":[{"message":"Required checks are pending","extensions":{"a":1,"a":2}}]}'),
        )
        self.install_github_double()
        for label, body in cases:
            with self.subTest(label=label):
                out = self._run_wait_checks(enqueue_stdout=body, enqueue_stderr="", enqueue_rc=0, rc=3)
                self.assertIn("queue outcome unknown", out)
                self.assertEqual(self._marker_states(), ["pending"])
                self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_case4_all_line_separators_in_graphql_error_do_not_retry(self):
        self.install_github_double()
        for sep in _SEPARATORS:
            body = json.dumps({"data": None, "errors": [{"message": f"Required checks{sep}are pending"}]})
            with self.subTest(sep=repr(sep)):
                out = self._run_wait_checks(enqueue_stdout=body, enqueue_stderr="", enqueue_rc=0, rc=3)
                self.assertIn("queue outcome unknown", out)
                self.assertEqual(self._marker_states(), ["pending"])
                self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_case5_control_clean_single_line_pending_retries(self):
        body = json.dumps({"data": None, "errors": [{"message": "Required checks are pending"}]})
        self.install_github_double()
        out = self._run_wait_checks(enqueue_stdout=body, enqueue_stderr="", enqueue_rc=0, rc=0)
        self.assertIn("queued", out)
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 2)

    def test_unit_dup_key_and_malformed_graphql_errors_fail_closed(self):
        landing = orch._sibling_module("orch_landing")
        dup_out = '{"data":{"enqueuePullRequest":{"id":"Q"}},"data":null}'
        orig_run = landing.subprocess.run

        def fake_gh(*args, **kwargs):
            return subprocess.CompletedProcess(args[0], 0, stdout=dup_out, stderr="")

        def fake_check_dup(*args, **kwargs):
            return subprocess.CompletedProcess(args[0], 0, stdout='{"headRefOid":"' + "a" * 40 + '","headRefOid":"' + "b" * 40 + '","statusCheckRollup":[]}', stderr="")

        try:
            landing.subprocess.run = fake_gh
            with self.assertRaises(landing._DupKeyError):
                landing._gh("forge.example", "graphql", "-f", "query=x")
            # Directly verify malformed GraphQL error entries raise QueueOutcomeUnknown.
            for payload in (
                {"data": None, "errors": ["not-a-dict"]},
                {"data": None, "errors": [{"message": "Required checks are pending"}, "not-a-dict"]},
                {"data": None, "errors": [{"message": 123}]},
                {"data": None, "errors": [{"message": ""}]},
                {"data": None, "errors": [{"message": "   "}]},
                {"data": None, "errors": [{"message": "\x1b[31m\x1b[0m"}]},
                {"data": None, "errors": "not-a-list"},
            ):
                landing.subprocess.run = lambda *a, _p=payload, **k: subprocess.CompletedProcess(
                    a[0], 0, stdout=json.dumps(_p), stderr=""
                )
                with self.subTest(payload=payload):
                    with self.assertRaises(landing.QueueOutcomeUnknown):
                        landing._graphql("forge.example", "mutation { x }", expose_errors=True)
            landing.subprocess.run = fake_check_dup
            item = type("Item", (), {"item_id": "7", "repo": "team/example"})()
            checks, err = landing.github_check_evidence(item, "b" * 40)
            self.assertEqual((checks, err), ([], "invalid gh check response"))
        finally:
            landing.subprocess.run = orig_run

    def test_unit_enqueue_dup_key_raises_unknown_even_without_one_call(self):
        landing = orch._sibling_module("orch_landing")
        orig_status = landing._github_status
        orig_run = landing.subprocess.run
        try:
            landing._github_status = lambda *a, **k: {
                "status": "not admitted",
                "base_tip_oid": self.base,
                "policy_blob_present": True,
                "policy_blob_oid": "1" * 64,
                "pending_checks": [],
                "failed_checks": [],
            }
            landing.subprocess.run = lambda *a, **k: subprocess.CompletedProcess(
                a[0], 0, stdout='{"data":null,"data":{"enqueuePullRequest":{"mergeQueueEntry":{"id":"Q"}}}}', stderr=""
            )
            with self.assertRaises(landing.QueueOutcomeUnknown):
                landing._enqueue(
                    "forge.example", "team/example", "7",
                    {"expected_base": self.base, "expected_head": self.head, "expected_base_ref": "main", "one_call": False},
                    "PR_7",
                )
        finally:
            landing._github_status = orig_status
            landing.subprocess.run = orig_run

    def test_r1_f1_receipt_flow_preserves_pending_and_blocks_repeat_mutation(self):
        bodies = (
            ("null_then_entry", '{"data":null,"data":{"enqueuePullRequest":{"mergeQueueEntry":{"id":"Q"}}}}'),
            ("entry_then_null", '{"data":{"enqueuePullRequest":{"mergeQueueEntry":{"id":"Q"}}},"data":null}'),
        )
        self.install_github_double()
        for label, body in bodies:
            for extra in ((), ("--wait-checks",)):
                with self.subTest(label=label, extra=extra):
                    self._clear_attempt_markers()
                    self.receipt.unlink(missing_ok=True)
                    self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
                                   enqueue_stdout=body, enqueue_stderr="", enqueue_rc=0)
                    self.github_gate("--write-receipt", str(self.receipt))
                    out1 = self.github_gate("--receipt", str(self.receipt), "--operation", "merge", *extra, rc=3)
                    self.assertIn("queue outcome unknown", out1)
                    self.assertNotIn("queued", out1)
                    self.assertEqual(json.loads(self.receipt.read_text())["decision"], "land")
                    self.assertEqual(self._marker_states(), ["pending"])
                    self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

                    out2 = self.github_gate("--receipt", str(self.receipt), "--operation", "merge", *extra, rc=3)
                    self.assertIn("queue outcome unknown", out2)
                    self.assertNotIn("queued", out2)
                    self.assertEqual(self._marker_states(), ["pending"])
                    self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_r1_f2_empty_or_false_errors_key_fails_closed(self):
        self.install_github_double()
        for errors_val in ([], False, None):
            body = json.dumps({"data": {"enqueuePullRequest": {"mergeQueueEntry": {"id": "Q"}}}, "errors": errors_val})
            with self.subTest(errors=errors_val):
                out = self._run_wait_checks(enqueue_stdout=body, enqueue_stderr="", enqueue_rc=0, rc=3)
                self.assertIn("queue outcome unknown", out)
                self.assertNotIn("queued", out)
                self.assertNotIn("admitted", out)
                self.assertEqual(self._marker_states(), ["pending"])
                self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)
        clean_ack = json.dumps({"data": {"enqueuePullRequest": {"mergeQueueEntry": {"id": "Q", "enqueuedAt": "2026-01-02T00:00:00Z"}}}})
        out = self._run_wait_checks(enqueue_stdout=clean_ack, enqueue_stderr="", enqueue_rc=0, rc=0)
        self.assertIn("queued", out)
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_r1_f3_truncation_cannot_hide_second_error_and_retry(self):
        self.install_github_double()
        body = json.dumps({
            "data": None,
            "errors": [
                {"message": "Required status check " + "x" * 366 + " is expected"},
                {"message": "forbidden"},
            ],
        })
        out = self._run_wait_checks(enqueue_stdout=body, enqueue_stderr="", enqueue_rc=0, rc=3)
        self.assertNotIn("queued", out)
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)
        single_long = json.dumps({
            "data": None,
            "errors": [{"message": "Required status check " + "x" * 366 + " is expected; forbidden"}],
        })
        out_long = self._run_wait_checks(enqueue_stdout=single_long, enqueue_stderr="", enqueue_rc=0, rc=3)
        self.assertNotIn("queued", out_long)
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def _enable_status_unavailable_in_double(self):
        gh = self.root / "gh"
        text = gh.read_text()
        needle = 'if state.get("checks_unavailable") and "statusCheckRollup" in args[2]:'
        patch = (
            'if state.get("status_unavailable") and "REMOVED_FROM_MERGE_QUEUE_EVENT" in args[2]:\n'
            '            print("gh: status GraphQL unavailable", file=sys.stderr)\n'
            '            sys.exit(1)\n'
            '        ' + needle
        )
        self.assertIn(needle, text)
        text = text.replace(needle, patch, 1)
        closed_needle = 'state="closed" if merged else "open"'
        self.assertIn(closed_needle, text)
        text = text.replace(closed_needle, 'state="closed" if (merged or state.get("status", {}).get("closed")) else "open"', 1)
        gh.write_text(text)

    def test_r2_f1_receipt_preserves_admitted_marker_from_single_call(self):
        self.install_github_double()
        self._clear_attempt_markers()
        self.receipt.unlink(missing_ok=True)
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head))
        self.github_gate("--write-receipt", str(self.receipt))

        # 1. Single-call succeeds and persists an "admitted" marker (mutation #1).
        out1 = self.github_gate("--operation", "merge", rc=0)
        self.assertIn("queued", out1)
        self.assertEqual(self._marker_states(), ["admitted"])
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

        # 2. Status reads "not admitted"; --receipt must preserve "admitted" without mutating or deleting it.
        self.set_forge(
            pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
            enqueue_stderr="gh: forbidden (HTTP 403)\n", enqueue_rc=1,
        )
        out2 = self.github_gate("--receipt", str(self.receipt), "--operation", "merge", rc=3)
        self.assertNotIn("--queue-confirmation", out2)
        self.assertEqual(self._marker_states(), ["admitted"])
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

        # 3. Single-call retries while status still reads "not admitted" -> settles from preserved "admitted" marker.
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head))
        out3 = self.github_gate("--operation", "merge", rc=0)
        self.assertIn("queued", out3)
        self.assertEqual(self._marker_states(), ["admitted"])
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_r2_f2_incomplete_queue_ack_raises_unknown_on_receipt(self):
        bodies = (
            ("entry_null", '{"data":{"enqueuePullRequest":{"mergeQueueEntry":null}}}'),
            ("entry_empty", '{"data":{"enqueuePullRequest":{"mergeQueueEntry":{}}}}'),
            ("entry_empty_id", '{"data":{"enqueuePullRequest":{"mergeQueueEntry":{"id":""}}}}'),
        )
        self.install_github_double()
        for label, body in bodies:
            for extra in ((), ("--wait-checks",)):
                with self.subTest(label=label, extra=extra):
                    self._clear_attempt_markers()
                    self.receipt.unlink(missing_ok=True)
                    self.set_forge(
                        pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
                        enqueue_stdout=body, enqueue_stderr="", enqueue_rc=0,
                    )
                    self.github_gate("--write-receipt", str(self.receipt))
                    out1 = self.github_gate("--receipt", str(self.receipt), "--operation", "merge", *extra, rc=3)
                    self.assertIn("queue outcome unknown", out1)
                    self.assertNotIn("queued", out1)
                    self.assertEqual(json.loads(self.receipt.read_text())["decision"], "land")
                    self.assertEqual(self._marker_states(), ["pending"])
                    self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

                    out2 = self.github_gate("--receipt", str(self.receipt), "--operation", "merge", *extra, rc=3)
                    self.assertIn("queue outcome unknown", out2)
                    self.assertNotIn("queued", out2)
                    self.assertEqual(self._marker_states(), ["pending"])
                    self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def _seed_pending_receipt(self, receipt_path=None):
        dup_body = '{"data":null,"data":{"enqueuePullRequest":{"mergeQueueEntry":{"id":"Q"}}}}'
        target_receipt = receipt_path or self.receipt
        self._clear_attempt_markers()
        target_receipt.unlink(missing_ok=True)
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        self.set_forge(
            base=self.base, pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
            enqueue_stdout=dup_body, enqueue_stderr="", enqueue_rc=0,
        )
        self.github_gate("--write-receipt", str(target_receipt))
        out1 = self.github_gate("--receipt", str(target_receipt), "--operation", "merge", rc=3)
        self.assertIn("queue outcome unknown", out1)
        self.assertEqual(self._marker_states(), ["pending"])
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)
        return target_receipt

    def test_r2_f3_pending_receipt_reconciles_two_parent_and_squash_merges(self):
        self.install_github_double()
        self._enable_status_unavailable_in_double()
        tree = self.git("rev-parse", f"{self.head}^{{tree}}")
        merge_sha = self.git("commit-tree", tree, "-p", self.base, "-p", self.head, "-m", "merge PR #7")
        squash_sha = self.git("commit-tree", tree, "-p", self.base, "-m", "squash PR #7")

        for label, commit_sha, rest_base in (
            ("two_parent_rest_M", merge_sha, merge_sha),
            ("two_parent_rest_B", merge_sha, self.base),
            ("squash_rest_S", squash_sha, squash_sha),
        ):
            with self.subTest(label=label):
                self._seed_pending_receipt()
                merged_status = {
                    **_status_payload(self.head),
                    "merged": True,
                    "closed": True,
                    "mergeCommit": {"oid": commit_sha},
                }
                self.set_forge(base=rest_base, pr_base=rest_base, queue={"id": "Q"}, status=merged_status)
                self.git("update-ref", "refs/remotes/origin/main", commit_sha)
                out2 = self.github_gate("--receipt", str(self.receipt), "--operation", "merge", rc=0)
                self.assertIn("action: merged", out2)
                self.assertIn(commit_sha, out2)
                self.assertNotIn("PR is closed", out2)
                self.assertNotIn("head already in target", out2)
                self.assertEqual(self._marker_states(), [])
                saved = json.loads(self.receipt.read_text())
                self.assertEqual(saved["decision"], "queued")
                self.assertEqual(saved.get("merge_commit"), commit_sha)
                self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)
                out_status = self.github_gate("--receipt", str(self.receipt), "--status", rc=0)
                self.assertIn(f"merged at {commit_sha}", out_status)

        controls = (
            ("closed_unmerged", {**_status_payload(self.head), "merged": False, "closed": True}, False),
            ("wrong_head", {**_status_payload(self.base), "merged": True, "closed": True, "mergeCommit": {"oid": merge_sha}}, False),
            ("wrong_base_ref", {**_status_payload(self.head), "baseRefName": "release", "merged": True, "closed": True, "mergeCommit": {"oid": merge_sha}}, False),
            ("missing_merge_commit", {**_status_payload(self.head), "merged": True, "closed": True, "mergeCommit": None}, False),
            ("invalid_merge_commit", {**_status_payload(self.head), "merged": True, "closed": True, "mergeCommit": {"oid": "not-a-sha"}}, False),
            ("status_failure", {**_status_payload(self.head), "merged": True, "closed": True, "mergeCommit": {"oid": merge_sha}}, True),
        )
        for label, status_override, status_unavail in controls:
            with self.subTest(control=label):
                self._seed_pending_receipt()
                self.set_forge(
                    base=merge_sha, pr_base=merge_sha, queue={"id": "Q"},
                    status=status_override, status_unavailable=status_unavail,
                )
                self.git("update-ref", "refs/remotes/origin/main", merge_sha)
                self.github_gate("--receipt", str(self.receipt), "--operation", "merge", rc=3)
                self.assertEqual(self._marker_states(), ["pending"])
                self.assertEqual(json.loads(self.receipt.read_text())["decision"], "land")
                self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

        ro_dir = self.root / "ro-receipt"
        ro_dir.mkdir(exist_ok=True)
        ro_receipt = self._seed_pending_receipt(ro_dir / "receipt.json")
        self.set_forge(
            base=merge_sha, pr_base=merge_sha, queue={"id": "Q"},
            status={**_status_payload(self.head), "merged": True, "closed": True, "mergeCommit": {"oid": merge_sha}},
        )
        self.git("update-ref", "refs/remotes/origin/main", merge_sha)
        ro_dir.chmod(0o500)
        try:
            self.github_gate("--receipt", str(ro_receipt), "--operation", "merge", rc=3)
            self.assertEqual(self._marker_states(), ["pending"])
            self.assertEqual(json.loads(ro_receipt.read_text())["decision"], "land")
            self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)
        finally:
            ro_dir.chmod(0o700)

        self._clear_attempt_markers()
        self.receipt.unlink(missing_ok=True)
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        self.set_forge(base=self.base, pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head))
        self.github_gate("--write-receipt", str(self.receipt))
        self.github_gate("--operation", "merge", rc=0)
        self.assertEqual(self._marker_states(), ["admitted"])
        self.set_forge(
            base=merge_sha, pr_base=merge_sha, queue={"id": "Q"},
            status={**_status_payload(self.head), "merged": True, "closed": True, "mergeCommit": {"oid": merge_sha}},
        )
        self.git("update-ref", "refs/remotes/origin/main", merge_sha)
        out_adm = self.github_gate("--receipt", str(self.receipt), "--operation", "merge", rc=0)
        self.assertIn(f"merged at {merge_sha}", out_adm)
        self.assertEqual(self._marker_states(), ["admitted"])
        self.assertEqual(json.loads(self.receipt.read_text()).get("merge_commit"), merge_sha)
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

    def test_r2_f4_github_recovery_omits_queue_confirmation(self):
        dup_body = '{"data":null,"data":{"enqueuePullRequest":{"mergeQueueEntry":{"id":"Q"}}}}'
        self.install_github_double()
        self._enable_status_unavailable_in_double()
        self._clear_attempt_markers()
        self.receipt.unlink(missing_ok=True)
        self.set_forge(
            pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
            enqueue_stdout=dup_body, enqueue_stderr="", enqueue_rc=0,
        )
        self.github_gate("--write-receipt", str(self.receipt))
        out1 = self.github_gate("--receipt", str(self.receipt), "--operation", "merge", rc=3)
        self.assertIn("queue outcome unknown", out1)
        self.assertIn("--status", out1)
        self.assertNotIn("--queue-confirmation", out1)
        self.assertEqual(self._marker_states(), ["pending"])

        self.set_forge(
            pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head),
            status_unavailable=True,
        )
        out2 = self.github_gate("--receipt", str(self.receipt), "--operation", "merge", rc=3)
        self.assertIn("queue outcome unknown", out2)
        self.assertIn("--status", out2)
        self.assertNotIn("--queue-confirmation", out2)
        self.assertEqual(self._marker_states(), ["pending"])
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)

        out_status_fail = self.github_gate("--receipt", str(self.receipt), "--status", rc=3)
        self.assertNotIn("--queue-confirmation", out_status_fail)
        self.assertIn("--status", out_status_fail)

        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=_status_payload(self.head))
        out_status_ok = self.github_gate("--receipt", str(self.receipt), "--status", rc=0)
        self.assertIn("not admitted", out_status_ok)
        self.assertNotIn("--queue-confirmation", out_status_ok)
        self.assertNotIn("--operation merge", out_status_ok)

    def test_r2_1_missing_target_returns_rc3_without_type_error(self):
        self.install_github_double()
        absent = self.root / "absent-receipt.json"
        self.github_calls.unlink(missing_ok=True)
        out_absent = self.cli(
            "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
            "--adapter", "github", "--receipt", str(absent), "--operation", "merge", rc=3,
        )
        self.assertIn("--target", out_absent)
        self.assertNotIn("TypeError", out_absent)
        self.assertFalse(self.github_calls.exists())

        pending_receipt = self._seed_pending_receipt()
        self.github_calls.unlink(missing_ok=True)
        out_pending = self.cli(
            "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
            "--adapter", "github", "--receipt", str(pending_receipt), "--operation", "merge", rc=3,
        )
        self.assertIn("--target", out_pending)
        self.assertNotIn("TypeError", out_pending)
        self.assertFalse(self.github_calls.exists())
        self.assertEqual(self._marker_states(), ["pending"])
        self.assertEqual(json.loads(pending_receipt.read_text())["decision"], "land")

    def _seed_merged_receipt(self):
        self.install_github_double()
        self._enable_status_unavailable_in_double()
        tree = self.git("rev-parse", f"{self.head}^{{tree}}")
        merge_sha = self.git("commit-tree", tree, "-p", self.base, "-p", self.head, "-m", "merge PR #7")
        self._seed_pending_receipt()
        merged = {**_status_payload(self.head), "merged": True, "closed": True, "mergeCommit": {"oid": merge_sha}}
        self.set_forge(base=merge_sha, pr_base=merge_sha, queue={"id": "Q"}, status=merged)
        self.git("update-ref", "refs/remotes/origin/main", merge_sha)
        return merge_sha

    def test_reconciling_a_merged_receipt_with_an_unsafe_target_lock_holds_without_a_traceback(self):
        self._seed_merged_receipt()
        lock = orch._sibling_module("orch_landing_base").target_lock_path(str(self.ledger), self.ref)
        Path(lock).write_bytes(b"")
        os.chmod(lock, 0o644)
        out = self.cli("land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                       "--adapter", "github", "--target", self.ref, "--receipt", str(self.receipt),
                       "--operation", "merge", rc=3)
        self.assertIn(f"hold landing; landing lock {lock} is unusable (unsafe lock database)", out)
        self.assertNotIn("Traceback", out)
        self.assertEqual(json.loads(self.receipt.read_text())["decision"], "land")

    def test_reconciling_a_merged_receipt_waits_while_another_process_holds_the_target_lock(self):
        merge_sha = self._seed_merged_receipt()
        lock = orch._sibling_module("orch_landing_base").target_lock_path(str(self.ledger), self.ref)
        rc, out = land_while_held(
            self, lock, "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high", "--adapter", "github",
            "--target", self.ref, "--receipt", str(self.receipt), "--operation", "merge",
            held=lambda: self.assertEqual(json.loads(self.receipt.read_text())["decision"], "land"),
        )
        self.assertEqual(rc, 0, out)
        self.assertIn("action: merged", out)
        self.assertEqual(json.loads(self.receipt.read_text()).get("merge_commit"), merge_sha)

    def test_r2_3_reconcile_rejects_mismatched_receipt_ref(self):
        self.install_github_double()
        self._enable_status_unavailable_in_double()
        tree = self.git("rev-parse", f"{self.head}^{{tree}}")
        merge_sha = self.git("commit-tree", tree, "-p", self.base, "-p", self.head, "-m", "merge PR #7")
        receipt = self._seed_pending_receipt()
        saved = json.loads(receipt.read_text())
        saved["ref"] = "forge.example/team/example#8"
        receipt.write_text(json.dumps(saved, sort_keys=True) + "\n")
        self.set_forge(
            base=merge_sha, pr_base=merge_sha, queue={"id": "Q"},
            status={**_status_payload(self.head), "merged": True, "closed": True, "mergeCommit": {"oid": merge_sha}},
        )
        self.git("update-ref", "refs/remotes/origin/main", merge_sha)
        self.github_gate("--receipt", str(receipt), "--operation", "merge", rc=3)
        self.assertEqual(self._marker_states(), ["pending"])
        after = json.loads(receipt.read_text())
        self.assertEqual(after["decision"], "land")
        self.assertEqual(after["ref"], "forge.example/team/example#8")
        self.assertEqual(self.github_calls.read_text().count("enqueuePullRequest("), 1)


if __name__ == "__main__":
    unittest.main()
