"""The shared test helpers can be imported without importing the skill's Python scripts."""

import os
import subprocess
import sys
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)
from tests._isolation import isolate_module  # noqa: E402

setUpModule = isolate_module


class TestNeutralHelpers(unittest.TestCase):
    def run_python(self, code):
        env = {key: value for key, value in os.environ.items() if key != "PYTHONPATH"}
        return subprocess.run([sys.executable, "-I", "-c", f"import sys; sys.path.insert(0, {REPO_ROOT!r}); {code}"],
                              capture_output=True, text=True, env=env)

    def test_importing_the_helpers_does_not_import_orch(self):
        run = self.run_python("import tests._orch_test_support as s, tests._git_repo_fixture as g; assert 'orch' not in sys.modules, sorted(sys.modules)")
        self.assertEqual(run.returncode, 0, run.stderr)

    def test_the_orch_module_is_still_available_on_demand(self):
        run = self.run_python("from tests._orch_test_support import orch; assert orch.__name__ == 'orch' and 'orch' in sys.modules")
        self.assertEqual(run.returncode, 0, run.stderr)
        run = self.run_python("import tests._orch_test_support as s; s.nope")
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("AttributeError", run.stderr)


if __name__ == "__main__":
    unittest.main()
