"""Run land-check while another process holds one of its SQLite lock files, as an engine writer would."""

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import subprocess
import sys
import time

from tests._isolation import run_cli
from tests._orch_test_support import orch

SCRIPTS = Path(orch.__file__).parent
_HOLD = """import sys
sys.path.insert(0, sys.argv[1])
import orch_ledger
with orch_ledger._sqlite_lock(sys.argv[2]):
    print("held", flush=True)
    sys.stdin.read()
"""


def land_while_held(test, lock, *args, held=lambda: None):
    """`land-check ARGS` must still be waiting 2 s after it starts; `held` checks the forge then."""
    holder = subprocess.Popen([sys.executable, "-c", _HOLD, str(SCRIPTS), lock],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    test.addCleanup(holder.wait, 10)
    test.addCleanup(holder.kill)
    test.assertEqual(holder.stdout.readline(), "held\n")
    with ThreadPoolExecutor(max_workers=1) as pool:
        run = pool.submit(run_cli, SCRIPTS / "orch.py", "land-check", *args, "--catalog", str(test.catalog),
                          cwd=test.root, env=test.env, capture_output=True, text=True, timeout=60)
        time.sleep(2)
        try:
            test.assertFalse(run.done(), "land-check did not wait for the lock")
            held()
        finally:
            holder.stdin.close()
        result = run.result()
    return result.returncode, result.stdout + result.stderr
