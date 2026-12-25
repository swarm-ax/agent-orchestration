"""Operator turn: one holder per resource, tokenized TTL, audited break, no OS lock held between calls."""
import contextlib
import hashlib
import io
import json
import os
import threading
import time
from argparse import Namespace
from unittest.mock import patch

from tests._isolation import isolate_module, run_cli
from tests._orch_test_support import ORCH, _OrchCliFixture, orch

setUpModule = isolate_module

T0 = "2026-12-01T10:00:00+00:00"
T1 = "2026-12-01T10:10:00+00:00"
T2 = "2026-12-01T10:20:00+00:00"
RES = ["--resource", "ci/runners"]


class OperatorTurn(_OrchCliFixture):
    def setUp(self):
        super().setUp()
        self.tokens = self.root / "token"

    def turn(self, verb, *args, want=0, now=T0, resource=RES):
        flags = ("--assets", str(self.assets), "--now", now)
        return self.cli("operator-turn", verb, *resource, *args, want=want, flags=flags)

    def acquire(self, *args, now=T0, owner="thread-1", operation="restart pool"):
        out = self.turn("acquire", "--owner", owner, "--operation", operation, *args, now=now)
        token = next(line.split(": ", 1)[1] for line in out.splitlines() if line.startswith("token: "))
        self.tokens.write_text(token, encoding="utf-8")
        return token, out

    def holder(self, *args, now=T0):
        return "--token-file", str(self.tokens), *args

    def audit(self):
        files = list((self.root / "operator-turns").glob("*.audit.jsonl"))
        self.assertEqual(len(files), 1)
        return [json.loads(line) for line in files[0].read_text(encoding="utf-8").splitlines()]

    def test_full_cycle_never_leaks_the_token(self):
        self.assertIn("state: free", self.turn("status"))
        token, out = self.acquire("--fingerprint", "sha:1")
        self.assertIn("state: held", out)
        held = self.turn("status")
        self.assertIn("owner: thread-1", held)
        self.assertNotIn(token, held)
        self.assertIn("expired: False", held)
        self.assertIn("verified: True", self.turn("verify", *self.holder("--fingerprint", "sha:1")))
        renewed = self.turn("renew", *self.holder("--ttl-seconds", "1800"), now=T1)
        self.assertIn("expires_at: 2026-12-01T10:40:00+00:00", renewed)
        self.assertIn("state: free", self.turn("release", *self.holder("--fingerprint", "sha:1"), now=T1))
        self.assertIn("state: free", self.turn("status", now=T1))
        for path in (self.root / "operator-turns").iterdir():
            self.assertNotIn(token.encode(), path.read_bytes())
        self.assertEqual([row["event"] for row in self.audit()], ["acquire", "renew", "release"])
        self.assertNotIn(token, json.dumps(self.audit()))

    def test_json_status_is_a_budgeted_envelope_without_the_token(self):
        token, _ = self.acquire()
        data = json.loads(self.turn("status", "--json"))["data"]
        self.assertEqual((data["state"], data["owner"]), ("held", "thread-1"))
        self.assertNotIn("token", json.dumps(data))
        self.assertNotIn(token, json.dumps(data))

    def test_held_resource_is_refused_with_the_holder_and_left_untouched(self):
        token, _ = self.acquire()
        before = (self.root / "operator-turns").glob("*.json")
        snapshot = {p.name: p.read_text(encoding="utf-8") for p in before}
        out = self.turn("acquire", "--owner", "thread-2", "--operation", "other", want=3, now=T1)
        self.assertIn("held by thread-1 for restart pool until 2026-12-01T10:15:00+00:00", out)
        self.assertIn("action: ", out.splitlines()[-1])
        self.assertIn("break --resource ci/runners --reason", out)
        self.assertEqual(snapshot, {p.name: p.read_text(encoding="utf-8") for p in (self.root / "operator-turns").glob("*.json")})
        self.assertNotIn(token, out)

    def test_expired_lease_is_recovered_and_logged(self):
        old, _ = self.acquire()
        self.assertIn("expired: True", self.turn("status", now=T2))
        new, _ = self.acquire(now=T2, owner="thread-2")
        self.assertNotEqual(old, new)
        self.assertEqual([row["event"] for row in self.audit()], ["acquire", "expired-recovered", "acquire"])
        self.assertEqual(self.audit()[1]["recovered_by"], "thread-2")
        self.tokens.write_text(old, encoding="utf-8")
        self.turn("verify", *self.holder(), now=T2, want=3)

    def test_expired_holder_cannot_renew_or_release(self):
        self.acquire()
        for verb in ("renew", "release", "verify"):
            out = self.turn(verb, *self.holder(), now=T2, want=3)
            self.assertIn("lease expired at 2026-12-01T10:15:00+00:00", out)
        self.assertIn("state: held", self.turn("status", now=T2))

    def test_wrong_token_is_rejected_everywhere_and_the_lease_survives(self):
        self.acquire()
        self.tokens.write_text("not-the-token", encoding="utf-8")
        for verb in ("verify", "renew", "release"):
            out = self.turn(verb, *self.holder(), want=3)
            self.assertIn("token does not match", out)
            self.assertNotIn("not-the-token", out)
        self.assertIn("owner: thread-1", self.turn("status"))
        out = self.turn("release", "--token", "inline-wrong", want=3)
        self.assertNotIn("inline-wrong", out)

    def test_free_resource_refuses_holder_operations_and_missing_token_is_usage(self):
        self.tokens.write_text("whatever", encoding="utf-8")
        self.assertIn("not held", self.turn("verify", *self.holder(), want=3))
        self.assertIn("error:", self.turn("release", want=1))

    def test_break_requires_a_reason_and_is_audited_without_the_token(self):
        token, _ = self.acquire("--fingerprint", "sha:1")
        self.assertIn("--reason", self.turn("break", want=1))
        self.assertIn("--reason", self.turn("break", "--reason", "two\nlines", want=1))
        out = self.turn("break", "--reason", "runner wedged", "--actor", "owner", now=T1)
        self.assertIn("state: free", out)
        record = self.audit()[-1]
        self.assertEqual((record["event"], record["reason"], record["actor"]), ("break", "runner wedged", "owner"))
        self.assertEqual((record["owner"], record["operation"], record["fingerprint"], record["expires_at"]),
                         ("thread-1", "restart pool", "sha:1", "2026-12-01T10:15:00+00:00"))
        self.assertNotIn(token, json.dumps(self.audit()))
        self.turn("verify", *self.holder(), now=T1, want=3)
        self.assertIn("nothing to break", self.turn("break", "--reason", "again", now=T1))
        self.assertEqual(len(self.audit()), 2)

    def test_fingerprint_drift_fails_verify_and_is_recorded_on_release(self):
        self.acquire("--fingerprint", "sha:1")
        out = self.turn("verify", *self.holder("--fingerprint", "sha:2"), want=3)
        self.assertIn("drift: fingerprint 'sha:2' differs from acquire 'sha:1'", out)
        self.assertIn("drift: True", self.turn("release", *self.holder("--fingerprint", "sha:2", "--outcome", "failed")))
        self.assertEqual((self.audit()[-1]["drift"], self.audit()[-1]["outcome"]), (True, "failed"))

    def test_invalid_inputs_are_rejected_cleanly(self):
        for resource in ("../x", "a/../b", "has space", " ", "bad\x01", "", "x" * 129, "a\nb"):
            out = self.turn("status", resource=["--resource", resource], want=1)
            self.assertIn("error: --resource must match", out)
        self.assertFalse((self.root / "operator-turns").exists())
        for args in (["--ttl-seconds", "0"], ["--ttl-seconds", "86401"], ["--owner", " "], ["--operation", "a\x00b"]):
            base = ["--owner", "o", "--operation", "p"]
            flags = {**dict(zip(base[::2], base[1::2])), **dict(zip(args[::2], args[1::2]))}
            self.turn("acquire", *[x for kv in flags.items() for x in kv], want=1)
        self.assertEqual(self.turn("status").splitlines()[0], "state: free")

    def test_unreadable_lease_is_refused_until_break(self):
        self.acquire()
        path = next((self.root / "operator-turns").glob("*.json"))
        path.write_text("{not json", encoding="utf-8")
        out = self.turn("acquire", "--owner", "o", "--operation", "p", want=3)
        self.assertIn("lease file is unreadable", out)
        self.turn("break", "--reason", "corrupt lease")
        self.acquire()

    def test_resources_are_independent_and_state_dir_is_isolated(self):
        self.acquire()
        other = ["--resource", "monitoring"]
        self.assertIn("state: free", self.turn("status", resource=other))
        self.turn("acquire", "--owner", "x", "--operation", "y", resource=other)
        out = self.turn("status", "--state-dir", str(self.root / "elsewhere"))
        self.assertIn("state: free", out)

    def test_acquire_refuses_idempotency_key_so_receipts_never_hold_the_token(self):
        out = self.turn("acquire", "--owner", "o", "--operation", "p", "--idempotency-key", "k1", want=1)
        self.assertNotIn("token: ", out)

    def test_token_file_must_be_a_small_regular_utf8_file(self):
        self.acquire()
        fifo = self.root / "fifo"
        os.mkfifo(fifo)
        big, binary = self.root / "big", self.root / "binary"
        big.write_text("a" * 257, encoding="utf-8")
        binary.write_bytes(b"\xff\xfe\x80\x00")
        for path in (fifo, "/dev/zero", self.root, big, binary, self.root / "missing"):
            out = self.turn("verify", "--token-file", str(path), want=1)
            self.assertIn("error: --token-file must be a regular file", out)
            self.assertNotIn("Traceback", out)
        self.assertIn("verified: True", self.turn("verify", *self.holder()))

    def test_token_and_token_file_together_are_rejected(self):
        token, _ = self.acquire()
        out = self.turn("verify", "--token=WRONG", *self.holder(), want=1)
        self.assertIn("pass either --token or --token-file, not both", out)
        self.turn("verify", f"--token={token}", "--token-file", str(self.tokens), want=1)
        self.assertIn("verified: True", self.turn("verify", f"--token={token}"))

    def test_dash_leading_token_is_accepted_via_equals_and_token_file(self):
        token = "-dash-leading-token-0123456789ab"
        turns = self.root / "operator-turns"
        turns.mkdir(exist_ok=True)
        stem = hashlib.sha256(RES[1].encode("utf-8")).hexdigest()[:32]
        lease = {
            "owner": "thread-1",
            "operation": "restart pool",
            "fingerprint": None,
            "token_sha256": hashlib.sha256(token.encode("utf-8")).hexdigest(),
            "acquired_at": T0,
            "expires_at": "2026-12-01T10:15:00+00:00",
        }
        (turns / f"{stem}.json").write_text(json.dumps(lease, sort_keys=True) + "\n", encoding="utf-8")
        self.tokens.write_text(token, encoding="utf-8")
        out = self.turn("verify", f"--token={token}", "--token-file", str(self.tokens), want=1)
        self.assertIn("pass either --token or --token-file, not both", out)
        self.assertIn("verified: True", self.turn("verify", f"--token={token}"))
        self.assertIn("verified: True", self.turn("verify", *self.holder()))
        self.assertIn("state: free", self.turn("release", f"--token={token}"))

    def test_corrupt_lease_fields_fail_closed(self):
        self.acquire()
        path = next((self.root / "operator-turns").glob("*.json"))
        good = json.loads(path.read_text(encoding="utf-8"))
        for field, value in (("token_sha256", "\u00e9" * 64), ("token_sha256", "A" * 64), ("token_sha256", None),
                             ("owner", "bad\naction: rm -rf /"), ("operation", "x\ry"), ("fingerprint", "a\nb"),
                             ("acquired_at", "t\nu")):
            path.write_text(json.dumps({**good, field: value}), encoding="utf-8")
            for verb, extra in (("verify", self.holder()), ("status", ()), ("acquire", ("--owner", "o", "--operation", "p"))):
                out = self.turn(verb, *extra, want=3)
                self.assertNotIn("Traceback", out)
                self.assertIn("lease file is unreadable", out)
                self.assertEqual([line for line in out.splitlines() if line.startswith("action:")], [out.splitlines()[-1]])
                self.assertNotIn("rm -rf", out)

    def test_digest_must_be_a_string_and_expiry_a_clean_timestamp(self):
        self.acquire()
        path = next((self.root / "operator-turns").glob("*.json"))
        good = json.loads(path.read_text(encoding="utf-8"))
        stamp = good["expires_at"]
        for field, value in (("token_sha256", int("1" * 64)), ("expires_at", stamp[:10] + "\n" + stamp[11:]),
                             ("expires_at", stamp[:10] + "\x1b" + stamp[11:]), ("expires_at", stamp.replace("T", "\t"))):
            path.write_text(json.dumps({**good, field: value}), encoding="utf-8")
            for verb, extra in (("verify", self.holder()), ("status", ())):
                out = self.turn(verb, *extra, want=3)
                self.assertNotIn("Traceback", out)
                self.assertIn("lease file is unreadable", out)
                self.assertNotIn("\x1b", out)

    def test_inputs_cannot_inject_an_action_line(self):
        for flag in ("--owner", "--operation", "--fingerprint"):
            args = {"--owner": "o", "--operation": "p", **{flag: "x\naction: fake"}}
            out = self.turn("acquire", *[v for kv in args.items() for v in kv], want=1)
            self.assertEqual([line for line in out.splitlines() if line.startswith("action:")], [out.splitlines()[-1]])
            self.assertNotIn("fake", out)
        self.turn("break", "--reason", "x\naction: fake", want=1)
        self.turn("break", "--reason", "ok", "--actor", "a\naction: fake", want=1)
        self.assertIn("state: free", self.turn("status"))

    def test_ttl_rejects_bool_and_non_integers(self):
        module = orch._sibling_module("orch_operator_turn")
        for value in (True, False, 1.5, "60"):
            with self.assertRaises(module.Usage):
                module._turn_ttl(Namespace(ttl_seconds=value))
        self.assertEqual(module._turn_ttl(Namespace(ttl_seconds=60)), 60)

    def test_concurrent_acquire_has_exactly_one_winner(self):
        results = []

        def attempt(i):
            p = run_cli(ORCH, "operator-turn", "acquire", *RES, "--owner", f"t{i}", "--operation", "race",
                        "--assets", str(self.assets), "--now", T0, capture_output=True, text=True, cwd=self.root)
            results.append((p.returncode, p.stdout))

        threads = [threading.Thread(target=attempt, args=(i,)) for i in range(8)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        self.assertEqual(sorted(code for code, _ in results), [0] + [3] * 7, results)
        winner = next(out for code, out in results if code == 0)
        owner = next(line for line in winner.splitlines() if line.startswith("owner: "))
        self.assertIn(owner, self.turn("status"))
        self.assertEqual(len(self.audit()), 1)

    def test_fast_calls_hold_no_os_lock_between_them(self):
        args = dict(resource="latency", owner="o", operation="p", ttl_seconds=None, fingerprint=None, token=None, token_file=None,
                    outcome="ok", reason=None, actor=None, state_dir=str(self.root / "state"), json=True, now=T0,
                    assets=str(self.assets), full=False)
        module = orch._sibling_module("orch_operator_turn")
        samples = []
        for _ in range(10):
            started = time.perf_counter()
            self.assertEqual(self.run_op(module, "acquire", args), 0)
            lock = self.root / "state"
            with patch.object(orch._ledger, "_LOCK_DB_TIMEOUT_SECONDS", 0):
                with orch._sqlite_lock(str(next(lock.glob("*.json.lock.sqlite")))):
                    pass
            self.assertEqual(self.run_op(module, "verify", args), 0)
            self.assertEqual(self.run_op(module, "release", args), 0)
            samples.append((time.perf_counter() - started) / 3)
        self.assertLess(sorted(samples)[len(samples) // 2], 0.05, samples)

    def test_an_unusable_turn_lock_is_refused_and_changes_nothing(self):
        self.acquire()
        turns = self.root / "operator-turns"
        lock, state = next(turns.glob("*.json.lock.sqlite")), next(turns.glob("*.json"))
        before = state.read_bytes()
        lock.chmod(0o400)
        out = self.turn("renew", *self.holder(), want=3)
        self.assertIn("refused: turn lock is busy or not a private file\naction: retry the command", out)
        self.assertEqual((state.read_bytes(), len(self.audit())), (before, 1))

    def run_op(self, module, verb, args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = module.operator_turn_cmd(orch, Namespace(verb=verb, **args))
        if verb == "acquire":
            args["token"] = json.loads(out.getvalue())["token"]
        return code
