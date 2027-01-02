import assert from "node:assert/strict";
import { test } from "node:test";

import {
  isCertifiedBlobsWarningException,
  isFindingPathsException,
  isLineageStderrException,
  isRefShadowTelemetryException,
  isReviewRoundShortRefException,
  type CertifiedBlobsWarningDifference,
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
  assert.equal(
    isLineageStderrException({
      ...lineageBase,
      python: { ...lineageBase.python, writes: Array<string>(2) },
      engine: { ...lineageBase.engine, writes: Array<string>(2) },
      oracle: { ...lineageBase.oracle, writes: Array<string>(2) },
    }),
    false,
    "lineage sparse writes Array(2)",
  );
  assert.equal(
    isFindingPathsException({
      ...pathsBase,
      expectedPaths: Array<string>(2),
    }),
    false,
    "finding-paths sparse expectedPaths Array(2)",
  );
  assert.equal(
    isLineageStderrException({
      ...lineageBase,
      python: { ...lineageBase.python, stdout: "\ud800" },
      engine: { ...lineageBase.engine, stdout: "\ud800" },
      oracle: { ...lineageBase.oracle, stdout: "\ud800" },
    }),
    false,
    "lineage lone surrogate stdout",
  );
});

void test("D-certified-blobs-warning entry validator closes F1-F4 and rejects systematic field mutations without throwing", () => {
  const repair =
    "the round stands and its blobs stay uncertified; check or rebuild the state store, and a later clean round certifies them";
  const stderr = `certified blobs not recorded (the git range failed); ${repair}\n`;
  const row: JsonRow = {
    event: "review-round",
    repo: "orchard",
    ref: "github.com/acme/orchard#7",
    run_id: "r1",
    result: "clean",
    dirty: false,
    base: BASE,
    head: HEAD,
  };
  const rawRow = JSON.stringify(row);
  const stdout = "round: 1/3\naction: review complete\n";
  const full = (): CertifiedBlobsWarningDifference => ({
    python: {
      exit: 0,
      stdout,
      stderr: "",
      rows: [row],
      rawRows: [rawRow],
      writes: ["ledger.jsonl"],
      files: { "a.txt": "x" },
      rawFiles: { "b.bin": Buffer.from("y", "utf8") },
      forge: "",
      rawStdout: Buffer.from(stdout, "utf8"),
      rawStderr: Buffer.alloc(0),
    },
    engine: {
      exit: 0,
      stdout,
      stderr,
      rows: [row],
      rawRows: [rawRow],
      writes: ["ledger.jsonl"],
      files: { "a.txt": "x" },
      rawFiles: { "b.bin": Buffer.from("y", "utf8") },
      forge: "",
      rawStdout: Buffer.from(stdout, "utf8"),
      rawStderr: Buffer.from(stderr, "utf8"),
    },
    oracle: {
      exit: 0,
      stdout,
      stderr: "",
      rawRows: [rawRow],
      writes: ["ledger.jsonl"],
      files: { "a.txt": "x" },
      rawFiles: { "b.bin": Buffer.from("y", "utf8") },
      forge: "",
      rawStdout: Buffer.from(stdout, "utf8"),
      rawStderr: Buffer.alloc(0),
    },
    cause: "the git range failed",
    certification: {
      replayed: false,
      options: {
        max_rounds: 3,
        stop_on_regression: true,
        after_cap_blocking: ["security"],
        block_followups_before_cap: false,
        round_counting: "patch",
        block_other_in_delta: false,
      },
      independence: { authors: new Set(["other"]), verifies: () => true },
    },
  });
  assert.equal(isCertifiedBlobsWarningException(full()), true, "full valid baseline");

  const fakeU8 = Object.create(Uint8Array.prototype) as unknown;
  const fakeSet = Object.create(Set.prototype) as unknown;
  const bomb = {};
  Object.defineProperty(bomb, "run_id", {
    enumerable: true,
    get() {
      throw new Error("hostile getter");
    },
  });
  const base = full();
  const explicit: readonly (readonly [string, unknown])[] = [
    ["F1 priorRows sameRun", { ...base, certification: { replayed: false, priorRows: [row] } }],
    [
      "F1 coverage verifiedRangeDiffs",
      { ...base, certification: { replayed: false, coverage: { verifiedRangeDiffs: true } } },
    ],
    ["F2 options: {}", { ...base, certification: { replayed: false, options: {} } }],
    [
      "F2 options max_rounds Infinity",
      {
        ...base,
        certification: {
          replayed: false,
          options: { max_rounds: Infinity, stop_on_regression: true, after_cap_blocking: [] },
        },
      },
    ],
    [
      "F2 options max_rounds 0",
      {
        ...base,
        certification: {
          replayed: false,
          options: { max_rounds: 0, stop_on_regression: true, after_cap_blocking: [] },
        },
      },
    ],
    [
      "F2 options bad after_cap_blocking",
      {
        ...base,
        certification: {
          replayed: false,
          options: { max_rounds: 3, stop_on_regression: true, after_cap_blocking: ["follow-up"] },
        },
      },
    ],
    [
      "F2 options dup after_cap_blocking",
      {
        ...base,
        certification: {
          replayed: false,
          options: {
            max_rounds: 3,
            stop_on_regression: true,
            after_cap_blocking: ["security", "security"],
          },
        },
      },
    ],
    [
      "F2 options unknown key",
      {
        ...base,
        certification: { replayed: false, options: { ...base.certification.options, x: 1 } },
      },
    ],
    [
      "F2 coverage errors: null",
      { ...base, certification: { replayed: false, coverage: { errors: null } } },
    ],
    ["F2 sparse priorRows", { ...base, certification: { replayed: false, priorRows: Array(2) } }],
    [
      "F3 surrogate in rawFiles vs U+FFFD",
      {
        ...base,
        python: { ...base.python, rawFiles: { x: "\ufffd" } },
        engine: { ...base.engine, rawFiles: { x: "\ud800" } },
        oracle: { ...base.oracle, rawFiles: { x: "\ufffd" } },
      },
    ],
    [
      "F4 fake Set proto",
      {
        ...base,
        certification: {
          replayed: false,
          independence: { authors: fakeSet, verifies: () => true },
        },
      },
    ],
    [
      "F4 hostile getter in priorRows",
      { ...base, certification: { replayed: false, priorRows: [bomb] } },
    ],
    ["extra top-level key", { ...base, extra: 1 }],
    ["extra certification key", { ...base, certification: { replayed: false, extra: 1 } }],
  ];
  for (const [label, item] of explicit)
    assert.equal(
      isCertifiedBlobsWarningException(item as CertifiedBlobsWarningDifference),
      false,
      label,
    );

  const hostile: readonly (readonly [string, unknown])[] = [
    ["null", null],
    ["num", 123],
    ["NaN", Number.NaN],
    ["Inf", Infinity],
    ["sparse", Array(2)],
    ["surrogate", "\ud800"],
    ["fakeU8", fakeU8],
  ];
  for (const side of ["python", "engine", "oracle"] as const) {
    const reqKeys =
      side === "oracle"
        ? (["exit", "stdout", "stderr", "writes", "rawRows"] as const)
        : (["exit", "stdout", "stderr", "writes", "rawRows", "rows"] as const);
    for (const k of reqKeys) {
      const d = full();
      const clone = { ...d[side] } as Record<string, unknown>;
      delete clone[k];
      assert.equal(
        isCertifiedBlobsWarningException({ ...d, [side]: clone }),
        false,
        `missing ${side}.${k}`,
      );
    }
    assert.equal(
      isCertifiedBlobsWarningException({ ...full(), [side]: { ...full()[side], extra: 1 } }),
      false,
      `extra key on ${side}`,
    );
    for (const k of [...reqKeys, "files", "rawFiles", "forge", "rawStdout", "rawStderr"] as const) {
      for (const [tag, badVal] of hostile) {
        const d = full();
        const patched = { ...d, [side]: { ...d[side], [k]: badVal } };
        assert.equal(
          isCertifiedBlobsWarningException(patched as unknown as CertifiedBlobsWarningDifference),
          false,
          `${side}.${k}=${tag}`,
        );
      }
    }
  }
});
