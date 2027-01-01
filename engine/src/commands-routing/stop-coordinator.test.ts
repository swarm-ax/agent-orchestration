import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createReadJournal } from "../commands/review/read-journal.ts";
import { stopCoordinator } from "./stop-coordinator.ts";

const plan = (owner: string, target: string): string =>
  `# Plan\n\n## Current state\n\n- Owner thread: ${owner}\n- Reports to: ${target}\n`;

function withPlan(text: string, run: (plansDir: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "stop-coord-"));
  try {
    mkdirSync(join(root, "plans"));
    writeFileSync(join(root, "plans", "a.md"), text);
    run(join(root, "plans"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const ask = (plansDir: string, thread: string, asksUser = false, journal = createReadJournal()) =>
  stopCoordinator(
    { plansDir, queryPlansDir: undefined, journal },
    { cwd: "/", assetsPath: "/assets.yaml", repoRoot: "/repo", env: { T3CODE_THREAD_ID: thread } },
    "t3",
    asksUser,
  );

void test("an id only some Pythons print is left to Python, or to the user", () => {
  const id = "p\u{1fae9}";
  for (const [thread, target] of [
    [id, "coord-1"],
    ["t-1", id],
    ["\ufffd", "coord-1"],
  ] as const)
    withPlan(plan(thread, target), (plansDir) => {
      assert.equal(ask(plansDir, thread, true), undefined);
      assert.throws(() => ask(plansDir, thread), { message: "coordinator thread needs Python" });
    });
  // With no coordinator to name, every Python asks the user.
  withPlan(plan("t-1", "coord-1"), (plansDir) => assert.equal(ask(plansDir, id), undefined));
});

void test("the journal rechecks only the coordinator it answered", () => {
  for (const [thread, unchanged] of [
    ["t-1", false],
    ["t-2", true],
  ] as const)
    withPlan(plan("t-1", "coord-1"), (plansDir) => {
      const journal = createReadJournal();
      assert.equal(ask(plansDir, "t-1", false, journal), "coord-1");
      writeFileSync(join(plansDir, "b.md"), plan(thread, "coord-2"));
      assert.equal(journal.verify(), unchanged);
    });
});
