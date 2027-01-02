import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { LINEAGE_ACTIONS } from "../../src/state-store/entry.ts";
import {
  CERTIFIED_BLOBS_WARNING_ID,
  FINDING_PATHS_ID,
  isCertifiedBlobsWarningException,
  isFindingPathsException,
  isLineageStderrException,
  isRefShadowTelemetryException,
  isReviewRoundShortRefException,
  LINEAGE_STDERR_ID,
  REF_SHADOW_TELEMETRY_ID,
  REVIEW_ROUND_SHORT_REF_ID,
  type CertifiedBlobsWarningDifference,
  type FindingPathsDifference,
  type JsonRow,
  type LineageStderrDifference,
  type RefShadowTelemetryDifference,
  type ReviewRoundShortRefDifference,
} from "./r4a-exceptions.ts";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);

void test("deliberate-diffs.json preserves #3714 select entry and declares all five R4a gate exceptions", () => {
  const file = join(import.meta.dirname, "deliberate-diffs.json");
  const parsed = JSON.parse(readFileSync(file, "utf8")) as {
    gate_exceptions: {
      id: string;
      ref: string;
      commands: string[];
      difference: string;
      rule: string;
    }[];
  };
  const byId = new Map(parsed.gate_exceptions.map((entry) => [entry.id, entry]));
  const selectEntry = byId.get("D-3391-short-ref");
  assert.ok(selectEntry !== undefined, "missing #3714 D-3391-short-ref");
  assert.equal(selectEntry.ref, "#3391");
  assert.deepEqual(selectEntry.commands, ["select"]);

  for (const [id, ref, commands] of [
    [REVIEW_ROUND_SHORT_REF_ID, "#3391", ["review-round"]],
    [FINDING_PATHS_ID, "#618", ["review-round"]],
    [REF_SHADOW_TELEMETRY_ID, "#618", ["review-round", "land-check"]],
    [LINEAGE_STDERR_ID, "#617", ["review-round"]],
    [CERTIFIED_BLOBS_WARNING_ID, "#617", ["review-round"]],
  ] as const) {
    const entry = byId.get(id);
    assert.ok(entry !== undefined, `missing ${id}`);
    assert.equal(entry.ref, ref, id);
    assert.deepEqual(entry.commands, commands, id);
    assert.ok(entry.rule.includes("r4a-exceptions.ts"), id);
  }
});

void test("D-3391-review-round-short-ref accepts exact hold and rejects altered oracle or candidate effects", () => {
  const pyRow: JsonRow = {
    event: "review-round",
    repo: "orchard",
    ref: "#7",
    run_id: "r1",
    result: "clean",
    ref_identity: { version: 1, kind: "unverified", item_kind: "unknown", item_id: "7", claim: "" },
  };
  const repair =
    "action: hold review-round; '#7' names no verified repository, so no later command could match its review rows; nothing was written; use github.com/acme/orchard#7 in select, dispatch-check and land-check too; run orch.py review-round --ref 'github.com/acme/orchard#7' --run-id r1";
  const pyOut = "round: 1/3 for #7\naction: review complete\n";
  const base: ReviewRoundShortRefDifference = {
    python: { exit: 0, stdout: pyOut, stderr: "", rows: [pyRow], writes: ["ledger.jsonl"] },
    engine: { exit: 3, stdout: repair + "\n", stderr: "", rows: [], writes: [] },
    oracle: { exit: 0, stdout: pyOut, stderr: "", appendedRows: [pyRow], writes: ["ledger.jsonl"] },
    expectedRepair: repair,
  };
  const urlAdv = "advisory: removed URL credentials or forge query/fragment from --ref\n";
  assert.equal(isReviewRoundShortRefException(base), true);
  // F2: foreign URL with credentials or ?query#fragment emits Python's URL-sanitization advisory.
  assert.equal(
    isReviewRoundShortRefException({
      ...base,
      python: { ...base.python, stderr: urlAdv },
      oracle: { ...base.oracle, stderr: urlAdv },
    }),
    true,
  );
  const verified = [{ ...pyRow, ref_identity: { version: 1, kind: "pr", item_id: "7" } }];
  for (const bad of [
    { ...base, python: { ...base.python, stdout: "altered\n" } },
    { ...base, python: { ...base.python, exit: 3 } },
    { ...base, python: { ...base.python, stderr: "warn\n" } },
    {
      ...base,
      python: { ...base.python, stderr: "warn\n" },
      oracle: { ...base.oracle, stderr: "warn\n" },
    },
    {
      ...base,
      python: { ...base.python, stderr: urlAdv + urlAdv },
      oracle: { ...base.oracle, stderr: urlAdv + urlAdv },
    },
    {
      ...base,
      oracle: { ...base.oracle, appendedRows: verified },
      python: { ...base.python, rows: verified },
    },
    { ...base, engine: { ...base.engine, exit: 1 } },
    {
      ...base,
      engine: {
        ...base.engine,
        stderr: "advisory: removed URL credentials or forge query/fragment from --ref\n",
      },
    },
    {
      ...base,
      engine: { ...base.engine, stdout: repair.replace("orchard#7", "wrong#7") + "\n" },
    },
    { ...base, engine: { ...base.engine, writes: ["ledger.jsonl.reviews.lock.sqlite"] } },
    { ...base, engine: { ...base.engine, files: { "ledger.jsonl.gates.json": "{}" } } },
    { ...base, engine: { ...base.engine, forge: "gh pr view" } },
    { ...base, engine: { ...base.engine, rows: [pyRow] } },
  ])
    assert.equal(isReviewRoundShortRefException(bad), false);
});

void test("D-618-finding-paths accepts exact bounded blocking paths and rejects clean, altered, or extra-write cases", () => {
  const pyRow: JsonRow = {
    event: "review-round",
    repo: "orchard",
    ref: "github.com/acme/orchard#7",
    result: "findings",
    finding_classes: { security: 1 },
    base: BASE,
    head: HEAD,
  };
  const paths = ["lib/b.ts", "src/a.ts"];
  const writes = ["ledger.jsonl", "ledger.jsonl.gates.json"];
  const files = { "ledger.jsonl.gates.json": '{"k":{"reason":"continue"}}' };
  const base: FindingPathsDifference = {
    python: {
      exit: 0,
      stdout: "round: 1/3\naction: fix\n",
      stderr: "",
      rows: [pyRow],
      writes,
      files,
    },
    engine: {
      exit: 0,
      stdout: "round: 1/3\naction: fix\n",
      stderr: "",
      rows: [{ ...pyRow, paths }],
      writes,
      files,
    },
    oracle: { exit: 0, stdout: "round: 1/3\naction: fix\n", stderr: "", writes, files },
    expectedPaths: paths,
  };
  assert.equal(isFindingPathsException(base), true);
  const tooMany = Array.from({ length: 65 }, (_, i) => `src/f${String(i).padStart(2, "0")}.ts`);
  for (const bad of [
    // F3: extra write, mutated auxiliary file, or unexpected forge call.
    { ...base, engine: { ...base.engine, writes: [...writes, "extra.json"] } },
    {
      ...base,
      engine: {
        ...base.engine,
        files: { "ledger.jsonl.gates.json": '{"k":{"reason":"mutated"}}' },
      },
    },
    { ...base, engine: { ...base.engine, forge: "gh pr view" } },
    // Altered oracle or engine stdout.
    { ...base, python: { ...base.python, stdout: "different\n" } },
    { ...base, engine: { ...base.engine, stdout: "different\n" } },
    // Clean or non-blocking row with paths.
    {
      ...base,
      python: { ...base.python, rows: [{ ...pyRow, result: "clean" }] },
      engine: { ...base.engine, rows: [{ ...pyRow, result: "clean", paths }] },
    },
    {
      ...base,
      python: { ...base.python, rows: [{ ...pyRow, finding_classes: { "follow-up": 1 } }] },
      engine: { ...base.engine, rows: [{ ...pyRow, finding_classes: { "follow-up": 1 }, paths }] },
    },
    // Wrong, unsorted, unnormalized, or >64 paths; tampered field alongside paths.
    { ...base, engine: { ...base.engine, rows: [{ ...pyRow, paths: ["src/a.ts"] }] } },
    {
      ...base,
      expectedPaths: ["src/a.ts", "lib/b.ts"],
      engine: { ...base.engine, rows: [{ ...pyRow, paths: ["src/a.ts", "lib/b.ts"] }] },
    },
    {
      ...base,
      expectedPaths: ["./src/a.ts"],
      engine: { ...base.engine, rows: [{ ...pyRow, paths: ["./src/a.ts"] }] },
    },
    {
      ...base,
      expectedPaths: tooMany,
      engine: { ...base.engine, rows: [{ ...pyRow, paths: tooMany }] },
    },
    { ...base, engine: { ...base.engine, rows: [{ ...pyRow, paths, repo: "tampered" }] } },
  ])
    assert.equal(isFindingPathsException(bad), false);
});

void test("D-618-ref-shadow-dead-telemetry enforces closed readers, current!==shadow, correspondence, and exact writes", () => {
  const row: JsonRow = {
    event: "review-round",
    repo: "orchard",
    ref: "github.com/acme/orchard#7",
    result: "clean",
  };
  const shadow = [{ reader: "cap", current: "distinct", shadow: "unresolved" }];
  const adv = "advisory: github.com/acme/orchard#7 (cap) current=distinct shadow=unresolved\n";
  const body = "round: 1/3 for github.com/acme/orchard#7\naction: review complete\n";
  const writes = ["ledger.jsonl"];
  const base: RefShadowTelemetryDifference = {
    python: {
      exit: 0,
      stdout: adv + body,
      stderr: "",
      rows: [{ ...row, ref_shadow: shadow }],
      writes,
    },
    engine: { exit: 0, stdout: body, stderr: "", rows: [row], writes },
    oracle: { exit: 0, stdout: adv + body, stderr: "", writes },
    retainedHold: false,
  };
  assert.equal(isRefShadowTelemetryException(base), true);
  // Read-only omitted advisory (0 written rows), suppressed repeated short claim (same/unresolved),
  // monotonic multi-row accumulation with repeated-advisory suppression, and suppressed claim before first announced mark.
  const repeated = [{ reader: "checkout", current: "same", shadow: "unresolved" }];
  const revMark = { reader: "review-round", current: "distinct", shadow: "unresolved" };
  const capMark = { reader: "cap", current: "distinct", shadow: "unresolved" };
  const peersMark = { reader: "peers", current: "distinct", shadow: "unresolved" };
  const gateRow: JsonRow = {
    event: "gate",
    gate: "review-round",
    ref: "orchard/github.com/acme/orchard#7",
  };
  const revAdv =
    "advisory: github.com/acme/orchard#7 (review-round) current=distinct shadow=unresolved\n";
  for (const ok of [
    {
      python: { exit: 0, stdout: adv + body, stderr: "", rows: [], writes: [] },
      engine: { exit: 0, stdout: body, stderr: "", rows: [], writes: [] },
      oracle: { exit: 0, stdout: adv + body, stderr: "", writes: [] },
      retainedHold: false,
    },
    {
      python: {
        exit: 0,
        stdout: body,
        stderr: "",
        rows: [{ ...row, ref_shadow: repeated }],
        writes,
      },
      engine: { exit: 0, stdout: body, stderr: "", rows: [row], writes },
      oracle: { exit: 0, stdout: body, stderr: "", writes },
      retainedHold: false,
    },
    // Legitimate repeated-advisory suppression: first mark announced once, later marks accumulate monotonically across rows.
    {
      python: {
        exit: 0,
        stdout: revAdv + body,
        stderr: "",
        rows: [
          { ...row, ref_shadow: [revMark, capMark] },
          { ...gateRow, ref_shadow: [revMark, capMark, peersMark] },
        ],
        writes,
      },
      engine: { exit: 0, stdout: body, stderr: "", rows: [row, gateRow], writes },
      oracle: { exit: 0, stdout: revAdv + body, stderr: "", writes },
      retainedHold: false,
    },
    // Legitimate suppressed repeated claim (same/unresolved) preceding the first announced advisory.
    {
      python: {
        exit: 0,
        stdout: adv + body,
        stderr: "",
        rows: [
          { ...row, ref_shadow: repeated },
          { ...gateRow, ref_shadow: [...repeated, capMark] },
        ],
        writes,
      },
      engine: { exit: 0, stdout: body, stderr: "", rows: [row, gateRow], writes },
      oracle: { exit: 0, stdout: adv + body, stderr: "", writes },
      retainedHold: false,
    },
  ])
    assert.equal(isRefShadowTelemetryException(ok), true);

  // F3 (extra writes/files/forge), F5 (same==same, bogus reader, duplicate, mismatch), retainedHold.
  const sameSameAdv = "advisory: github.com/acme/orchard#7 (cap) current=same shadow=same\n";
  const bogusAdv =
    "advisory: github.com/acme/orchard#7 (bogus-reader) current=distinct shadow=unresolved\n";
  for (const bad of [
    { ...base, engine: { ...base.engine, writes: ["ledger.jsonl", "ledger.jsonl.gates.json"] } },
    { ...base, engine: { ...base.engine, files: { "ledger.jsonl.gates.json": "{}" } } },
    { ...base, engine: { ...base.engine, forge: "gh pr view" } },
    {
      ...base,
      python: {
        ...base.python,
        rows: [{ ...row, ref_shadow: [{ reader: "cap", current: "same", shadow: "same" }] }],
      },
    },
    {
      ...base,
      python: {
        ...base.python,
        rows: [
          { ...row, ref_shadow: [{ reader: "cap", current: "distinct", shadow: "distinct" }] },
        ],
      },
    },
    {
      ...base,
      python: {
        ...base.python,
        rows: [
          {
            ...row,
            ref_shadow: [{ reader: "bogus-reader", current: "distinct", shadow: "unresolved" }],
          },
        ],
      },
    },
    { ...base, python: { ...base.python, rows: [{ ...row, ref_shadow: [...shadow, ...shadow] }] } },
    { ...base, python: { ...base.python, rows: [{ ...row, ref_shadow: [] }] } },
    {
      python: { exit: 0, stdout: sameSameAdv + body, stderr: "", rows: [], writes: [] },
      engine: { exit: 0, stdout: body, stderr: "", rows: [], writes: [] },
      oracle: { exit: 0, stdout: sameSameAdv + body, stderr: "", writes: [] },
      retainedHold: false,
    },
    {
      python: { exit: 0, stdout: bogusAdv + body, stderr: "", rows: [], writes: [] },
      engine: { exit: 0, stdout: body, stderr: "", rows: [], writes: [] },
      oracle: { exit: 0, stdout: bogusAdv + body, stderr: "", writes: [] },
      retainedHold: false,
    },
    {
      ...base,
      python: {
        ...base.python,
        rows: [
          {
            ...row,
            ref_shadow: [{ reader: "checkout", current: "distinct", shadow: "unresolved" }],
          },
        ],
      },
    },
    // F5 R2 repro 1: advisory announces `cap` when earlier non-suppressible `review-round` came first.
    {
      ...base,
      python: {
        ...base.python,
        rows: [{ ...row, ref_shadow: [revMark, capMark] }],
      },
    },
    // F5 R2 repro 2: later row drops an earlier accumulated mark ([cap, peers] -> [cap]).
    {
      python: {
        exit: 0,
        stdout: adv + body,
        stderr: "",
        rows: [
          { ...row, ref_shadow: [capMark, peersMark] },
          { ...gateRow, ref_shadow: [capMark] },
        ],
        writes,
      },
      engine: { exit: 0, stdout: body, stderr: "", rows: [row, gateRow], writes },
      oracle: { exit: 0, stdout: adv + body, stderr: "", writes },
      retainedHold: false,
    },
    // F1: identical row 1 keeps [cap, peers] on both engines, then Python shrinks to [cap] on row 2.
    {
      python: {
        exit: 0,
        stdout: adv + body,
        stderr: "",
        rows: [
          { ...row, ref_shadow: [capMark, peersMark] },
          { ...gateRow, ref_shadow: [capMark] },
        ],
        writes,
      },
      engine: {
        exit: 0,
        stdout: body,
        stderr: "",
        rows: [{ ...row, ref_shadow: [capMark, peersMark] }, gateRow],
        writes,
      },
      oracle: { exit: 0, stdout: adv + body, stderr: "", writes },
      retainedHold: false,
    },
    // F1 guard: identical suppressible ref_shadow on both engines with zero omission is not an exception.
    {
      python: {
        exit: 0,
        stdout: body,
        stderr: "",
        rows: [
          { ...row, ref_shadow: [{ reader: "checkout", current: "same", shadow: "unresolved" }] },
        ],
        writes,
      },
      engine: {
        exit: 0,
        stdout: body,
        stderr: "",
        rows: [
          { ...row, ref_shadow: [{ reader: "checkout", current: "same", shadow: "unresolved" }] },
        ],
        writes,
      },
      oracle: { exit: 0, stdout: body, stderr: "", writes },
      retainedHold: false,
    },
    // F5 R2 continuity: later ref-bearing row reorders marks or drops `ref_shadow` completely.
    {
      python: {
        exit: 0,
        stdout: adv + body,
        stderr: "",
        rows: [
          { ...row, ref_shadow: [capMark, peersMark] },
          { ...gateRow, ref_shadow: [peersMark, capMark] },
        ],
        writes,
      },
      engine: { exit: 0, stdout: body, stderr: "", rows: [row, gateRow], writes },
      oracle: { exit: 0, stdout: adv + body, stderr: "", writes },
      retainedHold: false,
    },
    {
      python: {
        exit: 0,
        stdout: adv + body,
        stderr: "",
        rows: [{ ...row, ref_shadow: [capMark] }, gateRow],
        writes,
      },
      engine: { exit: 0, stdout: body, stderr: "", rows: [row, gateRow], writes },
      oracle: { exit: 0, stdout: adv + body, stderr: "", writes },
      retainedHold: false,
    },
    // R2: impossible ref_shadow removal on ref-less or empty-ref friction row.
    ...[
      { event: "friction", repo: "orchard" },
      { event: "friction", repo: "orchard", ref: "" },
    ].map((friction) => ({
      python: {
        exit: 0,
        stdout: adv + body,
        stderr: "",
        rows: [{ ...friction, ref_shadow: [capMark] }],
        writes,
      },
      engine: { exit: 0, stdout: body, stderr: "", rows: [friction], writes },
      oracle: { exit: 0, stdout: adv + body, stderr: "", writes },
      retainedHold: false,
    })),
    { ...base, python: { ...base.python, rows: [row] } },
    {
      python: { exit: 0, stdout: body, stderr: "", rows: [{ ...row, ref_shadow: shadow }], writes },
      engine: { exit: 0, stdout: body, stderr: "", rows: [row], writes },
      oracle: { exit: 0, stdout: body, stderr: "", writes },
      retainedHold: false,
    },
    { ...base, retainedHold: true },
    { ...base, python: { ...base.python, stdout: "altered\n" } },
    { ...base, engine: { ...base.engine, exit: 3 } },
    { ...base, engine: { ...base.engine, rows: [{ ...row, result: "findings" }] } },
  ])
    assert.equal(isRefShadowTelemetryException(bad), false);
});

void test("D-617-lineage-stderr binds exact conditions, rejects duplicates, spurious causes, and extra writes", () => {
  const row: JsonRow = {
    event: "review-round",
    repo: "orchard",
    ref: "github.com/acme/orchard#7",
    result: "clean",
  };
  const writes = ["ledger.jsonl"];
  const v1Off = "lineage: v1 r1 without cross-PR lineage (AO_NO_DAEMON=1 turns lineage off)\n";
  const closeSkip =
    "lineage: redesign close skipped (the PR's lineage already closed at another head); the redesign builds on that closing\n";
  const base: LineageStderrDifference = {
    python: {
      exit: 0,
      stdout: "round: 1/3\naction: review complete\n",
      stderr: "",
      rows: [row],
      writes,
    },
    engine: {
      exit: 0,
      stdout: "round: 1/3\naction: review complete\n",
      stderr: v1Off,
      rows: [row],
      writes,
    },
    oracle: { exit: 0, stdout: "round: 1/3\naction: review complete\n", stderr: "", writes },
    conditions: [{ kind: "v1-disabled", cause: "AO_NO_DAEMON=1 turns lineage off" }],
  };
  const A = LINEAGE_ACTIONS;
  const mk = (
    stderr: string,
    conditions: LineageStderrDifference["conditions"],
  ): LineageStderrDifference => ({ ...base, engine: { ...base.engine, stderr }, conditions });
  const v1 = (cause: string, action?: string) =>
    mk(
      `lineage: v1 r1 without cross-PR lineage (${cause})${action === undefined ? "" : `; action: ${action}`}\n`,
      [{ kind: "v1-failure", cause, ...(action === undefined ? {} : { action }) }],
    );
  const rc = (cause: string, action?: string) =>
    mk(
      `lineage: redesign close not recorded (${cause})${action === undefined ? "; the round stands, and the redesign starts without this PR's lineage" : `; action: ${action}`}\n`,
      [{ kind: "redesign-close-failed", cause, ...(action === undefined ? {} : { action }) }],
    );
  const stands = "; the round stands, and the redesign starts without this PR's lineage";
  const rcBusy = (cause: string, action: string) =>
    mk(`lineage: redesign close not recorded (${cause})${stands}; action: ${action}\n`, [
      { kind: "redesign-close-failed", cause, action },
    ]);
  for (const ok of [
    base,
    v1("the round has no range"),
    v1("the state store is locked", A.locked),
    rc("the state store is locked", A.locked),
    rcBusy("the state store is locked", A.locked),
    rc("the state store cannot be opened", A.checkpoint),
    rc("the state store read failed"),
    mk(closeSkip, [{ kind: "redesign-close-skipped" }]),
  ])
    assert.equal(isLineageStderrException(ok), true);
  const badLineage: readonly LineageStderrDifference[] = [
    // F3: continuity text + `; action: ...` is only emitted for SQLITE_BUSY on redesign-close.
    rcBusy("the state store cannot be opened", A.checkpoint),
    rcBusy("the state store read failed", A.locked),
    rcBusy("the state store is locked", A.unreadable),
    rcBusy("the state store is locked", ""),
    // R3: decoupled/impossible (cause, action) pairings for v1-failure and redesign-close-failed.
    v1("the round has no range", A.locked),
    v1("the state store is locked"),
    v1("the state store is locked", A.unreadable),
    v1("derived state store directory is not private"),
    rc("the state store read failed", A.locked),
    rc("the clock failed", A.unreadable),
    // R4: empty action "" must not alias undefined, nor can NUL in cause spoof a paired action.
    v1("the round has no range", ""),
    rc("the clock failed", ""),
    v1(`the state store is locked\0${A.locked}`),
    // F3: extra write (ledger.jsonl.gates.json), mutated file, or forge call.
    { ...base, engine: { ...base.engine, writes: ["ledger.jsonl", "ledger.jsonl.gates.json"] } },
    { ...base, engine: { ...base.engine, files: { "ledger.jsonl.gates.json": "{}" } } },
    { ...base, engine: { ...base.engine, forge: "gh pr view" } },
    // F4: duplicate notices, impossible redesign cause, mismatched condition, empty/none.
    { ...base, engine: { ...base.engine, stderr: v1Off + v1Off } },
    mk(v1Off + v1Off, [
      { kind: "v1-disabled", cause: "AO_NO_DAEMON=1 turns lineage off" },
      { kind: "v1-disabled", cause: "AO_NO_DAEMON=1 turns lineage off" },
    ]),
    rc("the round has no range"),
    rc("AO_NO_DAEMON=1 turns lineage off"),
    { ...base, engine: { ...base.engine, stderr: closeSkip } },
    { ...base, conditions: [] },
    { ...base, conditions: [{ kind: "none" }] },
    // Altered oracle, raw path, non-lineage stderr, exit/row divergence.
    { ...base, python: { ...base.python, stdout: "altered\n" } },
    {
      ...base,
      engine: { ...base.engine, stderr: "lineage: redesign close not recorded (/tmp/leak.db)\n" },
    },
    { ...base, engine: { ...base.engine, stderr: "error: unrelated failure\n" } },
    { ...base, engine: { ...base.engine, exit: 1 } },
    { ...base, engine: { ...base.engine, rows: [] } },
  ];
  for (const bad of badLineage) assert.equal(isLineageStderrException(bad), false);
});

void test("D-certified-blobs-warning accepts all 11 closed causes and rejects QUIET, unknown, altered, stdout, and rc/row diffs", () => {
  const repair =
    "the round stands and its blobs stay uncertified; check or rebuild the state store, and a later clean round certifies them";
  const line = (cause: string) => `certified blobs not recorded (${cause}); ${repair}\n`;
  const row: JsonRow = {
    event: "review-round",
    repo: "orchard",
    ref: "github.com/acme/orchard#7",
    result: "clean",
  };
  const writes = ["ledger.jsonl"];
  const stdout = "round: 1/3\naction: review complete\n";
  const mk = (
    cause: string,
    over: Partial<CertifiedBlobsWarningDifference> = {},
  ): CertifiedBlobsWarningDifference => ({
    python: { exit: 0, stdout, stderr: "", rows: [row], writes },
    engine: { exit: 0, stdout, stderr: line(cause), rows: [row], writes },
    oracle: { exit: 0, stdout, stderr: "", writes },
    cause,
    ...over,
  });
  const allowed = [
    "the git range failed",
    "the round's reviews could not be read",
    "the state store cannot be opened",
    "the state store write failed",
    "the state store has a newer or unknown schema",
    "the state store is locked",
    "the state store predates the lineage tables",
    "the state store failed",
    "the clock failed",
    "a changed path is not UTF-8",
    "lineage is off",
  ] as const;
  for (const cause of allowed)
    assert.equal(isCertifiedBlobsWarningException(mk(cause)), true, cause);

  const ok = mk("the git range failed");
  const quietAndBogus = [
    "AO_NO_DAEMON=1 turns lineage off",
    "AO_ENGINE=python turns lineage off",
    "no state store is configured",
    "",
    "the state store read failed",
    "unknown cause",
    "/tmp/leak.db",
  ];
  for (const cause of quietAndBogus)
    assert.equal(isCertifiedBlobsWarningException(mk(cause)), false, `reject cause: ${cause}`);

  const bad: readonly CertifiedBlobsWarningDifference[] = [
    { ...ok, engine: { ...ok.engine, stderr: line("the clock failed") } },
    { ...ok, engine: { ...ok.engine, stderr: line("the git range failed").replace("clean ", "") } },
    { ...ok, engine: { ...ok.engine, stderr: line("the git range failed").slice(0, -1) } },
    { ...ok, engine: { ...ok.engine, stderr: line("the git range failed").repeat(2) } },
    { ...ok, engine: { ...ok.engine, stderr: "", stdout: stdout + line("the git range failed") } },
    { ...ok, engine: { ...ok.engine, exit: 1 } },
    { ...ok, engine: { ...ok.engine, rows: [] } },
    { ...ok, engine: { ...ok.engine, rows: [{ ...row, result: "findings" }] } },
    { ...ok, engine: { ...ok.engine, writes: ["ledger.jsonl", "ledger.jsonl.gates.json"] } },
    { ...ok, engine: { ...ok.engine, files: { "ledger.jsonl.gates.json": "{}" } } },
    { ...ok, engine: { ...ok.engine, forge: "gh pr view" } },
    { ...ok, python: { ...ok.python, stdout: "altered\n" } },
    {
      ...ok,
      python: { ...ok.python, stderr: "warn\n" },
      oracle: { ...ok.oracle, stderr: "warn\n" },
    },
  ];
  for (const item of bad) assert.equal(isCertifiedBlobsWarningException(item), false);
});
