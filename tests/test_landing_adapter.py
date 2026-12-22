"""Landing receipt preparation, verification, and execution."""

from hashlib import sha256
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import unittest

from tests._isolation import isolate_module, run_orch
from tests._landing_adapter_fixture import LandingAdapterFixture
from tests._landing_lock_holder import land_while_held
from tests._orch_test_support import orch
from tests.test_land_receipts import SKILL
import orch_merge_review

setUpModule = isolate_module


class LandingAdapter(LandingAdapterFixture, unittest.TestCase):
    def test_printed_review_route_accepts_adapter(self):
        out = self.record("followup", self.head, "--finding-class", "follow-up", result="findings")
        command = shlex.split(out.split("then run ")[-1])
        args = ["high" if arg == "$REVIEW_RISK" else arg for arg in command[1:]]
        self.assertIn("action: pass the receipt", self.cli(*args, "--adapter", str(self.adapter),
                      "--target", self.ref, "--write-receipt", str(self.receipt)))

    def test_keyed_receipt_rechecks_new_item_conflict_without_writing(self):
        key = ("--idempotency-key", "review-once")
        self.assertIn("pass the receipt", self.prepare(*key))
        before = self.receipt.read_bytes()
        row = next(row for row in map(json.loads, self.ledger.read_text().splitlines()) if row["event"] == "review-round")
        with self.ledger.open("a") as stream:
            print(json.dumps(dict(row, repo="other", run_id="late")), file=stream)
        history = self.ledger.read_bytes()
        out = self.prepare(*key, rc=3)
        self.assertIn('hold landing; run orch.py land-check', out)
        self.assertIn('--repo-name "$CANONICAL_PROJECT"', out)
        self.assertEqual(self.ledger.read_bytes(), history)
        self.assertEqual(self.receipt.read_bytes(), before)
        self.assertEqual(set(self.operations()), {"read"})

    def test_explicit_live_range_and_corrected_stale_range(self):
        self.assertIn("action: pass the receipt", self.prepare("--base", self.base, "--head", self.head))
        for option, stale in (("--base", self.head), ("--head", self.base)):
            args = ["--base", self.base, "--head", self.head]
            args[args.index(option) + 1] = stale
            out = self.prepare(*args, rc=3)
            self.assertIn(f"{self.base}..{self.head}", out)
            command = shlex.split(out.split("rerun with ", 1)[1].splitlines()[0])
            self.assertIn("action: pass the receipt", self.cli(command[1], *command[2:]))

    def test_same_head_queues_and_merges_with_preconditions(self):
        self.prepare()
        decision = json.loads(self.receipt.read_text())
        self.assertEqual((decision["decision"], decision["repo"], decision["ref"], decision["target"],
                          decision["base"], decision["head"], decision["risk"]),
                         ("land", self.target["repo"], self.ref, self.ref, self.base, self.head, "high"))
        self.assertEqual(decision["base_tip"], self.target["base"])
        self.execute("queue")
        self.execute("merge")
        self.assertEqual(self.operations(), ["read", "read", "read", "queue", "read", "read", "merge"])

    def test_status_advice_for_queued_receipt_does_not_loop(self):
        with self.adapter.open("a") as script:
            script.write('if operation == "status":\n    print(json.dumps({"status": "not admitted"}))\n')
        self.set_forge(merge_queue=True)
        self.prepare()
        self.execute("merge")
        self.assertEqual(json.loads(self.receipt.read_text())["decision"], "queued")

        out = self.gate("--receipt", str(self.receipt), "--status")
        self.assertIn("action: not admitted", out)
        _, *args = shlex.split(out[out.index("orch.py "):])
        self.assertIn("action: pass the receipt", self.cli(*args))
        self.assertEqual(json.loads(self.receipt.read_text())["decision"], "land")

    def install_queue_recovery(self, failure, status):
        settings = self.root / "queue-recovery.json"
        settings.write_text(json.dumps(dict(failure=failure, status=status)))
        with self.adapter.open("a") as script:
            script.write("""
if operation in ("status", "queue"):
    settings = Path("queue-recovery.json")
    config = json.loads(settings.read_text())
    if operation == "status":
        if config["status"] is None:
            sys.exit(1)
        status = config["status"]
        print(json.dumps(status if isinstance(status, dict) else {"status": status}))
    elif failure := config.pop("failure", None):
        settings.write_text(json.dumps(config))
        if isinstance(failure, dict):
            print(json.dumps(failure))
        else:
            print(failure, file=sys.stderr)
        sys.exit(1)
""")
        self.set_forge(merge_queue=True)
        self.prepare()
        return settings

    def test_ambiguous_adapter_queue_skips_mutation_after_confirmed_admission(self):
        self.install_queue_recovery("connection reset after upload", "pending")
        receipt = self.receipt.read_bytes()
        out = self.execute("merge", rc=3)
        self.assertIn("queue outcome unknown; run orch.py land-check --status", out)
        self.assertEqual(self.receipt.read_bytes(), receipt)
        out = self.gate("--receipt", str(self.receipt), "--status")
        self.assertIn("pending; record confirmed admission with orch.py land-check", out)
        self.assertEqual(self.receipt.read_bytes(), receipt)
        _, *args = shlex.split(out[out.index("orch.py "):])
        self.assertIn("action: queued", self.cli(*args))
        self.assertEqual([op for op in self.operations() if op != "read"], ["queue", "status", "status"])
        self.assertEqual(json.loads(self.receipt.read_text())["decision"], "queued")

    def test_ambiguous_adapter_queue_retries_only_after_explicit_nonadmission(self):
        self.install_queue_recovery("HTTP/1.1 502 Bad Gateway", "not admitted")
        self.execute("merge", rc=3)
        # A regenerated approval for the same range must retain the outstanding attempt.
        self.prepare()
        self.assertIn("action: queued", self.execute("merge"))
        self.assertEqual([op for op in self.operations() if op != "read"], ["queue", "status", "queue"])

    def test_ambiguous_adapter_queue_without_status_routes_to_manual_check(self):
        adapter = self.adapter.read_text()
        for outcome, marker, resend in (("pending", "if pending, run ", False),
                                        ("not-admitted", "if absent after resolving any removal reason, run ", True)):
            with self.subTest(outcome=outcome):
                self.adapter.write_text(adapter)
                self.calls.unlink(missing_ok=True)
                self.install_queue_recovery("timeout waiting for forge", None)
                self.execute("merge", rc=3)
                if resend:
                    out = self.execute("merge", rc=3)
                else:
                    out = self.gate("--receipt", str(self.receipt), "--status", rc=3)
                self.assertIn(f"check {self.ref} at {self.head} on main in the forge's merge queue", out)
                self.assertEqual([op for op in self.operations() if op != "read"], ["queue", "status"])
                self.assertEqual(json.loads(self.receipt.read_text())["decision"], "land")
                command = out.split(marker, 1)[1].split(";", 1)[0]
                self.assertIn(f"--queue-confirmation {outcome} --head {self.head}", command)
                _, *args = shlex.split(command)
                self.assertIn(f"action: queued; check {self.ref} at {self.head}", self.cli(*args))
                self.assertEqual([op for op in self.operations() if op != "read"],
                                 ["queue", "status", "status"] + (["queue"] if resend else []))
                self.assertEqual(json.loads(self.receipt.read_text())["decision"], "queued")

    def test_removed_after_ambiguous_queue_can_requeue_the_reviewed_head(self):
        self.install_queue_recovery("connection reset", {
            "status": "removed", "reason": "merge group failed", "removal_id": "R1",
            "head": self.head, "base_ref": "main",
        })
        self.execute("merge", rc=3)
        out = self.gate("--receipt", str(self.receipt), "--status")
        _, *args = shlex.split(out[out.index("orch.py "):])
        self.assertIn("action: pass the receipt", self.cli(*args))
        self.assertIn("action: queued", self.execute("merge"))
        self.assertEqual([op for op in self.operations() if op != "read"], ["queue", "status", "status", "queue"])

    def test_manual_confirmation_without_an_attempt_cannot_queue(self):
        self.set_forge(merge_queue=True)
        self.prepare()
        self.assertIn("no unresolved queue attempt", self.execute(
            "merge", "--queue-confirmation", "not-admitted", "--head", self.head, rc=3,
        ))
        self.assertNotIn("queue", self.operations())

    def test_durable_queue_receipt_replays_after_the_queue_removed_its_attempt_file(self):
        self.set_forge(merge_queue=True)
        self.prepare()
        argv = ["--repo", str(self.checkout), "--ref", self.ref, "--risk", "high", "--adapter", str(self.adapter),
                "--target", self.ref, "--receipt", str(self.receipt), "--operation", "merge",
                "--catalog", str(self.catalog), "--idempotency-key", "queue-once"]
        request = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "mutate", "params": {"command": "land-check", "argv": argv}})

        def bridge(*args, frame=""):
            proc = subprocess.run([sys.executable, "-I", str(SKILL.parents[1] / "engine/bridge.py"), *args],
                                  input=frame + request + "\n", cwd=self.root, env=self.env, capture_output=True, text=True)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            return json.loads(proc.stdout)

        first = bridge("--serve", "--durable", frame="1\tnull\t")
        self.assertIn("action: queued", first["result"]["stdout"])
        self.assertEqual(list(self.root.glob(f"{self.receipt.name}.queue-*")), [])
        self.assertEqual(len(list(self.root.glob("land-queue.*.lock.sqlite"))), 1)
        self.assertEqual(bridge(), first)
        self.assertEqual([bridge("--serve", frame="null\t"), bridge("--serve", "--durable", frame="1\tnull\t")], [first] * 2)
        self.receipt.unlink()
        self.assertEqual(bridge("--serve", "--durable", frame="1\tnull\t"), first)
        receipts = list(self.root.rglob(".idempotency/*.json"))
        outputs = [item for path in receipts for item in json.loads(path.read_text()).get("files", [])]
        self.assertIn({"path": str(self.receipt), "transient": True}, outputs)
        self.assertTrue(any(item["path"].startswith(f"{self.receipt}.queue-") and item["transient"] for item in outputs))
        self.assertEqual(bridge("--serve", frame="null\t"), first)
        self.assertEqual(self.operations().count("queue"), 1)

    def queue_lock(self):
        """`land-queue.<sha256(attempt)>.lock.sqlite` beside the saved receipt, or in the nearest ancestor where
        the path fits SQLite's 504 bytes (512 less `-journal`)."""
        saved = json.loads(self.receipt.read_text())
        identity = sha256(json.dumps([saved[key] for key in ("target", "base_ref", "head")]).encode()).hexdigest()
        attempt = f"{os.path.realpath(self.receipt)}.queue-{identity}"
        directory, name = os.path.dirname(attempt), f"land-queue.{sha256(os.fsencode(attempt)).hexdigest()}.lock.sqlite"
        while len(os.fsencode(os.path.join(directory, name))) > 504:
            directory = os.path.dirname(directory)
        return os.path.join(directory, name)

    def test_receipt_lock_survives_admission_and_is_documented(self):
        self.set_forge(merge_queue=True)
        self.prepare()
        lock = Path(self.queue_lock())
        self.execute("merge")
        self.assertTrue(lock.is_file())
        self.assertEqual(lock.stat().st_mode & 0o777, 0o600)
        self.assertEqual(list(self.root.glob(f"{self.receipt.name}.queue-*")), [])
        doc = (SKILL / "references/repo-policy.md").read_text()
        self.assertIn("`land-queue.<hash>.lock.sqlite`, named by the SHA-256 of the attempt path", doc)
        self.assertIn("after admission", doc)

    def test_long_receipt_names_and_paths_keep_a_queue_lock_sqlite_can_open(self):
        """Receipt names of 165 and 175 characters and a path over 512 bytes queue as they did with `flock`."""
        self.set_forge(merge_queue=True)
        deep = self.root
        while len(os.fsencode(str(deep))) <= 520:
            deep /= "d" * 60
        deep.mkdir(parents=True)
        for receipt in (self.root / ("r" * 165), self.root / ("r" * 175), deep / "receipt.json"):
            with self.subTest(bytes=len(os.fsencode(str(receipt)))):
                self.receipt = receipt
                self.calls.unlink(missing_ok=True)
                self.prepare()
                lock = self.queue_lock()
                self.assertIn("action: queued", self.execute("merge"))
                self.assertEqual(self.operations().count("queue"), 1)
                self.assertTrue(os.path.isfile(lock), lock)
                self.assertEqual(os.path.dirname(lock) == os.path.realpath(receipt.parent), receipt.parent != deep)

    def test_a_landing_lock_in_an_unwritable_directory_holds_with_its_path(self):
        if os.geteuid() == 0:
            self.skipTest("root writes into read-only directories")
        self.set_forge(merge_queue=True)
        deep = self.root
        while len(os.fsencode(str(deep))) <= 520:
            deep /= "d" * 60
        deep.mkdir(parents=True)
        self.receipt = deep / "receipt.json"
        self.prepare()
        lock = self.queue_lock()
        parent = Path(lock).parent
        parent.chmod(0o555)
        self.addCleanup(parent.chmod, 0o755)
        out = self.execute("merge", rc=3)
        self.assertIn(f"hold landing; landing lock {lock} is unusable (Permission denied)", out)
        self.assertNotIn("Traceback", out)
        self.assertNotIn("queue", self.operations())

    def test_an_unsafe_landing_lock_file_holds_with_its_path_and_does_not_merge(self):
        self.prepare()
        lock = orch._sibling_module("orch_landing_base").target_lock_path(str(self.ledger), self.ref)
        Path(lock).write_bytes(b"")
        os.chmod(lock, 0o644)
        out = self.execute("merge", rc=3)
        self.assertIn(f"hold landing; landing lock {lock} is unusable (unsafe lock database)", out)
        self.assertNotIn("merge", self.operations())

    def test_keyed_merge_waits_past_the_lock_timeout_and_its_key_replays(self):
        """As with `flock`: one keyed invocation merges once after the holder releases, and the key replays rc 0."""
        self.prepare()
        key = ("--idempotency-key", "merge-once")
        lock = orch._sibling_module("orch_landing_base").target_lock_path(str(self.ledger), self.ref)
        rc, out = land_while_held(self, lock, "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                                  "--adapter", str(self.adapter), "--target", self.ref, "--receipt", str(self.receipt),
                                  "--operation", "merge", *key, held=lambda: self.assertNotIn("merge", self.operations()))
        self.assertEqual(rc, 0, out)
        self.assertIn("action: merged", out)
        self.assertIn("action: merged", self.execute("merge", *key))
        self.assertEqual(self.operations().count("merge"), 1)

    def test_merge_and_queue_wait_while_another_process_holds_their_lock(self):
        args = ("--repo", str(self.checkout), "--ref", self.ref, "--risk", "high", "--adapter", str(self.adapter),
                "--target", self.ref, "--receipt", str(self.receipt), "--operation", "merge")
        landing_base = orch._sibling_module("orch_landing_base")
        for queue, operation in ((False, "merge"), (True, "queue")):
            with self.subTest(operation=operation):
                self.calls.unlink(missing_ok=True)
                self.set_forge(merge_queue=queue)
                self.prepare()
                lock = self.queue_lock() if queue else landing_base.target_lock_path(str(self.ledger), self.ref)
                rc, out = land_while_held(self, lock, *args,
                                          held=lambda operation=operation: self.assertNotIn(operation, self.operations()))
                self.assertEqual(rc, 0, out)
                self.assertIn("action: queued" if queue else "action: merged", out)
                self.assertEqual(self.operations().count(operation), 1)

    def test_landing_without_wait_checks_waits_past_the_lock_timeout_and_queues_once(self):
        (self.root / "status-enabled").write_text("1\n")
        self.set_forge(merge_queue=True)
        lock = orch._sibling_module("orch_landing_base").target_lock_path(str(self.ledger), self.ref)
        rc, out = land_while_held(self, lock, "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                                  "--adapter", str(self.adapter), "--target", self.ref, "--operation", "merge",
                                  held=lambda: self.assertNotIn("queue", self.operations()))
        self.assertEqual(rc, 0, out)
        self.assertEqual(out.splitlines()[-1], "queued")
        self.assertEqual(self.operations().count("queue"), 1)

    def test_landing_with_an_unsafe_target_lock_holds_with_its_path_without_a_traceback(self):
        (self.root / "status-enabled").write_text("1\n")
        self.set_forge(merge_queue=True)
        lock = orch._sibling_module("orch_landing_base").target_lock_path(str(self.ledger), self.ref)
        Path(lock).write_bytes(b"")
        os.chmod(lock, 0o644)
        out = self.cli("land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                       "--adapter", str(self.adapter), "--target", self.ref, "--operation", "merge", rc=3)
        self.assertIn(f"held: landing lock {lock} is unusable (unsafe lock database)", out)
        self.assertNotIn("Traceback", out)
        self.assertNotIn("queue", self.operations())

    def test_definite_adapter_queue_rejection_keeps_the_immediate_retry(self):
        graphql_errors = [{"type": "NOT_FOUND", "message": "Could not resolve the pull request"}]
        adapter = self.adapter.read_text()
        for failure in ("HTTP 403 Forbidden", {"errors": graphql_errors},
                        {"data": {"enqueuePullRequest": None}, "errors": graphql_errors},
                        "GraphQL: Could not resolve the pull request (enqueuePullRequest)"):
            with self.subTest(failure=failure):
                self.adapter.write_text(adapter)
                self.calls.unlink(missing_ok=True)
                self.install_queue_recovery(failure, None)
                out = self.execute("merge", rc=3)
                self.assertIn("retry with orch.py land-check", out)
                self.assertNotIn("queue outcome unknown", out)
                self.assertIn("action: queued", self.execute("merge"))
                self.assertEqual([op for op in self.operations() if op != "read"], ["queue", "queue"])

    def test_adapter_stderr_redacts_bearer_and_query_token_but_preserves_head(self):
        bearer = "ghp_" + "b" * 36
        token = "test-query-value"
        self.install_queue_recovery(
            f"> \x1b[32mAuthorization: Bearer {bearer}\x1b[0m\n"
            f"https://forge.example/queue?token={token}\nHTTP 403 head {self.head}",
            None,
        )
        out = self.execute("merge", rc=3)
        self.assertNotIn(bearer, out)
        self.assertNotIn(token, out)
        self.assertIn(f"Authorization=<redacted> https://forge.example/queue?token=<redacted> HTTP 403 head {self.head}", out)

    def test_adapter_stderr_redacts_headers_bare_tokens_and_json_but_keeps_head(self):
        classic = "ghp_" + "b" * 36
        fine_grained = "github_pat_" + "c" * 40
        basic = "dGVzdDppbmFjdGl2ZQ=="
        json_token = 'short"json-value'
        self.install_queue_recovery(
            f"> Authorization: token {classic}\n> Authorization: Basic {basic}\n"
            f"using {fine_grained} at {self.head}; " + json.dumps({"token": json_token}),
            None,
        )
        out = self.execute("merge", rc=3)
        for secret in (classic, fine_grained, basic, "short", "json-value"):
            self.assertNotIn(secret, out.splitlines()[-1].split("; queue outcome unknown", 1)[0])
        self.assertIn(f"using <redacted> at {self.head}", out)

    def test_stale_base_rerun_refreshes_forge_receipt(self):
        self.prepare()
        old_receipt = self.receipt.read_text()
        base_tip = self.set_base_policy(self.base_policy())
        common = [
            "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
            "--target", self.ref, "--catalog", str(self.catalog), "--ledger", str(self.ledger),
            "--assets", self.env["AGENT_ORCHESTRATION_ASSETS"], "--available", "pool-b:engine-b",
        ]
        invocations = (
            ["--adapter", str(self.adapter), "--write-receipt", str(self.receipt)],
            ["--adapter", str(self.adapter), "--receipt", str(self.receipt), "--operation", "queue"],
            ["--forge-state", str(self.forge), "--write-receipt", str(self.receipt)],
        )
        self.git("merge", "--no-edit", "--no-ff", base_tip)
        new_head = self.git("rev-parse", "HEAD")
        self.set_forge(head=new_head)
        for options in invocations:
            with self.subTest(options=options):
                self.receipt.write_text(old_receipt)
                args = orch.build_parser().parse_args(["land-check", *common, *options])
                action = orch_merge_review._stale_merge_base_action(
                    orch, args, str(self.checkout), self.ref, (base_tip, self.head), self.base, self.head, "review",
                )
                rerun = shlex.split(action.rsplit(" && ", 1)[1])
                rc, output = run_orch(orch, str(SKILL / "scripts/orch.py"), rerun[1:], self.root, self.env)
                self.assertNotIn("live range", output)
                self.assertEqual(rc, 0, output)
                expected = [*common, *options[:2], "--write-receipt", str(self.receipt)]
                self.assertEqual(dict(zip(rerun[2::2], rerun[3::2], strict=True)),
                                 dict(zip(expected[::2], expected[1::2], strict=True)))
                receipt = json.loads(self.receipt.read_text())
                self.assertEqual((receipt["head"], receipt["base_tip"]), (new_head, base_tip))
        self.assertEqual(set(self.operations()), {"read"})

    def check_github_rename(self, repo, cases):
        ref = repo + "#756"
        self.git("remote", "set-url", "origin", f"https://{repo}.git")
        self.set_forge(repo=repo, target=ref)
        args = ["--target", ref, "--forge-state", str(self.forge), "--write-receipt", str(self.receipt)]
        original = self.ledger.read_text()
        for name, old, rc in cases:
            with self.subTest(name=name, old=old):
                self.ledger.write_text("".join(json.dumps(dict(row, repo=name, ref=old)) + "\n"
                                               for row in map(json.loads, original.splitlines())))
                out = self.cli("land-check", "--repo", str(self.checkout), "--ref", ref, "--risk", "high", *args, rc=rc)
                self.assertIn("record scope" if name == "example" else '--repo-name "$CANONICAL_PROJECT"', out)
                self.assertFalse(self.receipt.exists())

    def test_github_org_rename(self):
        cases = (("other-repo", "github.com/old-org/example#756", 3),
                 ("example", "github.com/old-org/example#757", 3),
                 ("example", "github.com/old-org/other-repo#756", 3),
                 ("example", "forge.example/old-org/example#756", 3),
                 ("example", "github.com/old-org/example#756", 3),
                 ("example", "github.com-old-org-example#756", 3))
        self.check_github_rename("github.com/new-org/example", cases)

    def test_github_org_rename_requires_a_canonical_target(self):
        key = orch._sibling_module("orch_forge").github_receipt_key
        for ref in ("github.com/example#756", "github.com/a/b/example#756", "github.com/org/example#0756",
                    "github.com/org/example#issue", "github.com//example#756"):
            with self.subTest(ref=ref):
                self.assertIsNone(key(orch, ref))

    def test_github_org_rename_rejects_malformed_refs(self):
        invalid = ("github.com/example#756", "github.com-example#756", "github.com//example#756",
                   "github.com--example#756", "github.com/a/b/example#756", "github.com/old-org/example#other#756",
                   "github.com-old-org-example#other#756", "github.com/old-org/example#0756",
                   "github.com-old-org-example#0756")
        cases = [("example", label, 3) for label in invalid]
        cases.append(("other-example", "github.com-old-org-other-example#756", 3))
        self.check_github_rename("github.com/new-org/example", cases)

    def test_github_org_rename_ignores_case(self):
        self.check_github_rename("github.com/NewOrg/Example", [
            ("example", "github.com/old-org/example#756", 3), ("example", "GITHUB.COM-old-org-example#756", 3),
        ])
        self.check_github_rename("github.com/new-org/example", [("example", "GITHUB.COM/old-org/Example#756", 3)])

    def test_other_repo_with_the_same_range_cannot_use_evidence(self):
        other_repo = "forge.example/another-team/example"
        other = f"{other_repo}#7"
        self.set_forge(repo=other_repo, target=other)
        self.assertIn("checkout remote", self.prepare("--target", other, rc=3))
        self.assertFalse(self.receipt.exists())

        self.git("remote", "set-url", "origin", f"https://{other_repo}.git")
        self.assertIn("preferences.review.repo_transfers", self.prepare("--target", other, "--ref", other, rc=3))
        self.assertFalse(self.receipt.exists())

    def test_receipt_cannot_execute_after_checkout_remote_changes(self):
        self.prepare()
        self.git("remote", "set-url", "origin", "https://forge.example/another-team/example.git")
        self.assertIn("checkout remote", self.execute("merge", rc=3))
        self.assertNotIn("merge", self.operations())

    def test_other_pr_with_the_same_range_cannot_use_evidence(self):
        self.set_forge(target="forge.example/team/example#42")
        self.assertIn("same canonical forge item", self.prepare("--target", "forge.example/team/example#42", rc=3))
        self.assertFalse(self.receipt.exists())
        other = "forge.example/team/example#42"
        self.assertIn("record scope", self.prepare("--target", other, "--ref", other, rc=3))
        self.assertFalse(self.receipt.exists())

    def test_documented_process_can_request_a_receipt_without_an_adapter(self):
        args = ("--repo", str(self.checkout), "--ref", self.ref, "--target", self.ref, "--risk", "high",
                "--forge-state", str(self.forge))
        result = self.cli("land-check", *args, "--write-receipt", str(self.receipt))
        self.assertIn("pass the receipt to the repository's landing process", result)
        self.assertEqual(json.loads(self.receipt.read_text())["head"], self.head)
        self.cli("land-check", *args, "--receipt", str(self.receipt), "--operation", "merge", rc=3)
        self.assertFalse(self.calls.exists())

    def test_head_changes_after_preflight_or_during_execution(self):
        self.prepare()
        self.set_forge(head=self.base)
        self.assertIn("receipt does not match", self.execute("queue", rc=3))
        self.set_forge(base_ref="release")
        self.assertIn("receipt does not match", self.execute("merge", rc=3))
        self.set_forge(next_head=self.base)
        self.assertIn("forge range changed", self.execute("merge", rc=3))
        self.assertEqual(self.operations(), ["read"] * 5)

    def moved_coordinates(self):
        (self.root / "status-enabled").touch()
        tip = self.git("commit-tree", self.base + "^{tree}", "-p", self.base, "-m", "Advance target")
        head = self.git("commit-tree", self.head + "^{tree}", "-p", self.base, "-m", "Rewrite PR")
        self.assertEqual(self.git("merge-base", tip, self.head), self.base)
        return (("head", head), ("base", tip))

    def test_plan_and_approval_do_not_authorize_new_tip_or_head(self):
        for queue in (False, True):
            for field, oid in self.moved_coordinates():
                self.set_forge(merge_queue=queue)
                self.prepare("--plan")
                self.assertFalse(self.receipt.exists())
                self.set_forge(merge_queue=queue, **{field: oid})
                if field == "head":
                    self.assertIn("at " + oid, self.prepare(rc=3))
                    self.assertFalse(self.receipt.exists())
                else:
                    self.assertIn("target tip " + oid[:12], self.prepare(rc=3))
                    self.assertFalse(self.receipt.exists())
                self.set_forge(merge_queue=queue, **{"next_" + field: oid})
                if queue and field == "base":
                    self.assertEqual(self.gate("--operation", "merge").splitlines()[-1], "queued")
                    self.set_forge(merge_queue=queue)
                    self.prepare()
                    self.set_forge(merge_queue=queue, **{"next_" + field: oid})
                    self.assertIn("action: queued", self.execute("merge"))
                    self.receipt.unlink()
                    continue
                held = self.gate("--operation", "merge", rc=3)
                self.assertIn("action: orch.py land-check", held)
                self.assertIn("--operation merge", held)
                self.set_forge(merge_queue=queue)
                self.prepare()
                self.set_forge(merge_queue=queue, **{"next_" + field: oid})
                held = self.execute("merge", rc=3)
                self.assertIn(f"--write-receipt {self.receipt}", held)
                self.assertIn("receipt does not match", self.execute("merge", rc=3))
                self.receipt.unlink()
        self.assertEqual(set(self.operations()), {"read", "status", "queue"})

    def test_conditional_write_rejects_drift_inside_adapter(self):
        for queue in (False, True):
            for field, oid in self.moved_coordinates():
                self.set_forge(merge_queue=queue)
                (self.root / "drift.json").write_text(json.dumps({field: oid}))
                self.gate("--operation", "merge", rc=3)
                self.assertFalse((self.root / "applied").exists())
        self.assertEqual(self.operations().count("merge"), 2)
        self.assertEqual(self.operations().count("queue"), 2)

    def test_cached_mutation_rechecks_range_and_never_writes_twice(self):
        key = ("--idempotency-key", "once")
        self.prepare()
        self.execute("merge", *key)
        for field, value in (("head", self.base), ("base", self.head), ("merge_queue", True), ("draft", True)):
            self.set_forge(**{field: value})
            self.assertIn("--write-receipt", self.execute("merge", *key, rc=3))
        self.assertEqual(self.operations().count("merge"), 1)

    def test_changed_patch_requires_review_and_equivalent_patch_requires_new_receipt(self):
        self.prepare()
        self.rebase()
        self.assertIn("receipt does not match", self.execute("queue", rc=3))
        self.assertIn("equivalent patch", self.prepare())
        self.execute("queue")
        self.git("checkout", "--quiet", "--detach", self.head)
        (self.checkout / "index.txt").write_text("different patch\n")
        self.git("commit", "--quiet", "-am", "change the reviewed patch")
        self.set_forge(base=self.base, head=self.git("rev-parse", "HEAD"))
        self.assertIn("re-review the full range", self.prepare(rc=3))
        self.assertIn("receipt does not match", self.execute("merge", rc=3))
        self.assertNotIn("merge", self.operations())

    def test_invalid_policy_or_evidence_requires_a_fresh_receipt(self):
        self.prepare()
        self.review("new-clean", "pool-b", "engine-b")
        self.assertIn("current policy or evidence", self.execute("merge", rc=3))
        self.prepare()
        self.set_base_policy(self.base_policy().replace(
            '"cross_family_high_risk": true', '"cross_family_high_risk": true, "max_rounds": 4'))
        self.assertIn("receipt does not match the forge range", self.execute("queue", rc=3))
        self.assertTrue(set(self.operations()) <= {"read"})

    def test_exception_is_bound_to_its_approval(self):
        self.set_base_policy(self.base_policy().replace(
            '"cross_family_high_risk": true', '"cross_family_high_risk": true, "allow_authorized_exception": true'))
        self.adopt_policy_tip()
        rows = self.ledger.read_text().splitlines()
        self.ledger.write_text("".join(line + "\n" for line in rows if json.loads(line)["event"] != "review-round"))
        assets = Path(self.env["AGENT_ORCHESTRATION_ASSETS"])
        entry = dict(repo="example", ref=self.ref, base=self.base, head=self.head,
                     approval="https://example.invalid/approvals/7")
        assets.write_text("preferences:\n  review:\n    authorized_exceptions:\n      - " + json.dumps(entry) + "\n")
        self.assertIn("authorized exception", self.prepare())
        self.execute("queue")
        assets.write_text(assets.read_text().replace("/approvals/7", "/approvals/8"))
        self.assertIn("current policy or evidence", self.execute("merge", rc=3))

    def test_hold_and_invalidated_receipt_cannot_execute(self):
        self.prepare()
        approved = json.loads(self.receipt.read_text())
        self.receipt.write_text(json.dumps({**approved, "decision": "hold"}))
        self.execute("queue", rc=3)
        self.receipt.write_text(json.dumps(approved))
        self.assertIn("receipt does not match", self.execute("merge", "--available", "pool-b:engine-b", rc=3))
        self.set_base_policy(self.base_policy() + "- Review-signal: status:independent\n")
        self.assertIn("receipt does not match the forge range", self.execute("merge", rc=3))
        self.assertTrue(set(self.operations()) <= {"read"})

    def test_external_receipt_requires_live_attestation_from_adapter(self):
        attestation, evidence = self.review_attestation()
        attestation.write_text(json.dumps(evidence))
        self.assertIn("verify the live review attestation",
                      self.prepare("--attestation", str(attestation), rc=3))
        self.assertFalse(self.receipt.exists())

    def test_receipt_requires_the_attestation_for_the_same_forge_item(self):
        attestation, evidence = self.review_attestation()
        options = ("--attestation", str(attestation))
        state = ("--repo", str(self.checkout), "--ref", self.ref, "--target", self.ref, "--risk", "high",
                 "--forge-state", str(self.forge), "--write-receipt", str(self.receipt), *options)
        wrong_item = dict(evidence, target="forge.example/team/example#8")
        attestation.write_text(json.dumps(wrong_item))
        self.assertIn("verify the live review attestation", self.prepare(*options, rc=3))
        self.assertIn("verify the cross-family review attestation", self.cli("land-check", *state, rc=3))

        attestation.write_text(json.dumps(evidence))
        self.cli("land-check", *state)
        self.live_attestation.write_text(json.dumps(evidence))
        self.prepare(*options)
        for invalid in ({key: value for key, value in evidence.items() if key != "target"},
                        wrong_item, dict(evidence, target="forge.example/other/example#7"),
                        dict(evidence, target="team/example#7")):
            with self.subTest(attested_target=invalid.get("target")):
                attestation.write_text(json.dumps(invalid))
                self.assertIn("verify the live review attestation", self.execute("queue", *options, rc=3))
        self.assertNotIn("queue", self.operations())

    def test_equivalent_review_requires_live_evidence_for_queue_and_merge(self):
        attestation, evidence = self.review_attestation()
        attestation.write_text(json.dumps(evidence))
        self.live_attestation.write_text(json.dumps(evidence))
        options = ("--attestation", str(attestation))
        self.prepare(*options)
        self.rebase()
        current = dict(evidence, head=self.head)
        attestation.write_text(json.dumps(current))
        self.assertIn("verify the live review attestation", self.prepare(*options, rc=3))

        self.live_attestation.write_text(json.dumps(current))
        self.assertIn("equivalent patch", self.prepare(*options))
        for operation in ("queue", "merge"):
            self.execute(operation, *options)
        calls = [json.loads(line) for line in self.calls.read_text().splitlines()]
        writes = [call for call in calls if call["operation"] in ("queue", "merge")]
        self.assertEqual([call["attestation"] for call in writes], [current, current])

        self.live_attestation.write_text(json.dumps(dict(current, author_run_id="another-run")))
        for operation in ("queue", "merge"):
            self.assertIn("verify the live review attestation", self.execute(operation, *options, rc=3))
        self.assertEqual([op for op in self.operations() if op != "read"], ["queue", "merge"])

    def test_legacy_owner_repo_ref_keeps_historical_ledger_normalization(self):
        (self.root / "pools.yaml").write_text("preferences: {review: {max_rounds: 6}}\n")
        for index, ref in enumerate(("team/example#7", "team.example/example#7", "team.example/sub/example#7")):
            self.ledger.unlink(missing_ok=True)
            self.ref = ref
            self.scope()
            self.review(f"legacy-{index}", "pool-b", "engine-b")
            self.cli("log", "--event", "select", "--repo-dir", str(self.checkout), "--ref", self.ref,
                     "--role", "reviewer", "--complexity", "standard", "--risk", "high", "--provider", "pool-b",
                     "--model", "engine-b", "--effort", "high")
            rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
            self.assertEqual([row["ref"] for row in rows[-3:]], [ref.replace("/", "-")] * 3)
            if index:
                self.assertIn("record scope", self.land(rc=3))
            else:
                self.assertIn(f"run legacy-{index}", self.land())

    def test_dirty_review_cannot_reuse_a_receipt(self):
        self.prepare()
        (self.checkout / "index.txt").write_text("uncommitted\n")
        self.review("dirty", "pool-b", "engine-b")
        self.assertIn("dirty tree", self.execute("merge", rc=3))
        self.assertNotIn("merge", self.operations())

    def test_keyed_merge_implicit_target(self):
        (self.root / "status-enabled").touch()
        for _ in range(2):
            out = self.cli("land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                           "--adapter", str(self.adapter), "--operation", "merge", "--idempotency-key", "merge")
            self.assertEqual(out.splitlines()[-1], "merged")
        self.assertEqual(self.operations().count("merge"), 1)
