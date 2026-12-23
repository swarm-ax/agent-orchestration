// CRA #1329 P1-1: a clean round certifies nothing while an earlier round of the PR keeps blocking
// findings or unexecuted items that no later review resolves, nor while it lists unexecuted items of
// its own.
import assert from "node:assert/strict";
import { test } from "node:test";

import { certifyRound, openFindings, uncertified } from "./entry.ts";
import type { CertifyInput, Row } from "./entry.ts";
import { BASE, CASES, H1, H2, OPTIONS, round, UNEXECUTED } from "./lineage-findings-cases.test.ts";
import { Defer } from "./report-text.ts";

/** The clean round of `rows` (the last) as `certifyRound` sees it. */
const input = (rows: readonly Row[], options = OPTIONS): CertifyInput => ({
  repo: "owner/repo",
  prRef: "7",
  row: rows.at(-1) ?? {},
  outcome: "clean",
  replayed: false,
  rows: rows.map((row, index) => [index, row] as const),
  options,
});

void test("a clean round certifies nothing while an earlier round's findings stay open (CRA P1-1)", () => {
  for (const { name, rows, open, options = OPTIONS } of CASES) {
    assert.deepEqual(
      openFindings(rows, options).map((row) => row.run_id),
      open,
      name,
    );
    const why = open.length > 0 ? "an earlier round's open findings" : undefined;
    assert.equal(uncertified(input(rows, options)), why, name);
  }
});

void test("a round that lists unexecuted items certifies nothing, whatever the value (CRA P1-1)", () => {
  const plain = round("r1", "clean", [BASE, H1]);
  assert.equal(uncertified(input([plain])), undefined);
  for (const unexecuted of UNEXECUTED)
    assert.equal(
      uncertified(input([{ ...plain, unexecuted }])),
      "unexecuted items",
      JSON.stringify(unexecuted),
    );
});

void test("an earlier round the port cannot judge keeps the store closed and warns (CRA P1-1)", () => {
  // Python's str.isprintable decides a non-ASCII item; the port defers, and the round certifies nothing.
  const rows = [
    round("r1", "clean", [BASE, H1], { unexecuted: ["t\u00e9sts"] }),
    round("r2", "clean", [BASE, H2]),
  ];
  assert.throws(() => uncertified(input(rows)), Defer);
  const ports = {
    writer: () => assert.fail("the store opened"),
    observe: () => assert.fail("git ran"),
    nowMs: () => 1,
  };
  assert.deepEqual(certifyRound(input(rows), ports), {
    kind: "warning",
    message:
      "certified blobs not recorded (the round's reviews could not be read); the round stands and its blobs stay uncertified; check or rebuild the state store, and a later clean round certifies them",
  });
});
