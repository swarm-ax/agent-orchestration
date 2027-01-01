"""A targetless landing must keep the checkout-verified review ledger label."""

import json
import re
import shlex
import subprocess
import unittest

from tests._isolation import PROCESS_HANG_TIMEOUT, isolate_module
from tests._orch_test_support import run_orch_in_process
from tests.test_land_receipts import ReceiptFixture


setUpModule = isolate_module


class LandingCheckoutRef(ReceiptFixture, unittest.TestCase):
    cli_runner = staticmethod(run_orch_in_process)
    ref = "github.com/o/r#1"

    def follow(self, command, output, **values):
        match = re.search(rf"orch\.py {command} .*", output)
        self.assertIsNotNone(match, output)
        args = shlex.split(match[0].split(" and rerun land-check", 1)[0])[1:]
        self.assertEqual(args[args.index("--ref") + 1], self.ref)
        return self.cli(*(values.get(arg, arg) for arg in args))

    def test_conflict_recovery_follows_the_original_review_label(self):
        self.git("remote", "set-url", "origin", "https://github.com/o/r.git")
        self.git("branch", "main", self.base)
        self.scope()
        self.review("initial", "pool-b", "engine-b")
        self.git("checkout", "-q", "main")
        (self.checkout / "index.txt").write_text("upstream\n")
        self.git("commit", "-qam", "upstream")
        new_base = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", new_base)
        self.git("checkout", "-q", "--detach", self.head)
        merge = subprocess.run(["git", "merge", "--no-ff", new_base], cwd=self.checkout,
                               env=self.env, capture_output=True, text=True, timeout=PROCESS_HANG_TIMEOUT)
        self.assertEqual(merge.returncode, 1, merge.stderr)
        self.assertIn("CONFLICT", merge.stdout)
        (self.checkout / "index.txt").write_text("feature and upstream\n")
        self.git("commit", "-qam", "resolve conflict")
        self.range = ["--base", new_base, "--head", self.git("rev-parse", "HEAD")]

        scope = self.land(rc=3)
        self.assertIn(f"--ref '{self.ref}'", scope)
        self.assertNotIn("github.com-o-r#1", scope)
        self.follow("scope", scope, **{"$AUTHOR": "pool-a:engine-a@high", "$AUTHOR_ROLE": "orchestrator"})

        review = self.land(rc=3)
        self.assertIn("--merge-from", review)
        self.assertIn(f"--ref '{self.ref}'", review)
        self.assertNotIn("github.com-o-r#1", review)
        result = self.follow("review-round", review, **{
            "$REVIEW_RUN_ID": "resolved", "$REVIEWER": "pool-b:engine-b@high", "$REVIEW_RESULT": "clean",
            "$REVIEW_EVIDENCE": "checks:green", "$IMPLEMENTER": "engine-a",
        })
        self.assertIn("review complete", result)
        self.assertIn("land now", self.land())
        rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
        self.assertEqual({row["ref"] for row in rows if "ref" in row and row["event"] != "gate"},
                         {self.ref})
        self.assertTrue(any(row["event"] == "friction" and row["ref"] == self.ref for row in rows))
        resolved = next(row for row in rows if row.get("run_id") == "resolved")
        self.assertEqual((resolved["scope"], resolved["old_base"], resolved["old_head"]),
                         ("merge-resolution", self.base, self.head))
