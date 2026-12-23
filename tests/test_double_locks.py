"""The flock files of earlier releases are taken together with a SQLite lock file the engine shares (#618).

An old writer holds only the flock, an engine writer only the SQLite file: a release that takes both
waits for either one, and the three exclude each other from one release to the next. Each site runs
its real code in a child process whose lock calls are spied on, so a site that stops taking a lock
fails here even when a timing signal would still look right.
"""

import ast
import hashlib
import os
import select
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from tests._landing_lock_holder import _HOLD, SCRIPTS

_FLOCK = """import sys
sys.path.insert(0, sys.argv[1])
import orch_ledger
with orch_ledger._file_lock(sys.argv[2]):
    print("held", flush=True)
    sys.stdin.read()
"""
_CHILD = """import contextlib, os, sys
sys.path.insert(0, sys.argv[1])
import orch


def spy(name, real):
    @contextlib.contextmanager
    def lock(path, **kw):
        print(name, os.path.abspath(path), flush=True)
        with real(path, **kw) as got:
            yield got
    return lock


orch._file_lock, orch._sqlite_lock = spy("flock", orch._file_lock), spy("sqlite", orch._sqlite_lock)
mode, root = sys.argv[2], sys.argv[3]
if mode == "nudges":
    orch._sibling_module("orch_board")._board_nudges(orch, {"p": "nudge"}, "2026-12-23", root + "/plans", True, None)
elif mode == "save":
    orch._sibling_module("orch_issue_flow")._save(
        orch, orch._sibling_module("orch_item_refs"), root + "/.forge-cache.json", "demo",
        {"cached_at": "2026-01-01T00:00:00+00:00", "summary": "x"})
else:
    status = orch.main(sys.argv[4:])
    print("done", status, flush=True)
    sys.exit(status)
print("done 0", flush=True)
"""
_COUNT = """import sys, time
from contextlib import ExitStack
sys.path.insert(0, sys.argv[1])
import orch
path, kind, start, ledger = sys.argv[2], sys.argv[3], float(sys.argv[4]), sys.argv[5]
writes = orch._ledger_writes()
while time.time() < start:
    pass
for _ in range(30):
    with ExitStack() as locks:
        if kind == "new":
            locks.enter_context(writes.write_lock(ledger, ".reports.lock", True, orch._file_lock, orch._sqlite_lock))
        elif kind == "old":
            locks.enter_context(orch._file_lock(os.path.realpath(ledger) + ".reports.lock"))
        else:
            locks.enter_context(orch._sqlite_lock(os.path.realpath(ledger) + ".reports.lock.sqlite"))
        count = int(open(path).read())
        time.sleep(0.0003)
        open(path, "w").write(str(count + 1))
"""
_COUNT = _COUNT.replace("import sys, time", "import os, sys, time")
RECEIPT = hashlib.sha256(b"k1").hexdigest()[:3]
_SITES = {  # name: (child mode, flock file, SQLite lock file)
    "nudge claim": ("nudges", "plans/.board-nudges.json.lock", "plans/.board-nudges.json.lock.sqlite"),
    "owner questions": ("board", "plans/.board-nudges.json.lock", "plans/.board-nudges.json.lock.sqlite"),
    "skill versions": ("board", "plans/.skill-versions.json.lock", "plans/.skill-versions.json.lock.sqlite"),
    "reports": ("report", "ledger.jsonl.reports.lock", "ledger.jsonl.reports.lock.sqlite"),
    "idempotency receipt": ("key", f".idempotency/lock-{RECEIPT}", f".idempotency/lock-{RECEIPT}.lock.sqlite"),
    "idempotency sweep": ("key", ".idempotency/.sweep.lock", ".idempotency/.sweep.lock.sqlite"),
}


def _holder(kind, lock):
    process = subprocess.Popen([sys.executable, "-I", "-B", "-c", _FLOCK if kind == "flock" else _HOLD, str(SCRIPTS), lock],
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    process.stdout.readline()
    return process


class DoubleLocks(unittest.TestCase):
    def fresh(self):
        self.root = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        os.makedirs(os.path.join(self.root, "plans"))
        os.makedirs(os.path.join(self.root, ".idempotency"))
        subprocess.run(["git", "init", "-q", os.path.join(self.root, "repo")], check=True)
        subprocess.run(["git", "-C", os.path.join(self.root, "repo"), "remote", "add", "origin",
                        "https://github.com/demo/demo.git"], check=True)
        Path(self.root, "assets.yaml").write_text("providers: {}\n", encoding="utf-8")

    def child(self, mode):
        common = ["--assets", f"{self.root}/assets.yaml", "--ledger", f"{self.root}/ledger.jsonl",
                  "--repo", f"{self.root}/repo", "--now", "2026-12-23T10:00:00Z"]
        report = ["report", "--event", "ev1", "--kind", "update", *common]
        argv = {"board": ["board", "--mine", "t1", "--plans-dir", f"{self.root}/plans", *common],
                "report": report, "key": [*report, "--idempotency-key", "k1"]}.get(mode, [mode])
        kind = mode if mode in ("nudges", "save") else "cli"
        process = subprocess.Popen([sys.executable, "-I", "-B", "-c", _CHILD, str(SCRIPTS), kind, self.root, *argv],
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0, env={**os.environ, "HOME": self.root})
        self.addCleanup(process.kill)
        return process

    def lines(self, process, until):
        """The child's lock requests up to `until`; fails when it never makes that request."""
        seen = []
        while until not in seen:
            ready, _, _ = select.select([process.stdout], [], [], 30)
            line = process.stdout.readline().decode().strip() if ready else ""
            self.assertTrue(line, f"the site never requested {until}; it requested {seen}")
            seen.append(line)
        return seen

    def waits(self, site, kind):
        self.fresh()
        mode, flock, sqlite = _SITES[site]
        lock = os.path.join(self.root, flock if kind == "flock" else sqlite)
        holder = _holder(kind, lock)
        self.addCleanup(holder.kill)
        process = self.child(mode)
        self.lines(process, f"{'flock' if kind == 'flock' else 'sqlite'} {lock}")
        time.sleep(1.0)
        early = process.poll() is not None
        holder.stdin.close()
        holder.wait()
        out, errors = (text.decode() for text in process.communicate(timeout=60))
        self.assertFalse(early, f"{site} ran while a {kind} holder had {lock}: {out[-300:]} {errors[-300:]}")
        self.assertIn("done 0", out)
        self.assertEqual(process.returncode, 0, out + errors)

    def test_every_blocking_site_waits_for_an_old_flock_holder(self):
        for site in _SITES:
            with self.subTest(site=site):
                self.waits(site, "flock")

    def test_every_blocking_site_waits_for_an_engine_style_sqlite_holder(self):
        for site in _SITES:
            with self.subTest(site=site):
                self.waits(site, "sqlite")

    def test_the_forge_cache_save_waits_for_an_old_flock_holder(self):
        self.fresh()
        lock = os.path.join(self.root, ".forge-cache.json.lock")
        holder = _holder("flock", lock)
        self.addCleanup(holder.kill)
        process = self.child("save")
        self.lines(process, f"flock {lock}")
        time.sleep(1.0)
        self.assertIsNone(process.poll(), "the cache save ran while an old flock holder had the cache")
        holder.stdin.close()
        holder.wait()
        self.assertIn(b"done", process.communicate(timeout=60)[0])
        self.assertTrue(os.path.exists(os.path.join(self.root, ".forge-cache.json")))

    def test_the_forge_cache_save_gives_way_to_an_engine_style_holder_without_writing(self):
        self.fresh()
        lock = os.path.join(self.root, ".forge-cache.json.lock.sqlite")
        holder = _holder("sqlite", lock)
        self.addCleanup(holder.kill)
        started = time.monotonic()
        process = self.child("save")
        out = process.communicate(timeout=60)[0].decode()
        self.assertLess(time.monotonic() - started, 20, "the cache save waited for the busy SQLite lock")
        self.assertIn(f"sqlite {lock}", out)
        self.assertIn("done", out)
        self.assertFalse(os.path.exists(os.path.join(self.root, ".forge-cache.json")), "it wrote without the lock")
        holder.stdin.close()
        holder.wait()

    def test_the_forge_cache_writers_take_both_locks_and_write_only_when_they_hold_both(self):
        for name, function in (("orch_item_refs.py", "_forge_states"), ("orch_item_refs.py", "reconcile_issue_signatures"),
                               ("orch_issue_flow.py", "_save")):
            with self.subTest(function=function):
                tree = ast.parse((SCRIPTS / name).read_text(encoding="utf-8"))
                node = next(item for item in ast.walk(tree) if isinstance(item, ast.FunctionDef) and item.name == function)
                writers = [w for w in ast.walk(node) if isinstance(w, ast.With)
                           and any("_file_lock" in ast.dump(item) for item in w.items)
                           and any("_atomic_text" in ast.dump(sub) for sub in w.body)]
                self.assertTrue(writers, f"{function} no longer writes the cache under a lock")
                for writer in writers:
                    calls = {ast.unparse(item.context_expr).split("(")[0] for item in writer.items}
                    self.assertEqual(calls, {"core._file_lock", "core._sqlite_lock"}, function)
                    self.assertIn("blocking=False", ast.unparse(writer.items[1].context_expr))
                    self.assertTrue(any(isinstance(test, ast.Name) and test.id == "held"
                                        for stmt in ast.walk(writer) if isinstance(stmt, ast.If)
                                        for test in ast.walk(stmt.test)), f"{function} writes without checking `held`")

    def test_board_publish_refuses_every_lock_sqlite_target(self):
        for name in ("ledger.jsonl.reports.lock.sqlite", ".idempotency/lock-abc.lock.sqlite", "x.lock.sqlite-journal"):
            with self.subTest(name=name):
                self.fresh()
                target = os.path.join(self.root, name)
                os.makedirs(os.path.dirname(target), exist_ok=True)
                before = b"not json"
                Path(target).write_bytes(before)
                run = subprocess.run([sys.executable, "-I", "-B", str(SCRIPTS / "orch.py"), "board", "--plans-dir", f"{self.root}/plans",
                                      "--assets", f"{self.root}/assets.yaml", "--ledger", f"{self.root}/ledger.jsonl",
                                      "--publish", target, "--now", "2026-12-23T10:00:00Z"],
                                     capture_output=True, text=True, env={**os.environ, "HOME": self.root})
                self.assertIn("pass a writable board --publish file", run.stdout + run.stderr)
                self.assertEqual(Path(target).read_bytes(), before)

    def test_old_new_and_engine_writers_lose_no_update(self):
        for kinds in (("old", "new"), ("new", "engine"), ("new", "new")):
            with self.subTest(kinds=kinds):
                self.fresh()
                counter = os.path.join(self.root, "counter")
                ledger = os.path.join(self.root, "ledger.jsonl")
                Path(counter).write_text("0", encoding="utf-8")
                start = str(time.time() + 1.0)
                workers = [subprocess.Popen([sys.executable, "-I", "-B", "-c", _COUNT, str(SCRIPTS), counter, kind, start, ledger],
                                            stderr=subprocess.PIPE, text=True) for kind in kinds]
                errors = [worker.communicate(timeout=120)[1] for worker in workers]
                self.assertEqual(errors, [""] * len(kinds))
                self.assertEqual(Path(counter).read_text(encoding="utf-8"), str(30 * len(kinds)))


if __name__ == "__main__":
    unittest.main()
