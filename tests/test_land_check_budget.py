"""Temporary absolute budget for Python land-check (#1714)."""

import unittest

from tools import performance


class LandCheckBudgetTests(unittest.TestCase):
    def test_land_check_has_a_temporary_budget_and_keeps_the_relative_check(self):
        def failed(name, value, reference):
            return performance.compare({name: value}, {name: reference}, 20, 150, lambda _: None, noise=10)
        self.assertFalse(failed("land-check", 268, 265.5))
        self.assertTrue(failed("land-check", 301, 265.5))
        self.assertFalse(failed("land-check", 240, 200))
        self.assertTrue(failed("land-check", 241, 200))
        for name in ("check", "select", "hook"):
            with self.subTest(name=name):
                self.assertFalse(failed(name, 150, 140))
                self.assertTrue(failed(name, 151, 140))
