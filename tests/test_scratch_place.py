"""Where scratch folders go: the table shared with the engine, its use on a host and the command that fails."""

import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import call, patch

from tools import test_scratch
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
                return state["free"][root] * MIB if root in state["free"] else None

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

    def host(self, free, *, memory=(0.95, 0, 90)):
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

    def test_only_a_github_hosted_runner_uses_shared_memory(self):
        self.host({SHM: 9000, "/var/tmp": 90000}, memory=(0, 0, 0))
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
                    ((0.69, 0, 0), 2**29, str(link)), ((0.69, 0, 0), 2**29 + 1, "/tmp"), ((0.7, 0, 0), 2**29, "/tmp")):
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
                         "error: scratch needs 0 MiB and no folder on disk has 2048 MiB free (checked /var/tmp); "
                         "action: free space there or set AO_TEST_TMPDIR to a folder with room")
        self.assertEqual(prune.call_args_list, [call(["/missing", "/shared"], force=True)] * 2)

    def test_a_managed_folder_is_reused_whatever_the_room(self):
        with tempfile.TemporaryDirectory() as managed:
            self.host({})
            os.environ.update(TMPDIR=managed, AO_SCRATCH_MANAGED_DIR=managed)
            with test_scratch.test_scratch(2**50):
                self.assertEqual(os.environ["TMPDIR"], managed)
                self.assertEqual(os.listdir(managed), [])


if __name__ == "__main__":
    unittest.main()
