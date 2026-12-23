"""The flock files of earlier releases are taken together with a SQLite lock file the engine shares (#618).

An old writer holds only the flock, an engine writer only the SQLite file: a release that takes both
must wait for either one, and the two must exclude each other from one release to the next.
"""

import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from tests._landing_lock_holder import _HOLD, SCRIPTS

ORCH = SCRIPTS / "orch.py"
_FLOCK = """import sys
sys.path.insert(0, sys.argv[1])
import orch_ledger
with orch_ledger._file_lock(sys.argv[2]):
    print("held", flush=True)
    sys.stdin.read()
"""
_SAVE = """import sys
sys.path.insert(0, sys.argv[1])
import orch
forge = orch._sibling_module("orch_item_refs")
entry = {"cached_at": "2026-01-01T00:00:00+00:00", "summary": "x"}
orch._sibling_module("orch_issue_flow")._save(orch, forge, sys.argv[2] + "/.forge-cache.json", "demo", entry)
print("done", flush=True)
"""
_COUNT = """import sys, time
from contextlib import ExitStack
sys.path.insert(0, sys.argv[1])
import orch_ledger
path, kind, start = sys.argv[2], sys.argv[3], float(sys.argv[4])
while time.time() < start:
    pass
for _ in range(60):
    with ExitStack() as locks:
        if kind in ("old", "new"):
            locks.enter_context(orch_ledger._file_lock(path + ".lock"))
        if kind in ("engine", "new"):
            locks.enter_context(orch_ledger._sqlite_lock(path + ".lock.sqlite"))
        count = int(open(path).read())
        time.sleep(0.0003)
        open(path, "w").write(str(count + 1))
"""
_SITES = {
    "forge cache": ".forge-cache.json.lock",
    "skill versions": "plans/.skill-versions.json.lock",
    "board nudges": "plans/.board-nudges.json.lock",
    "reports": "ledger.jsonl.reports.lock",
    "idempotency receipt": ".idempotency/lock-" + hashlib.sha256(b"k1").hexdigest()[:3],
    "idempotency sweep": ".idempotency/.sweep.lock",
}


def _holder(kind, lock):
    script = _FLOCK if kind == "flock" else _HOLD
    process = subprocess.Popen([sys.executable, "-I", "-B", "-c", script, str(SCRIPTS), lock],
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

    def command(self, site):
        cli = [sys.executable, "-I", "-B", str(ORCH)]
        common = ["--assets", f"{self.root}/assets.yaml", "--ledger", f"{self.root}/ledger.jsonl",
                  "--repo", f"{self.root}/repo", "--now", "2026-12-23T10:00:00Z"]
        report = ["report", "--event", "ev1", "--kind", "update", *common]
        if site == "forge cache":
            return [sys.executable, "-I", "-B", "-c", _SAVE, str(SCRIPTS), self.root]
        if site in ("skill versions", "board nudges"):
            return [*cli, "board", "--mine", "t1", "--plans-dir", f"{self.root}/plans", *common]
        if site.startswith("idempotency"):
            return [*cli, *report, "--idempotency-key", "k1"]
        return [*cli, *report]

    def waits(self, site, kind, lock):
        self.fresh()
        lock = os.path.join(self.root, lock)
        holder = _holder(kind, lock)
        child = subprocess.Popen(self.command(site), stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                 text=True, env={**os.environ, "HOME": self.root})
        self.addCleanup(child.kill)
        self.addCleanup(holder.kill)
        time.sleep(1.5)
        ran = child.poll() is not None
        holder.stdin.close()
        holder.wait()
        output = child.communicate(timeout=60)[0]
        self.assertFalse(ran, f"{site} ran while a {kind} holder had {lock}: {output[:200]}")
        self.assertEqual(child.returncode, 0, output)

    def test_every_site_waits_for_an_old_flock_holder(self):
        for site, lock in _SITES.items():
            with self.subTest(site=site):
                self.waits(site, "flock", lock)

    def test_every_site_waits_for_an_engine_style_sqlite_holder(self):
        for site, lock in _SITES.items():
            with self.subTest(site=site):
                sqlite = lock + (".lock.sqlite" if site == "idempotency receipt" else ".sqlite")
                self.waits(site, "sqlite", sqlite)

    def test_old_new_and_engine_writers_lose_no_update(self):
        for kinds in (("old", "new"), ("new", "engine"), ("new", "new")):
            with self.subTest(kinds=kinds):
                self.fresh()
                counter = os.path.join(self.root, "counter")
                Path(counter).write_text("0", encoding="utf-8")
                start = str(time.time() + 1.0)
                workers = [subprocess.Popen([sys.executable, "-I", "-B", "-c", _COUNT, str(SCRIPTS), counter, kind, start],
                                            stderr=subprocess.PIPE, text=True) for kind in kinds]
                errors = [worker.communicate(timeout=120)[1] for worker in workers]
                self.assertEqual(errors, [""] * len(kinds))
                self.assertEqual(Path(counter).read_text(encoding="utf-8"), str(60 * len(kinds)))

    def test_no_site_takes_a_bare_flock(self):
        import ast
        for name in ("orch_item_refs.py", "orch_issue_flow.py", "orch_board.py", "orch_idempotency.py", "orch_decisions.py"):
            tree = ast.parse((SCRIPTS / name).read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                if not isinstance(node, ast.With):
                    continue
                calls = {getattr(item.context_expr.func, "attr", None) for item in node.items
                         if isinstance(item.context_expr, ast.Call)}
                if "_file_lock" in calls:
                    self.assertIn("_sqlite_lock", calls, f"{name}:{node.lineno} takes the flock without its SQLite lock")


if __name__ == "__main__":
    unittest.main()
