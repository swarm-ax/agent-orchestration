import assert from "node:assert/strict";
import { test } from "node:test";

import {
  rpc,
  fault,
  tree,
  files,
  untouched,
  adapterCalled,
  enableDaemon,
} from "../tooling/tests/keyed-guard-fixture.ts";
import {
  cwd,
  effects,
  env,
  flags,
  frame,
  home,
  lock,
  log,
  receipt,
  request,
  root,
  run,
} from "../tooling/tests/rpc-key-fixture.ts";
import { dispatchBatch } from "./daemon-frames.ts";
import { LanePool } from "./daemon-pool.ts";
import { workerProcess } from "./daemon-worker.ts";
import { transportSend } from "./mcp/proxy.ts";
import { executePipe } from "./pipe/executor.ts";
import { executeRpc } from "./rpc-executor.ts";

// RPC, daemon and MCP transfer the entire request before touching the store.
// Pipe transfers one step. Python alone may publish sweep bookkeeping on refusal.
// Veto or missing Python: no files at all. Unkeyed calls still run in TS.
const rpcAdvice =
  "Keyed mutations require Python; action: check history first. If safe, use the normal CLI with Python enabled, the same --idempotency-key, arguments, working directory and store";
const pipeAdvice =
  "error: keyed pipe steps require Python\naction: check whether the step's effect is already recorded before doing anything by hand. Do not reuse the pipe key on the CLI";
const refusal = (message: string) => ({ jsonrpc: "2.0", id: 1, error: { code: -32000, message } });
const refused = refusal("Command could not complete; check inputs and local state");
const item = request(
  "item",
  ["harvest", "item-7", "--state", "in progress", "--note", "one"],
  "second",
);
const batch = [log(), { ...item, id: 2 }];
for (const kind of ["directory", "receipt", "lock"]) {
  void test(kind + " defers cleanly even for durable workers and one-element batches", async () => {
    fault(kind);
    const before = untouched();
    const frames: string[] = [];
    const worker = await workerProcess(() => {}, { delay: 0, durable: true }, "ts");
    try {
      for (const req of [
        log(),
        item,
        [log()],
        batch,
        request("select", [
          "--available",
          "codex:gpt-6-2-sol",
          "--complexity",
          "standard",
          "--risk",
          "low",
          "--ref",
          "beds",
        ]),
        request("review-round", ["--self", "--ref", "beds", "--run-id", "once"]),
        request("dispatch-check", ["--ref", "beds", "--expected", "codex:gpt-6-2-sol@low,default"]),
        request("land-check", ["--ref", "github.com/org/demo#15", "--operation", "queue"]),
      ]) {
        assert.equal(await worker.dispatch(frame(req), req), undefined);
        frames.push(frame(req));
      }
      assert.equal(run(false, frames.join("")), '{"status":"defer"}\n'.repeat(frames.length));
      assert.deepEqual(untouched(), before);
      assert.equal(effects(), 0);
    } finally {
      worker.close();
    }
  });
  for (const via of ["rpc", "daemon", "MCP"]) {
    void test(
      via + " leaves " + kind + " cleaning to Python",
      { skip: kind !== "directory" && process.getuid?.() === 0 },
      async () => {
        fault(kind);
        const pool = new LanePool({
          maxWorkers: 1,
          timeoutMs: 30000,
          durable: false,
          backend: "ts",
        });
        try {
          const result =
            via === "rpc"
              ? rpc(log(), {}, 0)
              : via === "MCP"
                ? await transportSend(30000, env)(log())
                : (JSON.parse(await pool.dispatch(frame(log()).trimEnd(), log())) as unknown);
          assert.deepEqual(result, refused);
          assert.equal(effects(), 0);
          assert.equal(adapterCalled(), false);
          const expected =
            kind === "directory"
              ? [".sweep.lock"]
              : [
                  ".sweep",
                  ".sweep.lock",
                  lock("old").slice(root.length + 1),
                  receipt("old").slice(root.length + 1),
                ];
          assert.deepEqual(files().sort(), expected.sort());
        } finally {
          await pool.close();
        }
      },
    );
  }
}
for (const extra of [{ AO_ALLOW_PYTHON: "0" }, { PATH: "/nonexistent" }]) {
  void test("no Python " + JSON.stringify(extra) + " refuses the whole document", async () => {
    enableDaemon();
    const before = tree(home);
    const expected = refusal(rpcAdvice);
    assert.deepEqual(rpc(log(), extra, 1), expected);
    assert.deepEqual(
      rpc(
        log(),
        {
          ...extra,
          AO_NO_DAEMON: "0",
          XDG_RUNTIME_DIR: home,
          AGENT_ORCHESTRATION_ASSETS: home + "/daemon.yaml",
        },
        1,
      ),
      expected,
    );
    assert.deepEqual(rpc(batch, extra, 1), [expected, { ...expected, id: 2 }]);
    assert.deepEqual(await transportSend(30000, { ...env, ...extra })(log()), expected);
    const pool = new LanePool({
      maxWorkers: 1,
      timeoutMs: 30000,
      durable: false,
      backend: "ts",
      canUsePython: () => extra.PATH === undefined,
    });
    try {
      for (const python of [false, true])
        assert.deepEqual(
          JSON.parse(
            await pool.dispatch(frame(log(), cwd, extra).trimEnd(), log(), undefined, { python }),
          ),
          expected,
        );
    } finally {
      await pool.close();
    }
    assert.deepEqual(tree(home), before);
  });
}
for (const position of [0, 1, 2]) {
  for (const extra of [{}, { AO_ALLOW_PYTHON: "0" }, { PATH: "/nonexistent" }]) {
    void test("pipe stops at " + position + " " + JSON.stringify(extra), () => {
      fault("directory");
      const steps = [0, 1, 2].map((i) => ({
        id: "s" + i,
        operation: "log",
        args: { argv: i === position ? log().params.argv : flags },
        after: i === 0 ? [] : ["s" + (i - 1)],
      }));
      const result = executePipe({ steps }, { env: { ...env, ...extra } });
      assert.equal(result.exitCode, 1, JSON.stringify(result));
      assert.equal(result.haltedAt, "s" + position);
      assert.equal(effects(), position);
      assert.equal(adapterCalled(), false);
      assert.deepEqual(files(), [".sweep.lock"]);
      const failed = result.steps[position];
      assert.ok(failed?.status === "failed");
      assert.equal(
        failed.stdout + failed.stderr,
        Object.keys(extra).length
          ? pipeAdvice + "\n"
          : "action: restore access to the idempotency receipts directory and check the mutation state before retrying\n",
      );
    });
  }
}
void test("unkeyed writes and queries still run without Python", () => {
  const caller = { env: { ...env, AO_ALLOW_PYTHON: "0" }, cwd, umask: 63 };
  for (const req of [
    { ...log(), params: { command: "log", argv: flags } },
    { ...log(), method: "query", params: { command: "severity" } },
  ])
    assert.ok(
      executeRpc(Buffer.from(JSON.stringify(req)), caller)?.includes('"status":0') === true,
    );
  assert.equal(effects(), 1);
});
void test("daemon never splits a keyed batch across lanes or directories", async () => {
  const raw = JSON.stringify(batch);
  const message =
    "Cannot split a keyed batch; action: use one working directory and send the entire batch through Python";
  const reply = await dispatchBatch(
    raw,
    batch,
    "null",
    cwd,
    () => assert.fail("split batch"),
    true,
  );
  assert.deepEqual(JSON.parse(reply), [refusal(message), { ...refusal(message), id: 2 }]);
});
void test("a vetoed generated step key leaves even an absent state database untouched", () => {
  const before = tree(home);
  const result = executePipe(
    { steps: [{ id: "save", operation: "log", args: { argv: flags } }] },
    {
      env: { ...env, AO_ALLOW_PYTHON: "0" },
      idempotencyKey: "pipe-key",
      stateDbPath: home + "/pipe.sqlite",
    },
  );
  assert.equal(result.exitCode, 1);
  assert.deepEqual(tree(home), before);
});
