// CRA #1329 P1-1: a clean round certifies nothing while an earlier round of the PR keeps blocking
// findings or unexecuted items that no later independent review resolves, nor while it lists
// unexecuted items of its own, nor while the port cannot judge a round before it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { certifyRound, openFindings, uncertified } from "./entry.ts";
import type { CertifyInput, Row } from "./entry.ts";
import {
  BASE,
  CASES,
  H1,
  H2,
  independence,
  KEYLESS,
  MALFORMED,
  OPTIONS,
  round,
  UNEXECUTED,
} from "./lineage-findings-cases.test.ts";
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
  for (const { name, rows, open, options = OPTIONS, authors } of CASES) {
    const judged = independence(authors);
    assert.deepEqual(
      openFindings(rows, options, judged).map((row) => row.run_id),
      open,
      name,
    );
    const why = open.length > 0 ? "an earlier round's open findings" : undefined;
    assert.equal(uncertified(input(rows, options), judged), why, name);
  }
});

/** Ports that fail the test if the round gets as far as the store or git. */
const closed = {
  writer: () => assert.fail("the store opened"),
  observe: () => assert.fail("git ran"),
  nowMs: () => 1,
};
/** Ports whose store is not configured, so a round that would certify stops at the store. */
const unstored = {
  ...closed,
  writer: () => ({ ok: false as const, reason: "no-state-store", detail: "" }),
};
const STORELESS = { kind: "skipped", why: "no state store is configured" };
const WARNING =
  "certified blobs not recorded (the round's reviews could not be read); the round stands and its blobs stay uncertified; check or rebuild the state store, and a later clean round certifies them";

void test("only the independence of the resolving runs lets a review resolve a finding (CRA P1-1 F1, F2)", () => {
  const names = [
    "a full clean review that resolves r1 closes it",
    "a non-blocking review of the rebased range resolves r1",
    "a review of the same range that resolves an earlier round's unexecuted items closes them",
    "a clean full review of the same range verifies unexecuted items without --resolves",
  ];
  const resolved = CASES.filter(({ name }) => names.includes(name));
  assert.equal(resolved.length, names.length);
  for (const { name, rows } of resolved) {
    assert.deepEqual(
      openFindings(rows, OPTIONS).map((row) => row.run_id),
      ["r1"],
      name,
    );
    const skipped = { kind: "skipped", why: "an earlier round's open findings" };
    assert.deepEqual(certifyRound(input(rows), closed), skipped, name);
    assert.deepEqual(
      certifyRound(input(rows), { ...closed, independence: () => undefined }),
      skipped,
    );
    const judged = { ...unstored, independence: () => independence() };
    assert.deepEqual(certifyRound(input(rows), judged), STORELESS, name);
    const unread = () => assert.fail("the ledger could not be read");
    assert.deepEqual(
      certifyRound(input(rows), { ...closed, independence: unread }),
      { kind: "warning", message: WARNING },
      name,
    );
  }
});

void test("an earlier round whose shape Python refuses keeps the store closed and warns (CRA P1-1 F3)", () => {
  for (const malformed of [...MALFORMED, KEYLESS]) {
    const rows = [malformed, round("r2", "clean", [BASE, H2])];
    const name = JSON.stringify(malformed);
    assert.throws(() => uncertified(input(rows), independence()), name);
    const ports = { ...closed, independence: () => independence() };
    assert.deepEqual(certifyRound(input(rows), ports), { kind: "warning", message: WARNING }, name);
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
  assert.throws(() => uncertified(input(rows), independence()), Defer);
  const ports = { ...closed, independence: () => independence() };
  assert.deepEqual(certifyRound(input(rows), ports), { kind: "warning", message: WARNING });
});
