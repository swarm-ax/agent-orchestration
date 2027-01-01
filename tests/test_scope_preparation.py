"""Race barriers for command-local author evidence."""

from contextlib import contextmanager
from functools import partial
import json
import os
from pathlib import Path
from unittest import mock

from tests._isolation import isolate_module
from tests._orch_test_support import orch, run_orch_in_process
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module


class ScopePreparation(ReceiptFixture):
    cli_runner = staticmethod(run_orch_in_process)

    def setUp(self):
        super().setUp()
        self.archive = Path(str(self.ledger) + ".archive-0000000000000001")
        self.order = Path(str(self.ledger) + ".order")
        self.usage = Path(str(self.ledger) + ".usage.jsonl")
        self.io = orch._sibling_module("orch_identity_scope_io")
        self.store = orch._sibling_module("orch_store").JsonlStore
        self.locked = False

    def author(self, model="engine-a", rc=0):
        return self.cli("scope", "--repo", str(self.checkout), *self.range, "--ref", self.ref,
                        "--author", f"pool-a:{model}@high", "--author-role", "orchestrator", rc=rc)

    def implementations(self):
        return [r for _, r in orch._ledger.backend(str(self.ledger)).iter_entries(strict=True)
                if r.get("event") == "implementation"]

    @contextmanager
    def barrier(self, mutate, *, phase="wait", repeat=False):
        project, lock, write = self.io.project_ledger_scope, orch._reviews_lock, self.store._write
        calls = []

        def hit(where):
            if where == phase and (repeat or not calls):
                calls.append(where)
                mutate()

        def scan(*args, **kwargs):
            self.assertEqual(self.locked, scans.call_count == 2)
            self.assertLessEqual(scans.call_count, 2)
            result = project(*args, **kwargs)
            hit("prepare")
            return result

        @contextmanager
        def acquire(*args, **kwargs):
            hit("wait")
            with lock(*args, **kwargs) as hold:
                self.locked = True
                try:
                    yield hold
                finally:
                    self.locked = False

        def append(*args, **kwargs):
            self.assertTrue(self.locked)
            hit("write")
            return write(*args, **kwargs)

        with mock.patch.object(orch, "_reviews_lock", acquire), mock.patch.object(
                self.io, "project_ledger_scope", side_effect=scan) as scans, mock.patch.object(
                self.store, "_write", append):
            yield scans
        self.assertTrue(calls)

    def test_absence_becomes_a_receipt_during_prepare_or_wait(self):
        self.author()
        winner = self.ledger.read_bytes()
        for phase in ("prepare", "wait"):
            for model in ("engine-a", "engine-z"):
                with self.subTest(phase=phase, model=model):
                    self.ledger.unlink()
                    with self.barrier(lambda: self.ledger.write_bytes(winner), phase=phase) as scans:
                        out = self.author(model, int(model != "engine-a"))
                    self.assertEqual(scans.call_count, 2)
                    self.assertEqual(self.ledger.read_bytes(), winner)
                    if model != "engine-a":
                        self.assertIn("original effective author", out)

    def test_missing_active_parity(self):
        # https://github.com/swarm-ax/agent-orchestration/issues/3561
        # Frozen projection ignores archives only while the active file is missing.
        self.author()
        self.ledger.rename(self.archive)
        self.author()
        self.assertEqual(len(self.implementations()), 2)
        self.ledger.write_bytes(b"")
        self.assertIn("original effective author", self.author("engine-z", 1))
        self.assertEqual(len(self.implementations()), 1)

    def test_active_appearing_invalidates_missing_active(self):
        self.author()
        self.ledger.rename(self.archive)
        with self.barrier(self.ledger.touch) as scans:
            self.author("engine-z", 1)
        self.assertEqual(scans.call_count, 2)
        self.assertEqual(len(self.implementations()), 1)

    def test_replacement_truncation_rotation_and_archive_changes(self):
        self.author()
        winner = self.ledger.read_bytes()
        other = winner.replace(b"engine-a", b"engine-z")
        self.assertNotEqual(other, winner)
        for kind in ("replace", "truncate", "rotate", "add", "remove"):
            with self.subTest(kind=kind):
                self.archive.unlink(missing_ok=True)
                self.ledger.write_bytes(winner if kind != "add" else b"")
                if kind == "remove":
                    self.archive.write_bytes(other)

                def mutate(kind=kind):
                    if kind == "replace":
                        self.archive.write_bytes(other)
                        self.archive.replace(self.ledger)
                    elif kind == "truncate":
                        self.ledger.write_bytes(b"")
                    elif kind == "rotate":
                        self.ledger.rename(self.archive)
                        self.ledger.touch()
                    elif kind == "add":
                        self.archive.write_bytes(other)
                    else:
                        self.archive.unlink()

                with self.barrier(mutate) as scans:
                    self.author(rc=int(kind in ("replace", "add")))
                self.assertEqual(scans.call_count, 2)
                self.assertEqual(len(self.implementations()), 1)

    def test_tails(self):
        for line, expected, rc in (
            (b'{"event":"usage"}\n', 1, 0),
            (b'{"event":"usage","repo":"another"}\n', 1, 0),
            (b'{"event":"review-cap"}\n', 2, 0),
            (b'{"event":"usage","x":"' + b"x" * 2000000 + b'"}\n', 2, 0),
            (b'{"event":', 2, 3),
            (b'[]\n', 2, 3),
        ):
            with self.subTest(size=len(line), rc=rc):
                self.ledger.write_bytes(b'{"event":"usage"}\n')

                def append(line=line):
                    with self.ledger.open("ab") as stream:
                        stream.write(line)

                with self.barrier(append) as scans:
                    out = self.author(rc=rc)
                self.assertEqual(scans.call_count, expected)
                self.assertIn(line, self.ledger.read_bytes())
                if rc:
                    self.assertIn("repair malformed review ledger row", out)
                    self.assertNotIn(b"implementation", self.ledger.read_bytes())

    def test_split_usage_drift_and_layout_switch(self):
        Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text("preferences: {ledger: {layout: split}}\n")
        self.ledger.write_bytes(b'{"event":"usage"}\n')
        self.author()
        self.assertTrue(self.order.read_bytes().endswith(b"S"))
        with self.barrier(lambda: self.usage.write_bytes(b'{"event":"usage"}\n')) as scans:
            self.author()
        self.assertEqual(scans.call_count, 1)
        with self.barrier(lambda: self.order.write_bytes(b"M")) as scans:
            self.author()
        self.assertEqual(scans.call_count, 2)
        self.assertEqual(len(self.implementations()), 1)

    def test_guarded_write_rejects_active_change_and_configuration_drift(self):
        policy = self.policy.read_text()
        for kind in ("appear", "disappear", "assets", "policy", "remote", "head", "target"):
            with self.subTest(kind=kind):
                self.ledger.unlink(missing_ok=True)
                self.range[1] = "origin/main" if kind == "target" else self.base
                if kind == "disappear":
                    self.ledger.touch()

                def mutate(kind=kind):
                    if kind == "appear":
                        self.ledger.touch()
                    elif kind == "disappear":
                        self.ledger.unlink()
                    elif kind == "assets":
                        Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text(
                            "preferences: {ledger: {repo_aliases: {example: renamed}}}\n")
                    elif kind == "policy":
                        self.policy.write_text("- Repo-name: another\n")
                    elif kind == "remote":
                        self.git("remote", "add", "extra", "https://forge.example/test/app")
                    elif kind == "head":
                        self.git("commit", "--allow-empty", "-qm", "advance")
                    else:
                        self.git("update-ref", "refs/remotes/origin/main", self.head)

                with self.barrier(mutate, phase="write"):
                    self.assertIn("rerun orch.py scope", self.author(rc=1))
                self.assertFalse(self.ledger.exists() and self.ledger.stat().st_size)
                self.policy.write_text(policy)
                Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).unlink(missing_ok=True)

    def unrelated_activity(self):
        """Yield each name and mutation that another worktree can make while `scope` runs."""
        clone = self.root / "clone"
        self.git("clone", "-q", "--no-hardlinks", str(self.checkout), str(clone))
        self.git("-C", str(clone), "commit", "--allow-empty", "-qm", "elsewhere")
        fetched = self.git("-C", str(clone), "rev-parse", "HEAD")
        lane = self.root / "lane"

        def commit():
            commit = self.git("commit-tree", "HEAD^{tree}", "-p", self.head, "-m", "other checkout")
            self.git("update-ref", "refs/heads/other", commit)

        def assets():
            Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text("updated: 2027-01-01\n")

        def catalog():
            (self.root / "catalog.local.yaml").write_text("models: []\n")

        yield "commit", commit
        yield "repack", lambda: self.git("pack-refs", "--all", "--prune")
        yield "config", lambda: self.git("config", "branch.zz.remote", "origin")
        yield "track", lambda: self.git("branch", "--track", "tracked", "origin/main")
        yield "fetch", lambda: self.git("fetch", "-q", str(clone), "+HEAD:refs/remotes/origin/main")
        yield "worktree", lambda: self.git("worktree", "add", "-q", "-b", "lane", str(lane), self.base)
        yield "lane commit", lambda: self.git("-C", str(lane), "commit", "--allow-empty", "-qm", "lane")
        yield "lane config", lambda: self.git("config", "extensions.worktreeConfig", "true")
        yield "gc", lambda: self.git("gc", "-q")
        yield "policy rewrite", self.policy.touch
        yield "assets", assets
        yield "catalog", catalog
        self.assertEqual(self.git("rev-parse", "origin/main"), fetched)

    def test_unrelated_refs_repack_and_other_checkout_do_not_invalidate(self):
        for count, (kind, mutate) in enumerate(self.unrelated_activity()):
            for phase in ("wait", "write"):
                if phase == "write" and kind in ("track", "worktree"):
                    continue
                with self.subTest(kind=kind, phase=phase):
                    self.ref = f"EX-{count}-{phase}"
                    with self.barrier(mutate, phase=phase) as scans:
                        self.author()
                    self.assertEqual(scans.call_count, 1)
                    self.assertEqual(self.implementations()[-1]["ref"], self.ref)

    def test_branch_tracking_at_write_does_not_invalidate(self):
        with self.barrier(lambda: self.git("branch", "--track", "tracked", "origin/main"), phase="write"):
            self.author()
        self.assertEqual(len(self.implementations()), 1)

    def test_fetched_commit_matters_only_to_consulted_rows(self):
        self.ref = "PR-7"
        clone = self.root / "clone"
        for ref, rc in (("PR-8", 0), ("PR-7", 1)):
            with self.subTest(ref=ref):
                self.git("clone", "-q", "--no-hardlinks", str(self.checkout), str(clone / ref))
                self.git("-C", str(clone / ref), "commit", "--allow-empty", "-qm", ref)
                head = self.git("-C", str(clone / ref), "rev-parse", "HEAD")
                self.ledger.write_text(json.dumps(
                    dict(event="review-round", repo="another", ref=ref, base=head, head=head)) + "\n")
                with self.barrier(partial(self.git, "fetch", "-q", str(clone / ref), "HEAD"), phase="write"):
                    self.author(rc=rc)
                self.assertEqual(len(self.implementations()), 1 - rc)

    def test_consulted_remote_url_changes_are_rejected(self):
        self.policy.write_text("- High risk: index.txt\n")
        config = self.checkout / ".git/config"
        original = config.read_bytes()
        for old, new, rc in (
            ("https://forge.example/test/app", "git@forge.example:test/app.git", 0),
            ("https://forge.example/test/app", "https://forge.example/test/other", 1),
            ("/srv/app", "/srv/other", 1),
        ):
            for include in (False, True):
                with self.subTest(old=old, new=new, include=include):
                    self.ledger.unlink(missing_ok=True)
                    config.write_bytes(original)
                    self.git("remote", "set-url", "origin", old)
                    extra = self.root / "extra.config"
                    extra.write_text("")
                    self.git("config", "include.path", str(extra))

                    def mutate(new=new, old=old, include=include, extra=extra):
                        if include:
                            extra.write_text(f'[url "{new}"]\n\tinsteadOf = {old}\n'
                                             f'[remote "origin"]\n\turl = {new}\n')
                            self.git("config", "--unset", "remote.origin.url")
                        else:
                            self.git("remote", "set-url", "origin", new)

                    with self.barrier(mutate, phase="write"):
                        out = self.author(rc=rc)
                    if rc:
                        self.assertIn("rerun orch.py scope", out)
                    self.assertEqual(self.ledger.exists(), not rc)

    def test_policy_that_becomes_unreadable_is_rejected(self):
        self.policy.write_text("- High risk: index.txt\n")
        with self.barrier(lambda: self.policy.write_bytes(b"") or self.policy.chmod(0), phase="write"):
            self.assertIn("rerun orch.py scope", self.author(rc=1))
        self.assertFalse(self.ledger.exists())

    @contextmanager
    def steps(self, plan, *, churn=False):
        """Run each (phase, mutation) in order. With `churn`, the first pass is discarded and the plan runs in the locked pass."""
        router = orch._sibling_module("orch_identity_shadow_router")
        ensure, project, lock = router.ensure_bundle, self.io.project_ledger_scope, orch._reviews_lock
        todo, active = list(plan), not churn

        def hit(phase):
            while active and todo and todo[0][0] == phase:
                todo.pop(0)[1]()

        def bundle(*args, **kwargs):
            hit("before")
            return ensure(*args, **kwargs)

        def scan(*args, **kwargs):
            hit("during")
            result = project(*args, **kwargs)
            hit("after")
            return result

        @contextmanager
        def acquire(*args, **kwargs):
            nonlocal active
            hit("lock")
            if churn:
                with self.ledger.open("ab") as stream:
                    stream.write(b'{"event":"review-round"}\n')
            with lock(*args, **kwargs) as hold:
                active = True
                yield hold

        with mock.patch.object(router, "ensure_bundle", bundle), mock.patch.object(
                self.io, "project_ledger_scope", scan), mock.patch.object(orch, "_reviews_lock", acquire):
            yield
        self.assertFalse(todo)

    def put(self, path, data):
        staged = self.root / "staged"
        staged.write_bytes(data)
        staged.replace(path)

    def reset_ledger(self, active, archive):
        for path in self.root.glob("ledger.jsonl*"):
            path.unlink()
        if active is not None:
            self.put(self.ledger, active)
        if archive is not None:
            self.put(self.archive, archive)

    def assert_serial(self, recorded):
        """A receipt present after the change rejects another author. Otherwise the new author is the only one."""
        if recorded:
            self.author("engine-z", 1)
        else:
            self.author("engine-z")
        self.assertEqual({row["model"] for row in self.implementations()}, {"engine-a" if recorded else "engine-z"})

    def test_ledger_changes_around_the_projection_match_a_serial_run(self):
        # https://github.com/swarm-ax/agent-orchestration/issues/2018 holds the case table. #3561 owns archives without an active file.
        self.author()
        receipt, usage = self.ledger.read_bytes(), b'{"event":"usage"}\n'

        def rotate():
            self.ledger.rename(Path(str(self.ledger) + ".archive-0000000000000002"))
            self.ledger.write_bytes(usage)

        cases = {
            "active rotated": (receipt, None, rotate, True),
            "active deleted": (receipt, None, self.ledger.unlink, False),
            "active emptied": (receipt, None, partial(self.ledger.write_bytes, b""), False),
            "active replaced": (usage, None, partial(self.put, self.ledger, receipt), True),
            "empty active filled": (b"", None, partial(self.ledger.write_bytes, receipt), True),
            "absent active created": (None, None, partial(self.ledger.write_bytes, receipt), True),
            "absent active with archive created": (None, receipt, partial(self.ledger.write_bytes, usage), True),
            "archive added": (usage, None, partial(self.put, self.archive, receipt), True),
            "archive removed": (usage, receipt, self.archive.unlink, False),
            "archive replaced": (b"", usage, partial(self.put, self.archive, receipt), True),
        }
        for name, (active, archive, mutate, recorded) in cases.items():
            for phase in ("before", "during", "after", "lock"):
                with self.subTest(case=name, phase=phase):
                    self.reset_ledger(active, archive)
                    with self.steps([(phase, mutate)]):
                        self.assert_serial(recorded)

    def test_rotation_in_progress_does_not_hide_an_archived_receipt(self):
        self.author()
        receipt, usage = self.ledger.read_bytes(), b'{"event":"usage"}\n'
        rename = partial(self.ledger.rename, Path(str(self.ledger) + ".archive-0000000000000002"))
        create = partial(self.ledger.write_bytes, usage)
        for first, second, churn in (
            ("before", "during", False), ("before", "after", False), ("before", "lock", False),
            ("during", "after", False), ("during", "lock", False), ("after", "lock", False),
            ("before", "during", True), ("before", "after", True), ("during", "after", True),
        ):
            with self.subTest(rename=first, create=second, locked_pass=churn):
                self.reset_ledger(receipt, None)
                with self.steps([(first, rename), (second, create)], churn=churn):
                    self.assert_serial(True)

    def test_only_consulted_assets_fields_invalidate(self):
        assets = Path(self.env["AGENT_ORCHESTRATION_ASSETS"])
        for text, rc in (
            ("ledger: {retention_days: 7}", 0), ("ledger: {optimistic_attempts: 3}", 0),
            ("ledger: {usage_rotate_bytes: 4096}", 0), ("ledger: {rotate_bytes: 4096}", 0),
            ("ledger: {layout: split}", 0),
            ("surface: {delegate_high_risk: true}", 0), ("review: {max_rounds: 1}", 1),
            ("review: {round_counting: review}", 1),
        ):
            for phase in ("wait", "write"):
                with self.subTest(text=text, phase=phase):
                    assets.unlink(missing_ok=True)
                    self.ledger.unlink(missing_ok=True)
                    with self.barrier(partial(assets.write_text, f"preferences: {{{text}}}\n"), phase=phase):
                        self.author(rc=rc)
                    self.assertEqual(self.ledger.exists(), not rc)

    def test_author_model_change_is_rejected(self):
        local = self.root / "catalog.local.yaml"
        with self.barrier(lambda: local.write_text("models: [{id: engine-a, family: changed}]\n"), phase="write"):
            self.assertIn("rerun orch.py scope", self.author(rc=1))
        self.assertFalse(self.ledger.exists())

    def test_supplied_tip_invalidates_only_when_the_merge_base_moves(self):
        self.range[1] = "origin/main"
        clone = self.root / "clone"
        self.git("clone", "-q", str(self.checkout), str(clone))
        self.git("-C", str(clone), "checkout", "-q", "--detach", self.base)
        self.git("-C", str(clone), "commit", "--allow-empty", "-qm", "advance")
        for phase in ("wait", "write"):
            for source, moved in ((str(clone), False), (".", True)):
                with self.subTest(phase=phase, moved=moved):
                    self.ledger.unlink(missing_ok=True)
                    self.git("update-ref", "refs/remotes/origin/main", self.base)

                    def fetch(source=source, moved=moved):
                        self.git("fetch", "-q", source, "+HEAD:refs/remotes/origin/main")
                        self.assertNotEqual(self.git("rev-parse", "origin/main"), self.base)
                        self.assertEqual(self.git("merge-base", "origin/main", self.head) != self.base, moved)

                    with self.barrier(fetch, phase=phase):
                        out = self.author(rc=int(moved))
                    if moved:
                        self.assertIn("rerun orch.py scope", out)
                    self.assertEqual(self.ledger.exists(), not moved)

    def test_new_branch_at_the_same_head_does_not_invalidate(self):
        with self.barrier(lambda: self.git("switch", "-q", "-c", "renamed"), phase="write"):
            self.author()
        self.assertEqual(len(self.implementations()), 1)

    def test_rotated_prefix_and_fresh_tail(self):
        self.ref = "PR-7"
        self.author()
        receipt = self.ledger.read_bytes()
        for kind in ("unchanged", "append", "replace", "twice", "relevant", "missing"):
            with self.subTest(kind=kind):
                for segment in self.root.glob("ledger.jsonl.archive-*"):
                    segment.unlink()
                self.ledger.write_bytes(b'{"event":"usage"}\n')

                def rotate(kind=kind):
                    if kind == "append":
                        with self.ledger.open("ab") as stream:
                            stream.write(receipt)
                    if kind == "replace":
                        original = self.ledger.stat()
                        other = self.root / "new"
                        other.write_bytes(b'{"event":"other"}\n')
                        os.utime(other, ns=(original.st_atime_ns, original.st_mtime_ns))
                        other.replace(self.ledger)
                    self.ledger.rename(self.archive)
                    if kind == "twice":
                        Path(str(self.ledger) + ".archive-0000000000000002").write_bytes(receipt)
                    if kind != "missing":
                        self.ledger.write_bytes(receipt if kind == "relevant" else b'{"event":"gate"}\n')

                with self.barrier(rotate) as scans:
                    self.author(rc=int(kind == "missing"))
                self.assertEqual(scans.call_count, 1 if kind in ("unchanged", "missing") else 2)
                self.assertEqual(len(self.implementations()), int(kind != "missing"))

    def test_disjoint_appends_and_plan_evidence(self):
        self.ref = "PR-7"
        self.author()
        row = self.implementations()[0]
        other = dict(row, ref="PR-8", ref_identity=dict(row["ref_identity"], local_id="PR-8"))
        for entry, count in (
            (other, 1), (dict(event="review-round", repo="other", ref="PR-8"), 1),
            (dict(event="gate", repo="other"), 1), (dict(event="usage", repo="other"), 1),
            (dict(event="review-round", repo="other", ref="PR-7"), 2),
            (dict(event="review-round", repo="other", ref="PR-8", linked_issues=["PR-7"]), 2),
            (dict(event="review-round", repo="example", ref="local", base=self.base, head=self.head), 2),
            (dict(event="identity-correction", row_digest="x"), 2),
        ):
            with self.subTest(event=entry["event"], count=count):
                self.ledger.write_bytes(b'{"event":"usage"}\n')

                def append(entry=entry):
                    with self.ledger.open("a") as stream:
                        print(json.dumps(entry), file=stream)

                with self.barrier(append) as scans:
                    self.author()
                self.assertEqual(scans.call_count, count)

    def test_ordered_usage_accepts_only_unchanged_layout(self):
        self.author()
        self.order.write_bytes(b"S")
        for mode, count in ((b"S", 1), (b"MS", 2)):
            with self.subTest(mode=mode):
                def append(mode=mode):
                    with self.order.open("ab") as stream:
                        stream.write(mode)
                    with self.usage.open("a") as stream:
                        stream.write(orch._ledger._encode_event({"event": "usage"}, self.order.stat().st_size))

                with self.barrier(append) as scans:
                    self.author()
                self.assertEqual(scans.call_count, count)

    def test_churn_stops_without_writing(self):
        def append():
            with self.ledger.open("ab") as stream:
                stream.write(b'{"event":"review-round"}\n')

        with self.barrier(append, phase="prepare", repeat=True) as scans:
            self.assertIn("rerun orch.py scope", self.author(rc=1))
        self.assertEqual(scans.call_count, 2)
        self.assertEqual(len(self.ledger.read_bytes().splitlines()), 2)
        self.assertFalse(self.implementations())

    def test_reload_hold_is_not_a_lock(self):
        @contextmanager
        def hold(path):
            yield 3

        with mock.patch.object(orch, "_reviews_lock", hold):
            self.assertIn("rerun orch.py scope", self.author(rc=1))
        self.assertFalse(self.ledger.exists())

    def test_correction_cache_publishes_only_on_accept(self):
        self.ref = "PR-7"
        self.author()
        cache = Path(str(self.ledger) + ".identity-cache.json")
        cache.unlink(missing_ok=True)
        with self.barrier(lambda: self.assertFalse(cache.exists())):
            self.author()
        self.assertTrue(cache.is_file())

    def test_failure_after_append_is_not_retried(self):
        write = self.store._write_rows

        def fail(*args, **kwargs):
            write(*args, **kwargs)
            raise OSError("after append")

        with mock.patch.object(self.store, "_write_rows", fail):
            self.assertIn("restore access", self.author(rc=1))
        self.assertEqual(len(self.implementations()), 1)
