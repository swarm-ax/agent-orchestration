"""Run one CLI command or JSON-RPC document per isolated Python child."""

import json
import math
import os
from pathlib import Path
import runpy
import signal
import sys


class _CwdError(OSError):
    pass


def _reuse_catalog_lookups():
    """Each request builds parsers, and argparse probes the disk for catalogs on every message.
    A worker's catalogs do not change while it runs, so keep one answer per caller locale."""
    import functools
    import gettext

    find = gettext.find

    @functools.lru_cache(maxsize=64)
    def cached(domain, localedir, every, locale):
        return find(domain, localedir, None, every)

    def lookup(domain, localedir=None, languages=None, all=False):
        if languages is not None:
            return find(domain, localedir, languages, all)
        found = cached(domain, localedir, all, tuple(os.environ.get(name) for name in _LOCALE_ENV))
        return list(found) if isinstance(found, list) else found

    gettext.find = lookup


_LOCALE_ENV = ("LANGUAGE", "LC_ALL", "LC_MESSAGES", "LANG")


def _split_caller(raw_context):
    context = json.loads(raw_context)
    if not isinstance(context, dict):
        return context, None
    cwd = context.pop("cwd", None)
    return (context if context else None), cwd


def _run_in_cwd(cwd, fn):
    if cwd is None:
        return fn()
    saved_fd = None
    saved_path = None
    try:
        if hasattr(os, "fchdir"):
            try:
                saved_fd = os.open(".", os.O_RDONLY)
            except OSError:
                saved_path = os.getcwd()
        else:
            saved_path = os.getcwd()
        try:
            os.chdir(cwd)
        except (OSError, ValueError, TypeError) as exc:
            raise _CwdError() from exc
        return fn()
    finally:
        try:
            if saved_fd is not None:
                os.fchdir(saved_fd)
            elif saved_path is not None:
                os.chdir(saved_path)
        finally:
            if saved_fd is not None:
                os.close(saved_fd)


def _valid_rpc_id(value):
    if value is None or isinstance(value, str):
        return True
    if type(value) is int:
        return True
    return type(value) is float and math.isfinite(value)


def _cwd_error(request):
    invalid_request = {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid Request"}}

    def item_error(item):
        if (
            not isinstance(item, dict)
            or item.get("jsonrpc") != "2.0"
            or not isinstance(item.get("method"), str)
            or item.get("method") == ""
            or ("id" in item and not _valid_rpc_id(item["id"]))
        ):
            return invalid_request
        if "id" not in item:
            return None
        return {"jsonrpc": "2.0", "id": item["id"], "error": {"code": -32602, "message": "Invalid cwd"}}

    if isinstance(request, list) and request:
        responses = [reply for item in request if (reply := item_error(item)) is not None]
        return responses or None
    return item_error(request)


def finite_number(raw):
    value = float(raw)
    if not math.isfinite(value):
        raise ValueError("JSON number outside supported range")
    return value


def parse_request(document):
    overflow = object()
    rejected = 0

    def number(raw):
        nonlocal rejected
        try:
            return finite_number(raw) if any(c in raw for c in ".eE") else int(raw)
        except ValueError:
            rejected += 1
            return overflow

    request = json.loads(document, parse_constant=finite_number, parse_int=number, parse_float=number)
    batch = isinstance(request, list)
    items = request if batch else [request]
    for index, item in enumerate(items):
        if not isinstance(item, dict):
            continue
        request_id = item.get("id")
        if request_id is overflow:
            rejected -= 1
            items[index] = None
        elif type(request_id) is int:
            try:
                float(request_id)
            except OverflowError:
                items[index] = None
    if rejected:
        raise ValueError("JSON number outside supported range")
    return items if batch else items[0]


def exit_signal(number, frame):
    os._exit(128 + number)


def _terminate_own_group(number, frame):
    if hasattr(os, "killpg") and os.getpgrp() == os.getpid():
        signal.signal(number, signal.SIG_IGN)
        try:
            os.killpg(os.getpid(), signal.SIGKILL)
        except OSError:
            pass
    os._exit(128 + number)


def main():
    if hasattr(signal, "SIGRTMIN"):
        for number in range(signal.SIGRTMIN, signal.SIGRTMAX + 1):
            signal.signal(number, exit_signal)
    # The Node bundle carries this file as text and names the installed orch.py itself.
    script = Path(globals().get("ORCH_SCRIPT") or Path(__file__).resolve().parents[1] / "skills/agent-orchestration/scripts/orch.py")
    if sys.argv[1:2] == ["--cli"]:
        os.environ["_AO_LAUNCHER_PID"] = str(os.getpid())  # the engine's own Python answer
        sys.argv = [str(script), *sys.argv[2:]]
        runpy.run_path(str(script), run_name="__main__")
        return
    if sys.argv[1:] == ["--settings"]:
        assets = runpy.run_path(str(script.with_name("orch_assets.py")))
        data = assets["load_yaml"](sys.stdin.read())
        print(json.dumps(assets["daemon_settings"](data)))
        return
    if sys.argv[1:2] == ["--serve"]:
        if hasattr(os, "getpgrp") and os.getpgrp() == os.getpid():
            signal.signal(signal.SIGTERM, _terminate_own_group)
        _reuse_catalog_lookups()
        dispatcher = runpy.run_path(str(script))["_implementation"].command_dispatcher()
        dispatcher.core._assets._worker_cache = {}
        if sys.argv[2:] == ["--durable"]:
            serve_groups(dispatcher, script)
            return
        dispatcher.core._ledger._direct_worker = True
        for line in sys.stdin.buffer:
            context, raw = line.split(b"\t", 1)
            caller, cwd = _split_caller(context)
            with dispatcher.caller(caller):
                reply = dispatch(raw, script, dispatcher, cwd=cwd)
            print(reply, flush=True)
        return
    reply = dispatch(sys.stdin.buffer.read(), script)
    if reply:
        print(reply)


def serve_groups(dispatcher, script):
    """Durability on: each frame starts with its request count and shares one barrier."""
    dispatcher.actions = True
    groups, stdin = dispatcher.core._sibling_module("orch_group"), sys.stdin.buffer
    limit = groups.capacity()
    for line in stdin:
        count, first = line.split(b"\t", 1)
        batch = [first] + [stdin.readline() for _ in range(int(count) - 1)]
        if not batch[-1].endswith(b"\n"):
            return
        try:
            for start in range(0, len(batch), limit):
                for response in run_group(groups, dispatcher, script, batch[start:start + limit]):
                    print(response, flush=True)
        except BrokenPipeError:
            os._exit(0)


def run_group(groups, dispatcher, script, batch):
    responses = []
    with groups.group_transaction(), groups.tracking(dispatcher.core._ledger) as group:
        for line in batch:
            context, raw = line.split(b"\t", 1)
            caller, cwd = _split_caller(context)
            with dispatcher.caller(caller):
                responses.append(dispatch(raw, script, dispatcher, grouped=True, cwd=cwd))
        failed = group.sync()
    for response in responses:
        for item in response if isinstance(response, list) else [response] if response else []:
            if any(item.get("result") is result for result in failed):
                del item["result"]
                item["error"] = {"code": -32000, "message": "action: restore storage access and retry with the same idempotency key"}
        yield encode_reply(response)


def dispatch(raw, script, dispatcher=None, *, grouped=False, cwd=None):
    try:
        document = raw.decode("utf-8")
        request = parse_request(document)
    except (ValueError, RecursionError):
        response = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}
    else:
        if dispatcher is None:
            dispatcher = runpy.run_path(str(script))["_implementation"].command_dispatcher()
        try:
            response = _run_in_cwd(cwd, lambda: dispatcher.dispatch(request))
        except _CwdError:
            response = _cwd_error(request)
    return response if grouped else encode_reply(response)


def encode_reply(response):
    return "" if response is None else json.dumps(response, separators=(",", ":"), allow_nan=False)


if __name__ == "__main__":
    main()
