import assert from "node:assert/strict";
import test from "node:test";

import { compareRuns, type Snapshot } from "./case-snapshot.ts";
import { UNREAD, type Entry } from "./tree.ts";

const entry: Entry = {
  kind: "file",
  mode: 0o644,
  digest: "same",
  mtime: 1n,
  ctime: 1n,
  fresh: true,
};
const files = new Map([["file", entry]]);
const clean: Snapshot = {
  started: true,
  overflowed: false,
  bridge: false,
  exit: 0,
  stdout: "",
  stderr: "",
  before: files,
  after: files,
  forge: "",
  ledger: undefined,
};

void test("comparison fails closed on incomplete capture and observes same-byte writes", () => {
  const mutations = [
    [{ started: false }, "process did not complete"],
    [{ overflowed: true }, "process output exceeded the capture limit"],
    [{ stderr: "error: engine failed after writing plan" }, "engine tried to defer after writing"],
    [{ after: new Map([["file", { ...entry, digest: UNREAD }]]) }, "could not snapshot file"],
    [{ before: new Map([["file", { ...entry, digest: UNREAD }]]) }, "could not snapshot file"],
    [
      { after: new Map([["file", { ...entry, kind: "other" as const }]]) },
      "could not snapshot file",
    ],
    [{ after: new Map([["file", { ...entry, kind: "link" as const }]]) }, "file file differs"],
    [{ after: new Map([["file", { ...entry, mtime: 2n }]]) }, "written paths differ"],
  ] as const;
  for (const [patch, expected] of mutations) {
    const [first, retry] = compareRuns(
      "answer",
      [clean, clean],
      [clean, clean],
      [{ ...clean, ...patch }, clean],
    );
    assert.equal(first?.failure, expected);
    assert.equal(retry?.failure, undefined);
  }
});

void test("an incomplete reference fails even when its captured fields match", () => {
  const broken = { ...clean, started: false };
  const good = [clean, clean] as const;
  assert.equal(
    compareRuns("answer", [broken, clean], good, good)[0]?.failure,
    "Python: process did not complete",
  );
  assert.equal(
    compareRuns("answer", good, [broken, clean], good)[0]?.failure,
    "base: process did not complete",
  );
});

void test("a deferral that restores the original bytes still fails on ctime", () => {
  const defer = {
    ...clean,
    exit: 1,
    stderr:
      "error: unsupported\naction: this orch fixture call is not ported to the engine; rerun with AO_ALLOW_PYTHON unset so Python answers\n",
  };
  const restored = { ...defer, after: new Map([["file", { ...entry, ctime: 2n }]]) };
  const python = { ...clean, stdout: "answer" };
  assert.equal(
    compareRuns(
      { exit: 1, reason: "unsupported" },
      [python, python],
      [defer, defer],
      [restored, defer],
    )[0]?.failure,
    "deferral wrote file",
  );
});

void test("a declared difference requires exact replies and effects on both sides", () => {
  const python = { ...clean, stdout: "dispatch\n", ledger: "floor\n" };
  const candidate = { ...clean, exit: 3, stdout: "hold; run orch.py select --ref repaired\n" };
  const oracle = { exit: 0, stdout: python.stdout, stderr: "", ledger: python.ledger, writes: [] };
  const expected = {
    difference: "D-3391-short-ref",
    python: [oracle, oracle],
    candidate: { stdout: candidate.stdout, ledger: undefined },
  } as const;
  const compare = (py: Snapshot, next: Snapshot) =>
    compareRuns(expected, [py, py], [candidate, candidate], [next, next])[0];
  assert.equal(compare(python, candidate)?.difference, expected.difference);
  assert.equal(compare(python, candidate)?.failure, undefined);
  const changed = new Map([["file", { ...entry, ctime: 2n }]]);
  for (const altered of [
    { ...python, exit: 2, stderr: "parse error\n" },
    { ...python, exit: 3, stdout: "earlier hold\n" },
    { ...python, ledger: "floor\nextra\n" },
    { ...python, after: changed },
  ]) {
    assert.notEqual(compare(altered, candidate)?.failure, undefined);
    assert.equal(compare(altered, candidate)?.difference, undefined);
  }
  for (const altered of [
    { ...candidate, after: changed },
    { ...candidate, forge: "unexpected call" },
    { ...candidate, stdout: "hold\n" },
    { ...candidate, stdout: candidate.stdout.replace("repaired", "wrong") },
  ]) {
    assert.notEqual(compare(python, altered)?.failure, undefined);
    assert.equal(compare(python, altered)?.difference, undefined);
  }
});
