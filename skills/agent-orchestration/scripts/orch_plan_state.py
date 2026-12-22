"""Write plan Markdown through the PlanCatalog when preferences.plans.state is structured."""

import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess

_ENGINE = Path(__file__).resolve().parents[3] / "engine"
_CONFLICT = "Markdown changed before commit; retry"
_ROLLBACK = "Markdown rollback is active"


def engine_entry(core):
    """Return ORCH_BIN or the prepared checkout's engine.

    A bare ORCH_BIN name is looked up on PATH before realpath, which would resolve it in the working directory.
    """
    if binary := os.environ.get("ORCH_BIN"):
        found = shutil.which(os.path.expanduser(binary))
        if not found:
            raise ValueError(f"set ORCH_BIN to an engine executable or a name on PATH (got {core._shown(binary, 80)!r})")
        return [os.path.realpath(found)]
    if core._check_module.source_available():
        return [str(_ENGINE / "node_modules/.bin/node"), str(_ENGINE / "src/cli.ts")]
    raise ValueError("structured plans need the TypeScript engine; run scripts/worktree-setup.sh, set ORCH_BIN, "
                     "or set preferences.plans.state to markdown")


def write(core, path, text, *, mode, state, expected=None):
    """Replace the plan as core._atomic_text does; return False when it no longer has the expected bytes.

    A structured write passes a descriptor of the Items lock this writer holds in AO_PLAN_LOCK_FD, so the engine
    writes under that lock instead of waiting for it.
    """
    if state == "markdown":
        return core._atomic_text(path, text, mode=mode, expected=expected)
    if state != "structured":
        raise ValueError(f"set preferences.plans.state to markdown or structured (got {core._shown(str(state), 40)!r})")
    fd = core._ledger._shared_lock_fd(path + ".items.lock.sqlite")
    if fd is None:
        raise ValueError("take the plan Items lock before a structured plan write")
    if expected is None:
        with open(path, "rb") as current:
            expected = current.read()
    entry = engine_entry(core)
    sync = shlex.join([*entry, "plan", "sync", "--file", os.path.abspath(path)])
    request = {"op": "commit", "file": os.path.abspath(path), "base": hashlib.sha256(expected).hexdigest(), "text": text}
    env = {**os.environ, "AO_INTERNAL_STREAM": "plan-catalog", "AO_PLAN_LOCK_FD": str(fd)}
    env.pop("NODE_OPTIONS", None)
    try:
        child = subprocess.run(entry, input=json.dumps(request), env=env, pass_fds=(fd,), capture_output=True,
                               encoding="utf-8", timeout=120)
        result = json.loads(child.stdout) if child.returncode == 0 else {}
    except (OSError, ValueError, subprocess.TimeoutExpired):
        result = {}
    if not isinstance(result, dict) or result.get("status") not in ("synced", "deferred"):
        raise ValueError(f"restore the plan engine ({core._shown(sync, 160)}) or set preferences.plans.state to markdown")
    reason = str(result.get("reason", ""))
    if result["status"] == "deferred":
        if reason == _CONFLICT:
            return False
        if reason == _ROLLBACK:
            raise ValueError(f"the plan is in Markdown rollback; run {sync} --resume-structured "
                             "or set preferences.plans.state to markdown")
        raise ValueError(f"structured plan write deferred ({core._shown(reason, 160)}); run {sync} and retry")
    if result.get("adopted") is True:
        print(f"warning: kept an Items table edit made outside orch in {os.path.basename(path)}")
    core._ledger._record_output(path)
    return True
