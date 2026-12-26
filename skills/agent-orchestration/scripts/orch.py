#!/usr/bin/env python3
"""Launch the sibling implementation, including in Python isolated mode."""

import os
import sys


def _load_sibling(name, filename):
    from importlib.util import module_from_spec, spec_from_file_location

    path = os.path.join(os.path.dirname(__file__), filename)
    spec = spec_from_file_location(name, path)
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    if not sys.dont_write_bytecode and spec.cached and os.path.isfile(spec.cached):
        try:
            with open(os.path.join(os.path.dirname(spec.cached), ".gitignore"), "x", encoding="utf-8") as ignore:
                ignore.write("*\n")
        except OSError:
            pass
    return module


if __name__ == "__main__":
    if sys.argv[1:2] == ["hook"]:
        sys.dont_write_bytecode = True
        try:
            from orch_hook import main
        except ModuleNotFoundError:
            main = _load_sibling("orch_hook", "orch_hook.py").main
        sys.exit(main(sys.argv[2:]))
    # Hand a direct call to the sibling launcher unless the launcher would pick Python (skill_main in
    # orch-launcher.sh). Its Python answer is this process or the engine's child; _AO_HANDED_OFF bounds a
    # forking python3. Both markers stop here and stay outside the AO_ names the engine treats as steering.
    # AO_PYTHON_CLI naming this file marks a launcher's child that lost them. Text the engine refuses as lossy
    # (U+FFFD or bytes that are not UTF-8, lossy in engine/src/dispatcher.ts) stays in Python.
    _answer = os.environ.pop("_AO_LAUNCHER_PID", None) in (str(os.getpid()), str(os.getppid()))
    _engine, _launcher = os.environ.get("AO_ENGINE") or "", os.path.join(os.path.dirname(__file__), "orch")
    if not os.environ.pop("_AO_HANDED_OFF", None) and not _answer and os.environ.get("AO_NATIVE") != "0" \
            and _engine != "python" and os.path.isfile(_launcher) and os.access(_launcher, os.X_OK):
        try:
            if not _engine and sys.argv[1:2]:
                with open(_launcher + "-launcher.sh", encoding="utf-8") as _f:
                    _engine = sys.argv[1] in next((line[10:-1].split() for line in (row.rstrip("\r\n") for row in _f) if line.startswith("RELEASED='") and line.endswith("'")), ())
            _engine = _engine or sys.argv[1:] and sys.argv[1] not in ("install", "discover", "operator-turn") and (os.environ.get("AO_CAPTURE_CALLS") == "1" or os.path.isabs(_marker := os.path.join(_state if os.path.isabs(_state := os.environ.get("XDG_STATE_HOME", "")) else os.path.join(os.environ.get("HOME", ""), ".local", "state"), "agent-orchestration", "capture-calls.enabled")) and os.path.isfile(_marker) and __import__("stat").S_ISREG((_marker_stat := os.lstat(_marker)).st_mode) and _marker_stat.st_mode & 0o7777 == 0o600 and _marker_stat.st_uid == os.getuid())
            if _engine:
                _cli, _text = os.environ.get("AO_PYTHON_CLI"), "\0".join([__file__, *sys.argv[1:], *os.environ, *os.environ.values()])
                if not (_cli and (_cli == __file__ or os.path.realpath(_cli) == os.path.realpath(__file__))) \
                        and "\ufffd" not in _text and _text == _text.encode(errors="ignore").decode() and __import__("shutil").which("python3"):
                    os.execve(_launcher, [_launcher, *sys.argv[1:]], {**os.environ, "_AO_HANDED_OFF": "1"})
        except (OSError, ValueError):
            pass
    if sys.argv[1:] in (["-h"], ["--help"]):
        _load_sibling("orch_cli", "orch_cli.py").build_parser(lazy=True).print_help()
        sys.exit(0)


_implementation = _load_sibling("orch_core" if __name__ == "__main__" else __name__, "orch_core.py")


def __getattr__(name):
    return getattr(_implementation, name)


if __name__ == "__main__":
    sys.exit(_implementation.main())

# A regular import exposes the implementation's own globals to Python callers.
if getattr(sys.modules.get(__name__), "__dict__", None) is globals():
    sys.modules[__name__] = _implementation
