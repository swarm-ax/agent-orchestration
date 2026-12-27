"""Isolated subprocess runners for unit suite profiling."""

from concurrent.futures import ThreadPoolExecutor
import contextlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

ENTRY = Path(__file__).with_name("performance.py")
WORKER_ROOT_ENV = "AO_SUITE_WORKER_ROOT"

NICE_EXEC = """
import os
import sys
try:
    os.setpriority(os.PRIO_PROCESS, 0, max(10, os.getpriority(os.PRIO_PROCESS, 0)))
except (AttributeError, OSError):
    pass
os.execv(sys.executable, [sys.executable, *sys.argv[1:]])
"""


def worker_python_args(*args):
    return args if os.environ.get("CI") else ("-I", "-S", "-c", NICE_EXEC, *args)


def _managed_tmpdir():
    managed, tmpdir = os.environ.get("AO_SCRATCH_MANAGED_DIR", ""), os.environ.get("TMPDIR", "")
    if managed and tmpdir and f"{os.path.abspath(tmpdir)}/".startswith(f"{os.path.abspath(managed)}/"):
        return os.path.abspath(tmpdir), managed
    return None


def _test_scratch():
    if __package__:
        from .test_scratch import test_scratch
        return test_scratch
    root = str(Path(__file__).resolve().parents[1])
    if root not in sys.path:
        sys.path.insert(0, root)
    from tools.test_scratch import test_scratch
    return test_scratch


def run_suite(root, index, count, *, full=False):
    # A distinct interpreter includes discovery, import and shutdown costs for this shard.
    argv = [sys.executable, *worker_python_args("-I", str(ENTRY), str(index), str(count))]
    inherited = _managed_tmpdir()
    with contextlib.nullcontext() if inherited else _test_scratch()():
        base, managed = inherited if inherited else (os.environ["TMPDIR"], os.environ["AO_SCRATCH_MANAGED_DIR"])
        env = dict(os.environ)
        env.pop("AO_SUITE_CI_TIMINGS", None)
        with tempfile.TemporaryDirectory(prefix="ao-suite-", dir=base) as scratch:
            env["TMPDIR"] = scratch
            env["TEMP"] = scratch
            env["TMP"] = scratch
            env["AO_TEST_TMPDIR"] = scratch
            env["AO_SCRATCH_MANAGED_DIR"] = managed
            env[WORKER_ROOT_ENV] = base
            result = subprocess.run(argv, cwd=root, capture_output=True, text=True, env=env)
    if result.returncode:
        if full:
            print(result.stderr, file=sys.stderr, end="")
        raise ValueError("unit tests failed")
    return json.loads(result.stdout)


def run_profile_workers(batches):
    argv = [sys.executable, *worker_python_args("-I", str(ENTRY), "--suite-worker")]
    inherited = _managed_tmpdir()
    with contextlib.nullcontext() if inherited else _test_scratch()():
        base, managed = inherited if inherited else (os.environ["TMPDIR"], os.environ["AO_SCRATCH_MANAGED_DIR"])
        worker_env = dict(os.environ)
        worker_root = worker_env.pop(WORKER_ROOT_ENV, None) or base
        worker_env["AO_SCRATCH_MANAGED_DIR"] = managed

        def run_worker(task):
            scratch, names = task
            env = {
                **worker_env,
                "TMPDIR": scratch,
                "TEMP": scratch,
                "TMP": scratch,
                "AO_TEST_TMPDIR": scratch,
            }
            return subprocess.run(argv, input=json.dumps(names), capture_output=True, text=True, env=env)

        with contextlib.ExitStack() as scratch_dirs:
            tasks = [
                (scratch_dirs.enter_context(tempfile.TemporaryDirectory(prefix="ao-w-", dir=worker_root)), names)
                for names in batches
            ]
            with ThreadPoolExecutor(max_workers=len(tasks)) as pool:
                workers = list(pool.map(run_worker, tasks))
    if any(worker.returncode for worker in workers):
        for worker in workers:
            if worker.returncode:
                print(worker.stderr or f"unit worker exited {worker.returncode}\n", file=sys.stderr, end="")
        return None
    results = [json.loads(worker.stdout) for worker in workers]
    return {"count": sum(result["count"] for result in results),
            "timings": [tuple(row) for result in results for row in result["timings"]],
            "fixtures": [tuple(row) for result in results for row in result["fixtures"]]}
