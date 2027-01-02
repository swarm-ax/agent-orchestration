import assert from "node:assert/strict";
import { test } from "node:test";

import {
  isFindingPathsException,
  isLineageStderrException,
  isRefShadowTelemetryException,
  isReviewRoundShortRefException,
  type FindingPathsDifference,
  type JsonRow,
  type LineageStderrDifference,
  type RefShadowTelemetryDifference,
  type ReviewRoundShortRefDifference,
} from "./r4a-exceptions.ts";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);

void test("r4a-exceptions matchers reject absent-vs-empty and wrong-type effects and fields", () => {
  const row: JsonRow = {
    event: "review-round",
    repo: "orchard",
    ref: "github.com/acme/orchard#7",
    result: "clean",
  };
  const v1Off = "lineage: v1 r1 without cross-PR lineage (AO_NO_DAEMON=1 turns lineage off)\n";
  const lineageBase: LineageStderrDifference = {
    python: { exit: 0, stdout: "ok\n", stderr: "", rows: [row], writes: ["ledger.jsonl"] },
    engine: { exit: 0, stdout: "ok\n", stderr: v1Off, rows: [row], writes: ["ledger.jsonl"] },
    oracle: { exit: 0, stdout: "ok\n", stderr: "", writes: ["ledger.jsonl"] },
    conditions: [{ kind: "v1-disabled", cause: "AO_NO_DAEMON=1 turns lineage off" }],
  };
  assert.equal(isLineageStderrException(lineageBase), true);
  for (const side of ["python", "engine", "oracle"] as const) {
    assert.equal(
      isLineageStderrException({
        ...lineageBase,
        [side]: { ...lineageBase[side], files: {} },
      }),
      false,
      `lineage ${side} files:{} vs absent`,
    );
    assert.equal(
      isLineageStderrException({
        ...lineageBase,
        [side]: { ...lineageBase[side], forge: "" },
      }),
      false,
      `lineage ${side} forge:"" vs absent`,
    );
  }
  for (const [label, bad] of [
    [
      "lineage files: null",
      {
        ...lineageBase,
        python: { ...lineageBase.python, files: null },
        engine: { ...lineageBase.engine, files: null },
        oracle: { ...lineageBase.oracle, files: null },
      },
    ],
    [
      "lineage forge: null",
      {
        ...lineageBase,
        python: { ...lineageBase.python, forge: null },
        engine: { ...lineageBase.engine, forge: null },
        oracle: { ...lineageBase.oracle, forge: null },
      },
    ],
    [
      "lineage writes: string iterable",
      {
        ...lineageBase,
        python: { ...lineageBase.python, writes: "abc" },
        engine: { ...lineageBase.engine, writes: "abc" },
        oracle: { ...lineageBase.oracle, writes: "abc" },
      },
    ],
    [
      "lineage action: null",
      {
        ...lineageBase,
        engine: {
          ...lineageBase.engine,
          stderr: "lineage: v1 r1 without cross-PR lineage (the round has no range)\n",
        },
        conditions: [{ kind: "v1-failure", cause: "the round has no range", action: null }],
      },
    ],
  ] as const)
    assert.equal(isLineageStderrException(bad as unknown as LineageStderrDifference), false, label);

  const pyRow: JsonRow = {
    event: "review-round",
    repo: "orchard",
    ref: "#7",
    run_id: "r1",
    result: "clean",
    ref_identity: { version: 1, kind: "unverified", item_kind: "unknown", item_id: "7", claim: "" },
  };
  const repair =
    "action: hold review-round; '#7' names no verified repository; nothing was written; run orch.py review-round --ref 'github.com/acme/orchard#7' --run-id r1";
  const shortRef: ReviewRoundShortRefDifference = {
    python: { exit: 0, stdout: "ok\n", stderr: "", rows: [pyRow], writes: ["ledger.jsonl"] },
    engine: { exit: 3, stdout: repair + "\n", stderr: "", rows: [], writes: [] },
    oracle: {
      exit: 0,
      stdout: "ok\n",
      stderr: "",
      appendedRows: [pyRow],
      writes: ["ledger.jsonl"],
    },
    expectedRepair: repair,
  };
  assert.equal(isReviewRoundShortRefException(shortRef), true);
  assert.equal(
    isReviewRoundShortRefException({ ...shortRef, engine: { ...shortRef.engine, files: {} } }),
    false,
    "short-ref engine files:{}",
  );
  assert.equal(
    isReviewRoundShortRefException({ ...shortRef, engine: { ...shortRef.engine, forge: "" } }),
    false,
    "short-ref engine forge:''",
  );

  const blockingRow: JsonRow = {
    event: "review-round",
    repo: "orchard",
    ref: "github.com/acme/orchard#7",
    result: "findings",
    finding_classes: { security: 1 },
    base: BASE,
    head: HEAD,
  };
  const pathsBase: FindingPathsDifference = {
    python: { exit: 0, stdout: "ok\n", stderr: "", rows: [blockingRow], writes: ["ledger.jsonl"] },
    engine: {
      exit: 0,
      stdout: "ok\n",
      stderr: "",
      rows: [{ ...blockingRow, paths: ["src/a.ts"] }],
      writes: ["ledger.jsonl"],
    },
    oracle: { exit: 0, stdout: "ok\n", stderr: "", writes: ["ledger.jsonl"] },
    expectedPaths: ["src/a.ts"],
  };
  assert.equal(isFindingPathsException(pathsBase), true);
  assert.equal(
    isFindingPathsException({ ...pathsBase, engine: { ...pathsBase.engine, files: {} } }),
    false,
    "finding-paths engine files:{}",
  );
  assert.equal(
    isFindingPathsException({
      ...pathsBase,
      expectedPaths: [undefined, "src/a.ts"],
    } as unknown as FindingPathsDifference),
    false,
    "finding-paths sparse expectedPaths",
  );

  const shadow = [{ reader: "cap", current: "distinct", shadow: "unresolved" }];
  const adv = "advisory: github.com/acme/orchard#7 (cap) current=distinct shadow=unresolved\n";
  const shadowBase: RefShadowTelemetryDifference = {
    python: {
      exit: 0,
      stdout: adv + "ok\n",
      stderr: "",
      rows: [{ ...row, ref_shadow: shadow }],
      writes: ["ledger.jsonl"],
    },
    engine: { exit: 0, stdout: "ok\n", stderr: "", rows: [row], writes: ["ledger.jsonl"] },
    oracle: { exit: 0, stdout: adv + "ok\n", stderr: "", writes: ["ledger.jsonl"] },
    retainedHold: false,
  };
  assert.equal(isRefShadowTelemetryException(shadowBase), true);
  assert.equal(
    isRefShadowTelemetryException({ ...shadowBase, engine: { ...shadowBase.engine, forge: "" } }),
    false,
    "ref-shadow engine forge:''",
  );
});
