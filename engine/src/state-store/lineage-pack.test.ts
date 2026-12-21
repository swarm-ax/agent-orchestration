import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  computeDepsFingerprint,
  evaluateLineageGuard,
  inferLineage,
  openStateStore,
  recordPrLineage,
  suggestSplitGroups,
} from "./entry.ts";

void test("lineage threshold overrides and allFiles fallback work for docs/IaC PRs", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lineage-pack-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = openStateStore(join(root, "state.sqlite"), { nowMs: 100 });
  t.after(() => store.close());

  recordPrLineage(store, {
    repo: "owner/repo",
    prRef: "pr:doc-1",
    lineageId: "lin-doc",
    depth: 0,
    closedHeadSha: "sha-d1",
    prodFiles: ["docs/guide.md", "infra/main.tf"],
    prodLoc: 100,
    linkedIssues: [],
    nowMs: 1000,
  });
  const matched = inferLineage(store, {
    repo: "owner/repo",
    prRef: "pr:doc-2",
    prodFiles: [],
    allFiles: ["docs/guide.md", "infra/main.tf", "pnpm-lock.yaml"],
    prodLoc: 50,
    linkedIssues: [],
    simplifyRatio: 0.4,
  });
  assert.equal(matched.lineageId, "lin-doc");
  assert.equal(matched.depth, 1);
  assert.equal(matched.similarity, 1);
  assert.equal(matched.resetBySimplification, false);

  assert.deepEqual(
    evaluateLineageGuard({
      depth: 1,
      prodLoc: 300,
      parentProdLoc: 400,
      monolithLoc: 200,
      monolithRatio: 0.6,
      minBlockedDepth: 1,
    }),
    {
      allow: false,
      reason: "lineage-split-required",
      depth: 1,
      prodLoc: 300,
      parentProdLoc: 400,
    },
  );
});

void test("computeDepsFingerprint is deterministic and sensitive to sibling changes", () => {
  const a = computeDepsFingerprint("src/a.ts", { "b.ts": "sha2", "a.ts": "sha1" });
  const b = computeDepsFingerprint("src/a.ts", { "a.ts": "sha1", "b.ts": "sha2" });
  const c = computeDepsFingerprint("src/a.ts", { "a.ts": "sha1", "b.ts": "sha3" });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(a.length, 64);
});

void test("suggestSplitGroups orders files by top-level directory or package prefix", () => {
  assert.deepEqual(
    suggestSplitGroups([
      "packages/ui/src/btn.ts",
      "packages/api/src/routes.ts",
      "engine/src/b.ts",
      "engine/src/a.ts",
      "README.md",
    ]),
    [
      { prefix: ".", files: ["README.md"] },
      { prefix: "engine", files: ["engine/src/a.ts", "engine/src/b.ts"] },
      { prefix: "packages/api", files: ["packages/api/src/routes.ts"] },
      { prefix: "packages/ui", files: ["packages/ui/src/btn.ts"] },
    ],
  );
});
