"""Scope receipts keep the verified identity of the ref they were asked about (#1390)."""

import json
import shlex
import unittest

from tests import test_land_receipts as receipts
from tests._isolation import isolate_module

setUpModule = isolate_module

URL = "https://github.com/acme/widgets/pull/42"


class ScopeRefIdentity(receipts.ReceiptFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.review_limit(12)
        self.git("remote", "set-url", "origin", "https://github.com/acme/widgets.git")

    def implementation_rows(self):
        rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
        return [row for row in rows if row.get("event") == "implementation"]

    def rebased_review(self, ref):
        """Rebase a reviewed range, then follow the printed scope and review commands."""
        self.ref = ref
        old = f"{self.base}..{self.head}"
        self.scope()
        self.review("approved", "pool-b", "engine-b")
        receipts.RebaseReview.rebase(self, record_author=False, separate_fix=False)
        options = ("--run-id", "range-diff", "--result", "clean", "--evidence", "checks:green",
                   "--reviewer", "pool-a:engine-a@high", "--implementer", "engine-b", *self.range, "--rebase-from", old)
        action = self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", ref, *options, rc=1).splitlines()[-1]
        scope, _, retry = action.removeprefix("action: record scope for ").partition("; then record with ")
        scope = shlex.split(scope.partition(" with ")[2])
        retry = shlex.split(retry)
        self.assertEqual(scope[scope.index("--ref") + 1], ref)
        self.assertEqual(retry[retry.index("--ref") + 1], ref)
        self.cli(scope[1], *(dict(AUTHOR="pool-b:engine-b@high", AUTHOR_ROLE="implementer").get(
            arg.lstrip("$"), arg) for arg in scope[2:]))
        return self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", ref, *options)

    def test_pull_request_url_records_a_verified_identity(self):
        self.ref = URL
        self.scope()
        fact = self.implementation_rows()[0]["ref_identity"]
        self.assertEqual((fact["kind"], fact["repo_path"], fact["item_id"]), ("pr", "acme/widgets", "42"))

    def test_pull_request_url_survives_a_rebase_review(self):
        self.assertIn("(range-diff)", self.rebased_review(URL))
        self.assertEqual({row["ref_identity"]["kind"] for row in self.implementation_rows()}, {"pr"})

    def test_local_ref_is_unchanged(self):
        self.assertIn("(range-diff)", self.rebased_review("EX-7"))
