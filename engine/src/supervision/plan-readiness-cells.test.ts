// Exhaustive Python str.strip() vs JS trim() differential tests for #2768.
// Compares `trimNoBom` (the shared Unicode Python str.strip() helper already in plan-catalog)
// against Python's `str.isspace()` across all 0..0x10FFFF code points in ONE Python call,
// then verifies concrete cases against the real `orch.py item ready --json` CLI across After,
// ID, and State columns (canonical `ID | Item` and legacy `Item | What` tables).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

import { pyLinesOf } from "../plan-catalog/boundary.ts";
import { trimNoBom } from "../plan-catalog/queries.ts";
import { indexPlans, readyItemIds, readPlans } from "./entry.ts";

const HOUR_AGO = new Date(Date.now() - 3_600_000);
const ORCH_PY = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");

function withDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "orch-readiness-cells-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writePlan(dir: string, name: string, text: string): void {
  const path = join(dir, name);
  writeFileSync(path, text);
  utimesSync(path, HOUR_AGO, HOUR_AGO);
}

function orchReady(dir: string, planName: string): string[] {
  const py = spawnSync(
    "python3",
    ["-I", ORCH_PY, "item", "ready", planName, "--plans-dir", dir, "--json"],
    { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: dir, _AO_HANDED_OFF: "1" } },
  );
  assert.equal(py.status, 0, `orch.py failed for ${planName}: ${py.stderr}`);
  return (JSON.parse(py.stdout) as { data: { ready: { id: string }[] } }).data.ready.map(
    (r) => r.id,
  );
}

function tsReady(dir: string): string[] {
  const indexed = indexPlans(dir, { maxChars: 200, home: dir });
  const direct = readPlans(dir, 200, dir);
  assert.deepEqual(indexed.plans, direct.plans, "indexPlans and readPlans must agree");
  const plan = indexed.plans[0];
  return plan === undefined ? [] : readyItemIds(plan);
}

function canonicalPlan(aAfter: string, bId: string, bState: string, aState = "pending"): string {
  return [
    "# cells",
    "",
    "## Current state",
    "",
    "- Owner thread: owner-a",
    "",
    "### Items",
    "| ID | Item | State | Needs owner | After | Threads |",
    "| --- | --- | --- | --- | --- | --- |",
    `| A | target | ${aState} | no | ${aAfter} | |`,
    `| ${bId} | dep b | ${bState} | no | | |`,
    "",
  ].join("\n");
}

function legacyPlan(aAfter: string, bId: string, bState: string, aState = "pending"): string {
  return [
    "# legacy",
    "",
    "## Current state",
    "",
    "- Owner thread: owner-a",
    "",
    "### Items",
    "| Item | What | State | Needs owner | After | Threads |",
    "| --- | --- | --- | --- | --- | --- |",
    `| A | target | ${aState} | no | ${aAfter} | |`,
    `| ${bId} | dep b | ${bState} | no | | |`,
    "",
  ].join("\n");
}

void test("single-pass 0..0x10FFFF Python str.strip() differential matches trimNoBom", () => {
  const py = spawnSync(
    "python3",
    ["-c", "import json; print(json.dumps([c for c in range(0x110000) if chr(c).strip() == '']))"],
    { encoding: "utf8" },
  );
  assert.equal(py.status, 0, py.stderr);
  const pySpaces = new Set(JSON.parse(py.stdout) as number[]);
  const mismatches: string[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp += 1) {
    const ch = String.fromCodePoint(cp);
    const tsStripped = trimNoBom(`${ch}x${ch}`) === "x";
    if (tsStripped !== pySpaces.has(cp)) {
      mismatches.push(`U+${cp.toString(16).toUpperCase().padStart(4, "0")}`);
    }
  }
  assert.deepEqual(mismatches, []);
});

void test("concrete #2768 cases match real orch.py item ready --json across After, ID, and State", () => {
  const cases: [string, string, string[]][] = [
    ["after-trail-feff", canonicalPlan("B\uFEFF", "B", "merged"), []],
    ["after-lead-feff", canonicalPlan("\uFEFFB", "B", "merged"), []],
    ["after-nbsp", canonicalPlan("B\u00A0", "B", "merged"), ["A"]],
    ["after-em-space", canonicalPlan("B\u2003", "B", "merged"), ["A"]],
    ["after-u0085", canonicalPlan("B\u0085", "B", "merged"), ["A"]],
    ["after-u001f", canonicalPlan("B\u001F", "B", "merged"), ["A"]],
    ["after-u200b", canonicalPlan("B\u200B", "B", "merged"), []],
    ["after-u180e", canonicalPlan("B\u180E", "B", "merged"), []],
    ["id-trail-feff", canonicalPlan("B", "B\uFEFF", "merged"), []],
    ["id-lead-feff", canonicalPlan("B", "\uFEFFB", "merged"), []],
    ["state-lead-feff-merged", canonicalPlan("B", "B", "\uFEFFmerged"), []],
    ["state-lead-feff-pending", canonicalPlan("B", "B", "merged", "\uFEFFpending"), []],
    ["legacy-after-feff", legacyPlan("B\uFEFF", "B", "merged"), []],
    ["legacy-id-trail-feff", legacyPlan("B", "B\uFEFF", "merged"), []],
    ["legacy-id-lead-feff", legacyPlan("B", "\uFEFFB", "merged"), []],
    ["legacy-state-feff-merged", legacyPlan("B", "B", "\uFEFFmerged"), []],
    ["legacy-state-feff-pending", legacyPlan("B", "B", "merged", "\uFEFFpending"), []],
  ];
  for (const [name, text, expected] of cases) {
    withDir((dir) => {
      writePlan(dir, "cells.md", text);
      const py = orchReady(dir, "cells.md");
      assert.deepEqual(py, expected, `orch.py for ${name}`);
      assert.deepEqual(tsReady(dir), py, `TS vs orch.py for ${name}`);
    });
  }
});

void test("concrete #2768 cases: After B,\\uFEFFC and ID B vs B\\uFEFF non-collision", () => {
  withDir((dir) => {
    writePlan(
      dir,
      "multi.md",
      [
        "# multi",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "### Items",
        "| ID | Item | State | Needs owner | After | Threads |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | target | pending | no | B,\uFEFFC | |",
        "| B | dep b | merged | no | | |",
        "| C | dep c | merged | no | | |",
        "",
      ].join("\n"),
    );
    const py = orchReady(dir, "multi.md");
    assert.deepEqual(py, []);
    assert.deepEqual(tsReady(dir), py);
  });

  withDir((dir) => {
    writePlan(
      dir,
      "collide.md",
      [
        "# collide",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "### Items",
        "| ID | Item | State | Needs owner | After | Threads |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | target | pending | no | B | |",
        "| B | real b | merged | no | | |",
        "| B\uFEFF | fake b | pending | no | | |",
        "",
      ].join("\n"),
    );
    const py = orchReady(dir, "collide.md");
    assert.deepEqual(py, ["A"]);
    assert.deepEqual(tsReady(dir), py);
  });
});

void test("ROW_FEFF: row, header, and separator edges use Python str.strip() semantics", () => {
  const cases: [string, string][] = [
    [
      "trail-feff-on-b",
      [
        "# row",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "### Items",
        "| ID | Item | State | Needs owner | After | Threads |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | target | pending | no | B | |",
        "| B | dep b | merged | no | | |\uFEFF",
        "",
      ].join("\n"),
    ],
    [
      "lead-feff-on-b",
      [
        "# row",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "### Items",
        "| ID | Item | State | Needs owner | After | Threads |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | target | pending | no | B | |",
        "\uFEFF| B | dep b | merged | no | | |",
        "",
      ].join("\n"),
    ],
    [
      "lead-u0085-on-b",
      [
        "# row",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "### Items",
        "| ID | Item | State | Needs owner | After | Threads |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | target | pending | no | B | |",
        "\u0085| B | dep b | merged | no | | |",
        "",
      ].join("\n"),
    ],
    [
      "lead-u001f-on-b",
      [
        "# row",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "### Items",
        "| ID | Item | State | Needs owner | After | Threads |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | target | pending | no | B | |",
        "\u001F| B | dep b | merged | no | | |",
        "",
      ].join("\n"),
    ],
    [
      "legacy-trail-feff-on-b",
      [
        "# legacy-row",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "### Items",
        "| Item | What | State | Needs owner | After | Threads |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | target | pending | no | B | |",
        "| B | dep b | merged | no | | |\uFEFF",
        "",
      ].join("\n"),
    ],
  ];
  for (const [name, text] of cases) {
    withDir((dir) => {
      writePlan(dir, "row.md", text);
      assert.deepEqual(tsReady(dir), orchReady(dir, "row.md"), name);
    });
  }
});

void test("HEADER_FEFF: U+FEFF on ID header marks plan unparsed with a note (never 0 rows silently)", () => {
  withDir((dir) => {
    writePlan(
      dir,
      "hdr.md",
      [
        "# hdr",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "### Items",
        "| ID\uFEFF | Item | State | Needs owner | Threads |",
        "| --- | --- | --- | --- | --- |",
        "| A | work | in progress | no | t-1 |",
        "",
      ].join("\n"),
    );
    const indexed = indexPlans(dir, { maxChars: 200, home: dir });
    assert.deepEqual(indexed.unparsed, ["hdr"]);
    assert.ok(indexed.notes.some((n) => n.includes("hdr.md")));
  });
});

void test("LONE_CR: lone carriage return splits lines like Python str.splitlines()", () => {
  withDir((dir) => {
    writePlan(
      dir,
      "cr.md",
      [
        "# cr",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "### Items",
        "| ID | Item | State | Needs owner | After | Threads |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | t\rx | pending | no | | |",
        "",
      ].join("\n"),
    );
    const py = orchReady(dir, "cr.md");
    assert.deepEqual(py, []);
    assert.deepEqual(tsReady(dir), py);
  });
});

void test("single-pass 0..0x10FFFF Python open(newline='') universal-newlines differential matches pyLinesOf", () => {
  const py = spawnSync(
    "python3",
    [
      "-c",
      "import io, json; print(json.dumps([c for c in range(0x110000) if len(io.StringIO('a'+chr(c)+'b', newline='').readlines()) == 2]))",
    ],
    { encoding: "utf8" },
  );
  assert.equal(py.status, 0, py.stderr);
  const pyBreaks = new Set(JSON.parse(py.stdout) as number[]);
  const mismatches: string[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp += 1) {
    const ch = String.fromCodePoint(cp);
    const tsSplits = pyLinesOf(`a${ch}b`).length === 2;
    if (tsSplits !== pyBreaks.has(cp)) {
      mismatches.push(`U+${cp.toString(16).toUpperCase().padStart(4, "0")}`);
    }
  }
  assert.deepEqual(mismatches, []);
});
