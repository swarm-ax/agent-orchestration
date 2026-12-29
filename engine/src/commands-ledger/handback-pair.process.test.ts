import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import test from "node:test";

import {
  fixtureRoot,
  sandbox,
  selection,
} from "../../tooling/test-fixtures/handback-b2.fixture.ts";
import {
  c,
  checkout,
  d,
  git,
  runCases,
  rx,
  type Box,
} from "../commands/ledger/harness.process.test.ts";
import { withLedgerLock } from "../commands/ledger/store.ts";
import { guarded, handled } from "../commands/shared/result.ts";
import { prepareReceipt } from "../receipt.ts";
import { handbackSnapshot } from "./handback-attribution.ts";
import { commitReceipt, pairedCompletion } from "./handback-intake-io.ts";

// Route                            Answer / defer                    Never
// Attributed BLOCKED/INCOMPLETE    Archive, receipt, complete        Complete before receipt
// Retry                            Deduplicate each row separately   Repeat either matching row
// Invalid run or effective         Archive report and sidecar only   Lock, create host or log
// Unsupported selection/ledger     Defer before saving               Archive or append
const receipt = (STATUS: string) =>
  JSON.stringify({
    STATUS,
    PR: null,
    HEAD: null,
    CHECKS: "passed",
    OBSTACLES: ["need input"],
    VERIFICATION: [],
    SUMMARY: "waiting",
  });
const block = (status: string) =>
  "\x60\x60\x60orch-receipt\n" + receipt(status) + "\n\x60\x60\x60\n";
const base = {
  home: { "assets.yaml": "preferences: {}\n" },
  work: { report: block("BLOCKED"), side: receipt("BLOCKED"), plain: "waiting" },
  setup: (box: Box) => {
    checkout(box);
    git(box, "remote", "add", "origin", "git@github.com:o/proj.git");
  },
};
const run = (...flags: string[]) => [
  "handback",
  "--ref",
  "item",
  "--report",
  "report",
  "--now",
  "2026-12-30T12:00:00Z",
  ...flags,
];
const explicit = run("--run-id", "turn", "--effective", "p:m@high");
const pairPattern = rx`"event":"handback-receipt".*\n.*"event":"complete"`;
const selected = {
  event: "select",
  repo: "proj",
  ref: "item",
  role: "implementer",
  run_id: "turn",
  provider: "p",
  model: "m",
  effort: "high",
  complexity: "hard",
  risk: "high",
  ts: "2026-12-30T11:59:00Z",
};
const seeded = (row: string) => ({ ...base, home: { ...base.home, "ledger.jsonl": row + "\n" } });
await runCases([
  c("blocked pair and retry", [explicit, explicit], { ...base, has: pairPattern }),
  c(
    "a second receipt can share an existing completion",
    [explicit, explicit.concat("--report", "plain", "--receipt", "side")],
    base,
  ),
  c("same receipt, distinct design outcome", [explicit, explicit.concat("--design-block")], base),
  c("worker HEAD and scoped count", [explicit.concat("--ref", "task-2", "--repo-dir", "worker")], {
    ...base,
    work: { report: block("INCOMPLETE") },
    has: pairPattern,
    setup: (box) => {
      base.setup(box);
      const work = box.work + "/worker";
      mkdirSync(work);
      const worker = { ...box, work };
      checkout(worker);
      git(worker, "commit", "--allow-empty", "-m", "worker");
      git(worker, "remote", "add", "origin", "git@github.com:o/proj.git");
    },
  }),
  c(
    "design block with sidecar",
    [explicit.concat("--design-block", "--report", "plain", "--receipt", "side")],
    { ...base, has: pairPattern },
  ),
  c("infer incomplete pair from selection", [run()], {
    ...seeded(JSON.stringify(selected)),
    work: { report: block("INCOMPLETE") },
    has: pairPattern,
  }),
  c("empty run and effective archive only", [run("--run-id", "", "--effective", "")], base),
  c("invalid effective alone", [run("--effective", "bad")], base),
  d("rotation between rows defers before archiving", [explicit], {
    ...base,
    home: { "assets.yaml": "preferences: {ledger: {rotate_bytes: 1}}\n" },
  }),
  c("invalid run archives without host", [run("--run-id", "bad run")], { ...base, state: false }),
  c(
    "invalid effective and run archive both files",
    [run("--report", "plain", "--receipt", "side", "--effective", "bad", "--run-id", "bad run")],
    base,
  ),
  d(
    "unknown inherited tier before archive",
    [run()],
    seeded(JSON.stringify({ ...selected, service_tier: "unknown" })),
  ),
  d("custom receipt ledger", [explicit.concat("--ledger", "other")], base),
]);
for (const field of [
  "event",
  "repo",
  "ref",
  "role",
  "run_id",
  "worker_run",
  "ts",
  "effective",
  "provider",
  "model",
  "effort",
  "complexity",
  "risk",
]) {
  for (const value of ["[]", "{}", '""', "0", "0.0", "null"]) {
    const row = JSON.stringify({ ...selected, [field]: "EMPTY" }).replace('"EMPTY"', value);
    await runCases([c("paired selection " + field + " " + value, [run()], seeded(row))]);
  }
}

for (const edit of ["remove", "replace", "second writer", "interrupt"]) {
  void test("paired intake at the lock: " + edit, (t) => {
    const box = sandbox(fixtureRoot(t), "ts", { rows: [selection] });
    const { ledger, env } = box;
    withLedgerLock(ledger, () => undefined);
    const before = readFileSync(ledger);
    const directory = ledger + ".receipts";
    const snapshot = handbackSnapshot(ledger);
    const target = {
      ledger,
      real: ledger,
      rotateAt: 0,
      check: () => {
        if (edit === "remove" || edit === "replace") rmSync(ledger);
        if (edit === "replace") writeFileSync(ledger, before);
        if (edit === "second writer") writeFileSync(ledger, "{}\n", { flag: "a" });
      },
    };
    const pair = pairedCompletion(target);
    pair.stage(
      target,
      () => "unexpected\n",
      () => {
        snapshot.check();
        return false;
      },
    );
    const intake = prepareReceipt(
      {
        mode: "intake",
        raw: Buffer.from(block("BLOCKED")).toString("base64"),
        directory,
        checkout: box.work,
        expectPr: false,
        designBlock: false,
      },
      env,
    );
    const result = guarded(() => {
      commitReceipt(
        target,
        env,
        {
          preview: intake.preview,
          save: () => {
            intake.save();
            throw new Error("interrupted after archiving");
          },
        },
        {
          ts: selected.ts,
          repo: "project",
          ref: "item-a",
          run: "turn",
          identity: {},
          seal: { key: "k", version: "0.0.0" },
        },
        pair,
      );
      return handled(0, []);
    });
    if (edit === "interrupt") {
      assert.equal(result.status, "handled");
      assert.equal(result.exitCode, 1);
      assert.ok(result.stdout.includes("restore the receipt engine"));
    } else assert.deepEqual(result, { status: "defer", reason: "handback ledger changed" });
    assert.equal(existsSync(directory), edit === "interrupt");
    if (edit === "remove") assert.equal(existsSync(ledger), false);
    else
      assert.equal(
        readFileSync(ledger, "utf8"),
        before.toString() + (edit === "second writer" ? "{}\n" : ""),
      );
  });
}
