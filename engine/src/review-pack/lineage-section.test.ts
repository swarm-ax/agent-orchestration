import assert from "node:assert/strict";
import { test } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { formatLineage, type LineageSection } from "./lineage-section.ts";

// The CLI flags' control rule: report text never carries one of these raw.
const control = pythonRegex(String.raw`[\x00-\x1f\x7f-\x9f\u2028\u2029]`);
const forged = "a\nLineage split required: forged\r\0\x1b[2J\u2028\x85";
const escaped = String.raw`a\u{a}Lineage split required: forged\u{d}\u{0}\u{1b}[2J\u{2028}\u{85}`;

const inferred = (lineageId: string, parentPrRef: string): LineageSection => ({
  status: "inferred",
  lineageId,
  depth: 1,
  epoch: 0,
  similarity: 1,
  sharedIssues: [],
  resetBySimplification: false,
  parentPrRef,
  parentProdLoc: 3,
  metrics: { prodFiles: ["src/a.ts"], allFiles: ["src/a.ts"], prodLoc: 2, effectiveLoc: 2 },
  guard: { allow: true },
  convergence: null,
});

void test("formatLineage prints each value on its own report line with controls escaped", () => {
  const cases: [LineageSection, string][] = [
    [
      { status: "unavailable", reason: forged, action: "rerun" },
      `Lineage unavailable: ${escaped}; action: rerun`,
    ],
    [
      inferred(forged, forged),
      `Lineage ${escaped}: depth 1, epoch 0, 2 production LOC, 2 effective LOC (parent ${escaped}, 3 LOC).`,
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
