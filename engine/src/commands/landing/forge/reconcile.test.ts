// F13 rows for `reconcileMergedGithubReceipt` (`reconcile_merged_github_receipt`) and the D5
// closing it records once the receipt says merged; queue-status.process.test.ts compares the rest
// with Python.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import type { MergedClosing } from "../ports.ts";
import {
  githubMarkerPath,
  nodeStateFiles,
  pyJsonLoads,
  PyValueError,
  reconcileMergedGithubReceipt,
  statusCommand,
  targetLockPath,
} from "./entry.ts";
import type { PyJson, PyObject, StatusPorts } from "./entry.ts";

const [A, B, C, D] = ["a", "b", "c", "d"].map((char) => char.repeat(40)) as [
  string,
  string,
  string,
  string,
];
const REF = "github.com/o/r#12";
const RECEIPT = {
  version: 1,
  decision: "land",
  queue: true,
  risk: "high",
  target: REF,
  repo: "github.com/o/r",
  ref: REF,
  base_ref: "main",
  head: A,
  base_tip: C,
  base: B,
  linked_issues: [],
};
const ARGS = {
  ref: "PR-12",
  risk: "high",
  adapter: "github",
  target: REF,
  receipt: "sub/receipt.json",
  ledger: "led/ledger.jsonl",
  operation: "merge",
  write_receipt: null,
  forge_state: null,
  now: null,
};
const MERGED = { status: "merged", sha: D };
const markerIn = (dir: string): string =>
  githubMarkerPath(nodeStateFiles(dir), ARGS, pyJsonLoads(JSON.stringify(RECEIPT)) as PyObject, {
    env: { HOME: dir },
    cwd: dir,
  });

type Options = {
  readonly receipt?: Record<string, unknown>;
  readonly marker?: Record<string, unknown> | null;
  readonly answer?: unknown;
  readonly has?: boolean;
  /** Runs as the lock is taken, before the receipt and marker are read again. */
  readonly taken?: (dir: string) => void;
};

function world(t: TestContext, options: Options = {}) {
  const dir = mkdtempSync(join(resolve(tmpdir()), "reconcile-test-"));
  t.after(() => {
    chmodSync(join(dir, "sub"), 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(join(dir, "sub"));
  mkdirSync(join(dir, "led"));
  const receipt = options.receipt ?? RECEIPT;
  writeFileSync(join(dir, "sub/receipt.json"), JSON.stringify(receipt));
  const files = nodeStateFiles(dir);
  const context = { env: { HOME: dir }, cwd: dir };
  const saved = pyJsonLoads(JSON.stringify(receipt)) as PyObject;
  const marker = githubMarkerPath(files, ARGS, saved, context);
  const state = { state: "pending", target: REF, base_ref: "main", head: A, operation: "queue" };
  if (options.marker !== null) writeFileSync(marker, JSON.stringify(options.marker ?? state));
  const lines: string[] = [];
  const locked: string[] = [];
  const forged: [unknown, PyJson][] = [];
  const closings: MergedClosing[] = [];
  const ports: StatusPorts = {
    files,
    context,
    out: (line) => lines.push(line),
    locks: {
      lock: (path, work) => {
        locked.push(path);
        options.taken?.(dir);
        return work();
      },
      tryLock: () => assert.fail("the reconcile waits for the target lock"),
    },
    forge: (a, current) => {
      forged.push([a["target"], current]);
      if (options.answer instanceof Error) throw options.answer;
      return pyJsonLoads(JSON.stringify(options.answer ?? MERGED));
    },
    repoDir: () => assert.fail("the caller passes the checkout"),
    hasForgeRepo: () => options.has ?? true,
    advicePlan: () => assert.fail("the reconcile prints no worktree advice"),
    landingAdvice: () => assert.fail("the reconcile prints no worktree advice"),
    closing: {
      reviewRows: () => [{ event: "review-round", repo: "o/r", ref: "PR-12", head: A }],
      recorder: { record: (closing) => void closings.push(closing) },
    },
  };
  const ledger = join(dir, "led/ledger.jsonl");
  return {
    dir,
    ports,
    lines,
    locked,
    forged,
    closings,
    marker,
    lock: targetLockPath(files, ledger, REF),
  };
}

void test("F13: a merged receipt is saved queued with its merge commit, then passes and closes the lineage", (t) => {
  const run = world(t);
  const stop = reconcileMergedGithubReceipt(run.ports, ARGS, "co");
  assert.deepEqual(stop, {
    rc: 0,
    action: `merged at ${D}; run the status command above`,
    recorded: null,
    lastReason: null,
    passed: true,
  });
  assert.deepEqual(run.lines, [`status: ${statusCommand(ARGS)}`]);
  assert.deepEqual(run.locked, [run.lock]);
  assert.equal(run.forged.length, 1);
  const saved = JSON.parse(readFileSync(join(run.dir, "sub/receipt.json"), "utf8")) as Record<
    string,
    unknown
  >;
  assert.deepEqual(saved, { ...RECEIPT, decision: "queued", merge_commit: D });
  assert.equal(existsSync(run.marker), false);
  assert.deepEqual(run.closings, [
    { repo: "o/r", prRef: "PR-12", base: B, head: A, linkedIssues: [] },
  ]);
});

void test("F13: an admitted marker stays after the merge", (t) => {
  const marker = { state: "admitted", target: REF, base_ref: "main", head: A, operation: "queue" };
  const run = world(t, { marker });
  assert.equal(reconcileMergedGithubReceipt(run.ports, ARGS, "co")?.rc, 0);
  assert.equal(existsSync(run.marker), true);
});

void test("F13: a GitHub target in another case is asked and saved under its canonical ref", (t) => {
  const args = { ...ARGS, target: "github.com/O/R#12", ref: "https://github.com/O/R/pull/12" };
  const run = world(t);
  assert.equal(reconcileMergedGithubReceipt(run.ports, args, "co")?.rc, 0);
  assert.equal(run.forged[0]?.[0], REF);
  assert.deepEqual(run.lines, [`status: ${statusCommand({ ...args, target: REF })}`]);
});

void test("F13: a receipt that cannot be saved holds, and the lineage waits for the next status", (t) => {
  if (process.getuid?.() === 0) return;
  const run = world(t, { taken: (dir) => chmodSync(join(dir, "sub"), 0o500) });
  const status = statusCommand(ARGS);
  assert.deepEqual(reconcileMergedGithubReceipt(run.ports, ARGS, "co"), {
    rc: 3,
    action: `hold landing; merged at ${D} but receipt update failed; make the landing receipt path writable and run ${status}`,
    recorded: "receipt-unwritable",
    lastReason: "receipt-unwritable",
  });
  assert.deepEqual([run.closings, existsSync(run.marker)], [[], true]);
});

void test("F13: anything but a merged GitHub queue receipt of this range goes on to the landing", (t) => {
  const rows: [string, Record<string, unknown>, Options][] = [
    ["an executable adapter", { adapter: "/opt/adapter" }, {}],
    ["a queue operation", { operation: "queue" }, {}],
    ["--now", { now: "2026-12-23T00:00:00Z" }, {}],
    ["--write-receipt", { write_receipt: "w.json" }, {}],
    ["--forge-state", { forge_state: "state.json" }, {}],
    ["no --receipt", { receipt: null }, {}],
    ["a target that is not an item", { target: "PR-12" }, {}],
    ["a checkout without the forge repo", {}, { has: false }],
    ["--ref of another item", { ref: "PR-13" }, {}],
    ["--head of another commit", { head: B }, {}],
    ["--base of another commit", { base: C }, {}],
    ["a queued receipt", {}, { receipt: { ...RECEIPT, decision: "queued" } }],
    ["another risk", { risk: "low" }, {}],
    ["a receipt of another ref", {}, { receipt: { ...RECEIPT, ref: "PR-12" } }],
    ["a receipt of another repo", {}, { receipt: { ...RECEIPT, repo: "github.com/o/x" } }],
    ["a blank base ref", {}, { receipt: { ...RECEIPT, base_ref: " \u2003" } }],
    ["a short base", {}, { receipt: { ...RECEIPT, base: "short" } }],
    ["a version that is not the int 1", {}, { receipt: { ...RECEIPT, version: true } }],
    ["no marker", {}, { marker: null }],
    [
      "a marker of a merge",
      {},
      { marker: { state: "pending", target: REF, base_ref: "main", head: A, operation: "merge" } },
    ],
    ["a marker gone under the lock", {}, { taken: (dir) => rmSync(markerIn(dir)) }],
    [
      "a receipt changed under the lock",
      {},
      { taken: (dir) => writeFileSync(join(dir, "sub/receipt.json"), "{}") },
    ],
    ["a pending status", {}, { answer: { status: "pending", sha: D } }],
    [
      "a merge without its full object name",
      {},
      { answer: { status: "merged", sha: "D".repeat(40) } },
    ],
    ["a status ValueError", {}, { answer: new PyValueError("status down") }],
  ];
  for (const [name, args, options] of rows) {
    const run = world(t, options);
    assert.equal(reconcileMergedGithubReceipt(run.ports, { ...ARGS, ...args }, "co"), null, name);
    assert.deepEqual([run.lines, run.closings], [[], []], name);
    assert.ok(
      !readFileSync(join(run.dir, "sub/receipt.json"), "utf8").includes("merge_commit"),
      name,
    );
  }
});

void test("F13: without --receipt no file is read, not even one named as None", (t) => {
  for (const receipt of [null, undefined]) {
    const run = world(t);
    for (const name of ["null", "undefined", "None"])
      writeFileSync(join(run.dir, name), JSON.stringify(RECEIPT));
    assert.equal(reconcileMergedGithubReceipt(run.ports, { ...ARGS, receipt }, "co"), null);
    assert.deepEqual([run.lines, run.locked, run.forged], [[], [], []]);
  }
});
