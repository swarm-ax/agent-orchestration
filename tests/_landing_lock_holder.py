"""Run a command in this process while another process holds one of its SQLite lock files, as an engine writer would."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import os
from pathlib import Path
import subprocess
import sys
import time
from unittest import mock

from tests._isolation import PROCESS_HANG_TIMEOUT, run_in_process
from tests._orch_test_support import orch

SCRIPTS = Path(orch.__file__).parent
LOCK_TIMEOUT = 0.3  # stands in for `_LOCK_DB_TIMEOUT_SECONDS` (30 s), the wait after which `_sqlite_lock` gives up
POLL = 0.05  # the landing and reviews locks' poll interval
_HOLD = """import sys
sys.path.insert(0, sys.argv[1])
import orch_ledger
with orch_ledger._sqlite_lock(sys.argv[2]):
    print("held", flush=True)
    sys.stdin.read()
"""


def run_while_held(test, lock, *args, held=lambda: None, command="land-check"):
    """Run `COMMAND ARGS` (`land-check` by default) until it has found `lock` busy for twice the lock timeout, run `held`, then release.

    A spy on `_sqlite_lock` is the readiness signal: it records each attempt that found the lock busy.
    """
    busy = []
    sqlite_lock = orch._sqlite_lock

    @contextmanager
    def spy(path, *, blocking=True):
        with sqlite_lock(path, blocking=blocking) as acquired:
            if acquired is False and os.path.abspath(path) == os.path.abspath(lock):
                busy.append(time.monotonic())
            yield acquired

    with (subprocess.Popen([sys.executable, "-c", _HOLD, str(SCRIPTS), lock],
                           stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as holder,
          mock.patch.object(orch._ledger, "_LOCK_DB_TIMEOUT_SECONDS", LOCK_TIMEOUT),
          mock.patch.object(orch, "_sqlite_lock", spy), ThreadPoolExecutor(max_workers=1) as pool):
        try:
            test.assertEqual(holder.stdout.readline(), "held\n")
            run = pool.submit(run_in_process, orch, str(SCRIPTS / "orch.py"), command, *args,
                              "--catalog", str(test.catalog), cwd=test.root, env=test.env)
            limit = time.monotonic() + 60
            while not run.done() and not (busy and busy[-1] - busy[0] > 2 * LOCK_TIMEOUT) and time.monotonic() < limit:
                time.sleep(0.01)
            test.assertFalse(run.done(), f"{command} stopped waiting for the lock")
            test.assertTrue(busy and busy[-1] - busy[0] > 2 * LOCK_TIMEOUT, f"{command} never found the lock busy")
            test.assertLessEqual(len(busy), (busy[-1] - busy[0]) / (POLL * 0.8) + 2, f"{command} polls without sleeping")
            held()
        finally:
            holder.stdin.close()
        result = run.result(timeout=PROCESS_HANG_TIMEOUT)
    return result.returncode, result.stdout + result.stderr
