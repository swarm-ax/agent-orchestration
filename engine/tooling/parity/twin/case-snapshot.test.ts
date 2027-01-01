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
