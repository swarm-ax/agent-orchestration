import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { ledgerEntries } from "../commands/review/ledger-read.ts";
import { parseYaml } from "../core/yaml.ts";
import { parseTable } from "../plan-catalog/boundary.ts";
import {
  assertHandled,
  paths,
  sandbox,
  startWriter,
  TIMEOUT,
  type Resource,
} from "./concurrency-recovery-fixture.process.test.ts";
import { writeResource } from "./concurrency-recovery-writer.test.ts";

const PLAN = `# Fixture plan

## Current state
Prose to preserve.

| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| a | Seed item | pending |  | no |  |  |  |  |
`;
const ASSETS = "version: 1\nproviders:\n";
const TELEMETRY = "preferences:\n  ledger:\n    usage_enabled: true\n";
function planItems(path: string) {
  const table = parseTable(fs.readFileSync(path));
  assert.ok(table);
  const item = table.columns.findIndex((column) => column.key === "item");
  assert.ok(item >= 0);
  return [...table.rows.values()].map((cells) => cells[item]?.trim());
}

async function compete(t: TestContext, root: string, resource: Resource) {
  const target = paths(root);
  const path = target[resource];
  const initial = fs.readFileSync(path, "utf8");
  const first = startWriter(t, root, resource, "first");
  assert.equal(await first.next(), "parked", resource);
  const second = startWriter(t, root, resource, "second");
  // Observe SQLite's actual busy response in the second handler, then let its real retry continue.
  assert.equal(await second.next(), "blocked", resource);
  assert.equal(fs.readFileSync(path, "utf8"), initial);
  first.release();
  return Promise.all([first.finish(), second.finish()]);
}

async function storageBoundaries(): Promise<void> {
  await test(
    "ledger writers wait at the append boundary and deduplicate under the lock",
    { timeout: TIMEOUT },
    async (t) => {
      const root = sandbox(t);
      const { ledger } = paths(root);
      fs.writeFileSync(ledger, "");
      assert.deepEqual(await compete(t, root, "ledger"), [true, false]);
      assert.deepEqual(
        ledgerEntries(ledger, { strict: true }).map(([, entry]) => entry.get("ref")),
        ["shared"],
      );
    },
  );
  await test(
    "manual usage writers wait at the single-ledger append boundary and record a run once",
    { timeout: TIMEOUT },
    async (t) => {
      const root = sandbox(t);
      const { assets, ledger } = paths(root);
      fs.writeFileSync(assets, TELEMETRY);
      fs.writeFileSync(ledger, "");
      const [first, second] = await compete(t, root, "usage");
      assertHandled(first, "ok: usage recorded\n");
      assertHandled(second, "ok: usage already recorded\n");
      const entries = ledgerEntries(ledger, { strict: true });
      const key = createHash("sha256").update('["manual", "once"]').digest("hex");
      assert.deepEqual(
        entries.map(([, entry]) => [entry.get("event"), entry.get("run_key")]),
        [["usage", key]],
      );
    },
  );
  await test("split-layout usage is delegated before either ledger is written", (t) => {
    const root = sandbox(t);
    const { assets } = paths(root);
    // checkUsageLedger in usage-config.ts defers on layout; appendUsage in usage-store.ts uses
    // withLedgerLock(real) on the main ledger. TS has no split usage writer to interleave.
    fs.writeFileSync(assets, TELEMETRY + "    layout: split\n");
    assert.deepEqual(writeResource(root, "usage", "standalone"), {
      status: "defer",
      reason: "other ledger preferences change what is written",
    });
    assert.deepEqual(fs.readdirSync(root), ["assets.yaml"]);
  });
  await test(
    "item writers wait at plan replacement and keep both items",
    { timeout: TIMEOUT },
    async (t) => {
      const root = sandbox(t);
      const { plan } = paths(root);
      fs.mkdirSync(join(root, "plans"));
      fs.writeFileSync(plan, PLAN);
      for (const result of await compete(t, root, "plan")) assertHandled(result);
      assert.deepEqual(planItems(plan), ["Seed item", "first", "second"]);
    },
  );
  await test(
    "status writers wait at assets replacement and keep both statuses",
    { timeout: TIMEOUT },
    async (t) => {
      const root = sandbox(t);
      const { assets } = paths(root);
      fs.writeFileSync(assets, ASSETS);
      const [first, second] = await compete(t, root, "assets");
      assertHandled(first, "ok: first: low\n");
      assertHandled(second, "ok: second: low\n");
      const parsed = parseYaml(fs.readFileSync(assets, "utf8"));
      assert.ok(parsed instanceof Map);
      assert.deepEqual(parsed.get("providers"), [
        new Map([
          ["id", "first"],
          ["status", "low"],
        ]),
        new Map([
          ["id", "second"],
          ["status", "low"],
        ]),
      ]);
    },
  );
}

async function proseSave(): Promise<void> {
  await test(
    "item rejects a prose-only atomic save after staging, preserving the editor's bytes",
    { timeout: TIMEOUT },
    async (t) => {
      const root = sandbox(t);
      const { plan } = paths(root);
      const folder = join(root, "plans");
      fs.mkdirSync(folder);
      fs.writeFileSync(plan, PLAN);
      const child = startWriter(t, root, "plan", "first");
      assert.equal(await child.next(), "parked");
      assert.equal(fs.readFileSync(plan, "utf8"), PLAN);
      const editor = join(root, "editor-save.md");
      const saved = PLAN.replace("Prose to preserve.", "New prose.\nAnother line.");
      fs.writeFileSync(editor, saved);
      fs.renameSync(editor, plan);
      child.release();
      // runPlansItem -> editPlan -> replaceChecked compares the entire snapshot and throws.
      // The TS handler defers here; there is no native prose-only rebase in this path.
      assert.deepEqual(await child.finish(), {
        status: "defer",
        reason: "handler failed: Markdown changed before projection replace",
      });
      assert.equal(fs.readFileSync(plan, "utf8"), saved);
      assert.deepEqual(
        fs.readdirSync(folder).filter((name) => name.startsWith(".orch-plan-")),
        [],
      );
      assertHandled(writeResource(root, "plan", "first-retry"));
      assert.deepEqual(planItems(plan), ["Seed item", "first-retry"]);
      assert.ok(fs.readFileSync(plan, "utf8").includes("New prose.\nAnother line."));
    },
  );
}

await proseSave();
await storageBoundaries();
