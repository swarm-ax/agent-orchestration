import assert from "node:assert/strict";
import { test } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { formatLineage, type LineageSection } from "./lineage-section.ts";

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
