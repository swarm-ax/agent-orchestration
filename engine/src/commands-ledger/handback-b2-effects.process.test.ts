import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import test from "node:test";

import {
  binding,
  done,
  fixtureRoot,
  sandbox,
  selection,
  snapshot,
} from "../../tooling/test-fixtures/handback-b2.fixture.ts";
import { writeOnce } from "../commands/ledger/common.ts";
import { runLedgerMutation } from "../commands/ledger/entry.ts";
import { AppendFailed, withLedgerLock } from "../commands/ledger/store.ts";
import { pythonRegex } from "../parity/regex.ts";
import { withBeforeWrite } from "../slice-router/wrote.ts";
import { handbackSnapshot } from "./handback-attribution.ts";

void test("an unmodelled identity has no completion side effects", (t) => {
  const base = fixtureRoot(t);
  const box = sandbox(base, "ts", {
    rows: [{ ...done, ref_identity: { version: 1, kind: "unverified" } }, selection, binding],
  });
  const before = snapshot(box);
  assert.deepEqual(runLedgerMutation("handback", box.args, box.paths), {
    status: "defer",
    reason: "handback completion has unmodelled item identity",
  });
  assert.deepEqual(snapshot(box), before);
});

for (const edit of ["remove", "replace", "second writer"]) {
  void test(`a ledger change at the writer lock (${edit}) cannot append a stale completion`, (t) => {
    const base = fixtureRoot(t);
    const box = sandbox(base, "ts", { rows: [selection, binding] });
    withLedgerLock(box.ledger, () => undefined);
    const read = handbackSnapshot(box.ledger);
    const target = { ledger: box.ledger, real: box.ledger, rotateAt: 0, check: () => undefined };
    const saved = readFileSync(box.ledger);
    let calls = 0;
    const check = (): boolean => {
      read.check();
      if (++calls === 1) {
        if (edit !== "second writer") rmSync(box.ledger);
        if (edit === "replace") writeFileSync(box.ledger, saved);
        if (edit === "second writer")
          writeFileSync(box.ledger, JSON.stringify(done) + "\n", { flag: "a" });
      }
      return false;
    };
    assert.throws(
      () => writeOnce(target, () => "unexpected\n", box.paths, check),
      pythonRegex("handback ledger changed"),
    );
    assert.equal(calls, 1);
    assert.equal(snapshot(box).rows.length, edit === "remove" ? 0 : edit === "replace" ? 2 : 3);
  });
}

void test("an interrupted append gives the report retry without observing a phantom completion", (t) => {
  const base = fixtureRoot(t);
  const box = sandbox(base, "ts", {
    rows: [selection, binding],
    flags: ["--effective", "p:M@HIGH"],
  });
  const before = readFileSync(box.ledger);
  const result = withBeforeWrite(
    () => {
      throw new AppendFailed("fixture interruption");
    },
    () => runLedgerMutation("handback", box.args, box.paths),
  );
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr, "");
  assert.match(
    result.stdout,
    pythonRegex("action: restore ledger access .* and rerun orch.py log"),
  );
  assert.doesNotMatch(result.stdout, pythonRegex("continue"));
  assert.match(result.stdout, pythonRegex(" --effective p:m@high "));
  assert.deepEqual(readFileSync(box.ledger), before);
});
