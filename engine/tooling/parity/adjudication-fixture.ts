// Adjudicated review ledgers, each identified by `orch.py`, for the differential tests.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";

import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import { createBox, type Box } from "./select-journal-fixture.ts";

export type Row = Record<string, unknown>;
const scripts = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts");

/** Runs `code` in a Python that imports the skill's scripts, with `input` as JSON on stdin. */
export function python(code: string, input: unknown, env?: NodeJS.ProcessEnv): unknown {
  const prelude = `import json,sys; sys.path.insert(0, ${JSON.stringify(scripts)}); given=json.load(sys.stdin)\n`;
  const done = spawnSync("python3", ["-B", "-c", prelude + code], {
    input: JSON.stringify(input),
    encoding: "utf8",
    env: env ?? { PATH: process.env.PATH },
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(done.status, 0, done.stderr);
  return JSON.parse(done.stdout) as unknown;
}

export const round = (run: string, extra: Row = {}): Row => ({
  event: "review-round",
  ts: "2026-03-01T10:00:00+00:00",
  repo: "orchard",
  ref: "item-7",
  run_id: run,
  ref_identity: { version: 1, kind: "local", namespace: "orchard", local_id: "item-7" },
  result: "findings",
  finding_classes: { "regression-vs-base": 1, security: 1, "false-pass": 1 },
  items: [
    { finding_id: "F1", original_class: "regression-vs-base", original_reach: "real" },
    { finding_id: "F2", original_class: "security", original_reach: "real" },
    { finding_id: "F3", original_class: "false-pass", original_reach: "real" },
    { finding_id: "F4", original_class: "ci-fail", original_reach: "ci" },
  ],
  head: "a".repeat(40),
  ...extra,
});

/** One disposition of `of`, identified by Python. */
function disposition(of: Row, finding: string, extra: Row = {}): Row {
  const item = (of.items as Row[]).find((entry) => entry.finding_id === finding) ?? {};
  const data: Row = {
    ...item,
    finding_id: finding,
    repo: of.repo,
    ref: of.ref,
    round_run_id: of.run_id,
    actor_run_id: of.run_id,
    actor_model: "claude-opus-5-5",
    actor_role: "orchestrator",
    fencing_token: of.head ?? of.run_id,
    adjudicated_class: "accepted-risk",
    reason_code: "unreachable_guard",
    evidence_ref: "src/orchard.py:12",
    note: "guard rejects this input",
    ...extra,
  };
  const id = python("import orch_review_adjudicate as a; print(json.dumps(a.identifier(*given)))", [
    data,
    of,
  ]) as string;
  return { ...data, adjudication_id: id };
}

const event = (data: unknown): Row => ({
  schema: 1,
  event: "ReviewFindingAdjudicated",
  ts: "2026-03-01T10:00:01+00:00",
  data,
});
const ids = (...all: Row[]): unknown[] => all.map((data) => data.adjudication_id);

export type Ledger = { rounds: Row[]; events: Row[] };

/** `count` rounds of the item; the first carries the dispositions of `picked`. */
function ledger(
  count: number,
  picked: readonly (readonly [string, Row])[],
  change: (first: Row, data: Row[]) => Partial<Ledger> | undefined = () => undefined,
  extra: Row = {},
): Ledger {
  const plain = round("run-00", extra);
  const data = picked.map(([finding, more]) => disposition(plain, finding, more));
  const first = { ...plain, adjudication_ids: ids(...data) };
  const rounds = [first, ...Array.from({ length: count - 1 }, (_, at) => round(`run-${at + 1}0`))];
  return { rounds, events: data.map(event), ...change(first, data) };
}

const ONE = [["F1", {}]] as const;
const SEVERAL = [
  ["F1", {}],
  ["F2", { adjudicated_class: "follow-up" }],
] as const;
const NOTE = 'na\u00efve "quoted" \\ back\u0001\t\n\u007f \u2028 \ufffd \ud83c\udf4e \ud800';

const only = (first: Row, data: Row[], rounds: Row[] = [first]): Ledger => ({
  rounds,
  events: data.map(event),
});
const one = (data: Row[]): Row => {
  assert.ok(data[0]);
  return data[0];
};

/** Ledgers Python accepts. */
export const ACCEPTED: Record<string, Ledger> = {
  "one accepted risk": ledger(1, ONE),
  "accepted risk and follow-up beside a false pass": ledger(1, SEVERAL),
  "unicode, quotes and control characters": ledger(1, [["F1", { note: NOTE }]]),
  "a round without a head": ledger(1, ONE, undefined, { head: null }),
  "extra data keys": ledger(1, [["F1", { "z\ud83c\udf4e": "1", "z\uffff": "2" }]]),
};

/** Ledgers Python refuses, or cannot read. */
export const REFUSED: Record<string, Ledger> = {
  "a tampered hash": ledger(1, ONE, (first, data) =>
    only(first, [{ ...one(data), note: "changed" }]),
  ),
  "another round": ledger(1, ONE, (first, data) => only({ ...first, run_id: "run-99" }, data)),
  "another fencing token": ledger(1, ONE, (first, data) =>
    only({ ...first, head: "b".repeat(40) }, data),
  ),
  "another actor role": ledger(1, [["F1", { actor_role: "implementer" }]]),
  "a ci failure": ledger(1, [["F4", {}]]),
  "a hard adjudicated class": ledger(1, [["F1", { adjudicated_class: "security" }]]),
  "a repeated finding": ledger(1, [
    ["F1", {}],
    ["F1", { note: "again" }],
  ]),
  "no items": ledger(1, ONE, (first, data) => {
    const { items: _, ...bare } = first;
    return only(bare, data);
  }),
  "a finding the round lacks": ledger(1, ONE, (first, data) =>
    only({ ...first, items: (first.items as Row[]).slice(1) }, data),
  ),
  "ids that are no list": ledger(1, ONE, (first, data) =>
    only({ ...first, adjudication_ids: "x" }, data),
  ),
  "a missing event": ledger(1, ONE, (first) => only(first, [])),
  "injected dispositions": ledger(1, ONE, (first, data) =>
    only({ ...first, _adjudications: data }, data),
  ),
  "a data value that is no string": ledger(1, ONE, (first, data) =>
    only(first, [...data, { adjudication_id: "other", count: 1 }]),
  ),
  "a float data value": ledger(1, ONE, (first, data) =>
    only(first, [...data, { adjudication_id: "other", count: 1.5 }]),
  ),
  "data that is no object": ledger(1, ONE, (first) => ({
    rounds: [first],
    events: [event("text")],
  })),
};

export const ATTACH = `
import orch, pathlib
path, rows = given
try:
    out = orch._sibling_module("orch_review_adjudicate").attach(orch, path, rows)
    print(json.dumps({"linked": [row.get("_adjudications") for row in out]}))
except ValueError as error:
    print(json.dumps({"message": str(error)}))
except KeyError:
    print(json.dumps({"crash": True}))
`;

const text = (rows: readonly Row[]): string =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");

export const boxed = <T>(given: Ledger, run: (box: Box) => T): T => {
  const box = createBox({ rawLedger: text([...given.rounds, ...given.events]) });
  try {
    return run(box);
  } finally {
    rmSync(box.root, { recursive: true, force: true, maxRetries: 3 });
  }
};
