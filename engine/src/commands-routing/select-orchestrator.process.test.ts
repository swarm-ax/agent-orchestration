import assert from "node:assert/strict";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Worker } from "node:worker_threads";

import {
  fixture,
  jsonLine,
  pythonSelect,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { comparable, observe, tree, type Run } from "../slice-router/host-shape/tree.ts";
import { resetWrite } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

const argv = [
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--role",
  "orchestrator",
  "--coordination",
  "1",
  "--ref",
  "orchestrator-self-t-1",
];
const auto = ["--run-id", "auto"];
const phase = ["--phase", "supervise", "--current", "claude:claude-opus-5-5@high"];
const plan = (owner: string, detail = "") =>
  `# Garden\n\n## Current state\n\n- Owner thread: ${owner}\n${detail}\n`;
const reports = "- Reports to: parent\n";
const closed = "<!-- orch:closed 2026-06-01 -->\n";

function setup(b: Box, plans: string[], harness: Record<string, string> = {}): void {
  b.env.env = {
    ...b.env.env,
    T3CODE_THREAD_ID: "t-1",
    _AO_HANDED_OFF: "1",
    ...harness,
  };
  plans.forEach((body, index) =>
    writeFileSync(join(b.root, "home", "plans", `plan-${index}.md`), body),
  );
}

function oracle(b: Box, args: string[]) {
  return observe(b.root, b.work, b.env.env.PATH ?? "", ["select", ...args], () => {
    const r = pythonSelect(b, args);
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  });
}

function effects(run: Run) {
  const changed = new Set([...Object.keys(run.ran.previous ?? {}), ...Object.keys(run.files)]);
  const normalized = comparable(run, true);
  return {
    ...normalized,
    files: Object.fromEntries(
      [...changed]
        .filter((name) => run.files[name] !== run.ran.previous?.[name])
        .filter((name) => normalized.files[name] !== undefined || run.files[name] === undefined)
        .map((name) => [name, normalized.files[name]]),
    ),
  };
}

const cases = [
  { name: "no plan", plans: [] },
  {
    name: "owner answer before self-selection",
    plans: [
      plan(
        "t-1",
        '| ID | Needs owner | Ref | Decisions |\n| A | yes: Ship? | orchestrator-self-t-1 | [{"at":"2026-01-01","question":"Ship?","text":"yes"}] |',
      ),
    ],
  },
  { name: "excluded provider", plans: [], extra: ["--exclude-provider", "claude"] },
  { name: "a single owned plan", plans: [plan("t-1")] },
  { name: "unowned coordinator", plans: [plan("t-2", reports)] },
  { name: "closed coordinator plan", plans: [plan("t-1", reports + closed)] },
  { name: "multiple owned plans", plans: [plan("t-1", reports), plan("t-1")] },
  { name: "different thread", plans: [plan("t-1", reports)], env: { T3CODE_THREAD_ID: "t-2" } },
  {
    name: "different harness",
    plans: [plan("t-1", reports)],
    env: { AGENT_ORCHESTRATION_HARNESS: "codex", CODEX_THREAD_ID: "codex-1" },
  },
  { name: "owned coordinator", plans: [plan("t-1", reports)] },
  { name: "phase effort disabled", plans: [plan("t-1")], extra: phase },
];

for (const { name, plans, env, extra = [] } of cases)
  for (const bind of [[], auto])
    void test(`orchestrator self ref, ${name}, ${bind.length ? "auto receipt" : "no receipt"}`, () => {
      const args = [...argv, ...bind, ...extra];
      fixture((b) => {
        setup(b, plans, env);
        const got = observe(b.root, b.work, b.env.env.PATH ?? "", ["select", ...args], () => {
          const result = runSelect(args, b.env);
          assert.equal(result.kind, "handled", JSON.stringify(result));
          return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
        });
        assert.equal(got.outcome.code, 0);
        fixture((ref) => {
          setup(ref, plans, env);
          const expected = effects(oracle(ref, args));
          assert.deepEqual(effects(got), {
            ...expected,
            outcome: {
              ...expected.outcome,
              stdout: expected.outcome.stdout.replaceAll(ref.root, b.root),
            },
          });
        });
      });
    });

void test("orchestrator self ref defers without writes when every provider is excluded", () =>
  fixture((b) => {
    setup(b, []);
    const args = [...argv, "--exclude-provider", "claude", "--exclude-provider", "codex"];
    const before = tree(b.root);
    assert.equal(runSelect(args, b.env).kind, "defer");
    assert.deepEqual(tree(b.root), before);
  }));

const unsupported = [
  {
    name: "unpaired phase",
    plans: [],
    extra: phase.slice(0, 2),
    code: 1,
    oracleText: "--phase/--current",
  },
  {
    name: "explicit plan",
    plans: [plan("t-1")],
    extra: ["--plan", "plan-0"],
    code: 1,
    oracleText: "no item orchestrator-self-t-1",
  },
];

for (const { name, plans, extra, code, oracleText } of unsupported)
  for (const bind of [[], auto])
    void test(`orchestrator self ref leaves ${name} to Python, ${bind.length ? "auto receipt" : "no receipt"}`, () =>
      fixture((b) => {
        setup(b, plans);
        const args = [...argv, ...extra, ...bind];
        const before = tree(b.root);
        assert.equal(runSelect(args, b.env).kind, "defer");
        assert.deepEqual(tree(b.root), before);
        const expected = oracle(b, args);
        assert.equal(expected.outcome.code, code);
        assert.ok(expected.outcome.stdout.includes(oracleText), expected.outcome.stdout);
      }));

void test("orchestrator receipt honors a write-deferred journal before creating locks", () =>
  fixture((b) => {
    setup(b, []);
    writeFileSync(b.ledger, '{"event":"usage"}');
    const before = tree(b.root);
    assert.deepEqual(runSelect([...argv, ...auto], b.env), {
      kind: "defer",
      reason: "the ledger lacks a final newline",
    });
    assert.deepEqual(tree(b.root), before);
    assert.equal(oracle(b, [...argv, ...auto]).outcome.code, 0);
  }));

function raced(b: Box, mutate: () => void) {
  // Seed Python's normal reviews lock so unchanged bytes include the held lock's file.
  const args = [...argv, ...auto];
  assert.equal(oracle(b, args).outcome.code, 0);
  writeFileSync(b.ledger, "");
  rmSync(b.ledger + ".write.lock.sqlite");
  resetWrite();
  const state = new Int32Array(new SharedArrayBuffer(4));
  const holder = new Worker(
    `
      const { workerData } = require("node:worker_threads");
      const { DatabaseSync } = require("node:sqlite");
      const state = new Int32Array(workerData.state);
      const lock = new DatabaseSync(workerData.path);
      lock.exec("BEGIN IMMEDIATE");
      Atomics.store(state, 0, 1);
      Atomics.notify(state, 0);
      Atomics.wait(state, 0, 1, 10000);
      lock.close();
      Atomics.store(state, 0, 3);
      Atomics.notify(state, 0);
    `,
    { eval: true, workerData: { path: b.ledger + ".reviews.lock.sqlite", state: state.buffer } },
  );
  let armed = false;
  let changed = false;
  let reloads = 0;
  const exec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")
    ?.value as DatabaseSync["exec"];
  DatabaseSync.prototype.exec = function (sql) {
    if (armed && !changed && sql.trim().toUpperCase() === "BEGIN IMMEDIATE") {
      assert.throws(() => exec.call(this, sql), { errcode: 5 });
      mutate();
      changed = true;
      Atomics.store(state, 0, 2);
      Atomics.notify(state, 0);
      assert.notEqual(Atomics.wait(state, 0, 2, 10_000), "timed-out");
      assert.equal(Atomics.load(state, 0), 3);
    }
    return exec.call(this, sql);
  };
  try {
    assert.notEqual(Atomics.wait(state, 0, 0, 10_000), "timed-out");
    assert.equal(Atomics.load(state, 0), 1);
    const result = runSelect(args, {
      ...b.env,
      selectHooks: {
        beforeLock: () => {
          armed = true;
        },
        onReload: () => {
          reloads++;
        },
      },
    });
    assert.ok(changed, "changed the snapshot during reviews lock acquisition");
    assert.equal(reloads, 1);
    return result;
  } finally {
    DatabaseSync.prototype.exec = exec;
    void holder.terminate();
  }
}

function race(b: Box, mutate: () => void): string {
  const result = raced(b, mutate);
  assert.equal(result.kind, "handled", JSON.stringify(result));
  assert.equal(result.exitCode, 0);
  return result.stdout;
}

void test(
  "a plan with a name that is not UTF-8 at reviews lock acquisition leaves no receipt",
  { skip: process.platform !== "linux" },
  () =>
    fixture((b) => {
      setup(b, [plan("t-1", reports)]);
      const added = Buffer.from(join(b.root, "home", "plans", "caf\u00e9.md"), "latin1");
      const result = raced(b, () => {
        writeFileSync(added, plan("t-1", "- Reports to: other\n"));
      });
      // The answer without this plan would name `parent`.
      if (result.kind === "handled") assert.ok(!result.stdout.includes("ask coordinator"));
      assert.equal(readFileSync(b.ledger, "utf8"), "");
      const said = pythonSelect(b, [...argv, ...auto]);
      assert.equal(said.status, 0);
      assert.ok(said.stdout.includes("ask the user first"), said.stdout);
    }),
);

void test("a coordinator outside ASCII leaves a receipt to Python before any lock", () =>
  fixture((b) => {
    setup(b, [plan("t-1", "- Reports to: caf\u00e9\n")]);
    const before = tree(b.root);
    assert.deepEqual(runSelect([...argv, ...auto], b.env), {
      kind: "defer",
      reason: "coordinator target needs Python",
    });
    assert.deepEqual(tree(b.root), before);
    const said = oracle(b, [...argv, ...auto]).outcome;
    assert.ok(said.stdout.includes("ask coordinator caf\u00e9"), said.stdout);
  }));

void test("a plan changing at reviews lock acquisition invalidates the orchestrator result", () =>
  fixture((b) => {
    setup(b, [plan("t-1")]);
    const native = race(b, () =>
      writeFileSync(join(b.root, "home", "plans", "plan-0.md"), plan("t-1", reports)),
    );
    assert.ok(native.includes("ask coordinator parent"), native);
    const result = oracle(b, [...argv, ...auto]).outcome;
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("ask coordinator parent"), result.stdout);
  }));

void test("a ledger change at reviews lock acquisition invalidates the orchestrator receipt", () =>
  fixture((b) => {
    setup(b, []);
    const now = Date.now();
    const cooldown = {
      event: "capacity",
      provider: "codex",
      model: "gpt-6-2-sol",
      ts: new Date(now - 60_000).toISOString(),
      until: new Date(now + 3_600_000).toISOString(),
    };
    const native = race(b, () => appendFileSync(b.ledger, jsonLine(cooldown)));
    assert.ok(native.includes("launch the orchestrator on claude/"), native);
    const result = oracle(b, [...argv, ...auto]).outcome;
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("launch the orchestrator on claude/"), result.stdout);
  }));

const runtime = {
  event: "runtime-evidence",
  ref: "orchestrator-self-t-1",
  repo: "orchard",
  ref_identity: { version: 1, kind: "unverified", item_kind: "unknown", item_id: "1", claim: "" },
};

void test("orchestrator still answers beside runtime-evidence without recording a receipt", () =>
  fixture((b) => {
    setup(b, []);
    writeFileSync(b.ledger, jsonLine(runtime));
    const before = tree(b.root);
    const result = runSelect(argv, b.env);
    assert.equal(result.kind, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 0);
    assert.deepEqual(tree(b.root), before);
  }));

void test("dropped runtime-evidence does not consume the 64 MiB retention budget", () =>
  fixture((b) => {
    setup(b, []);
    const line = jsonLine({ ...runtime, ref: "other" }).padStart(65536);
    const chunk = line.repeat(16);
    for (let i = 0; i < 65; i++) appendFileSync(b.ledger, chunk);
    const result = runSelect(argv, b.env);
    assert.equal(result.kind, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 0);
  }));
