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


def _caller_scratch_root(env):
    for name in ("TMPDIR", "AO_TEST_TMPDIR"):
        value = env.get(name)
        if value and os.path.isdir(value):
            return value
    return None


def run_suite(root, index, count, *, full=False):
    # A distinct interpreter includes discovery, import and shutdown costs for this shard.
    argv = [sys.executable, *worker_python_args("-I", str(ENTRY), str(index), str(count))]
    env = dict(os.environ)
    env.pop("AO_SUITE_CI_TIMINGS", None)
    scratch = tempfile.TemporaryDirectory(prefix="ao-suite-", dir=_caller_scratch_root(env))
    try:
        env.update(TMPDIR=scratch.name, TMP=scratch.name, TEMP=scratch.name, AO_TEST_TMPDIR=scratch.name)
        env[WORKER_ROOT_ENV] = str(Path(scratch.name).parent)
        result = subprocess.run(argv, cwd=root, capture_output=True, text=True, env=env)
    finally:
        scratch.cleanup()
    if result.returncode:
        if full:
            print(result.stderr, file=sys.stderr, end="")
        raise ValueError("unit tests failed")
    return json.loads(result.stdout)


def run_profile_workers(batches):
    argv = [sys.executable, *worker_python_args("-I", str(ENTRY), "--suite-worker")]
    worker_env = dict(os.environ)
    worker_root = worker_env.pop(WORKER_ROOT_ENV, None) or _caller_scratch_root(worker_env)

    def run_worker(task):
        scratch, names = task
        env = {**worker_env, "TMPDIR": scratch, "TEMP": scratch, "TMP": scratch, "AO_TEST_TMPDIR": scratch}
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
