// Open-row table header & equality tests for #2809 (FIRST_TABLE_OPEN_ROW, OWNER_SUBSTRING).
// Compares TS readiness against the real `orch.py item ready --json` / `orch_plans.py` oracle.
// Skips only when `AO_ALLOW_PYTHON=0` is explicitly set; fails loudly if python3 is missing.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test, type TestContext } from "node:test";

import { indexPlans, readyItemIds, readPlans } from "./entry.ts";

const HOUR_AGO = new Date(Date.now() - 3_600_000);
const SCRIPTS_DIR = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts");
const ORCH_PY = join(SCRIPTS_DIR, "orch.py");

function skipWithoutPython(t: TestContext): boolean {
  if (process.env.AO_ALLOW_PYTHON === "0") {
    t.skip("skipped because AO_ALLOW_PYTHON=0");
    return true;
  }
  return false;
}

function runPython(args: readonly string[], input?: string) {
  const result = spawnSync("python3", args, {
    encoding: "utf8",
    input,
    env: { PATH: process.env.PATH ?? "", _AO_HANDED_OFF: "1" },
  });
  if (result.error !== undefined) {
    assert.fail(
      `python3 oracle failed to run (set AO_ALLOW_PYTHON=0 to skip explicitly): ${result.error.message}`,
    );
  }
  return result;
}

function withDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "orch-readiness-open-row-"));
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
  if (py.error !== undefined) {
    assert.fail(
      `python3 oracle failed to run (set AO_ALLOW_PYTHON=0 to skip explicitly): ${py.error.message}`,
    );
  }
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

const ITEMS_TABLE = [
  "| ID | Item | State | Needs owner | After | PR / issue |",
  "| --- | --- | --- | --- | --- | --- |",
  "| A | t | pending | no | | #6 |",
];

void test("FIRST_TABLE_OPEN_ROW and OWNER_SUBSTRING match real orch.py item ready --json", (t) => {
  if (skipWithoutPython(t)) return;
  const cases: [string, string, string[]][] = [
    [
      "open-header-no-trailing-pipe",
      [
        "## Current state",
        "",
        "| Decision | Needs owner",
        "| --- | ---",
        "| X | no",
        "",
        ...ITEMS_TABLE,
        "",
      ].join("\n"),
      [],
    ],
    [
      "single-open-needs-owner-line",
      ["## Current state", "", "| Needs owner", "", ...ITEMS_TABLE, ""].join("\n"),
      [],
    ],
    [
      "open-header-trailing-space",
      ["## Current state", "", "| Decision | Needs owner   ", "", ...ITEMS_TABLE, ""].join("\n"),
      [],
    ],
    [
      "open-header-trailing-nbsp",
      ["## Current state", "", "| Decision | Needs owner\u00A0", "", ...ITEMS_TABLE, ""].join("\n"),
      [],
    ],
    [
      "owner-substring-question-mark",
      [
        "## Current state",
        "",
        "| Why | needs owner? |",
        "| --- | --- |",
        "| because | yes |",
        "",
        ...ITEMS_TABLE,
        "",
      ].join("\n"),
      ["A"],
    ],
    [
      "owner-substring-prose-cell",
      [
        "## Current state",
        "",
        "| Note | Detail |",
        "| --- | --- |",
        "| info | check needs owner later |",
        "",
        ...ITEMS_TABLE,
        "",
      ].join("\n"),
      ["A"],
    ],
  ];

  for (const [name, text, expected] of cases) {
    withDir((dir) => {
      writePlan(dir, "p.md", text);
      const py = orchReady(dir, "p.md");
      assert.deepEqual(py, expected, `orch.py for ${name}`);
      assert.deepEqual(tsReady(dir), py, `TS vs orch.py for ${name}`);
    });
  }
});

void test("batched differential with open-row headers and needs-owner cells has 0 extra items", (t) => {
  if (skipWithoutPython(t)) return;
  const prefixes = [
    "| Decision | Needs owner",
    "| Decision | Needs owner |",
    "| Needs owner",
    "| Needs owner |",
    "| Needs owner | meaning",
    "| Why | needs owner? |",
    "| Why | needs owner?",
    "| Note | check needs owner later |",
    "| Note | check needs owner later",
    "| Step | Needs owner | State",
    "| Step | NEEDS OWNER | State |",
    "| Term | Meaning |",
    "| Needs owner | C:\\dir\\",
    "| Needs owner | C:\\dir\\\\",
    "| Needs owner | C:\\dir\\\\\\",
    "| Needs owner | C:\\dir\\ |",
    "| Needs owner | C:\\dir\\\\ |",
    "| Needs owner | C:\\dir\\\\\\ |",
    "| Needs owner | C:\\dir\\\u00A0",
  ];
  const indents = ["", " ", "\t", "\u00A0", "\u0085", "\uFEFF"];
  const eols = ["\n", "\r\n", "\r"];
  const cases: { name: string; text: string }[] = [];

  for (const [pIdx, prefix] of prefixes.entries()) {
    for (const [iIdx, indent] of indents.entries()) {
      for (const [eIdx, eol] of eols.entries()) {
        cases.push({
          name: `p${pIdx}-i${iIdx}-e${eIdx}`,
          text: ["## Current state", "", `${indent}${prefix}`, "", ...ITEMS_TABLE, ""].join(eol),
        });
      }
    }
  }

  const pyScript = [
    "import json, sys, tempfile, os",
    `sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})`,
    "import orch, orch_item_dispatch, orch_plans",
    "cases = json.loads(sys.stdin.read())",
    "opts = orch._board_options(orch, {})",
    "out = []",
    "with tempfile.TemporaryDirectory() as d:",
    "  for c in cases:",
    "    p = os.path.join(d, 'p.md')",
    "    with open(p, 'wb') as f: f.write(c['text'].encode('utf-8'))",
    "    plan = orch_plans._read_plan(orch, p)",
    "    ready = [r['id'] for r in orch_item_dispatch._ready_items(orch, plan, opts, {})]",
    "    out.append(ready)",
    "print(json.dumps(out))",
  ].join("\n");

  const py = runPython(["-I", "-c", pyScript], JSON.stringify(cases));
  assert.equal(py.status, 0, py.stderr);
  const pyResults = JSON.parse(py.stdout) as string[][];

  for (let i = 0; i < cases.length; i += 1) {
    const item = cases[i];
    const pyReady = pyResults[i];
    assert.ok(item !== undefined && pyReady !== undefined);
    withDir((dir) => {
      writePlan(dir, "p.md", item.text);
      const got = tsReady(dir);
      const extra = got.filter((id) => !pyReady.includes(id));
      assert.deepEqual(
        extra,
        [],
        `extra ready items for ${item.name}: TS=${got.join(",")} py=${pyReady.join(",")}`,
      );
      assert.deepEqual(got, pyReady, `mismatch for ${item.name}`);
    });
  }
});
