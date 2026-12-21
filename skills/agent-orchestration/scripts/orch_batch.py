"""JSONL batch: run allowlisted orch.py commands in order through the CLI's own parser, gates and idempotency receipts."""

import contextlib
import io
import json
import os
import re
import stat
import sys

MAX_BYTES, MAX_OPS, MAX_TEXT, CAP = 1 << 20, 100, 8192, 10
COMMANDS = frozenset(("check", "probe", "classify", "select", "dispatch-check", "scope", "review-round",
                      "land-check", "log", "item", "plan", "board", "retro-check"))
_KEYS = frozenset(("args", "id", "idempotency_key"))
_HOLD = re.compile(r"action: (hold|ask|defer)\b")
_DECISION = ("action: ", "error: ", "ok: ")


class BatchInputError(Exception):
    """Invalid batch input: exit 1, nothing ran."""


def _read_input(path):
    try:
        if path == "-":
            data = getattr(sys.stdin, "buffer", sys.stdin).read(MAX_BYTES + 1)
            data = data.encode("utf-8") if isinstance(data, str) else data
        else:
            with os.fdopen(os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0)), "rb") as fh:
                if not stat.S_ISREG(os.fstat(fh.fileno()).st_mode):
                    raise OSError
                data = fh.read(MAX_BYTES + 1)
        if len(data) > MAX_BYTES:
            raise BatchInputError(f"input is over {MAX_BYTES} bytes; split the batch")
        return data.decode("utf-8")
    except (OSError, UnicodeDecodeError):
        raise BatchInputError("--input must be a readable regular UTF-8 file (or - for stdin)") from None


def _arg_key(args):
    for index, arg in enumerate(args):
        name, equals, value = arg.partition("=")
        if name == "--idempotency-key":
            return value if equals else args[index + 1] if index + 1 < len(args) else ""
    return None


def _operation(n, raw):
    if not isinstance(raw, dict) or not _KEYS.issuperset(raw):
        raise BatchInputError(f"line {n}: use an object with only args, id and idempotency_key")
    args, op_id, key = raw.get("args"), raw.get("id"), raw.get("idempotency_key")
    if not (isinstance(args, list) and args and all(isinstance(arg, str) and arg.isprintable() for arg in args)):
        raise BatchInputError(f"line {n}: args must be a non-empty list of printable strings")
    if args[0] not in COMMANDS:
        raise BatchInputError(f"line {n}: {args[0][:40]!r} cannot run in a batch (allowed: {', '.join(sorted(COMMANDS))})")
    for name, value in (("id", op_id), ("idempotency_key", key)):
        if value is not None and not (isinstance(value, str) and value.isprintable() and 0 < len(value) <= 128):
            raise BatchInputError(f"line {n}: {name} must be one printable string of at most 128 characters")
    inline = _arg_key(args)
    if key is not None and inline is not None:
        raise BatchInputError(f"line {n}: pass the idempotency key in idempotency_key or in args, not both")
    return {"id": op_id, "argv": [*args, f"--idempotency-key={key}"] if key is not None else args, "key": key or inline}


def _parse(text):
    ops, owners = [], {}
    for n, line in enumerate(text.split("\n"), 1):
        if not line.strip():
            continue
        try:
            op = _operation(n, json.loads(line))
        except (ValueError, RecursionError):
            raise BatchInputError(f"line {n}: not valid JSON") from None
        if op["key"] is not None and owners.setdefault(op["key"], n) != n:
            raise BatchInputError(f"line {n}: idempotency key already used on line {owners[op['key']]}; use one key per operation")
        ops.append(op)
    if not ops or len(ops) > MAX_OPS:
        raise BatchInputError(f"pass 1..{MAX_OPS} operations, one JSON object per line")
    return ops


def _decision(text):
    if text.startswith("{"):
        try:
            decision = json.loads(text)["decision"]
            return f"{decision['kind']}: {decision['summary']}"
        except (ValueError, KeyError, TypeError):
            return ""
    return next((line for line in reversed(text.splitlines()) if line.startswith(_DECISION)), "")


def _execute(core, argv):
    """One command exactly as the CLI runs it; global command state is reset by the command itself."""
    out, err = io.StringIO(), io.StringIO()
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            parsed = core._parse_command(argv, prog="orch.py")
        stdin, sys.stdin = sys.stdin, io.StringIO()
        try:
            return core.command_dispatcher().result(parsed)
        finally:
            sys.stdin = stdin
    except SystemExit as exc:
        bad = f"error: 1 problem(s); action: fix the {argv[0]} arguments; run orch.py {argv[0]} --help\n"
        return {"status": 0 if exc.code == 0 else 1, "stdout": out.getvalue() or ("" if exc.code == 0 else bad),
                "stderr": err.getvalue()}
    except core._EmptyPathOption as exc:
        return {"status": 1, "stdout": "", "stderr": f"{exc.args[1]} requires a non-empty path"}
    except Exception as exc:
        return {"status": 1, "stdout": "", "stderr": f"unexpected {type(exc).__name__}"}


def _row(index, op, result=None):
    row = {"index": index, "id": op["id"], "command": op["argv"][0], "skipped": result is None, "rc": None,
           "held": False, "action": "", "stdout": "", "stderr": ""}
    if result is not None:
        action = _decision(result["stdout"])
        row.update(rc=result["status"], action=action, held=bool(_HOLD.match(action)),
                   stdout=result["stdout"][:MAX_TEXT], stderr=result["stderr"][:MAX_TEXT],
                   truncated=max(len(result["stdout"]), len(result["stderr"])) > MAX_TEXT)
    return row


def _stops(row):
    return bool(row["rc"] or row["held"])


def _stop_step(row):
    action = row["action"]
    step = action[len("action: "):] if action.startswith("action: ") else action.partition("; action: ")[2]
    return step or f"inspect operation {row['index']} ({row['command']}) and rerun the batch"


def _row_text(core, row):
    name = row["command"] + (" " + row["id"] if row["id"] else "")
    tail = "skipped" if row["skipped"] else f"rc={row['rc']} {row['action']}"
    return core._shown("".join(c if c.isprintable() else "?" for c in f"[{row['index']}] {name} {tail}"), 300)


def batch_cmd(core, a):
    try:
        ops = _parse(_read_input(a.input or "-"))
    except BatchInputError as exc:
        print(f"error: {exc}")
        core._action("fix the batch input; run orch.py batch --help")
        return 1
    rows, stopped = [], False
    for index, op in enumerate(ops, 1):
        row = _row(index, op, None if stopped else _execute(core, op["argv"]))
        rows.append(row)
        stopped = stopped or (_stops(row) and not a.continue_on_hold)
    first = next((row for row in rows if _stops(row)), None)
    status = 0 if first is None else first["rc"] or 3
    step = f"proceed; {len(rows)} operation(s) completed" if first is None else _stop_step(first)
    if a.json:
        orch_json = core._sibling_module("orch_json")
        print(orch_json.encode(orch_json.envelope({"results": rows}, status=status, line="action: " + step)), end="")
        return status
    skipped = sum(row["skipped"] for row in rows)
    print(f"batch: {len(rows) - skipped} ran, {sum(_stops(row) for row in rows)} held or failed, {skipped} skipped")
    shown = [row for row in rows if a.full or _stops(row) or row["index"] <= CAP]
    for row in shown:
        print(_row_text(core, row))
    if len(shown) < len(rows):
        print(core._more(len(rows) - len(shown)))
    core._action(step)
    return status
