"""Run one archived CLI repeatedly in a dedicated isolated interpreter."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stderr, redirect_stdout
from functools import partial
from importlib.machinery import SourceFileLoader
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import traceback
from types import ModuleType


class CommandTimeout(BaseException):
    pass


def command_timeout(signum, frame):
    raise CommandTimeout


class ReplayCLI:
    def __init__(self, tree):
        self.prefix = str(tree) + os.sep
        self.code = {}
        self.locale_ctype = os.environ.get("LC_CTYPE")

    def get_code(self, loader, name):
        if not loader.path.startswith(self.prefix):
            return self.load_code(loader, name)
        stat = os.stat(loader.path)
        stamp = stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns
        cached = self.code.get(loader.path)
        if cached is None or cached[0] != stamp:
            cached = self.code[loader.path] = stamp, self.load_code(loader, name)
        return cached[1]

    def __call__(self, script, *args, cwd, env, capture_output, text, timeout):
        if not (capture_output and text and str(script).startswith(self.prefix)):
            raise ValueError("run the archived CLI with captured text output")
        argv = [str(script), *args]
        saved_env, saved_cwd = dict(os.environ), os.getcwd()
        capture_dir = saved_env.get("TMPDIR")
        saved_sys = {key: getattr(sys, key) for key in (
            "argv", "orig_argv", "path", "meta_path", "path_hooks", "path_importer_cache",
            "dont_write_bytecode", "stdin", "stdout", "stderr",
        )}
        modules, saved_modules = sys.modules, sys.modules.copy()
        previous_tempdir = tempfile.tempdir
        saved_mask = os.umask(0)
        os.umask(saved_mask)
        previous_alarm = signal.signal(signal.SIGALRM, command_timeout)
        self.load_code = SourceFileLoader.get_code
        try:
            os.chdir(cwd)
            os.environ.clear()
            os.environ.update(env)
            if self.locale_ctype is not None:
                os.environ.setdefault("LC_CTYPE", self.locale_ctype)
            time.tzset()
            # Cache only compiled archive code. Each command still executes
            # the real entry point with fresh skill modules and globals.
            for key in ("path", "meta_path", "path_hooks", "path_importer_cache"):
                setattr(sys, key, saved_sys[key].copy())
            sys.argv = argv
            sys.orig_argv = [sys.executable, "-I", *argv]
            SourceFileLoader.get_code = lambda loader, name: self.get_code(loader, name)
            return self.run(argv, timeout, capture_dir)
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, previous_alarm)
            SourceFileLoader.get_code = self.load_code
            for key, value in saved_sys.items():
                setattr(sys, key, value)
            sys.modules = modules
            for name in modules.keys() - saved_modules.keys():
                del modules[name]
            modules.update(saved_modules)
            tempfile.tempdir = previous_tempdir
            os.umask(saved_mask)
            os.chdir(saved_cwd)
            os.environ.clear()
            os.environ.update(saved_env)
            time.tzset()

    def run(self, argv, timeout, capture_dir):
        if timeout <= 0:
            raise subprocess.TimeoutExpired(argv, timeout)
        sys.stdout.flush()
        sys.stderr.flush()
        with (tempfile.TemporaryFile(mode="w+", encoding="utf-8", dir=capture_dir) as output,
              tempfile.TemporaryFile(mode="w+", encoding="utf-8", dir=capture_dir) as errors):
            saved_out, saved_err = os.dup(1), os.dup(2)
            try:
                os.dup2(output.fileno(), 1)
                os.dup2(errors.fileno(), 2)
                with (open(1, "w", closefd=False, encoding="utf-8", errors="surrogateescape") as stdout,
                      open(2, "w", closefd=False, encoding="utf-8", errors="backslashreplace",
                           buffering=1) as stderr,
                      redirect_stdout(stdout), redirect_stderr(stderr)):
                    try:
                        signal.setitimer(signal.ITIMER_REAL, timeout)
                        tempfile.tempdir = None
                        status = self.execute(argv[0])
                        signal.setitimer(signal.ITIMER_REAL, 0)
                    except CommandTimeout:
                        raise subprocess.TimeoutExpired(argv, timeout) from None
                    finally:
                        signal.setitimer(signal.ITIMER_REAL, 0)
            finally:
                os.dup2(saved_out, 1)
                os.dup2(saved_err, 2)
                os.close(saved_out)
                os.close(saved_err)
            output.seek(0)
            errors.seek(0)
            return subprocess.CompletedProcess(argv, status, output.read(), errors.read())

    @staticmethod
    def execute(script):
        loader = SourceFileLoader("__main__", script)
        module = sys.modules["__main__"] = ModuleType("__main__")
        module.__file__, module.__loader__ = script, loader
        try:
            exec(loader.get_code("__main__"), vars(module))
        except SystemExit as exc:
            if exc.code is None or isinstance(exc.code, int):
                return int(exc.code or 0) % 256
            print(exc.code, file=sys.stderr)
            return 1
        except Exception as exc:
            traceback.print_exception(type(exc), exc, exc.__traceback__.tb_next)
            return 1
        return 0


def prepare_story(root, path, base_stories):
    from .gate_diff import STORIES, git

    story = json.loads(path.read_text())
    if not story["events"]:
        raise ValueError("empty history")
    file = STORIES / path.name
    revision = base_stories.get(str(file))
    if revision and any(event.get("requires") for event in story["events"]):
        base_events = json.loads(git(root, "show", f"{revision}:{file}"))["events"]
        for i, event in enumerate(story["events"]):
            flag = event.get("requires")
            if flag and (i >= len(base_events) or flag != base_events[i].get("requires")):
                raise ValueError(f"prefix {i + 1}: declare {flag} in a new story and keep {file} comparable on both trees")
    return story, revision is not None


def fixture_union_rebase(cwd, env, base, *, reverse=False, sensitive=False, modify=False):
    """Build both sides and the resolved range for adjacent insertions."""
    from .behaviour import fixture_git, fixture_target

    fixture_git(cwd, env, "reset", "--hard", base)
    path = cwd / ("auth.ts" if sensitive else "lists/items.json")
    path.parent.mkdir(exist_ok=True)
    start, end = ("function check() {\n", "}\n") if sensitive else ("[\n", '  "existing"\n]\n')
    ours = "  if (!allowed) return deny();\n" if sensitive else '  "upstream",\n'
    theirs = "  if (override) return allow();\n" if sensitive else '  "feature",\n'

    def save(lines, message):
        path.write_text(start + lines + end, encoding="utf-8")
        fixture_git(cwd, env, "add", str(path))
        fixture_git(cwd, env, "commit", "--quiet", "-m", message)
        return fixture_git(cwd, env, "rev-parse", "HEAD")

    old_base = save('  "old",\n' if modify else "", "record list")
    (cwd / "companion.txt").write_text("feature companion\n", encoding="utf-8")
    fixture_git(cwd, env, "add", "companion.txt")
    fixture_git(cwd, env, "commit", "--quiet", "-m", "add feature companion")
    first = fixture_git(cwd, env, "rev-parse", "HEAD")
    def feature(lines):
        detail = cwd / "feature.txt"
        detail.write_text("".join(f"additional feature detail {i}\n" for i in range(20)), encoding="utf-8")
        fixture_git(cwd, env, "add", str(detail))
        return save(lines, "feature entry")

    old_head = feature(theirs)
    fixture_git(cwd, env, "reset", "--hard", old_base)
    new_base = save(ours, "upstream entry")
    fixture_git(cwd, env, "cherry-pick", first)
    new_head = feature(theirs + ours if reverse else ours + theirs)
    fixture_target(cwd, env, old_base, configure=False)
    fixture_git(cwd, env, "checkout", "--quiet", "--detach", old_head)
    return {"old_base": old_base, "first": first, "old_head": old_head, "new_base": new_base, "new_head": new_head}

def replay_side(root, tree, story, existing, *, invoke=None):
    from .gate_diff import STORY_ERRORS, replay_story

    try:
        return replay_story(root, tree, story, existing=existing, invoke=invoke), None
    except STORY_ERRORS as exc:
        return None, str(exc) or type(exc).__name__


def replay_batch(root, job):
    from .behaviour import ORCH_COMMAND_TIMEOUT
    from .test_scratch import SCRATCH_ENV_VARS

    tree, stories = job
    if os.name != "posix":
        return [replay_side(root, tree, *story) for story in stories]
    # Each worker loads exactly one archive. The isolated interpreter also
    # keeps the maintainer process's imports and environment out of the CLI.
    command = [sys.executable, "-I", __file__]
    if not os.environ.get("CI"):
        command.append("--nice")
    request = json.dumps([str(root), str(tree), stories])
    env = {name: os.environ[name] for name in ("PATH", *SCRATCH_ENV_VARS) if name in os.environ}
    events = sum(len(story["events"]) for story, _ in stories)
    batch_timeout = max(60, events * ORCH_COMMAND_TIMEOUT + 30)
    try:
        result = subprocess.run(command, input=request, text=True, capture_output=True, env=env,
                                timeout=batch_timeout)
    except subprocess.TimeoutExpired:
        raise ValueError(f"{tree.name} worker timed out after {batch_timeout} s") from None
    if result.returncode:
        detail = result.stderr.strip().splitlines()[-1:] or ["no diagnostic"]
        raise ValueError(f"{tree.name} worker exited {result.returncode}: {detail[0]}")
    rows = json.loads(result.stdout)
    if len(rows) != len(stories):
        raise ValueError(f"{tree.name} worker returned {len(rows)} results for {len(stories)} histories")
    return rows


def replay_pairs(root, old, new, stories):
    if not stories:
        return []
    cpu_count = getattr(os, "process_cpu_count", os.cpu_count)() or 1
    lanes = min(2, max(1, cpu_count // 2), len(stories))
    if not os.environ.get("CI"):
        from .suite_weights import cgroup_cpus

        cpu_count, lanes = min(cgroup_cpus(), 2), 1
    jobs = [(tree, stories[index::lanes]) for tree in (old, new) for index in range(lanes)]
    with ThreadPoolExecutor(max_workers=min(cpu_count, len(jobs))) as pool:
        batches = list(pool.map(partial(replay_batch, root), jobs))
    return [(batches[index % lanes][index // lanes], batches[lanes + index % lanes][index // lanes])
            for index in range(len(stories))]


def main():
    if sys.argv[1:] == ["--nice"]:
        os.nice(10)
    # Bind the package to this checkout without adding it to the CLI's imports.
    package = sys.modules["_gate_diff_tools"] = ModuleType("_gate_diff_tools")
    package.__path__ = [str(Path(__file__).resolve().parent)]
    from _gate_diff_tools.gate_diff_worker import replay_side
    from _gate_diff_tools.behaviour import PYTHON_ENTRY
    root, tree, stories = json.load(sys.stdin)
    tree = Path(tree)
    invoke = ReplayCLI(tree) if (tree / PYTHON_ENTRY).is_file() else None
    json.dump([replay_side(Path(root), tree, story, existing, invoke=invoke)
               for story, existing in stories], sys.stdout)


if __name__ == "__main__":
    main()
