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

void test("computeDepsFingerprint matches golden Python vectors for odd names, UTF-16 order, absent base, colon, and SHA-256", () => {
  // Generated once from skills/agent-orchestration/scripts/orch_review_lineage.py (no Python at runtime).
  assert.equal(
    computeDepsFingerprint("solo/only.py", {}),
    "5e661c5531a6d0bfe30006336af876d6cabb055fd94b31278fcf777f2fc8bd95",
  );
  assert.equal(
    computeDepsFingerprint("solo/only.py", {}, "5".repeat(40)),
    "da1698f5c1e3c2a272bc4dfec772b779437854fef14ae6bd4e7dd9de9318431a",
  );
  assert.equal(
    computeDepsFingerprint("newdir/x.py", {}, "<absent>"),
    "ea5d58434136812a79a91635cf0604e6ea0c5e25705d9ce359b86e8011fffac4",
  );
  assert.equal(
    computeDepsFingerprint("\uFEFFtop/x.py", {}, "<absent>"),
    "29e3180a8d1ba3f3bd6d5de54a05d4e69009057a2c1eee2898f1409c37ccc9d3",
  );
  assert.equal(
    computeDepsFingerprint(":notes.py", { "other.py": "7".repeat(40) }, "8".repeat(40)),
    "cb76667c7576e1df5380ff19974a14b3013904289cd4a737e643dfa4769fffdb",
  );

  // UTF-16-BE sort order: surrogate-pair emoji sorts before BMP U+FEFF/U+FF00, matching Python.
  const utf16Siblings: Record<string, string> = {
    "\uff00fullwidth.py": "a".repeat(40),
    "\u{1f600}emoji.py": "b".repeat(40),
    "\ufeffbom.py": "c".repeat(40),
    "z.py": "d".repeat(40),
    ["__proto__"]: "e".repeat(40),
    constructor: "f".repeat(40),
  };
  assert.equal(
    computeDepsFingerprint("dir/target.py", utf16Siblings),
    "5c077571908b6325ebc01bbab1b4a9b79fb647b71243322ee9d482a8ec175a75",
  );
  assert.equal(
    computeDepsFingerprint("dir/target.py", utf16Siblings, "6".repeat(40)),
    "387c6b3ca74055b75fd53fd8b2f1e18ca76c7aa9e8cdbf30756a1fc67c0d3226",
  );

  // SHA-256 repository object IDs (64 hex chars).
  const sha256Siblings = { "a.py": "1".repeat(64), sub: "2".repeat(64) };
  assert.equal(
    computeDepsFingerprint("pkg/target.py", sha256Siblings),
    "f5995b5de9ed61c16fddc6b53b245f6d920411b1f8cdfdbd6f05881c16ec73eb",
  );
  assert.equal(
    computeDepsFingerprint("pkg/target.py", sha256Siblings, "3".repeat(64)),
    "fc78c15c02e9cce1e30b95f4a339c47d036f5756d6edaee58db8e2ba2cb317ca",
  );

  // All 12 odd sibling names whose JSON encoding Python and TS must match byte for byte.
  const oddNames = [
    'quote".py',
    "tab\tname.py",
    "new\nline.py",
    "ctl\u0001.py",
    "sep\u2028.py",
    "emoji\u{1f600}.py",
    "__proto__",
    "constructor",
    "colon:name.py",
    "back\\slash.py",
    "\u00e9.py",
    "\uFEFFbom.py",
  ];
  const oddSiblings = Object.fromEntries(
    oddNames.map((name, index) => [name, (index + 1).toString(16).padStart(40, "0")]),
  );
  assert.equal(
    computeDepsFingerprint("pkg/target.py", oddSiblings, "9".repeat(40)),
    "dfa5033f3964e2d2b9fa7a12a1dacd07e8c486b3772600a65235ad82608df355",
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
