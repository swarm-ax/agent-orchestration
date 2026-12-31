import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test, type TestContext } from "node:test";

import { executeBatch, executePipe } from "./executor.ts";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "pipe-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const assets = join(home, "assets.yaml");
  writeFileSync(assets, "providers: {}\n");
  const trace = join(home, "workers");
  writeFileSync(trace, "");
  const hook = `import { appendFileSync } from "node:fs";
    appendFileSync(process.env.TRACE, "1");
    if (process.env.REPLY !== undefined) {
      process.stdout.write(process.env.REPLY);
      process.exit(0);
    }`;
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    AGENT_ORCHESTRATION_ASSETS: assets,
    TRACE: trace,
    NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(hook),
  };
  return { env, workers: () => readFileSync(trace, "utf8").length };
}

const step = {
  id: "save",
  operation: "log",
  args: { event: "friction", ref: "demo", note: "first", repo: "orchard" },
};

for (const reason of ["conflict", "interrupted", "invalid key", "retention"]) {
  void test("keyed pipe CLI refusal: " + reason, (t) => {
    const { env, workers } = fixture(t);
    const spec = { steps: [step] };
    const opts = { env, idempotencyKey: "demo" };
    if (reason === "conflict" || reason === "interrupted") {
      assert.equal(executePipe(spec, opts).exitCode, 0);
      if (reason === "conflict") spec.steps = [{ ...step, args: { ...step.args, note: "second" } }];
      else {
        const hash = createHash("sha256").update("demo:save").digest("hex");
        const path = join(env.HOME, ".idempotency", hash + ".json");
        const receipt = JSON.parse(readFileSync(path, "utf8")) as { result?: unknown };
        delete receipt.result;
        writeFileSync(path, JSON.stringify(receipt));
      }
    }
    const argv =
      reason === "invalid key"
        ? ["--idempotency-key=bad key"]
        : reason === "retention"
          ? ["--idempotency-key", "demo"]
          : [];
    const input = { steps: spec.steps.map((s) => ({ ...s, args: { ...s.args, argv } })) };
    const options =
      reason === "retention" ? { env: { ...env, AO_IDEMPOTENCY_RETENTION_DAYS: "invalid" } } : opts;
    const python = executePipe(input, { ...options, backend: "python" });
    const first = python.steps[0];
    assert.ok(
      first?.status === "failed" && first.exitCode === 1 && first.stdout.includes("action:"),
    );
    assert.deepEqual(executePipe(input, { ...options }), python);
    assert.equal(workers(), reason === "conflict" || reason === "interrupted" ? 2 : 1);
  });
}

void test("batch-generated key runs in the TS worker", (t) => {
  const { env, workers } = fixture(t);
  const batch = [{ ...step, idempotencyKey: "bad key" }];
  const python = executeBatch(batch, { env, backend: "python" });
  assert.equal(python.exitCode, 1);
  assert.deepEqual(executeBatch(batch, { env }), python);
  assert.equal(workers(), 1);
});

for (const out of [["--out", ""], ["--out="], ["--out", "  "]]) {
  void test("snapshot CLI refusal: " + JSON.stringify(out), (t) => {
    const { env, workers } = fixture(t);
    const spec = {
      steps: [
        {
          id: "export",
          operation: "snapshot",
          args: { argv: ["--from", "t3", "listing", ...out] },
        },
      ],
    };
    const python = executePipe(spec, { env, backend: "python" });
    const first = python.steps[0];
    assert.ok(
      first?.status === "failed" && first.exitCode === 1 && first.stdout.includes("action:"),
    );
    assert.deepEqual(executePipe(spec, { env }), python);
    assert.equal(workers(), 1);
  });
}

void test("worker failure or lost reply never replays a step through Python", (t) => {
  const { env, workers } = fixture(t);
  const spec = { steps: [{ id: "help", operation: "item", args: { help: true } }] };
  const failure = '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"failed"}}\n';
  for (const REPLY of [failure, ""]) {
    const result = executePipe(spec, { env: { ...env, REPLY } });
    assert.equal(result.exitCode, 1);
    assert.equal(result.action?.includes("check history"), true);
  }
  assert.equal(workers(), 2);
});

void test("only explicit defer can hand a dispatched step to Python", (t) => {
  const { env, workers } = fixture(t);
  const spec = { steps: [{ id: "help", operation: "item", args: { help: true } }] };
  const python = executePipe(spec, { env, backend: "python" });
  assert.equal(python.exitCode, 0);
  assert.deepEqual(executePipe(spec, { env: { ...env, REPLY: '{"status":"defer"}\n' } }), python);
  assert.equal(workers(), 1);
});

void test("lookalike tokens do not select the CLI fallback", (t) => {
  const { env, workers } = fixture(t);
  const spec = {
    steps: [
      {
        id: "args",
        operation: "snapshot",
        args: { argv: ["--outcome=", "--idempotency-keyword=x"] },
      },
    ],
  };
  const REPLY = '{"jsonrpc":"2.0","id":1,"result":{"status":0,"stdout":"ok","stderr":""}}\n';
  assert.equal(executePipe(spec, { env: { ...env, REPLY } }).exitCode, 0);
  assert.equal(workers(), 1);
});
