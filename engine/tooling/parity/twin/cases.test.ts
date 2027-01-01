import assert from "node:assert/strict";
import test from "node:test";

import {
  detectDefer,
  diffOutcome,
  evaluateCase,
  parseForgeLog,
  type RunOutcome,
} from "./cases-eval.ts";
import { snapshot } from "./tree.ts";

const emptyTree = snapshot(import.meta.dirname);
const run = (over: Partial<RunOutcome> = {}): RunOutcome => ({
  root: "/tmp",
  before: emptyTree,
  after: emptyTree,
  started: true,
  deferred: false,
  exit: 0,
  stdout: "ok\n",
  stderr: "",
  touched: [],
  ledgerPrefixOk: true,
  ledgerAdded: [],
  forgeCalls: [],
  ...over,
});

const CASE_PASS = { name: "ok-case", expected: "pass", argv: ["check"] } as const;
const CASE_HOLD = { name: "hold-case", expected: "hold", argv: ["land-check"] } as const;
const CASE_DEFER = { name: "defer-case", expected: "defer", argv: ["review-round"] } as const;

void test("evaluateCase fails when a valid answer from base or Python is lost", () => {
  const py = run();
  const lostDefer = run({ deferred: true, deferReason: "not ported", exit: 1 });
  const msg = evaluateCase(
    CASE_PASS,
    [py, py],
    [py, py],
    [lostDefer, lostDefer],
    null,
    new Set(),
    false,
  );
  assert.match(msg ?? "", /valid answer lost: base and Python answered/u);

  const retryBroken = evaluateCase(
    CASE_PASS,
    [py, py],
    [py, py],
    [py, run({ exit: 1 })],
    null,
    new Set(),
    false,
  );
  assert.match(retryBroken ?? "", /^retry: valid answer lost: exit 1/u);
});

void test("evaluateCase fails when candidate accepts what Python holds, even with inherited base defect", () => {
  const pyHold = run({ exit: 3, stdout: "held\n" });
  const falsePass = run({ exit: 0, stdout: "ok\n" });
  const fail = evaluateCase(
    CASE_HOLD,
    [pyHold, pyHold],
    [falsePass, falsePass],
    [falsePass, falsePass],
    null,
    new Set(),
    false,
  );
  assert.match(fail ?? "", /candidate accepted \(exit 0\) what Python holds \(exit 3\)/u);

  // Fresh Python decides: fixing an inherited false pass in base passes.
  const fixed = evaluateCase(
    CASE_HOLD,
    [pyHold, pyHold],
    [falsePass, falsePass],
    [pyHold, pyHold],
    null,
    new Set(),
    false,
  );
  assert.equal(fixed, undefined);
});

void test("evaluateCase fails when a deferral writes files, ledger rows, or forge calls", () => {
  const py = run({ exit: 1 });
  const wroteFile = run({ deferred: true, exit: 1, touched: ["config/notes.txt"] });
  assert.match(
    evaluateCase(CASE_DEFER, [py, py], [py, py], [wroteFile, py], null, new Set(), false) ?? "",
    /deferral wrote: files=config\/notes\.txt/u,
  );
  const wroteRetry = run({
    deferred: true,
    exit: 1,
    forgeCalls: [["pr", "view"]],
    ledgerAdded: ["{}"],
  });
  assert.match(
    evaluateCase(
      CASE_DEFER,
      [py, py],
      [py, py],
      [run({ deferred: true, exit: 1 }), wroteRetry],
      null,
      new Set(),
      false,
    ) ?? "",
    /retry deferral wrote: ledger=\+1, forge=1/u,
  );
});

void test("parseForgeLog, detectDefer, and diffOutcome handle edge cases", () => {
  assert.deepEqual(parseForgeLog("CALL\0api\0graphql\0\0CALL\0\0"), [["api", "graphql"], []]);
  assert.equal(
    detectDefer(
      1,
      "",
      "error: dirty is not ported\naction: this orch review-round call is not ported to the engine; rerun with AO_ALLOW_PYTHON unset\n",
      false,
    ).deferred,
    true,
  );
  assert.equal(detectDefer(97, "", "", false).deferred, true);

  const py = run({
    ledgerAdded: [
      '{"ts":"2026-12-24T12:00:00Z","event":"log","idempotency_key":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}',
    ],
    forgeCalls: [["pr", "view"]],
  });
  const engSame = run({
    ledgerAdded: [
      '{"ts":"2026-12-24T12:00:00Z","event":"log","idempotency_key":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}',
    ],
    forgeCalls: [["pr", "view"]],
  });
  assert.deepEqual(diffOutcome(py, engSame, null, new Set(), false), []);

  const engReordered = run({
    ...engSame,
    ledgerAdded: [
      '{"idempotency_key":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","event":"log","ts":"2026-12-24T12:00:00Z"}',
    ],
  });
  assert.match(diffOutcome(py, engReordered, null, new Set(), false)[0] ?? "", /^ledger rows/u);

  const engWhitespace = run({
    ...engSame,
    ledgerAdded: [
      '{"ts": "2026-12-24T12:00:00Z","event":"log","idempotency_key":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}',
    ],
  });
  assert.match(diffOutcome(py, engWhitespace, null, new Set(), false)[0] ?? "", /^ledger rows/u);

  const engZeroKey = run({
    ...engSame,
    ledgerAdded: [
      '{"ts":"2026-12-24T12:00:00Z","event":"log","idempotency_key":"00000000000000000000000000000000"}',
    ],
  });
  assert.match(
    diffOutcome(py, engZeroKey, null, new Set(), false)[0] ?? "",
    /invalid idempotency_key/u,
  );

  const engPrefixChanged = run({ ...engSame, ledgerPrefixOk: false });
  assert.match(
    diffOutcome(py, engPrefixChanged, null, new Set(), false)[0] ?? "",
    /existing ledger rows modified/u,
  );

  const engDiffForge = run({ ...engSame, forgeCalls: [["pr", "merge"]] });
  assert.match(diffOutcome(py, engDiffForge, null, new Set(), false)[0] ?? "", /^forge calls/u);

  const row =
    '{"ts":"2026-12-24T12:00:00Z","event":"log","idempotency_key":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}';
  const pyNl = run({ ledgerAdded: [row, ""] });
  const engSameNl = run({
    ledgerAdded: [row.replace("aaaa", "bbbb").replace(/a{32}/u, "b".repeat(32)), ""],
  });
  assert.deepEqual(diffOutcome(pyNl, engSameNl, null, new Set(), false), []);
  assert.match(
    diffOutcome(pyNl, run({ ledgerAdded: [row, "", ""] }), null, new Set(), false)[0] ?? "",
    /^ledger rows/u,
  );
  assert.match(
    diffOutcome(pyNl, run({ ledgerAdded: [row] }), null, new Set(), false)[0] ?? "",
    /^ledger rows/u,
  );
  assert.match(
    diffOutcome(
      run({ ledgerAdded: [row, row, ""] }),
      run({ ledgerAdded: [row, "", row, ""] }),
      null,
      new Set(),
      false,
    )[0] ?? "",
    /^ledger rows/u,
  );
});
