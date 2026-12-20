import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { computeGraphDepth, emptyItem, nextClock, PlanCatalog } from "./plan-catalog/entry.ts";

const markdown = [
  "# Example",
  "## Current state",
  "| ID | Item | State |",
  "| --- | --- | --- |",
  "| A | Work | pending |",
  "",
].join("\n");

function planFile(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-ctx-unit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "example.md");
  writeFileSync(path, markdown);
  return { root, path };
}

void test("graph normalizes surrounding whitespace before identifying ready items", () => {
  const clock = nextClock("test", 0);
  const state = {
    A: { ...emptyItem(), fields: { state: { value: "  pending  ", clock } } },
  };
  assert.deepEqual(computeGraphDepth(state).ready, ["A"]);
});

void test("rollback resume uses the verified Markdown snapshot for staging", (t) => {
  const { root, path } = planFile(t);
  let resumeReads: number | undefined;
  const catalog = new PlanCatalog(root, join(root, "catalog.sqlite"), {
    readBytes(file) {
      const bytes = readFileSync(file);
      if (resumeReads !== undefined && ++resumeReads === 2)
        writeFileSync(path, markdown.replace("Work", "Human edit"));
      return bytes;
    },
  });
  t.after(() => catalog.close());
  assert.equal(catalog.sync("example.md").status, "synced");
  const verified = readFileSync(path, "utf8");
  assert.equal(catalog.enterMarkdownRollback("example.md").status, "deferred");
  resumeReads = 0;
  assert.equal(catalog.resumeStructured("example.md").status, "synced");
  assert.equal(resumeReads, 1);
  assert.equal(readFileSync(path, "utf8"), verified);
});
