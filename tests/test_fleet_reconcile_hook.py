"""The board's daemon.fleet.reconcile hook falls back to the gh path on every failure (#607)."""

import copy
import os
import pickle
import re
import shutil
import socket
import sys
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from tests._isolation import isolate_module
from tests._orch_test_support import orch

import orch_item_refs
import orch_projection

setUpModule = isolate_module
SIBLING = orch._sibling_module

NOW = datetime(2026, 12, 21, 12, 0, tzinfo=timezone.utc)
OPTIONS = {"forge_cache_ttl_seconds": 1800, "forge_batch_size": 25, "forge_timeout_seconds": 10}
WANTED = {"org/a": {1, 2}, "org/b": {7}}
FRESH = (NOW - timedelta(seconds=5)).isoformat().replace("+00:00", "Z")


def _answer(states):
    return {"fallback": False, "states": states, "missing": {}, "timedOut": False}


class ReconcileHook(unittest.TestCase):
    def lookup(self, reply, *, cache=None, daemon=True, env=None, options=OPTIONS, on_call=None, now=None):
        """Run the real lookup with the daemon reply and a fake gh; return states, cache, gh refs, calls."""
        gh_refs, calls = [], []

        def graphql(core, repo, query, timeout, *variables, strict=False):
            numbers = [int(n) for n in re.findall(r"\br(\d+): issueOrPullRequest", query)]
            gh_refs.extend((repo, n) for n in numbers)
            return {f"r{n}": {"pullState": "MERGED"} for n in numbers}

        def call(method, params, deadline):
            calls.append((method, params))
            if on_call:
                on_call()
            return reply

        environ = {"AO_FLEET_OBSERVER": "", "AO_FORGE_OBSERVER_CACHE": "", "AO_NO_DAEMON": "0", **(env or {})}
        with (mock.patch.dict(os.environ, environ, clear=False),
              mock.patch.object(orch_item_refs, "_github_graphql", side_effect=graphql),
              mock.patch.object(orch, "_sibling_module", side_effect=lambda name: (
                  mock.Mock(_daemon_call=call) if name == "orch_projection" else SIBLING(name)))):
            # The board takes `now` from get_now(); a test that already did passes its reading.
            now = orch.get_now(NOW.isoformat()) if now is None else now
            states, updated = orch_item_refs._forge_lookup(orch, WANTED, options, cache or {}, now, daemon=daemon)
        return states, updated, sorted(gh_refs), calls

    def gh_only(self):
        return self.lookup(None, daemon=False)

    def test_daemon_answers_skip_gh_and_are_not_persisted(self):
        reply = _answer({"org/a": {"1": {"state": "open", "ts": FRESH, "stale": False},
                                   "2": {"state": "closed", "ts": FRESH, "stale": False}},
                         "org/b": {"7": {"state": "merged", "ts": FRESH, "stale": False}}})
        states, updated, gh_refs, calls = self.lookup(reply)
        self.assertEqual(states, {("org/a", 1): "open", ("org/a", 2): "closed", ("org/b", 7): "merged"})
        self.assertEqual(gh_refs, [])
        # The local cache keeps only gh answers, so backlog issue fields stay as before.
        self.assertEqual(updated, {})
        self.assertEqual(calls, [("daemon.fleet.reconcile",
                                  {"wanted": {"org/a": [1, 2], "org/b": [7]}, "timeoutMs": 4000})])

    def test_a_daemon_answer_counts_only_when_it_says_stale_false(self):
        # Only a strict `stale: false` is a live answer; any other value is read from gh (F11).
        expected = self.gh_only()[:3]
        for flag in ("absent", None, 1, "true", 0, "false", True):
            with self.subTest(stale=flag):
                entry = {"state": "open", "ts": FRESH, **({} if flag == "absent" else {"stale": flag})}
                reply = _answer({"org/a": {"1": entry, "2": entry}, "org/b": {"7": entry}})
                self.assertEqual(self.lookup(reply)[:3], expected)

    def test_every_failure_shape_gives_the_gh_output(self):
        expected = self.gh_only()[:3]
        self.assertEqual(expected[2], [("org/a", 1), ("org/a", 2), ("org/b", 7)])
        for reply in (None, "oops", {}, {"fallback": True, "reason": "no-forge-token"},
                      {"fallback": True, "reason": "observer-off"}, {"fallback": False, "states": []}):
            with self.subTest(reply=reply):
                self.assertEqual(self.lookup(reply)[:3], expected)

    def test_answers_dated_after_the_board_clock_are_fresh_within_the_skew(self):
        # The daemon dates a live answer on receipt, after the board read its clock.
        at = lambda seconds: (NOW + timedelta(seconds=seconds)).isoformat()
        reply = _answer({"org/a": {"1": {"state": "open", "ts": at(60), "stale": False},
                                   "2": {"state": "open", "ts": at(60.001), "stale": False}}})
        with mock.patch.object(orch_item_refs.time, "monotonic", return_value=50.0):
            states, _, gh_refs, _ = self.lookup(reply)
        self.assertEqual(states[("org/a", 1)], "open")
        self.assertEqual(gh_refs, [("org/a", 2), ("org/b", 7)])

    def test_daemon_answers_are_judged_on_the_whole_time_since_the_board_clock(self):
        # Ages count the board's own preparation, not only the RPC: TTL 10 s, 3 s of
        # preparation after get_now(), then a 1 s RPC, so receipt is 4 s after `now`.
        clock = [100.0]
        ttl = {**OPTIONS, "forge_cache_ttl_seconds": 10}
        old = lambda seconds: (NOW + timedelta(seconds=4 - seconds)).isoformat()
        reply = _answer({"org/a": {"1": {"state": "open", "ts": old(9), "stale": False},
                                   "2": {"state": "open", "ts": old(12), "stale": False}},
                         "org/b": {"7": {"state": "open", "ts": old(10), "stale": False}}})

        def rpc():
            clock[0] += 1

        with mock.patch.object(orch_item_refs.time, "monotonic", side_effect=lambda: clock[0]):
            now = orch.get_now(NOW.isoformat())
            self.assertEqual(now, NOW)
            clock[0] += 3
            states, _, gh_refs, _ = self.lookup(reply, options=ttl, on_call=rpc, now=now)
        self.assertEqual(states[("org/a", 1)], "open", "9 s old at receipt is fresh")
        self.assertEqual(gh_refs, [("org/a", 2), ("org/b", 7)], "12 s and exactly 10 s go to gh")

    def test_a_pause_inside_get_now_counts_toward_the_answer_age(self):
        # The monotonic reading comes first, so a pause before the civil one makes `now` look older, not younger.
        clock = [100.0]

        class PausedClock(datetime):
            @classmethod
            def now(cls, tz=None):
                clock[0] += 1.1
                return NOW.astimezone(tz)

        ttl = {**OPTIONS, "forge_cache_ttl_seconds": 10}
        reply = _answer({"org/a": {"1": {"state": "open", "ts": (NOW - timedelta(seconds=9)).isoformat(),
                                         "stale": False}}})
        with mock.patch.object(orch_item_refs.time, "monotonic", side_effect=lambda: clock[0]):
            with mock.patch.object(orch, "datetime", PausedClock):
                now = orch.get_now()
            self.assertEqual(now, NOW)
            states, _, gh_refs, _ = self.lookup(reply, options=ttl, now=now)
        self.assertEqual(states[("org/a", 1)], "merged", "10.1 s old at receipt")
        self.assertIn(("org/a", 1), gh_refs)

    def test_a_pause_while_filtering_the_cache_counts_toward_the_answer_age(self):
        # F9: receipt is measured at receipt, so time spent after get_now() in the hook counts too.
        clock = [100.0]
        ttl = {**OPTIONS, "forge_cache_ttl_seconds": 10}
        reply = _answer({"org/a": {"1": {"state": "open", "ts": (NOW - timedelta(seconds=9)).isoformat(),
                                         "stale": False}}})
        real = orch_item_refs._fresh_forge_state

        def slow_filter(*args):
            clock[0] += 1.1 if clock[0] == 100.0 else 0
            return real(*args)

        with (mock.patch.object(orch_item_refs.time, "monotonic", side_effect=lambda: clock[0]),
              mock.patch.object(orch_item_refs, "_fresh_forge_state", side_effect=slow_filter)):
            states, _, gh_refs, _ = self.lookup(reply, options=ttl)
        self.assertEqual(states[("org/a", 1)], "merged", "10.1 s old at receipt")
        self.assertIn(("org/a", 1), gh_refs)

    def test_another_thread_reading_the_same_instant_keeps_the_board_anchor(self):
        # F10: each reading carries its own anchor; a later reading of the same instant cannot refresh it.
        clock = [100.0]
        ttl = {**OPTIONS, "forge_cache_ttl_seconds": 10}
        reply = _answer({"org/a": {"1": {"state": "open", "ts": FRESH, "stale": False}}})

        def other_caller():
            for i in range(1, 67):
                orch.get_now((NOW + timedelta(seconds=i)).isoformat())
            self.assertEqual(orch.get_now(NOW.isoformat()), NOW)

        with mock.patch.object(orch_item_refs.time, "monotonic", side_effect=lambda: clock[0]):
            now = orch.get_now(NOW.isoformat())
            clock[0] += 20
            thread = threading.Thread(target=other_caller)
            thread.start()
            thread.join()
            states, _, gh_refs, _ = self.lookup(reply, options=ttl, now=now)
        self.assertEqual(states[("org/a", 1)], "merged", "25 s old at receipt")
        self.assertIn(("org/a", 1), gh_refs)

    def test_a_now_without_its_own_reading_is_read_from_gh(self):
        # Fail closed: a plain datetime, a copy or arithmetic on `now` carries no anchor, so no age is known.
        reply = _answer({"org/a": {"1": {"state": "open", "ts": FRESH, "stale": False}}})
        now = orch.get_now(NOW.isoformat())
        derived = {"plain": NOW, "copy": copy.copy(now), "pickle": pickle.loads(pickle.dumps(now)),
                   "plus zero": now + timedelta(0), "replace": now.replace(microsecond=0),
                   "astimezone": now.astimezone(timezone(timedelta(hours=-5))), "iso": datetime.fromisoformat(now.isoformat())}
        for name, value in derived.items():
            with self.subTest(name):
                self.assertEqual(value, now)
                states, _, gh_refs, calls = self.lookup(reply, now=value)
                self.assertEqual(calls, [], "no age can be trusted, so the daemon is not asked")
                self.assertEqual(gh_refs, [("org/a", 1), ("org/a", 2), ("org/b", 7)])
                self.assertEqual(states[("org/a", 1)], "merged")

    def test_get_now_values_stay_ordinary_datetimes(self):
        now = orch.get_now(NOW.isoformat())
        self.assertIsInstance(now, datetime)
        self.assertEqual((now.isoformat(), hash(now), now - NOW), (NOW.isoformat(), hash(NOW), timedelta(0)))
        self.assertLess(now, NOW + timedelta(seconds=1))
        self.assertEqual(orch.get_now(now.isoformat()), now)

    def test_missing_stale_and_expired_refs_go_to_gh(self):
        old = (NOW - timedelta(seconds=OPTIONS["forge_cache_ttl_seconds"] + 1)).isoformat()
        reply = _answer({"org/a": {"1": {"state": "open", "ts": FRESH, "stale": False},
                                   "2": {"state": "open", "ts": FRESH, "stale": True}},
                         "org/b": {"7": {"state": "open", "ts": old, "stale": False}}})
        states, updated, gh_refs, _ = self.lookup({**reply, "missing": {"org/b": [7]}})
        self.assertEqual(gh_refs, [("org/a", 2), ("org/b", 7)])
        self.assertEqual(states, {("org/a", 1): "open", ("org/a", 2): "merged", ("org/b", 7): "merged"})
        self.assertEqual(sorted(updated), ["org/a", "org/b"])
        self.assertNotIn("1", updated["org/a"])

    def test_kill_switches_and_callers_without_opt_in_never_ask_the_daemon(self):
        expected = self.gh_only()[:3]
        for env, daemon in (({"AO_NO_DAEMON": "1"}, True), ({"AO_FLEET_OBSERVER": "off"}, True), ({}, False)):
            with self.subTest(env=env, daemon=daemon):
                *result, calls = self.lookup(_answer({}), env=env, daemon=daemon)
                self.assertEqual(tuple(result), expected)
                self.assertEqual(calls, [])

    def test_disabled_forge_cache_never_asks_the_daemon(self):
        # Every daemon answer would fail the zero TTL, so the call would only add latency.
        *_, calls = self.lookup(_answer({}), options={**OPTIONS, "forge_cache_ttl_seconds": 0})
        self.assertEqual(calls, [])

    def test_only_refs_the_local_cache_cannot_answer_are_requested(self):
        cache = {"org/a": {"1": {"state": "open", "ts": NOW.isoformat()}}}
        *_, calls = self.lookup(_answer({}), cache=cache)
        self.assertEqual(calls[0][1]["wanted"], {"org/a": [2], "org/b": [7]})
        everything_cached = {"org/a": {"1": {"state": "open", "ts": NOW.isoformat()},
                                       "2": {"state": "open", "ts": NOW.isoformat()}},
                             "org/b": {"7": {"state": "open", "ts": NOW.isoformat()}}}
        self.assertEqual(self.lookup(_answer({}), cache=everything_cached)[3], [])

    def test_timeout_follows_the_daemon_setting(self):
        for raw, expected in (("2500", 2500), ("60000", 60000), ("99", 4000), ("x", 4000), ("", 4000), ("²00", 4000)):
            with self.subTest(raw=raw):
                *_, calls = self.lookup(_answer({}), env={"AO_FLEET_RECONCILE_TIMEOUT_MS": raw})
                self.assertEqual(calls[0][1]["timeoutMs"], expected)

    def test_an_over_long_timeout_uses_the_default_and_keeps_the_board_running(self):
        # F12: past Python's 4300-digit int limit, int() raised and aborted the lookup before gh.
        for raw in ("9" * 4301, "1" + "0" * 5000):
            with self.subTest(digits=len(raw)):
                *_, calls = self.lookup(_answer({}), env={"AO_FLEET_RECONCILE_TIMEOUT_MS": raw})
                self.assertEqual(calls[0][1]["timeoutMs"], 4000)
                states, *_ = self.lookup(None, env={"AO_FLEET_RECONCILE_TIMEOUT_MS": raw})
                self.assertEqual(states, self.gh_only()[0])

    def test_an_undecodable_runtime_dir_reads_from_gh(self):
        # F13: XDG_RUNTIME_DIR=$'/tmp/\xff' made the socket lookup raise before the board asked gh.
        env = {"XDG_RUNTIME_DIR": os.fsdecode(b"/tmp/\xff"), "AO_NO_DAEMON": "0", "AO_FLEET_OBSERVER": ""}
        with mock.patch.dict(os.environ, env, clear=False):
            self.assertIsNone(orch_projection._daemon_socket_path())
            self.assertIsNone(orch_projection._daemon_call("daemon.fleet.reconcile", {}, time.monotonic() + 1))
            with mock.patch.object(orch_item_refs, "_github_graphql", return_value={"r1": {"pullState": "MERGED"}}):
                states, _ = orch_item_refs._forge_lookup(orch, {"org/a": {1}}, OPTIONS, {}, orch.get_now(), daemon=True)
        self.assertEqual(states, {("org/a", 1): "merged"})

    def test_a_reply_id_must_be_the_exact_integer_it_answers(self):
        # F14: True == 1 and False == 0, so boolean ids passed the equality checks on a real socket.
        identity = {"engine_root": "/e", "engine_id": "1:2", "scripts_id": "3:4", "engine_version": "1"}
        result = {"fallback": False, "states": {}, "missing": {}, "timedOut": False}
        for greet_id, reply_id, accepted in ((0, 1, True), (0, True, False), (False, 1, False)):
            with self.subTest(greet=greet_id, reply=reply_id):
                runtime = tempfile.mkdtemp(dir="/tmp", prefix="ao-f14-")
                self.addCleanup(shutil.rmtree, runtime, True)
                os.mkdir(os.path.join(runtime, "ao"), 0o700)
                path = os.path.join(runtime, "ao", "d.sock")
                lines = [{"jsonrpc": "2.0", "id": greet_id, "result": identity},
                         {"jsonrpc": "2.0", "id": reply_id, "result": result}]
                server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                self.addCleanup(server.close)
                server.bind(path)
                server.listen(1)

                def serve(server=server, lines=lines):
                    conn, _ = server.accept()
                    with conn:
                        got = b""
                        while got.count(b"\n") < 2:
                            got += conn.recv(65536)
                        conn.sendall(b"".join(orch_projection.packet_bytes(line) + b"\n" for line in lines))

                thread = threading.Thread(target=serve, daemon=True)
                thread.start()
                env = {"XDG_RUNTIME_DIR": runtime, "AO_NO_DAEMON": "0"}
                with (mock.patch.dict(os.environ, env, clear=False),
                      mock.patch.object(orch_projection, "_checkout_identity", return_value=identity)):
                    self.assertEqual(orch_projection._daemon_socket_path(), path)
                    reply = orch_projection._daemon_call("daemon.fleet.reconcile", {}, time.monotonic() + 2)
                thread.join(timeout=5)
                self.assertEqual(reply, result if accepted else None)

    def test_daemon_call_honors_ao_no_daemon_and_a_missing_socket(self):
        with mock.patch.dict(os.environ, {"AO_NO_DAEMON": "1"}, clear=False), \
                mock.patch.object(orch_projection, "_daemon_socket_path", return_value="/x") as path:
            self.assertIsNone(orch_projection._daemon_call("daemon.fleet.reconcile", {}, 0))
            path.assert_not_called()
        with mock.patch.dict(os.environ, {"AO_NO_DAEMON": "0"}, clear=False), \
                mock.patch.object(orch_projection, "_daemon_socket_path", return_value=None):
            self.assertIsNone(orch_projection._daemon_call("daemon.fleet.reconcile", {}, 0))


IDENTITY = {"engine_root": "/e", "engine_id": "1:2", "scripts_id": "3:4", "engine_version": "1"}
DEL = object()  # a key to remove


def _lines(greet=None, reply=None, result=None, entry=None):
    """The two raw lines a daemon sends: a valid answer for org/a#1 with field overrides (DEL removes)."""
    def merge(base, over):
        if not isinstance(over, dict) or not isinstance(base, dict):
            return base if over is None else over
        out = dict(base)
        for k, v in over.items():
            if v is DEL:
                out.pop(k, None)
            else:
                out[k] = v
        return out
    e = merge({"state": "open", "ts": FRESH, "stale": False}, entry)
    res = merge({"fallback": False, "states": {"org/a": {"1": e}}, "missing": {}, "timedOut": False,
                 "cursor": 3, "elapsedMs": 2, "telemetry": {}}, result)
    g = merge({"jsonrpc": "2.0", "id": 0, "result": IDENTITY}, greet)
    r = merge({"jsonrpc": "2.0", "id": 1, "result": res}, reply)
    return [g if isinstance(g, bytes) else orch_projection.packet_bytes(g),
            r if isinstance(r, bytes) else orch_projection.packet_bytes(r)]


class DaemonFieldTable(unittest.TestCase):
    """B round 9 (cases.md H5-H24): any violating greeting or reply field gives the gh result."""

    def board(self, lines):
        runtime = tempfile.mkdtemp(dir="/tmp", prefix="ao-h-")
        self.addCleanup(shutil.rmtree, runtime, True)
        os.mkdir(os.path.join(runtime, "ao"), 0o700)
        path = os.path.join(runtime, "ao", "d.sock")
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.addCleanup(server.close)
        server.bind(path)
        server.listen(1)

        def serve():
            conn, _ = server.accept()
            with conn:
                got = b""
                while got.count(b"\n") < 2:
                    got += conn.recv(65536)
                conn.sendall(b"".join(line + b"\n" for line in lines))

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        env = {"XDG_RUNTIME_DIR": runtime, "AO_NO_DAEMON": "0", "AO_FLEET_OBSERVER": "", "AO_FORGE_OBSERVER_CACHE": ""}
        with (mock.patch.dict(os.environ, env, clear=False),
              mock.patch.object(SIBLING("orch_projection"), "_checkout_identity", return_value=IDENTITY),
              mock.patch.object(orch_item_refs, "_github_graphql", return_value={"r1": {"pullState": "MERGED"}})):
            states, _ = orch_item_refs._forge_lookup(orch, {"org/a": {1}}, OPTIONS, {}, orch.get_now(NOW.isoformat()),
                                                     daemon=True)
        thread.join(timeout=5)
        return states[("org/a", 1)]

    def check(self, cases):
        self.assertEqual(self.board(_lines()), "open", "control: the valid answer is served")
        for name, lines in cases.items():
            with self.subTest(name):
                self.assertEqual(self.board(lines), "merged")

    def test_h5_h11_a_line_that_is_not_an_object(self):
        self.check({f"{side} {v!r}": _lines(**{side: orch_projection.packet_bytes(v)})
                    for side in ("greet", "reply") for v in ([1], "x", 3, None)})

    def test_h6_h12_jsonrpc_must_be_2_0(self):
        self.check({f"{side} {v!r}": _lines(**{side: {"jsonrpc": v}})
                    for side in ("greet", "reply") for v in (DEL, "1.0", 2.0)})

    def test_h7_h13_ids_must_be_the_exact_integers(self):
        cases = {f"greet {v!r}": _lines(greet={"id": v}) for v in (0.0, "0", None, False, DEL)}
        cases.update({f"reply {v!r}": _lines(reply={"id": v}) for v in (1.0, "1", None, True, DEL)})
        cases["greet NaN"] = _lines(greet=orch_projection.packet_bytes({"jsonrpc": "2.0", "result": IDENTITY})[:-1]
                                    + b',"id":NaN}')
        self.check(cases)

    def test_h8_h15_result_must_be_an_object(self):
        self.check({f"{side} {v!r}": _lines(**{side: {"result": v}})
                    for side in ("greet", "reply") for v in (DEL, None, [])})

    def test_h9_greeting_identity_must_match_this_checkout(self):
        cases = {}
        for key in IDENTITY:
            for v in (DEL, "other", 1):
                cases[f"{key} {v!r}"] = _lines(greet={"result": {**{k: x for k, x in IDENTITY.items() if k != key},
                                                                 **({} if v is DEL else {key: v})}})
        self.check(cases)
        self.assertEqual(self.board(_lines(greet={"result": {**IDENTITY, "pid": 9}})), "open", "extra keys are ignored")

    def test_h10_h14_an_error_field_rejects_the_line(self):
        err = {"code": -32603, "message": "Internal error"}
        self.check({f"{side} {v!r}": _lines(**{side: {"error": v}})
                    for side in ("greet", "reply") for v in (err, None)})

    def test_h16_fallback_must_be_false(self):
        self.check({repr(v): _lines(result={"fallback": v}) for v in (True, 0, "false", None, DEL)})

    def test_h17_states_shapes(self):
        cases = {f"states {v!r}": _lines(result={"states": v}) for v in ([], None, "x")}
        cases["repo value"] = _lines(result={"states": {"org/a": ["1"]}})
        cases["entry value"] = _lines(result={"states": {"org/a": {"1": "open"}}})
        self.check(cases)

    def test_h18_missing_shapes_and_overlap(self):
        cases = {f"missing {v!r}": _lines(result={"missing": v}) for v in (DEL, [], None, {"org/a": 1},
                                                                            {"org/a": ["1"]}, {"org/a": [1.0]},
                                                                            {"org/a": [True]})}
        cases["listed as missing and answered"] = _lines(result={"missing": {"org/a": [1]}})
        self.check(cases)

    def test_h19_timed_out_must_be_a_bool(self):
        self.check({repr(v): _lines(result={"timedOut": v}) for v in (DEL, 0, "false", None)})
        self.assertEqual(self.board(_lines(result={"timedOut": True})), "open", "entries are judged one by one")

    def test_h20_stale_must_be_false(self):
        self.check({repr(v): _lines(entry={"stale": v}) for v in (DEL, None, 0, "false", True)})

    def test_h21_state_must_be_a_forge_state(self):
        self.check({repr(v): _lines(entry={"state": v}) for v in ("OPEN", 1, None, DEL)})

    def test_h22_ts_must_be_a_well_formed_iso_instant(self):
        # F16: +00:60 was normalized to +01:00, so a 55-minute-old answer passed as 5 s old.
        five = NOW - timedelta(seconds=5)
        bad = ["2026-12-21T12:59:55+00:60", "2026-12-21T11:00:55-00:60", "2026-12-22T11:59:55+24:00",
               "2026-W52-1T11:59:55Z", "20261221T115955Z", "2026-12-21 11:59:55Z", "2026-12-21T11:59:55+0000",
               "2026-12-21T11:59:55+00:00:00", five.strftime("%Y-%m-%dT%H:%MZ"), "2026-12-21T11:59:55",
               "2026-12-21T11:59:5\u0665Z", 1797854395]
        self.check({repr(v): _lines(entry={"ts": v}) for v in bad})
        for good in (FRESH, five.isoformat(), "2026-12-21T12:59:55+01:00", "2026-12-21T11:59:55.123Z"):
            with self.subTest(good=good):
                self.assertEqual(self.board(_lines(entry={"ts": good})), "open")

    def test_h23_duplicate_keys_reject_the_line(self):
        greet = b'{"jsonrpc":"2.0","id":5,"id":0,"result":' + orch_projection.packet_bytes(IDENTITY) + b"}"
        entry = b'{"state":"open","ts":"' + FRESH.encode() + b'","stale":true,"stale":false}'
        reply = (b'{"jsonrpc":"2.0","id":1,"result":{"fallback":false,"missing":{},"timedOut":false,'
                 b'"states":{"org/a":{"1":' + entry + b"}}}}")
        self.check({"greeting id": _lines(greet=greet), "entry stale": _lines(reply=reply)})

    def test_h24_unread_extras_never_change_the_output(self):
        extras = _lines(result={"cursor": "x", "elapsedMs": None, "telemetry": [], "new": 1,
                                "states": {"org/a": {"1": {"state": "open", "ts": FRESH, "stale": False, "etag": 1},
                                                     "9": {"state": "closed", "ts": FRESH, "stale": False}},
                                           "org/z": {}}})
        self.assertEqual(self.board(extras), "open")


if __name__ == "__main__":
    unittest.main()
