"""Smoke runner isolation across importing test modules."""

import unittest
from unittest import mock

from tests import _orch_test_support as support
from tests.test_land_receipts import ReceiptFixture


class ModuleSmokeCoverage(unittest.TestCase):
    def test_receipt_fixture_uses_a_runner_per_importing_module(self):
        first = type("First", (ReceiptFixture,), {"__module__": "module_a"})()
        second = type("Second", (ReceiptFixture,), {"__module__": "module_b"})()
        runners = [mock.Mock(return_value="first"), mock.Mock(return_value="second")]
        with mock.patch.dict(support._module_smoke_runners, {}, clear=True), \
             mock.patch.object(support, "smoke_each_command", side_effect=runners) as factory:
            self.assertEqual(first.cli_runner("script", "scope"), "first")
            self.assertEqual(first.cli_runner("script", "scope"), "first")
            self.assertEqual(second.cli_runner("script", "scope"), "second")
        self.assertEqual(factory.call_count, 2)
        self.assertEqual(runners[0].call_count, 2)
        self.assertEqual(runners[1].call_count, 1)
