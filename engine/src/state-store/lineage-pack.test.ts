import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  computeDepsFingerprint,
  evaluateLineageGuard,
  inferLineage,
  isStandardGeneratedFile,
  openStateStore,
  recordPrLineage,
  suggestSplitGroups,
} from "./entry.ts";

void test("lineage threshold overrides and allFiles round-trip work for docs/IaC PRs (F3)", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lineage-pack-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = openStateStore(join(root, "state.sqlite"), { nowMs: 100 });
  t.after(() => store.close());

  const first = inferLineage(store, {
    repo: "owner/repo",
    prRef: "pr:doc-1",
    prodFiles: [],
    allFiles: ["docs/guide.md", "infra/main.tf", "gradle.lockfile"],
    prodLoc: 100,
    linkedIssues: [],
  });
  recordPrLineage(store, {
    repo: "owner/repo",
    prRef: "pr:doc-1",
    lineageId: first.lineageId,
    depth: first.depth,
    closedHeadSha: "sha-d1",
    prodFiles: [],
    allFiles: ["docs/guide.md", "infra/main.tf", "gradle.lockfile"],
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
  assert.equal(matched.lineageId, first.lineageId);
  assert.equal(matched.depth, 1);
  assert.equal(matched.similarity, 1);
  assert.equal(matched.resetBySimplification, false);

  assert.equal(isStandardGeneratedFile("gradle.lockfile"), true);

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

void test("lineage rejects invalid explicit numeric threshold overrides (F1)", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lineage-threshold-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = openStateStore(join(root, "state.sqlite"), { nowMs: 100 });
  t.after(() => store.close());

  for (const badRatio of [Number.NaN, Number.POSITIVE_INFINITY, -0.1, 1.1]) {
    assert.throws(
      () =>
        inferLineage(store, {
          repo: "owner/repo",
          prRef: "pr:bad",
          prodFiles: ["a.ts"],
          prodLoc: 10,
          linkedIssues: [],
          simplifyRatio: badRatio,
        }),
      RangeError,
    );
    assert.throws(
      () => evaluateLineageGuard({ depth: 0, prodLoc: 10, monolithRatio: badRatio }),
      RangeError,
    );
  }
  for (const badInt of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, null as unknown as number]) {
    assert.throws(
      () => evaluateLineageGuard({ depth: 0, prodLoc: 10, monolithLoc: badInt }),
      RangeError,
    );
    assert.throws(
      () => evaluateLineageGuard({ depth: 0, prodLoc: 10, minBlockedDepth: badInt }),
      RangeError,
    );
  }
  for (const badRatio of [null as unknown as number]) {
    assert.throws(
      () => evaluateLineageGuard({ depth: 0, prodLoc: 10, monolithRatio: badRatio }),
      RangeError,
    );
    assert.throws(
      () =>
        inferLineage(store, {
          repo: "owner/repo",
          prRef: "pr:null-ratio",
          prodFiles: ["a.ts"],
          prodLoc: 10,
          linkedIssues: [],
          simplifyRatio: badRatio,
        }),
      RangeError,
    );
  }
});

void test("computeDepsFingerprint is deterministic and sensitive to sibling changes (F5)", () => {
  const nfc = "caf\u00e9.ts";
  const nfd = "cafe\u0301.ts";
  const a = computeDepsFingerprint("src/a.ts", { "b.ts": "sha2", "a.ts": "sha1" });
  const b = computeDepsFingerprint("src/a.ts", { "a.ts": "sha1", "b.ts": "sha2" });
  const c = computeDepsFingerprint("src/a.ts", { "a.ts": "sha1", "b.ts": "sha3" });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(a.length, 64);

  const u1 = computeDepsFingerprint("src/a.ts", { [nfc]: "s1", [nfd]: "s2" });
  const u2 = computeDepsFingerprint("src/a.ts", { [nfd]: "s2", [nfc]: "s1" });
  assert.equal(u1, u2);
});

void test("computeDepsFingerprint matches shared Python/TS golden vectors and base tree OID", () => {
  const siblings = {
    sub: "2222222222222222222222222222222222222222",
    "sibling_a.py": "1111111111111111111111111111111111111111",
  };
  assert.equal(
    computeDepsFingerprint("pkg/target.py", siblings),
    "cb8847c49bd96efc50ee30b0f93aea04e45b18d141c7e1f6c96b2dbeee55915e",
  );
  assert.equal(
    computeDepsFingerprint("pkg/target.py", siblings, "3333333333333333333333333333333333333333"),
    "d35526ec8bf0d167975cbc17f5f340e811761a78628dae108277903f3fd8178d",
  );
  const changedSubdir = { ...siblings, sub: "4444444444444444444444444444444444444444" };
  assert.notEqual(
    computeDepsFingerprint("pkg/target.py", siblings),
    computeDepsFingerprint("pkg/target.py", changedSubdir),
  );
});

void test("suggestSplitGroups groups every checkout path and skips only traversal paths (F5, F6)", () => {
  const nfc = "caf\u00e9.ts";
  const nfd = "cafe\u0301.ts";
  assert.deepEqual(
    suggestSplitGroups([
      "packages/ui/src/btn.ts",
      "packages/api/src/routes.ts",
      "engine/src/b.ts",
      "engine/src/a.ts",
      "README.md",
      "../outside.ts",
      "apps/../src/a.ts",
      "/abs/path.ts",
      "win\\path.ts",
      "C:/repo/file.ts",
      "a/./b.ts",
      "a//b.ts",
      "dir/",
      "",
      ".git/config",
      "x/.Git/y.ts",
      "x/.GIT",
      ".github/workflows/a.yml",
      ".gitignore",
      "a.git/b.ts",
      "x/.gitkeep",
    ]),
    [
      { prefix: ".", files: [".gitignore", "README.md", "win\\path.ts"] },
      { prefix: ".github", files: [".github/workflows/a.yml"] },
      { prefix: "C:", files: ["C:/repo/file.ts"] },
      { prefix: "a.git", files: ["a.git/b.ts"] },
      { prefix: "engine", files: ["engine/src/a.ts", "engine/src/b.ts"] },
      { prefix: "packages/api", files: ["packages/api/src/routes.ts"] },
      { prefix: "packages/ui", files: ["packages/ui/src/btn.ts"] },
      { prefix: "x", files: ["x/.gitkeep"] },
    ],
  );
  assert.deepEqual(suggestSplitGroups([nfd, nfc]), suggestSplitGroups([nfc, nfd]));
});
