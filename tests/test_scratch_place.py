"""Where scratch folders go: the table shared with the engine, its use on a host and the command that fails."""

import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import call, patch

from tools import gate_combine, gate_diff, gate_fuzz, local_slot, repo, test_scratch, unit_shards
from tools.scratch_place import ScratchError, place_scratch

TABLE = json.loads((Path(__file__).parent / "fixtures/scratch-placement.json").read_text(encoding="utf-8"))
MIB = 2**20
SHM, RUN = "/dev/shm", "/run/agent-test-tmp"


class ScratchPlaceTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ))
        for name in ("CI", "GITHUB_ACTIONS", "RUNNER_ENVIRONMENT", "TMPDIR", "AO_TEST_TMPDIR", "AO_SCRATCH_MANAGED_DIR",
                     "AO_SCRATCH_MAX_BYTES", "AO_SCRATCH_RAM_MAX_BYTES"):
            os.environ.pop(name, None)
        # These cases may run on a host whose shared roots hold real scratch folders.
        self.enterContext(patch.object(test_scratch, "SHARED_ROOTS", ()))

    def test_placement_table(self):
        for case in TABLE["cases"]:
            state, pruned = {"free": case["free"], "memory": case["memory"]}, []

            def prune(case=case, state=state, pruned=pruned):
                pruned.append(1)
                state.update(case.get("after", {}))

            def free(root, state=state):
                return int(state["free"][root] * MIB) if root in state["free"] else None

            with self.subTest(case=case["name"]):
                try:
                    result = place_scratch(
                        case["estimate"] * MIB, env=case["env"], mounts=TABLE["mounts"][case["mounts"]], free=free,
                        real=lambda root, links=case.get("links", {}): links.get(root, root),
                        memory=lambda state=state: state["memory"], prune=prune)
                except ScratchError as error:
                    self.assertEqual(str(error), case.get("error"))
                else:
                    self.assertEqual(result, case.get("root"))
                self.assertEqual(len(pruned), case["prunes"])

    def host(self, free, *, memory=(0.95, 90)):
        """Give this process other roots with their free MiB, all of them in RAM but /var/tmp and /tmp."""
        real_access = os.access
        roots = {SHM, RUN, "/var/tmp", "/tmp", *free}
        self.enterContext(patch.object(os, "access", lambda path, mode: path in free if path in roots
                                       else real_access(path, mode)))
        self.enterContext(patch.object(test_scratch.shutil, "disk_usage",
                                       lambda path: SimpleNamespace(free=free[path] * MIB)))
        self.enterContext(patch.object(test_scratch, "read_text", return_value="".join(
            f"tmpfs {path} tmpfs rw 0 0\n" for path in (SHM, RUN) if path in free)))
        self.enterContext(patch.object(test_scratch, "cgroup_memory", return_value=memory))

    def test_missing_folders_count_by_the_links_above_them(self):
        with tempfile.TemporaryDirectory() as folder:
            outer = Path(folder).resolve()
            for name in ("ram", "disk"):
                (outer / name).mkdir()
            for link, target in (("link", "ram"), ("again", "link"), ("disk/inner", "ram"), ("ram/out", "disk")):
                (outer / link).symlink_to(outer / target)
            mounts = patch.object(test_scratch, "read_text", return_value="".join(
                f"tmpfs {outer}/{point} tmpfs rw 0 0\n" for point in ("ram", "disk/hidden")))
            for case in TABLE["paths"]:
                root = os.environ["AO_TEST_TMPDIR"] = str(outer / case["path"])
                with self.subTest(case=case["name"]), mounts:
                    if case["ram"]:
                        with self.assertRaisesRegex(ScratchError, "needs 3072 MiB, more than the limit of 2048 MiB in RAM"):
                            test_scratch._root_for(3 * 2**30)
                    else:
                        self.assertEqual(test_scratch._root_for(3 * 2**30), root)

    def test_only_a_github_hosted_runner_uses_shared_memory(self):
        self.host({SHM: 9000, "/var/tmp": 90000}, memory=(0, 0))
        os.environ.update(CI="true", GITHUB_ACTIONS="true")
        for kind, root in (("github-hosted", SHM), ("self-hosted", "/var/tmp")):
            os.environ["RUNNER_ENVIRONMENT"] = kind
            with self.subTest(kind=kind):
                self.assertEqual(test_scratch._root_for(2**29), root)
                self.assertEqual(test_scratch._root_for(2**29 + 1), "/var/tmp")

    def test_memory_and_links_of_the_host_decide_too(self):
        with tempfile.TemporaryDirectory() as outer, patch.object(test_scratch, "prune_scratch"):
            link = Path(outer) / "link"
            link.symlink_to(RUN)
            os.environ["TMPDIR"] = str(link)
            for memory, estimate, root in (
                    ((0.69, 0), 2**29, str(link)), ((0.69, 0), 2**29 + 1, "/tmp"), ((0.7, 0), 2**29, "/tmp")):
                case = ScratchPlaceTests()
                with self.subTest(memory=memory, estimate=estimate):
                    try:
                        case.host({RUN: 9000, str(link): 9000, "/tmp": 9000}, memory=memory)
                        self.assertEqual(test_scratch._root_for(estimate), root)
                    finally:
                        case.doCleanups()

    def test_without_room_the_command_stops_before_it_writes(self):
        self.host({RUN: 100, "/var/tmp": 100})
        os.environ["TMPDIR"] = "/missing"
        with patch.object(test_scratch, "prune_scratch") as prune, \
                patch.object(test_scratch, "SHARED_ROOTS", ("/shared",)), \
                patch.object(tempfile, "mkdtemp", side_effect=AssertionError("nothing may be written")), \
                self.assertRaises(SystemExit) as stopped:
            with test_scratch.test_scratch():
                self.fail("the work must not run")
        self.assertEqual(str(stopped.exception),
                         "error: no folder on disk has the 2048 MiB free that scratch needs "
                         "(/missing: not usable, /var/tmp: 100 MiB free, /tmp: not usable); "
                         "action: free space there or run again with AO_TEST_TMPDIR=<folder on disk with 2048 MiB free>")
        self.assertEqual(prune.call_args_list, [call(["/missing", "/shared"], force=True)] * 2)

    def run_repo(self, *args, events=None):
        """Run a repo.py command whose work only reports that it started, and return what stopped it."""
        started = []
        names = ("cmd_lint", "cmd_check", "cmd_self_test", "cmd_load", "cmd_golden_diff", "cmd_check_pr", "cmd_perf",
                 "cmd_behaviour", "cmd_conformance", "cmd_release")

        @contextlib.contextmanager
        def record_slot(*_args, **_kwargs):
            if events is not None:
                events.append("slot")
            yield 0

        def record_nice():
            if events is not None:
                events.append("nice")

        with contextlib.ExitStack() as stack, contextlib.redirect_stderr(io.StringIO()), \
                contextlib.redirect_stdout(io.StringIO()):
            stack.enter_context(patch.object(local_slot, "lower_priority_locally", record_nice))
            stack.enter_context(patch.object(local_slot, "verify_slot", record_slot))
            for owner, name in (*((repo, name) for name in names), (unit_shards, "run_selection"), (gate_diff, "run"),
                                (gate_combine, "run"), (gate_fuzz, "run")):
                stack.enter_context(patch.object(owner, name, lambda *_args, **_kwargs: started.append(1) or 0))
            try:
                repo.main(args)
            except SystemExit as stopped:
                return bool(started), stopped.code
        return bool(started), None

    def test_only_heavy_commands_lower_priority_and_take_a_verify_slot(self):
        self.host({"/var/tmp": 9000}, memory=(0, 0))
        heavy = ("check --base HEAD", "check --self-test", "behaviour", "gate-diff --base HEAD",
                 "gate-fuzz --base HEAD", "conformance", "perf --suite", "unit-shards --all --run")
        light = ("check", "lint", "lint --base HEAD", "check-pr --body-file x", "load", "golden-diff --base HEAD",
                 "unit-shards --all", "unit-shards --base HEAD --with-count", "perf", "perf --launcher", "release")
        with patch.object(test_scratch, "test_scratch", contextlib.nullcontext):
            for command in heavy:
                events = []
                with self.subTest(heavy=command):
                    self.assertEqual(self.run_repo(*command.split(), events=events), (True, None))
                    self.assertEqual(events, ["nice", "slot"])
            for command in light:
                events = []
                with self.subTest(light=command):
                    self.assertEqual(self.run_repo(*command.split(), events=events), (True, None))
                    self.assertEqual(events, [])

    def test_only_commands_that_write_scratch_need_room_for_it(self):
        self.host({})
        for command in ("load", "golden-diff", "golden-diff --base HEAD", "lint", "check", "check-pr --body-file x",
                        "unit-shards --all", "unit-shards --base HEAD --with-count", "perf --launcher"):
            with self.subTest(command=command):
                self.assertEqual(self.run_repo(*command.split()), (True, None))
        for command, code in (("--help", 0), ("behaviour --help", 0), ("missing", 2), ("check-pr", 2),
                              ("check --merge-group", 2)):
            with self.subTest(command=command):
                self.assertEqual(self.run_repo(*command.split()), (False, code))
        for command in ("lint --base HEAD", "check --base HEAD", "check --self-test",
                        "unit-shards --all --run", "perf", "gate-diff --base HEAD", "gate-diff --base HEAD --combine",
                        "gate-fuzz --base HEAD", "behaviour", "conformance", "release"):
            with self.subTest(command=command):
                started, message = self.run_repo(*command.split())
                self.assertFalse(started)
                self.assertRegex(str(message), r"^error: no folder on disk has the 2048 MiB free .*; "
                                               r"action: free space there or run again with AO_TEST_TMPDIR=<")

    def test_commands_without_scratch_write_no_temporary_file(self):
        self.host({})
        refuse = patch.multiple(tempfile, mkdtemp=self.fail, mkstemp=self.fail)
        with refuse, contextlib.redirect_stdout(io.StringIO()):
            for command in ("load", "golden-diff --base HEAD", "unit-shards --all"):
                with self.subTest(command=command):
                    self.assertEqual(repo.main(command.split()), 0)

    def test_a_managed_folder_is_reused_whatever_the_room(self):
        with tempfile.TemporaryDirectory() as root, test_scratch.scratch_dir("m-", root) as managed:
            before = sorted(os.listdir(managed))
            self.host({})
            os.environ.update(TMPDIR=managed, AO_SCRATCH_MANAGED_DIR=managed)
            with test_scratch.test_scratch(2**50):
                self.assertEqual(os.environ["TMPDIR"], managed)
                self.assertEqual(sorted(os.listdir(managed)), before)


if __name__ == "__main__":
    unittest.main()
