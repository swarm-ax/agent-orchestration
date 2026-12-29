import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import type { HermeticRange } from "./hermetic-git.ts";
import { collectMetrics, formatLineage, type LineageSection } from "./lineage-section.ts";

// The CLI flags' control rule: report text never carries one of these raw.
const control = pythonRegex(String.raw`[\x00-\x1f\x7f-\x9f\u2028\u2029]`);
const forged = "a\nLineage split required: forged\r\0\x1b[2J\u2028\x85";
const escaped = String.raw`a\u{a}Lineage split required: forged\u{d}\u{0}\u{1b}[2J\u{2028}\u{85}`;

type Inferred = Extract<LineageSection, { status: "inferred" }>;

const inferred = (lineageId: string, parentPrRef: string): Inferred => ({
  status: "inferred",
  lineageId,
  depth: 1,
  epoch: 0,
  version: 2,
  round: 1,
  scopeRatchet: true,
  parentPrRef,
  parentProdLoc: 3,
  metrics: { prodFiles: ["src/a.ts"], allFiles: ["src/a.ts"], prodLoc: 2, effectiveLoc: 2 },
  guard: { allow: true },
  convergence: null,
  split: null,
  carry: null,
});

void test("formatLineage prints each value on its own report line with controls escaped", () => {
  const cases: [LineageSection, string][] = [
    [
      { status: "unavailable", reason: forged, action: "rerun" },
      `Lineage unavailable: ${escaped}; action: rerun`,
    ],
    [
      inferred(forged, forged),
      `Lineage ${escaped}: depth 1, epoch 0, 2 production LOC, 2 effective LOC (parent ${escaped}, 3 LOC); first round v2 r1 with the Scope Ratchet.`,
    ],
  ];
  for (const [section, line] of cases) assert.deepEqual(formatLineage(section), [line]);
});

void test("formatLineage bounds the escaped report line and never cuts an escape", () => {
  const long = "x".repeat(100_000);
  // 2100 ESC characters escape to 12600 characters: the bound applies to the printed line.
  const escapes = "\x1b".repeat(2100);
  const cases: [LineageSection, string][] = [
    [{ status: "unavailable", reason: long, action: "rerun" }, "x…"],
    [inferred(`owner/repo#${long}`, "1"), "x…"],
    [{ status: "unavailable", reason: escapes, action: "rerun" }, String.raw`\u{1b}…`],
    [inferred(escapes, "1"), String.raw`\u{1b}…`],
  ];
  for (const [section, end] of cases) {
    const [line = ""] = formatLineage(section);
    assert.ok(line.length <= 2001 && line.endsWith(end), line.slice(-20));
    assert.ok(!control.test(line));
  }
});

void test("formatLineage lists each suggested split group on its own escaped, bounded line", () => {
  const blocked: Inferred = {
    ...inferred("owner/repo#1", "2"),
    guard: {
      allow: false,
      reason: "lineage-split-required",
      depth: 2,
      prodLoc: 700,
      parentProdLoc: 900,
    },
    convergence: {
      event: "lineage_v3_monolith",
      nextState: "redesign_required",
      action: "redesign-required",
      charge: 1,
      allowSurgicalSlot: false,
      reason: "Lineage v3 monolith requires redesign and decomposition.",
    },
    split: {
      groups: [
        { prefix: forged, files: [`${forged}/a.ts`] },
        { prefix: "src", files: ["src/a.ts", "src/b.ts"] },
        { prefix: "x", files: [`x/${"y".repeat(100_000)}.ts`] },
      ],
      leftOut: [
        { files: 1, reason: forged },
        { files: 4, reason: "in 2 more groups after the first 20" },
      ],
    },
  };
  const lines = formatLineage(blocked);
  assert.equal(lines.length, 7);
  assert.match(lines[1] ?? "", pythonRegex("^Lineage split required: redesign-required "));
  assert.equal(lines[2], `Split group ${escaped}: 1 file (${escaped}/a.ts)`);
  assert.equal(lines[3], "Split group src: 2 files (src/a.ts, src/b.ts)");
  const last = lines[4] ?? "";
  assert.ok(
    last.startsWith("Split group x: 1 file (x/yyy") && last.endsWith("y…"),
    last.slice(-20),
  );
  assert.equal(lines[5], `Split groups leave out 1 file: ${escaped}`);
  assert.equal(lines[6], "Split groups leave out 4 files: in 2 more groups after the first 20");
  for (const line of lines) assert.ok(!control.test(line) && line.length <= 2001);
});

void test("formatLineage reports the certified carry, what it leaves out and why it is unavailable", () => {
  const base = inferred("owner/repo#1", "1");
  const carried = { path: "src/a.ts", donorPrRef: "1", verifiedHeadSha: "b".repeat(40) };
  const leftOut = [{ files: 1, reason: forged }];
  const checked: Inferred = {
    ...base,
    carry: { status: "checked", certified: [carried, carried], leftOut },
  };
  assert.deepEqual(formatLineage(checked).slice(1), [
    "Lineage carry: 2 certified files from earlier reviews; the pack collapses all but high-risk ones",
    `Lineage carry leaves out 1 file: ${escaped}`,
  ]);
  const none: Inferred = { ...base, carry: { status: "checked", certified: [], leftOut: [] } };
  assert.equal(formatLineage(none).length, 1);
  const down: Inferred = {
    ...base,
    carry: { status: "unavailable", reason: forged, action: "rerun" },
  };
  assert.deepEqual(formatLineage(down).slice(1), [
    `Lineage carry unavailable: ${escaped}; action: rerun`,
  ]);
});

const stubRange = (numstat: Uint8Array): HermeticRange => ({
  patch: () => {
    throw new Error("unused");
  },
  numstat: () => numstat,
  trees: () => {
    throw new Error("unused");
  },
  blobsPresent: () => new Set(),
});

void test("collectMetrics matches golden Python vectors for mixed, docs-only, and generated-only numstat inputs, and enforces TS edge guards", () => {
  // Generated once from skills/agent-orchestration/scripts/orch_review_lineage.py (no Python at runtime).
  const mixedNumstat = [
    "1\t0\tREADME.md",
    "-\t-\tassets/logo.bin",
    "2\t0\tdocs/guide.md",
    "1\t0\tpnpm-lock.yaml",
    "0\t3\tsrc/a.py",
    "3\t0\tsrc/b.py",
    "400\t0\tsrc/engine.py",
    "250\t0\tsrc/engine.ts",
    "1\t0\tsrc/gen/vectors.json",
    "0\t5\tsrc/old.py",
    "20\t0\ttests/test_engine.py",
  ].join("\0");
  assert.deepEqual(collectMetrics(stubRange(Buffer.from(`${mixedNumstat}\0`))), {
    prodFiles: [
      "assets/logo.bin",
      "src/a.py",
      "src/b.py",
      "src/engine.py",
      "src/engine.ts",
      "src/gen/vectors.json",
      "src/old.py",
    ],
    allFiles: [
      "README.md",
      "assets/logo.bin",
      "docs/guide.md",
      "src/a.py",
      "src/b.py",
      "src/engine.py",
      "src/engine.ts",
      "src/gen/vectors.json",
      "src/old.py",
      "tests/test_engine.py",
    ],
    prodLoc: 662,
    effectiveLoc: 662,
  });

  // Docs/tests/generated-only range: effectiveLoc falls back to allFiles sum.
  const docsNumstat = ["2\t0\tdocs/guide.md", "1\t0\tgo.sum", "2\t0\ttests/test_engine.py"].join(
    "\0",
  );
  assert.deepEqual(collectMetrics(stubRange(Buffer.from(`${docsNumstat}\0`))), {
    prodFiles: [],
    allFiles: ["docs/guide.md", "tests/test_engine.py"],
    prodLoc: 0,
    effectiveLoc: 4,
  });

  // test_slice3b2_lineage_ratchet.py docs-only + lockfile vector.
  const ratchetDocs = ["3\t0\tdocs/guide.md", "3\t0\tdocs/notes.md", "4\t0\tpnpm-lock.yaml"].join(
    "\0",
  );
  assert.deepEqual(collectMetrics(stubRange(Buffer.from(`${ratchetDocs}\0`))), {
    prodFiles: [],
    allFiles: ["docs/guide.md", "docs/notes.md"],
    prodLoc: 0,
    effectiveLoc: 6,
  });

  // Generated-only diff (all standard generated patterns, case-insensitive).
  const generatedOnly = [
    "1\t0\tgo.sum",
    "1\t0\tpnpm-lock.yaml",
    "1\t0\tCargo.lock",
    "1\t0\tgradle.lockfile",
    "1\t0\tsub/foo.pb.go",
    "1\t0\tsub/foo.generated.ts",
    "1\t0\tassets/bundle.min.js",
    "1\t0\t__snapshots__/ui.SNAP",
  ].join("\0");
  assert.deepEqual(collectMetrics(stubRange(Buffer.from(`${generatedOnly}\0`))), {
    prodFiles: [],
    allFiles: [],
    prodLoc: 0,
    effectiveLoc: 0,
  });

  // Non-prod path classification (docs, tests, __tests__, specs, test_*.py, *_test.*, *.test.*, *.spec.*, .md/.rst/.txt).
  const nonProd = [
    "1\t0\tdoc/a.ts",
    "1\t0\ttests/b.ts",
    "1\t0\tpkg/__tests__/c.ts",
    "1\t0\tspecs/d.yaml",
    "1\t0\tpkg/test_e.py",
    "1\t0\tpkg/f_test.go",
    "1\t0\tpkg/g.test.ts",
    "1\t0\tpkg/h.SPEC.js",
    "1\t0\tnotes.rst",
    "1\t0\tnotes.txt",
    "2\t0\tlib/sub",
  ].join("\0");
  assert.deepEqual(collectMetrics(stubRange(Buffer.from(`${nonProd}\0`))), {
    prodFiles: ["lib/sub"],
    allFiles: [
      "doc/a.ts",
      "lib/sub",
      "notes.rst",
      "notes.txt",
      "pkg/__tests__/c.ts",
      "pkg/f_test.go",
      "pkg/g.test.ts",
      "pkg/h.SPEC.js",
      "pkg/test_e.py",
      "specs/d.yaml",
      "tests/b.ts",
    ],
    prodLoc: 2,
    effectiveLoc: 2,
  });

  // Empty diff, duplicate path summing, and empty path skipping.
  assert.deepEqual(collectMetrics(stubRange(Buffer.alloc(0))), {
    prodFiles: [],
    allFiles: [],
    prodLoc: 0,
    effectiveLoc: 0,
  });
  assert.deepEqual(
    collectMetrics(
      stubRange(Buffer.from(`${["2\t1\tsrc/a.ts", "3\t0\tsrc/a.ts", "1\t1\t"].join("\0")}\0`)),
    ),
    { prodFiles: ["src/a.ts"], allFiles: ["src/a.ts"], prodLoc: 6, effectiveLoc: 6 },
  );

  // Non-UTF-8 path returns undefined instead of merging distinct identities.
  const nonUtf8 = Buffer.concat([
    Buffer.from("1\t0\tsrc/a"),
    Buffer.from([0xff]),
    Buffer.from("\0"),
  ]);
  assert.equal(collectMetrics(stubRange(nonUtf8)), undefined);

  // Malformed records throw.
  const malformed = { message: "malformed git diff --numstat output" };
  assert.throws(() => collectMetrics(stubRange(Buffer.from("1\t0\0"))), malformed);
  assert.throws(() => collectMetrics(stubRange(Buffer.from("x\t0\tsrc/a.ts\0"))), malformed);
});
