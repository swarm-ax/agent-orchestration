"""Telemetry rows are not identity evidence for review-round or land-check."""

import json
import unittest
from argparse import Namespace
from unittest.mock import patch

from tests._isolation import isolate_module
from tests._orch_test_support import orch
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module
refs = orch._refs
EVENTS = ("usage", "quota-sample")
REPO = "github.com/team/example"


class TelemetryRows(ReceiptFixture, unittest.TestCase):
    ref = REPO + "#7"

    def test_review_round_and_land_check_ignore_telemetry(self):
        self.git("remote", "set-url", "origin", f"https://{REPO}.git")
        self.scope()
        clean = self.ledger.read_bytes()
        for event in EVENTS:
            with self.subTest(event=event):
                self.ledger.write_bytes(clean)
                row = {"event": event, "repo": None, "ref": "#7", "head": self.head}
                with self.ledger.open("a") as ledger:
                    ledger.write(json.dumps(row) + "\n")
                output = self.record("first", self.head)
                output += self.land(risk="low")
                self.assertNotIn("shadow=", output)
                self.assertNotIn("ref_shadow", self.ledger.read_text())

    def test_shadow_match_and_decorate_ignore_telemetry(self):
        for event in EVENTS:
            with self.subTest(event=event), refs.change_input(orch, Namespace(cmd="review-round", ref=self.ref)), \
                    patch.object(orch._forge, "fetch_repositories", return_value=[("origin", REPO)]):
                row = {"event": event, "repo": None, "ref": "#7"}
                self.assertFalse(refs.shadow_match(row, True, "review-round", "example"))
                named = dict(row, repo="example")
                self.assertEqual(refs.decorate(named), named)


if __name__ == "__main__":
    unittest.main()
