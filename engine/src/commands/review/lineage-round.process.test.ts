// Cross-PR lineage in a review round against Python (cases.md "Lineage wiring"): without lineage, or
// at a root, the first round is exactly Python's validate_new_round row; with an inherited depth it
// is Python's row seeded at that depth, and only the first round asks (LW1-LW3). The broken stores
// of LW6b start the PR as Python does, and the same file only warns at a clean round.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { openLineageReader, openStateStore, resolveLineageStart } from "../../state-store/entry.ts";
import type { LineageAccess, LineageStart } from "../../state-store/entry.ts";
import { body, capRecorder, opArb } from "./cap-harness.process.test.ts";
import type { CapState } from "./cap-harness.process.test.ts";
import { certifyRound, validateNewRound } from "./entry.ts";
import type { CapHooks, CertifyPorts, Row } from "./entry.ts";
import { compare, json, sample } from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

const REPAIR =
  "the round stands and its blobs stay uncertified; check or rebuild the state store, and a later clean round certifies them";
const temp = mkdtempSync(join(resolve(tmpdir()), "ao-lineage-round-"));
after(() => rmSync(temp, { recursive: true, force: true }));

// The oracle seeds the inherited depth on the PR's first round (no decision, no numbered round), then
// runs the real validate_new_round; a root or no lineage runs it on the row as given.
const lineageBody = String.raw`
def lineage_round(row, options, coordinates, hooks, start):
    effective = options if hooks["policy"] is None else hooks["policy"]
    try:
        first = not hooks["decision"] and cap.ordinary_rounds(hooks["rounds"], effective) == 0
    except Exception:
        first = False
    if first and start["status"] == "lineage" and start["depth"] >= 1:
        row = {**row, "lineage_depth": start["depth"]}
    return validate_round(row, options, coordinates, hooks)

OPS["lineage"] = lineage_round
`;

let asked = 0;
function localLineage(...args: unknown[]): unknown {
  const [row, options, coordinates, state, start] = args as [Row, Row, Row, CapState, LineageStart];
  const { calls, hooks } = capRecorder(state);
  let reads = 0;
  const port: CapHooks = { ...hooks, lineageStart: () => (reads++, start) };
  const step = validateNewRound(row, options, coordinates, port);
  assert.ok(reads <= 1, "the store is read at most once per round");
  asked += reads;
  if (step.kind === "invalid") return ["invalid", step.message, calls];
  assert.equal(step.start, reads === 1 ? start : undefined);
  return ["cap", step.row, step.seen.rounds, step.seen.decision, step.seen.final, calls];
}

const noLineage = (reason: string, detail: string): LineageStart =>
  ({
    status: "no-lineage",
    reason,
    detail,
    depth: 0,
    version: 1,
    round: 1,
    scopeRatchet: false,
  }) as LineageStart;
const inherited = (depth: number) => ({
  status: "lineage",
  lineageId: `~${"0".repeat(32)}`,
  depth,
  epoch: 0,
  version: depth + 1,
  round: 1,
  scopeRatchet: depth >= 1,
});
const starts: readonly unknown[] = [
  noLineage("daemon-disabled", "AO_NO_DAEMON=1 turns cross-PR lineage off"),
  noLineage("python-engine", "AO_ENGINE=python turns cross-PR lineage off"),
  noLineage("no-state-store", "no state store is configured"),
  noLineage("state-store-error", "reading lineage from the state store failed"),
  inherited(0),
  inherited(1),
  inherited(5),
];
const input = {
  repo: "owner/repo",
  prRef: "7",
  prodFiles: ["src/a.ts"],
  prodLoc: 10,
  linkedIssues: [],
};

/** LW6b: an unreadable store file, and a store whose read throws, as the r1 port resolves them. */
function brokenStarts(): { path: string; starts: LineageStart[] } {
  const path = join(temp, "broken.sqlite");
  writeFileSync(path, "this is not a SQLite database\n".repeat(64));
  const throwing = {
    ok: true,
    store: {
      read: () => {
        throw new Error("database disk image is malformed");
      },
    },
  } as unknown as LineageAccess;
  return {
    path,
    starts: [
      resolveLineageStart(openLineageReader(path, {}), input),
      resolveLineageStart(throwing, input),
    ],
  };
}

void test("the first round is Python's row without lineage or at a root, and seeded at an inherited depth (LW1-LW3, LW6b)", () => {
  const { path, starts: broken } = brokenStarts();
  assert.deepEqual(
    broken.map((start) => [start.status, start.status === "no-lineage" ? start.reason : ""]),
    [
      ["no-lineage", "state-store-unavailable"],
      ["no-lineage", "state-store-error"],
    ],
  );
  const lineage = (op: Op, start: unknown): Op => ["lineage", ...op.slice(1), start];
  const ops = [
    ...sample(opArb, 600, 617_81).flatMap((op) => broken.map((start) => lineage(op, start))),
    ...sample(opArb, 3000, 617_82).map((op, at) => lineage(op, starts[at % starts.length])),
  ].map(json);
  asked = 0;
  compare(ops, { lineage: localLineage }, body + lineageBody, [
    '"lineage_depth":5',
    '"lineage_depth":1',
    "<capAction#",
    "record the complete final range with <retry#",
  ]);
  assert.ok(asked > ops.length / 10, `the first-round port answered ${asked} of ${ops.length}`);
  // LW6b: the same broken store at a later clean round warns, and the file is left as it was.
  const before = readFileSync(path);
  const row = {
    event: "review-round",
    base: "a".repeat(40),
    head: "b".repeat(40),
    dirty: false,
    result: "clean",
  };
  const ports: CertifyPorts = {
    writer: () => ({ ok: true, store: openStateStore(path) }),
    observe: () => [],
    nowMs: () => 1,
  };
  const options = { max_rounds: 3, stop_on_regression: false, after_cap_blocking: [] };
  const round = { repo: "owner/repo", prRef: "7", row, outcome: "clean", replayed: false } as const;
  const outcome = certifyRound({ ...round, rows: [[0, row]], options }, ports);
  assert.deepEqual(outcome, {
    kind: "warning",
    message: `certified blobs not recorded (the state store cannot be opened); ${REPAIR}`,
  });
  assert.deepEqual(readFileSync(path), before);
});
