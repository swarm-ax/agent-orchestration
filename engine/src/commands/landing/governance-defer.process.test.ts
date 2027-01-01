import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { Defer } from "../review/report-text.ts";
import { checkedReviews } from "./entry-p8.ts";
import { UndecidedRequiredChecks } from "./forge/errors.ts";
import { attempts } from "./forge/once-loop.ts";
import { governanceSnapshot, watchInputs } from "./governance.ts";
import { fixture as planFixture } from "./plan-publication-fixture.test.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "governance-defer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, "ledger.jsonl");
  writeFileSync(ledger, "");
  writeFileSync(ledger + ".rollup", "");
  return { root, ledger, reload: governanceSnapshot(ledger, { HOME: root }).reloadUnlocked };
}

for (const source of ["ledger", "inputs"]) {
  void test(source + " journal failures use landing Defer and discard buffered output", (t) => {
    const { root, reload } = fixture(t);
    const fail = source === "ledger" ? reload : () => watchInputs(root, [root], { HOME: root });
    assert.throws(fail, Defer);
    const out: string[] = [];
    assert.throws(
      () =>
        checkedReviews(
          { deferReminder: () => undefined },
          (line) => out.push(line),
          (emit) => {
            emit("buffered");
            fail();
            return 0;
          },
        ),
      Defer,
    );
    assert.deepEqual(out, []);
  });
}

void test("a ledger deferral after a lock wait holds instead of replaying in Python", (t) => {
  const { ledger, reload } = fixture(t);
  let slept = false;
  const ports = {
    context: { env: {} },
    files: { realpath: (path: string) => path, makedirs: () => undefined },
    clock: {
      monotonic: () => 0,
      sleep: () => {
        slept = true;
      },
    },
    locks: { tryLock: () => (slept ? reload() : undefined) },
  };
  const plan = {
    ledger,
    target: "github.com/org/demo#7",
    head: "abc",
    baseRef: "main",
    base: "",
    givenDeadline: 1,
  };
  type Args = Parameters<typeof attempts>;
  assert.throws(
    () => attempts(ports as unknown as Args[0], {}, {} as Args[2], plan as Args[3]),
    UndecidedRequiredChecks,
  );
  assert.ok(slept);
});

for (const file of ["AGENTS.md", ".agents/orchestration.md", "forge.json"])
  void test(`final check compares ${file} by content`, (t) => {
    const fx = planFixture(t);
    mkdirSync(join(fx.repo, ".agents"), { recursive: true });
    const path = join(fx.repo, file);
    const inputs = file === "forge.json" ? [path] : [];
    writeFileSync(path, "original");
    const verify = watchInputs(fx.repo, inputs, fx.env, true);
    verify();
    utimesSync(path, 1, 1);
    verify(true);
    writeFileSync(path, "modified");
    assert.throws(() => verify(true), /landing inputs changed/);
    rmSync(path);
    assert.throws(() => verify(true), /landing inputs changed/);
  });
