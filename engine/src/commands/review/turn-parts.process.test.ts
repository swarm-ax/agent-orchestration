// Differential test against the Python oracle for the parts of a reviewer turn: _rebase_review_range,
// orch_gate_identity_runs historical/legacy_keys, _round_evidence and _moved_review.
import { test } from "node:test";

import fc from "fast-check";

import { historical, legacyKeys, movedReview, rebaseReviewRange, roundEvidence } from "./entry.ts";
import type { Row } from "./entry.ts";
import {
  A,
  B,
  C,
  D,
  compare,
  json,
  peerSlots,
  rebaseValue,
  recordArb,
  rowArb,
  runId,
  sample,
  variant,
} from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

const body = String.raw`
def rebase(value, row, earlier, flag):
    try:
        return ["range", rounds._rebase_review_range(core, value, row, earlier, flag=flag)]
    except ValueError as exc:
        return ["invalid", str(exc)]

def moved(peers, record):
    found = rounds._moved_review(core, {(ref, run): row for ref, run, row in peers}, record, {})
    return None if found is None else list(found)

def historical(rows, use, candidate):
    pairs = orch._runs.historical([tuple(pair) for pair in rows],
                                  evidence=rounds._round_evidence if use else None, candidate=candidate)
    return [list(pair) for pair in pairs]

OPS = {
    "rebase": rebase,
    "historical": historical,
    "legacy": lambda rows: orch._runs.legacy_keys(rows),
    "evidence": lambda row: rounds._round_evidence(row),
    "moved": moved,
}
`;

const peers = (value: unknown) =>
  (value as [unknown, string | null, Row][]).map(
    ([ref, run, row]) => [ref, run ?? undefined, row] as const,
  );
const LOCAL: Record<string, (...args: unknown[]) => unknown> = {
  rebase: (value, row, earlier, flag) => {
    const range = rebaseReviewRange(value as string, row as Row, earlier as Row[], flag as string);
    return typeof range === "string" ? ["invalid", range] : ["range", range];
  },
  historical: (rows, use, candidate) =>
    historical(rows as [unknown, Row][], {
      candidate,
      ...(use === true ? { evidence: roundEvidence } : {}),
    }),
  legacy: (rows) => Object.fromEntries(legacyKeys(rows as Row[])),
  evidence: (row) => roundEvidence(row as Row),
  moved: (slots, record) =>
    movedReview(peers(slots), record as Row, (_row, admitted) => admitted) ?? null,
};

const historyRow = fc.record(
  {
    event: fc.constantFrom("review-round", "complete"),
    run_id: runId,
    worker_run: fc.constantFrom("r1", "r%31", "w%2F1"),
    exact_run: fc.constantFrom(true, false, 1),
    head: fc.constantFrom(A, B),
    resolves: fc.constantFrom(["r1", 3], ["r%31"], "r1"),
  },
  { requiredKeys: ["run_id"] },
);
const rangeRow = fc.record(
  { head: fc.constantFrom(B, C), base: fc.constantFrom(A, D) },
  { requiredKeys: [] },
);

function boundaries(): Op[] {
  const review = (run: string, head: string, exact = false) => ({
    event: "review-round",
    run_id: run,
    head,
    ...(exact ? { exact_run: true } : {}),
  });
  const folded = [
    { head: C, base: true },
    { head: C, base: 1 },
  ];
  return [
    ["rebase", C, { head: C, base: A }, [], "--rebase-from"],
    ["rebase", C, { head: B, base: A }, folded, "--rebase-from"],
    ["rebase", C, { head: B, base: A }, [{ head: C, base: [D] }], "--rebase-from"],
    ["rebase", C, { head: B }, [{ head: C, base: D }], "--rebase-from"],
    ["rebase", C, { base: A }, [], "--rebase-from"],
    ["legacy", [{ run_id: "a%2Fb" }, { run_id: "a/b", exact_run: true }, { worker_run: "c%2Fd" }]],
    [
      "historical",
      [
        [1, review("a/b", A)],
        [2, review("a%2Fb", B, true)],
      ],
      true,
      null,
    ],
    [
      "historical",
      [
        [1, review("a/b", A)],
        [2, review("a%2Fb", A, true)],
      ],
      true,
      null,
    ],
  ];
}

void test("rebase ranges, legacy runs and moved turns match the Python oracle", () => {
  const movedArb = recordArb.chain((record) =>
    fc.tuple(fc.array(fc.oneof(rowArb, variant(record)), { maxLength: 4 }), fc.constant(record)),
  );
  const historyArb = fc.tuple(
    fc.array(historyRow, { maxLength: 5 }),
    fc.boolean(),
    fc.constantFrom(null, "r1", "r%31", 0),
  );
  const flag = fc.constantFrom("--rebase-from", "--merge-from");
  const rebaseArb = fc.tuple(rebaseValue, rangeRow, fc.array(rowArb, { maxLength: 4 }), flag);
  const ops = [
    ...boundaries(),
    ...sample(rebaseArb, 2000, 617_42).map(([value, row, earlier, name]): Op => [
      "rebase",
      value,
      row,
      earlier,
      name,
    ]),
    ...sample(historyArb, 1500, 617_43).map(([rows, use, candidate]): Op => [
      "historical",
      rows.map((row, at) => [at, row]),
      use,
      candidate,
    ]),
    ...sample(fc.array(historyRow, { maxLength: 5 }), 800, 617_44).map((rows): Op => [
      "legacy",
      rows,
    ]),
    ...sample(rowArb, 500, 617_45).map((row): Op => ["evidence", row]),
    ...sample(movedArb, 2000, 617_46).map(([rows, record]): Op => [
      "moved",
      peerSlots(rows),
      record,
    ]),
  ].map(json);
  compare(ops, LOCAL, body, [
    "pass a distinct full old head SHA or OLD_BASE..OLD_HEAD with --merge-from",
    "pass the earlier reviewed OLD_BASE..OLD_HEAD with --rebase-from",
    '["ok",["range",{"scope":"range-diff","old_base":true',
    '["ok",[[0,{"event":"review-round","run_id":"r%31"',
    '["ok",{"r1":"r%31"}]',
    '["ok",["r%31",{',
    '["crash","KeyError"]',
    '["crash","TypeError"]',
  ]);
});
