"""JSONL batch: composes allowlisted commands through the CLI's own gates, stops on the first hold, replays keys."""
import json
import os
import sys
from unittest import mock

from tests._isolation import isolate_module, run_cli
from tests._orch_test_support import ORCH, SCRIPTS_DIR, _OrchCliFixture

sys.path.insert(0, SCRIPTS_DIR)
import orch_batch  # noqa: E402

setUpModule = isolate_module
NOW = "2026-11-20T21:00:00Z"
RUBRIC = ["--size", "2", "--uncertainty", "1", "--deps", "2", "--consequences", "1", "--verification", "1", "--coordination", "2"]
FRICTION = ["log", "--event", "friction", "--category", "navigation", "--ref", "task-0", "--note", "Batch fixture", "--severity", "P2", "--unlinked"]


def rows_args(op):
    return op["args"]


class Batch(_OrchCliFixture):
    def flags(self):
        return ["--assets", str(self.assets), "--ledger", str(self.ledger), "--now", NOW]

    def op(self, *args, **extra):
        return {"args": list(args), **extra}

    def write(self, *ops, raw=None):
        path = self.root / "ops.jsonl"
        path.write_text(raw if raw is not None else "".join(json.dumps(op) + "\n" for op in ops), encoding="utf-8")
        return str(path)

    def batch(self, *ops, want=0, extra=(), raw=None):
        out = self.cli("batch", "--input", self.write(*ops, raw=raw), *extra, want=want, flags=())
        return out

    def results(self, *ops, want=0, extra=()):
        out = json.loads(self.batch(*ops, want=want, extra=("--json", *extra)))
        return out, out["data"]["results"]

    def direct(self, *args, want=0):
        return self.cli(*args, want=want, flags=())

    def good(self):
        return self.op("check", "--available", "claude:claude-opus-5-5", "--assets", str(self.assets), "--now", NOW)

    def board(self, *extra):
        return self.op("board", *extra, "--plans-dir", str(self.plans), "--assets", str(self.assets), "--now", NOW)

    def failing(self):
        return self.op("select", "--complexity", "standard", "--risk", "low", "--available", "claude:no-such-model", *self.flags())

    def test_happy_path_matches_each_primitive(self):
        classify = self.op("classify", *RUBRIC, "--assets", str(self.assets))
        out, rows = self.results(self.good(), classify, self.board("--json"), want=0)
        self.assertEqual([row["index"] for row in rows], [1, 2, 3])
        self.assertEqual([row["rc"] for row in rows], [0, 0, 0])
        self.assertEqual(rows[1]["stdout"], self.direct("classify", *RUBRIC, "--assets", str(self.assets)))
        self.assertEqual(rows[1]["action"], rows[1]["stdout"].splitlines()[-1])
        self.assertTrue(rows[1]["action"].startswith("action: "))
        self.assertEqual(rows[0]["action"], "ok: catalog and assets valid")
        self.assertEqual(json.loads(rows[2]["stdout"])["schema"], 1)
        self.assertEqual(rows[2]["stdout"], self.direct(*rows_args(self.board("--json"))))
        self.assertTrue(out["ok"])
        self.assertIn("completed", out["decision"]["summary"])

    def test_state_does_not_leak_between_operations(self):
        full = self.op("select", "--complexity", "standard", "--risk", "low", "--available", "claude:claude-opus-5-5", "--full", "--assets", str(self.assets), "--ledger", str(self.ledger), "--now", NOW)
        plain = {**full, "args": [arg for arg in full["args"] if arg != "--full"]}
        _, rows = self.results(full, plain, full, want=0)
        self.assertEqual(rows[0]["stdout"], rows[2]["stdout"])
        self.assertEqual(rows[1]["stdout"], self.direct(*plain["args"]))
        _, rows = self.results(self.board("--json"), self.op("classify", *RUBRIC, "--assets", str(self.assets)))
        self.assertTrue(rows[0]["stdout"].startswith("{"))
        self.assertEqual(rows[1]["stdout"], self.direct("classify", *RUBRIC, "--assets", str(self.assets)))

    def test_stops_on_first_failure_by_default(self):
        out, rows = self.results(self.good(), self.failing(), self.good(), want=2)
        self.assertEqual([row["skipped"] for row in rows], [False, False, True])
        self.assertEqual((rows[1]["rc"], rows[2]["rc"]), (2, None))
        self.assertEqual(out["decision"]["summary"], rows[1]["action"].removeprefix("action: "))
        text = self.batch(self.good(), self.failing(), self.good(), want=2)
        self.assertEqual(text.splitlines()[-1], rows[1]["action"])
        self.assertIn("[3] check skipped", text)

    def test_continue_on_hold_runs_the_rest_and_keeps_the_first_status(self):
        out, rows = self.results(self.failing(), self.good(), want=2, extra=("--continue-on-hold",))
        self.assertEqual([row["rc"] for row in rows], [2, 0])
        self.assertFalse(any(row["skipped"] for row in rows))
        self.assertEqual(out["decision"]["code"], 2)

    def test_hold_with_status_zero_stops_and_exits_three(self):
        held = {"status": 0, "stdout": "action: hold until 2026-11-20T22:00:00+00:00; retry\n", "stderr": ""}
        for text in ("action: ask the user once", "action: defer the step"):
            self.assertTrue(orch_batch._row(1, {"id": None, "argv": ["select"]}, {**held, "stdout": text + "\n"})["held"])
        self.assertFalse(orch_batch._row(1, {"id": None, "argv": ["select"]}, {**held, "stdout": "action: dispatch now\n"})["held"])
        ops = [{"id": None, "argv": ["check"], "key": None}] * 3
        results = iter([{"status": 0, "stdout": "ok: fine\n", "stderr": ""}, held])
        args = mock.Mock(input="-", continue_on_hold=False, json=True, full=False)
        core = mock.MagicMock()
        core._sibling_module.return_value = __import__("orch_json")
        with mock.patch.object(orch_batch, "_read_input", return_value=""), mock.patch.object(orch_batch, "_parse", return_value=ops), \
                mock.patch.object(orch_batch, "_execute", side_effect=lambda *_: next(results)), \
                mock.patch("builtins.print") as printed:
            self.assertEqual(orch_batch.batch_cmd(core, args), 3)
        envelope = json.loads(printed.call_args.args[0])
        self.assertEqual([row["skipped"] for row in envelope["data"]["results"]], [False, False, True])
        self.assertEqual(envelope["decision"]["summary"], "hold until 2026-11-20T22:00:00+00:00; retry")

    def test_recursion_and_secret_bearing_commands_are_rejected_before_anything_runs(self):
        for command in ("batch", "operator-turn", "launch", "--help"):
            with self.subTest(command=command):
                out = self.batch(self.good(), self.op(command, "status"), want=1)
                self.assertIn("cannot run in a batch", out)
                self.assertTrue(out.splitlines()[-1].startswith("action: fix the batch input"))
                self.assertNotIn("[1]", out)

    def test_invalid_operations_are_rejected_cleanly(self):
        cases = {
            "not an object": "[1]\n",
            "unknown key": '{"args": ["check"], "env": {}}\n',
            "empty args": '{"args": []}\n',
            "non string": '{"args": ["check", 3]}\n',
            "nul": '{"args": ["check", "a\\u0000b"]}\n',
            "newline": '{"args": ["check", "a\\nb"]}\n',
            "bad json": "{nope\n",
            "deep": "[" * 100000 + "\n",
            "empty": "\n\n",
            "bad id": '{"args": ["check"], "id": ""}\n',
            "conflict": '{"args": ["check", "--idempotency-key", "a"], "idempotency_key": "b"}\n',
            "duplicate": '{"args": ["check"], "idempotency_key": "a"}\n{"args": ["classify"], "idempotency_key": "a"}\n',
            "too many": '{"args": ["check"]}\n' * 101,
        }
        for name, raw in cases.items():
            with self.subTest(name=name):
                out = self.batch(raw=raw, want=1)
                self.assertTrue(out.startswith("error: "), out)
                self.assertTrue(out.splitlines()[-1].startswith("action: fix the batch input"))

    def test_input_file_must_be_a_bounded_regular_utf8_file(self):
        env = {**os.environ}
        fifo = self.root / "fifo"
        os.mkfifo(fifo)
        for name, path in (("fifo", str(fifo)), ("zero", "/dev/zero"), ("missing", str(self.root / "none")), ("dir", str(self.root))):
            with self.subTest(name=name):
                p = run_cli(ORCH, "batch", "--input", path, cwd=self.root, env=env, capture_output=True, text=True, timeout=20)
                self.assertEqual(p.returncode, 1, p.stdout + p.stderr)
                self.assertIn("regular UTF-8 file", p.stdout)
        big = self.root / "big.jsonl"
        big.write_bytes(b" " * (orch_batch.MAX_BYTES + 1))
        binary = self.root / "bad.jsonl"
        binary.write_bytes(b'{"args": ["check", "\xff"]}\n')
        for name, path, message in (("big", big, "over"), ("binary", binary, "regular UTF-8 file")):
            with self.subTest(name=name):
                self.assertIn(message, self.cli("batch", "--input", str(path), want=1, flags=()))

    def test_stdin_is_the_default_input_and_is_bounded(self):
        line = json.dumps(self.good()) + "\n"
        p = run_cli(ORCH, "batch", cwd=self.root, input=line, capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn("[1] check rc=0 ok: catalog and assets valid", p.stdout)
        p = run_cli(ORCH, "batch", "--input", "-", cwd=self.root, input=" " * (orch_batch.MAX_BYTES + 1), capture_output=True, text=True)
        self.assertEqual(p.returncode, 1)
        self.assertIn("over", p.stdout)

    def test_same_key_reproduces_the_original_result_without_repeating_the_mutation(self):
        op = self.op(*FRICTION, *self.flags(), idempotency_key="friction-once")
        first = self.results(op)[1]
        again = self.results(op)[1]
        self.assertEqual(first, again)
        self.assertEqual([row["event"] for row in self.rows()], ["friction"])
        inline = self.op(*FRICTION, *self.flags(), "--idempotency-key", "friction-inline")
        self.assertEqual(self.results(inline)[1], self.results(inline)[1])
        self.assertEqual(len(self.rows()), 2)
        changed = self.op(*FRICTION[:-1], "--unlinked", *self.flags(), idempotency_key="friction-once")
        changed["args"][changed["args"].index("Batch fixture")] = "Different"
        out, rows = self.results(changed, want=1)
        self.assertIn("reuse the original command", rows[0]["action"])
        self.assertEqual(len(self.rows()), 2)

    def test_rows_never_start_a_second_decision_line(self):
        rows = [self.good() for _ in range(12)]
        out = self.batch(*rows)
        lines = out.splitlines()
        self.assertEqual([line for line in lines if line.startswith("action: ")], [lines[-1]])
        self.assertIn("… 2 more (rerun with --full)", out)
        self.assertNotIn("more (rerun", self.batch(*rows, extra=("--full",)))

    def test_parse_errors_are_reported_per_operation(self):
        out, rows = self.results(self.op("classify", "--bogus"), self.good(), want=1)
        self.assertEqual((rows[0]["rc"], rows[1]["skipped"]), (1, True))
        self.assertIn("unrecognized arguments", rows[0]["stderr"])
        self.assertIn("fix the classify arguments", out["decision"]["summary"])
