"""tests/_oracle.py: recorded digests catch a changed answer, a missing record and an update made without the script."""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)
from tests import _oracle  # noqa: E402
from tests._isolation import isolate_module  # noqa: E402

setUpModule = isolate_module


class TestOracle(unittest.TestCase):
    def oracle(self, update=False, recorded=None):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        if recorded is not None:
            Path(tmp.name, "demo.json").write_text(json.dumps(recorded), encoding="utf-8")
        with patch.object(_oracle, "DIRECTORY", Path(tmp.name)), patch.dict(os.environ, {"ORACLE_UPDATE": "1" if update else "0"}):
            with patch.object(os, "geteuid", lambda: 1000):
                return _oracle.Oracle("demo")

    def test_canon_ignores_set_order_and_keeps_types(self):
        self.assertEqual(_oracle.canon({"b", "a"}), _oracle.canon({"a", "b"}))
        self.assertNotEqual(_oracle.canon(1), _oracle.canon(True))
        self.assertNotEqual(_oracle.canon((1,)), _oracle.canon([1]))

    def test_recording_then_verifying_without_the_script(self):
        writer = self.oracle(update=True)
        writer.check(self, "group", "one", ["x"], ["x"])
        writer.check(self, "group", "two", {"a"}, {"a"})
        writer.save()
        recorded = json.loads(writer.path.read_text(encoding="utf-8"))
        reader = self.oracle(recorded=recorded)
        reader.check(self, "group", "one", ["x"])
        reader.check(self, "group", "two", {"a"})
        for answer in (["y"], ["x", "x"]):
            with self.assertRaises(AssertionError):
                self.oracle(recorded=recorded).check(self, "group", "one", answer)

    def test_a_missing_or_short_record_fails(self):
        with self.assertRaises(AssertionError):
            self.oracle(recorded={}).check(self, "group", "one", 1)
        recorded = {"group": _oracle.digest(1)}
        reader = self.oracle(recorded=recorded)
        reader.check(self, "group", "one", 1)
        with self.assertRaises(AssertionError):
            reader.check(self, "group", "two", 2)

    def test_a_disagreeing_script_is_never_recorded(self):
        writer = self.oracle(update=True)
        with self.assertRaises(AssertionError):
            writer.check(self, "group", "one", 1, 2)
        self.assertEqual(writer.fresh, {})

    def test_a_group_with_a_disagreement_keeps_its_old_record(self):
        recorded = {"group": _oracle.digest(1) + _oracle.digest(2), "other": _oracle.digest(3)}
        writer = self.oracle(update=True, recorded=recorded)
        writer.check(self, "group", "one", 1, 1)
        with self.assertRaises(AssertionError):
            writer.check(self, "group", "two", 2, 9)
        writer.check(self, "other", "one", 3, 3)
        writer.save()
        self.assertEqual(json.loads(writer.path.read_text(encoding="utf-8")), recorded)

    def test_updating_without_the_script_still_verifies(self):
        recorded = {"group": _oracle.digest(1)}
        writer = self.oracle(update=True, recorded=recorded)
        with self.assertRaises(AssertionError):
            writer.check(self, "group", "one", 2)
        self.oracle(update=True, recorded=recorded).check(self, "group", "one", 1)

    def test_a_root_update_is_refused(self):
        with patch.dict(os.environ, {"ORACLE_UPDATE": "1"}), patch.object(os, "geteuid", lambda: 0):
            with self.assertRaises(RuntimeError):
                _oracle.Oracle("demo")


if __name__ == "__main__":
    unittest.main()
