"""Process state and timeout contracts for in-process gate replay."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module, run_cli
from tools import gate_diff_worker as worker

setUpModule = isolate_module


@unittest.skipUnless(os.name == "posix", "in-process replay uses POSIX file descriptors and timers")
class ReplayCLI(unittest.TestCase):
    def test_worker_matches_isolated_cli_across_commands_and_trees(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            calls = []
            for side in ("base", "branch"):
                script = root / side / "fixture.py"
                script.parent.mkdir()
                (script.parent / "helper.py").write_text("values = []\n")
                script.write_text(
                    "from importlib.util import module_from_spec, spec_from_file_location\n"
                    "import os, sys\n"
                    "from pathlib import Path\n"
                    "spec = spec_from_file_location('helper', Path(__file__).with_name('helper.py'))\n"
                    "helper = sys.modules.get('helper') or module_from_spec(spec)\n"
                    "if 'helper' not in sys.modules:\n"
                    "    spec.loader.exec_module(helper)\n"
                    "    sys.modules['helper'] = helper\n"
                    "helper.values.append(sys.argv[1])\n"
                    "print(Path(__file__).parent.name, Path.cwd().name, os.environ['HOME'], helper.values)\n"
                    "os.environ['HOME'] = 'dirty'\n"
                    "os.chdir(Path(__file__).parent)\n"
                    "sys.stderr.buffer.write(b'error stream\\n')\n"
                    "raise SystemExit(3)\n"
                )
                for value in ("one", "two"):
                    cwd = root / value
                    cwd.mkdir(exist_ok=True)
                    calls.append((script, value, cwd))
            workers = {side: worker.ReplayCLI(root / side) for side in ("base", "branch")}
            for script, value, cwd in calls:
                with self.subTest(side=script.parent.name, value=value):
                    kwargs = dict(cwd=cwd, env={"HOME": value}, capture_output=True, text=True, timeout=10)
                    expected = run_cli(script, value, **kwargs)
                    actual = workers[script.parent.name](script, value, **kwargs)
                    self.assertEqual((actual.returncode, actual.stdout, actual.stderr),
                                     (expected.returncode, expected.stdout, expected.stderr))

    def test_timeout_restores_worker_and_keeps_capture_in_parent_scratch(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            capture, command_tmp = root / "capture", root / "command"
            capture.mkdir()
            command_tmp.mkdir()
            script = root / "fixture.py"
            script.write_text(
                "import sys, tempfile, time\n"
                "if sys.argv[1] == 'wait': time.sleep(5)\n"
                "print(tempfile.gettempdir())\n"
            )
            replay = worker.ReplayCLI(root)
            kwargs = dict(cwd=root, env={"TMPDIR": str(command_tmp)}, capture_output=True, text=True)
            with patch.dict(os.environ, TMPDIR=str(capture)):
                with self.assertRaises(subprocess.TimeoutExpired):
                    replay(script, "ready", timeout=0, **kwargs)
                with self.assertRaises(subprocess.TimeoutExpired):
                    replay(script, "wait", timeout=0.02, **kwargs)
                with patch.object(tempfile, "TemporaryFile", wraps=tempfile.TemporaryFile) as temporary_file:
                    result = replay(script, "ready", timeout=5, **kwargs)
            self.assertEqual((result.returncode, result.stdout.strip()), (0, str(command_tmp.resolve())))
            self.assertEqual([call.kwargs.get("dir") for call in temporary_file.call_args_list],
                             [str(capture), str(capture)])

    def test_timeout_during_timer_arm_is_reported(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            script = root / "fixture.py"
            script.touch()
            replay = worker.ReplayCLI(root)

            def expire_when_armed(_timer, seconds):
                if seconds:
                    raise worker.CommandTimeout

            with patch.object(worker.signal, "setitimer", side_effect=expire_when_armed):
                with self.assertRaises(subprocess.TimeoutExpired):
                    replay(script, cwd=root, env={}, capture_output=True, text=True, timeout=1)
