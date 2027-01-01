"""Tests for Policy-Blob-Hash base invariance, auto-fetch, lock isolation, and Merge-queue-checks."""

from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import unittest

from tests._isolation import PROCESS_HANG_TIMEOUT, isolate_module, run_cli
from tests._landing_adapter_fixture import LandingAdapterFixture
from tests._orch_test_support import orch, run_orch_in_process
from tests import test_landing_adapter_github as _gh_mod

setUpModule = isolate_module


def _status_payload(head, *, issues=(), checks=None, **extra):
    payload = {
        "headRefOid": head,
        "baseRefName": "main",
        "merged": False,
        "closed": False,
        "mergeQueueEntry": None,
        "mergeStateStatus": "CLEAN",
        "timelineItems": {"nodes": []},
        "closingIssuesReferences": {
            "nodes": [{"number": n, "repository": {"nameWithOwner": "team/example"}} for n in issues],
            "pageInfo": {"hasNextPage": False, "endCursor": None},
        },
    }
    payload.update(extra)
    return payload


class LandingBaseInvarianceTest(LandingAdapterFixture, unittest.TestCase):
    install_github_double = _gh_mod.LandingAdapter.install_github_double
    github_gate = _gh_mod.LandingAdapter.github_gate
    def _advance_main_unrelated(self, parent=None, filename="unrelated.txt", content="bump\n"):
        """Commit an unrelated file on main without changing policy files or candidate HEAD."""
        parent = parent or self.target["base"]
        base_env = self.env
        self.env = {**base_env, "GIT_INDEX_FILE": str(self.root / "adv-index")}
        try:
            self.git("read-tree", parent)
            src = self.root / "adv-blob.txt"
            src.write_text(content)
            blob = self.git("hash-object", "-w", str(src))
            self.git("update-index", "--add", "--cacheinfo", f"100644,{blob},{filename}")
            tree = self.git("write-tree")
            return self.git("commit-tree", tree, "-p", parent, "-m", f"advance {filename}")
        finally:
            self.env = base_env

    def _force_push_main(self, content="rewritten\n"):
        """Create a commit on main that is NOT a descendant of M1 (simulating force-push)."""
        base_env = self.env
        self.env = {**base_env, "GIT_INDEX_FILE": str(self.root / "fp-index")}
        try:
            self.git("read-tree", self.base)
            src = self.root / "fp-blob.txt"
            src.write_text(content)
            blob = self.git("hash-object", "-w", str(src))
            self.git("update-index", "--add", "--cacheinfo", f"100644,{blob},rewrite.txt")
            tree = self.git("write-tree")
            return self.git("commit-tree", tree, "-p", self.base, "-m", "rewritten main")
        finally:
            self.env = base_env

    def _enable_status(self):
        (self.root / "status-enabled").touch()

    def test_queue_main_moved_same_policy_blob_allowed_one_call(self):
        self._enable_status()
        m1 = self.target["base"]
        m2 = self._advance_main_unrelated(m1)
        self.set_forge(merge_queue=True, next_base=m2)
        out = self.gate("--operation", "merge")
        self.assertEqual(out.splitlines()[-1], "queued", out)
        self.assertEqual(self.operations().count("queue"), 1)

    def test_queue_main_moved_same_policy_blob_allowed_receipt(self):
        self.set_forge(merge_queue=True)
        self.prepare()
        m2 = self._advance_main_unrelated(self.target["base"])
        self.set_forge(merge_queue=True, base=m2)
        out = self.execute("merge")
        self.assertIn("action: queued", out)
        self.assertEqual(self.operations().count("queue"), 1)

    def test_queue_policy_blob_changed_orchestration_md_fails_closed(self):
        self._enable_status()
        m1 = self.target["base"]
        m2 = self._advance_main_unrelated(
            m1,
            filename=".agents/orchestration.md",
            content=self.base_policy() + "- High risk: index.txt\n",
        )
        self.set_forge(merge_queue=True, next_base=m2)
        out = self.gate("--operation", "merge", rc=3)
        self.assertIn("held:", out)
        self.assertEqual(self.operations().count("queue"), 0)

    def test_queue_policy_blob_changed_agents_md_fails_closed(self):
        self._enable_status()
        m1 = self.target["base"]
        m2 = self._advance_main_unrelated(
            m1,
            filename="AGENTS.md",
            content="# Repo\n## Orchestration\n- High risk: **\n",
        )
        self.set_forge(merge_queue=True, next_base=m2)
        out = self.gate("--operation", "merge", rc=3)
        self.assertIn("held:", out)
        self.assertEqual(self.operations().count("queue"), 0)

    def test_queue_force_push_non_ancestor_fails_closed(self):
        self._enable_status()
        m1 = self._advance_main_unrelated(self.base, filename="m1.txt", content="one\n")
        self.target["base"] = m1
        self.git("update-ref", "refs/remotes/origin/main", m1)
        m2 = self._force_push_main("two\n")
        self.set_forge(merge_queue=True, base=m1, next_base=m2)
        out = self.gate("--operation", "merge", rc=3)
        self.assertIn("held:", out)
        self.assertEqual(self.operations().count("queue"), 0)

    def test_queue_merge_base_changed_fails_closed(self):
        self._enable_status()
        self.set_forge(merge_queue=True, next_base=self.head)
        out = self.gate("--operation", "merge", rc=3)
        self.assertIn("held:", out)
        self.assertEqual(self.operations().count("queue"), 0)

    def test_queue_linked_issues_changed_fails_closed(self):
        self._enable_status()
        adapter = self.root / "issue-drift-adapter"
        adapter.write_text(f"#!{sys.executable}\n" + """
import json, sys
from pathlib import Path
req = json.load(sys.stdin)
state_file = Path("forge.json")
state = json.loads(state_file.read_text())
count_file = Path("reads.txt")
reads = int(count_file.read_text()) if count_file.exists() else 0
if req["operation"] == "read":
    reads += 1
    count_file.write_text(str(reads))
    issues = ["forge.example/team/example#17"] if reads == 1 else ["forge.example/team/example#18"]
    print(json.dumps({**state, "linked_issues": issues}))
elif req["operation"] == "status":
    print(json.dumps({"status": "not admitted"}))
elif req["operation"] == "queue":
    Path("queued").write_text("yes")
""")
        adapter.chmod(0o700)
        self.set_forge(merge_queue=True)
        out = self.cli(
            "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
            "--adapter", str(adapter), "--target", self.ref, "--operation", "merge", rc=3,
        )
        self.assertIn("held:", out)
        self.assertFalse((self.root / "queued").exists())

    def test_no_queue_and_merged_result_check_keep_strict_base(self):
        self._enable_status()
        m2 = self._advance_main_unrelated(self.target["base"])
        self.set_forge(merge_queue=False, next_base=m2)
        out = self.gate("--operation", "merge", rc=3)
        self.assertIn("held:", out)
        self.assertEqual(self.operations().count("merge"), 0)
        tip = self.set_base_policy(
            self.base_policy() + '- Merge-queue: on\n- Merged-result check: ["true"]\n'
        )
        self.adopt_policy_tip()
        m3 = self._advance_main_unrelated(tip)
        self.set_forge(merge_queue=True, next_base=m3)
        out = self.gate("--operation", "merge", rc=3)
        self.assertIn("held:", out)
        self.assertEqual(self.operations().count("queue"), 0)

    def test_github_graphql_preflight_reads_policy_blobs_without_extra_calls(self):
        self.install_github_double()
        m1 = self.target["base"]
        m2 = self._advance_main_unrelated(m1)
        self.set_forge(
            pr_base=self.base,
            queue={"id": "Q"},
            status=_status_payload(self.head),
            changes_after_ref_read=[{}, {"base": m2}],
        )
        out = self.github_gate("--operation", "merge")
        self.assertEqual(out.splitlines()[-1], "queued", out)
        calls = self.github_calls.read_text()
        self.assertEqual(calls.count("enqueuePullRequest("), 1)
        self.assertIn("orchestrationBlob", calls)
        self.assertIn("agentsBlob", calls)

    def test_auto_fetch_missing_base_sha_read_only(self):
        self._enable_status()
        remote_dir = self.root / "origin.git"
        subprocess.run(["git", "init", "--bare", "-q", str(remote_dir)], check=True)
        subprocess.run(["git", "-C", str(remote_dir), "config", "uploadpack.allowAnySHA1InWant", "true"], check=True)
        self.git("remote", "set-url", "origin", str(remote_dir))
        self.git("push", "-q", "origin", f"{self.base}:refs/heads/main", f"{self.head}:refs/heads/feature")
        other = self.root / "other-clone"
        subprocess.run(["git", "clone", "-q", str(remote_dir), str(other)], check=True)
        subprocess.run(["git", "-C", str(other), "checkout", "-q", "main"], check=True)
        (other / "from-other.txt").write_text("remote commit\n")
        subprocess.run(["git", "-C", str(other), "add", "from-other.txt"], check=True)
        subprocess.run(
            ["git", "-C", str(other), "-c", "user.name=T", "-c", "user.email=t@e", "commit", "-qm", "M2"],
            check=True,
        )
        m2 = subprocess.check_output(["git", "-C", str(other), "rev-parse", "HEAD"], text=True).strip()
        subprocess.run(["git", "-C", str(other), "push", "-q", "origin", "main"], check=True)
        rc = subprocess.run(
            ["git", "-C", str(self.checkout), "cat-file", "-e", f"{m2}^{{commit}}"],
            capture_output=True,
        ).returncode
        self.assertNotEqual(rc, 0)
        self.git("remote", "set-url", "origin", "https://forge.example/team/example.git")
        real_git = subprocess.check_output(["which", "git"], text=True).strip()
        wrapper = self.root / "git"
        wrapper.write_text(f"#!{sys.executable}\n" + f"""
import os, subprocess, sys
args = sys.argv[1:]
if "fetch" in args and "--refmap=" in args:
    args = [{str(remote_dir)!r} if tok == "origin" else tok for tok in args]
os.execv({real_git!r}, ["git", *args])
""")
        wrapper.chmod(0o700)
        ref_before = self.git("rev-parse", "refs/remotes/origin/main")
        self.set_forge(merge_queue=True, base=m2)
        prev_env = self.env
        self.env = {**prev_env, "PATH": str(self.root) + os.pathsep + prev_env["PATH"]}
        try:
            out = self.gate("--operation", "merge")
        finally:
            self.env = prev_env
        self.assertEqual(out.splitlines()[-1], "queued", out)
        self.assertEqual(self.git("rev-parse", "refs/remotes/origin/main"), ref_before)

    def test_merge_queue_checks_policy_validation_and_regimes(self):
        for value in ("auto", "before-enqueue", "in-queue"):
            with self.subTest(value=value):
                (self.checkout / ".agents/orchestration.md").write_text(
                    self.base_policy() + f"- Merge-queue-checks: {value}\n"
                )
                out = self.cli("policy", "--check", "--repo", str(self.checkout))
                self.assertIn("ok: policy valid", out)
        (self.checkout / ".agents/orchestration.md").write_text(
            self.base_policy() + "- Merge-queue-checks: invalid-mode\n"
        )
        out = self.cli("policy", "--check", "--repo", str(self.checkout), rc=1)
        self.assertIn("Merge-queue-checks: invalid value", out)

    def test_merge_queue_checks_in_queue_enqueues_while_pending_and_degrades_on_4xx(self):
        self._enable_status()
        self.set_base_policy(self.base_policy() + "- Merge-queue: on\n- Merge-queue-checks: in-queue\n")
        self.adopt_policy_tip()
        self.set_forge(
            merge_queue=True,
            checks=[{"name": "CI", "status": "pending", "required": True}],
        )
        out = self.gate("--operation", "merge")
        self.assertEqual(out.splitlines()[-1], "queued", out)
        self.assertEqual(self.operations().count("queue"), 1)

        reject_adapter = self.root / "reject-pending-adapter"
        reject_adapter.write_text(f"#!{sys.executable}\n" + """
import json, sys
from pathlib import Path
req = json.load(sys.stdin)
state = json.loads(Path("forge.json").read_text())
if req["operation"] == "read":
    print(json.dumps(state))
elif req["operation"] == "status":
    print(json.dumps({"status": "not admitted"}))
elif req["operation"] == "queue":
    with Path("queue-attempts.txt").open("a") as fh:
        fh.write("attempt\\n")
    print("HTTP/1.1 422 Unprocessable Entity: Required status check CI is pending", file=sys.stderr)
    sys.exit(1)
""")
        reject_adapter.chmod(0o700)
        out = self.cli(
            "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
            "--adapter", str(reject_adapter), "--target", self.ref, "--operation", "merge", rc=3,
        )
        self.assertIn("wait for required checks", out)
        self.assertEqual(len((self.root / "queue-attempts.txt").read_text().splitlines()), 1)

    def test_merge_queue_checks_before_enqueue_blocks_pending_and_failed(self):
        self._enable_status()
        self.set_base_policy(self.base_policy() + "- Merge-queue: on\n- Merge-queue-checks: before-enqueue\n")
        self.adopt_policy_tip()
        for status_val in ("pending", "failed"):
            with self.subTest(status=status_val):
                self.set_forge(
                    merge_queue=True,
                    checks=[{"name": "CI", "status": status_val, "required": True}],
                )
                out = self.gate("--operation", "merge", rc=3)
                self.assertIn("held:", out)
                self.assertEqual(self.operations().count("queue"), 0)

    def test_wait_checks_polls_until_green_and_enqueues(self):
        self._enable_status()
        self.set_base_policy(self.base_policy() + "- Merge-queue: on\n- Merge-queue-checks: before-enqueue\n")
        self.adopt_policy_tip()
        poll_adapter = self.root / "poll-adapter"
        poll_adapter.write_text(f"#!{sys.executable}\n" + """
import json, sys
from pathlib import Path
req = json.load(sys.stdin)
state = json.loads(Path("forge.json").read_text())
counter = Path("poll-count.txt")
n = int(counter.read_text()) if counter.exists() else 0
if req["operation"] == "read":
    n += 1
    counter.write_text(str(n))
    check_status = "pending" if n < 4 else "passed"
    print(json.dumps({**state, "checks": [{"name": "CI", "status": check_status, "required": True}]}))
elif req["operation"] == "status":
    print(json.dumps({"status": "not admitted"}))
elif req["operation"] == "queue":
    Path("enqueued.txt").write_text("ok")
""")
        poll_adapter.chmod(0o700)
        self.set_forge(merge_queue=True)
        prev_env = self.env
        self.env = {
            **prev_env,
            "AO_WAIT_CHECKS_BASE_SECONDS": "0.01",
            "AO_WAIT_CHECKS_MAX_SECONDS": "0.02",
            "AO_WAIT_CHECKS_BUDGET_SECONDS": "5",
        }
        try:
            out = self.cli(
                "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                "--adapter", str(poll_adapter), "--target", self.ref, "--operation", "merge", "--wait-checks",
            )
        finally:
            self.env = prev_env
        self.assertEqual(out.splitlines()[-1], "queued", out)
        self.assertTrue((self.root / "enqueued.txt").exists())

    def test_reviews_lock_not_held_during_network_and_concurrent_targets_parallel(self):
        """Network adapter calls must not hold .reviews.lock; two distinct PRs run concurrently."""
        self._enable_status()
        reviews_lock = Path(os.path.realpath(self.ledger) + ".reviews.lock.sqlite")
        started = self.root / "pr1-in-network"
        release = self.root / "pr1-release"
        lock_probe = self.root / "lock-probe.json"
        slow_adapter = self.root / "slow-adapter"
        slow_adapter.write_text(f"#!{sys.executable}\n" + f"""
import json, os, sqlite3, sys, time
from pathlib import Path
req = json.load(sys.stdin)
target = req["target"]
state = json.loads(Path("forge.json").read_text())
state["target"] = target
if req["operation"] == "read":
    print(json.dumps(state))
elif req["operation"] == "status":
    print(json.dumps({{"status": "not admitted"}}))
elif req["operation"] == "queue":
    # Verify the ledger's SQLite reviews lock, which land-check took before, is NOT held during network execution!
    db = sqlite3.connect("file:" + {str(reviews_lock)!r} + "?mode=rw", uri=True, timeout=0, isolation_level=None)
    try:
        db.execute("BEGIN IMMEDIATE")
        db.execute("ROLLBACK")
        reviews_lock_free = True
    except sqlite3.OperationalError:
        reviews_lock_free = False
    db.close()
    Path({str(lock_probe)!r}).write_text(json.dumps({{"target": target, "reviews_lock_free": reviews_lock_free}}))
    if target.endswith("#7"):
        Path({str(started)!r}).write_text("in-queue")
        deadline = time.monotonic() + 10
        while not Path({str(release)!r}).exists() and time.monotonic() < deadline:
            time.sleep(0.02)
""")
        slow_adapter.chmod(0o700)
        ref2 = "forge.example/team/example#8"
        old_ref = self.ref
        self.ref = ref2
        self.scope()
        self.review("cross-pr8", "pool-b", "engine-b")
        self.ref = old_ref
        self.set_forge(merge_queue=True)

        def run_pr(target_ref):
            return run_cli(
                str(Path(orch.__file__).with_name("orch.py")),
                "land-check", "--repo", str(self.checkout), "--ref", target_ref, "--risk", "high",
                "--adapter", str(slow_adapter), "--target", target_ref, "--operation", "merge",
                "--ledger", str(self.ledger), "--assets", self.env["AGENT_ORCHESTRATION_ASSETS"], "--catalog", str(self.catalog),
                cwd=self.root, env=self.env, capture_output=True, text=True, timeout=PROCESS_HANG_TIMEOUT,
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            fut1 = pool.submit(run_pr, self.ref)
            deadline = time.monotonic() + 10
            while not started.exists() and not fut1.done() and time.monotonic() < deadline:
                time.sleep(0.02)
            if not started.exists() and fut1.done():
                r1 = fut1.result()
                self.fail(f"PR #7 exited early (rc={r1.returncode}): {r1.stdout}\n{r1.stderr}")
            self.assertTrue(started.exists(), "PR #7 never reached queue adapter")
            t0 = time.monotonic()
            res2 = run_pr(ref2)
            elapsed2 = time.monotonic() - t0
            release.write_text("go")
            res1 = fut1.result(timeout=PROCESS_HANG_TIMEOUT)

        self.assertEqual(res2.returncode, 0, res2.stdout + res2.stderr)
        self.assertEqual(res1.returncode, 0, res1.stdout + res1.stderr)
        self.assertLess(elapsed2, 8.0)
        probe = json.loads(lock_probe.read_text())
        self.assertTrue(probe["reviews_lock_free"], ".reviews.lock.sqlite was still held during adapter network call!")
        self.assertEqual(reviews_lock.stat().st_mode & 0o777, 0o600)
        for ref in (self.ref, ref2):
            lock = self.ledger.parent / f"land.{sha256(ref.encode()).hexdigest()}.lock.sqlite"
            self.assertTrue(lock.is_file(), f"missing per-target lock {lock}")
            self.assertEqual(lock.stat().st_mode & 0o777, 0o600)
            self.assertFalse(lock.with_suffix("").exists(), "nothing takes the flock name")

    def test_auto_fetch_pr_head_fallback_refs_pull(self):
        remote_dir = self.root / "pr-origin.git"
        subprocess.run(["git", "init", "--bare", "-q", str(remote_dir)], check=True)
        subprocess.run(["git", "-C", str(remote_dir), "config", "uploadpack.allowAnySHA1InWant", "false"], check=True)
        self.git("remote", "set-url", "origin", str(remote_dir))
        self.git("push", "-q", "origin", f"{self.base}:refs/heads/main")
        other = self.root / "pr-other"
        subprocess.run(["git", "clone", "-q", str(remote_dir), str(other)], check=True)
        (other / "pr-change.txt").write_text("pr change\n")
        subprocess.run(["git", "-C", str(other), "add", "pr-change.txt"], check=True)
        subprocess.run(
            ["git", "-C", str(other), "-c", "user.name=T", "-c", "user.email=t@e", "commit", "-qm", "PR commit"],
            check=True,
        )
        pr_head = subprocess.check_output(["git", "-C", str(other), "rev-parse", "HEAD"], text=True).strip()
        subprocess.run(["git", "-C", str(other), "push", "-q", "origin", f"{pr_head}:refs/pull/7/head"], check=True)
        self.git("remote", "set-url", "origin", "https://github.com/team/example.git")
        real_git = subprocess.check_output(["which", "git"], text=True).strip()
        wrapper = self.root / "git"
        wrapper.write_text(f"#!{sys.executable}\n" + f"""
import os, sys
args = sys.argv[1:]
if "fetch" in args and "--refmap=" in args:
    args = [{str(remote_dir)!r} if tok == "origin" else tok for tok in args]
os.execv({real_git!r}, ["git", *args])
""")
        wrapper.chmod(0o700)
        prev_path = os.environ["PATH"]
        os.environ["PATH"] = str(self.root) + os.pathsep + prev_path
        try:
            landing_base = orch._sibling_module("orch_landing_base")
            item = orch.ForgeItem.parse("github.com/team/example#7")
            fetched = landing_base.ensure_commits_local(
                orch, str(self.checkout), item, (pr_head,), pr_head=pr_head, adapter="github",
            )
        finally:
            os.environ["PATH"] = prev_path
        self.assertIn(pr_head, fetched)
        self.assertEqual(orch._review_commit(str(self.checkout), pr_head), pr_head)

    def test_wait_checks_does_not_rescan_ledger_during_polling(self):
        self._enable_status()
        self.set_base_policy(self.base_policy() + "- Merge-queue: on\n- Merge-queue-checks: before-enqueue\n")
        self.adopt_policy_tip()
        poll_adapter = self.root / "poll-once-ledger"
        poll_adapter.write_text(f"#!{sys.executable}\n" + """
import json, sys
from pathlib import Path
req = json.load(sys.stdin)
state = json.loads(Path("forge.json").read_text())
counter = Path("poll-n.txt")
n = int(counter.read_text()) if counter.exists() else 0
if req["operation"] == "read":
    n += 1
    counter.write_text(str(n))
    st = "pending" if n < 4 else "passed"
    print(json.dumps({**state, "checks": [{"name": "CI", "status": st, "required": True}]}))
elif req["operation"] == "status":
    print(json.dumps({"status": "not admitted"}))
elif req["operation"] == "queue":
    Path("queued-poll.txt").write_text("ok")
""")
        poll_adapter.chmod(0o700)
        self.set_forge(merge_queue=True)
        store_mod = orch._sibling_module("orch_store")
        orig_lines = store_mod.JsonlStore.lines
        reads = []

        def counted_lines(store_self):
            reads.append(store_self.path)
            return orig_lines(store_self)

        env = {
            **self.env,
            "AO_WAIT_CHECKS_BASE_SECONDS": "0.01",
            "AO_WAIT_CHECKS_MAX_SECONDS": "0.02",
            "AO_WAIT_CHECKS_BUDGET_SECONDS": "5",
        }
        from unittest import mock

        with mock.patch.object(store_mod.JsonlStore, "lines", counted_lines):
            res = run_orch_in_process(
                str(Path(orch.__file__).with_name("orch.py")),
                "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                "--adapter", str(poll_adapter), "--target", self.ref, "--operation", "merge", "--wait-checks",
                "--ledger", str(self.ledger), "--assets", self.env["AGENT_ORCHESTRATION_ASSETS"], "--catalog", str(self.catalog),
                cwd=self.root, env=env,
            )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(res.stdout.splitlines()[-1], "queued")
        self.assertEqual(len(reads), 1, f"expected 1 ledger scan across --wait-checks polls, got {len(reads)}")


if __name__ == "__main__":
    unittest.main()
