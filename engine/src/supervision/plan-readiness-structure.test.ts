// Markdown plan structure differential tests for #2769 round 2 (FENCE_INDENT, SECTION_SPAN).
// Verifies that fence indentation/closing and Current state section boundaries match Python
// `orch_plans.py` (`_unfenced`, `_PLAN_HEADING`, `_state_span`) via the real `orch.py`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

import { indexPlans, readyItemIds, readPlans } from "./entry.ts";

const HOUR_AGO = new Date(Date.now() - 3_600_000);
const ORCH_PY = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");

function withDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "orch-readiness-struct-"));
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

const TABLE = [
  "| ID | Item | State | Needs owner | After | Threads |",
  "| --- | --- | --- | --- | --- | --- |",
  "| A | t | pending | no | | |",
];

void test("FENCE_INDENT: indented and tilde/backtick fences hide example tables like orch.py", () => {
  const cases: [string, string, string[]][] = [
    [
      "tab-closed-backtick",
      ["## Current state", "", "- Owner thread: owner-a", "", "\t```", ...TABLE, "\t```", ""].join(
        "\n",
      ),
      [],
    ],
    [
      "tab-unclosed-backtick",
      ["## Current state", "", "- Owner thread: owner-a", "", "\t```", ...TABLE, ""].join("\n"),
      [],
    ],
    [
      "nbsp-closed-backtick",
      [
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "\u00A0```",
        ...TABLE,
        "\u00A0```",
        "",
      ].join("\n"),
      [],
    ],
    [
      "nel-closed-backtick",
      [
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "\u0085```",
        ...TABLE,
        "\u0085```",
        "",
      ].join("\n"),
      [],
    ],
    [
      "tab-closed-tilde",
      ["## Current state", "", "- Owner thread: owner-a", "", "\t~~~", ...TABLE, "\t~~~", ""].join(
        "\n",
      ),
      [],
    ],
    [
      "tilde-not-closed-by-backtick",
      ["## Current state", "", "- Owner thread: owner-a", "", "~~~", "```", ...TABLE, ""].join(
        "\n",
      ),
      [],
    ],
    [
      "backtick-closed-by-longer-backtick",
      [
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "```",
        "example",
        "````",
        ...TABLE,
        "",
      ].join("\n"),
      ["A"],
    ],
    [
      "backtick-not-closed-by-info-string",
      [
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "```",
        "```md",
        ...TABLE,
        "",
      ].join("\n"),
      [],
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

void test("SECTION_SPAN: Current state start and end match Python _PLAN_HEADING / _state_span", () => {
  const cases: [string, string, string[]][] = [
    [
      "h2-nbsp-archive-before-table",
      [
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "##\u00A0Archive",
        "",
        ...TABLE,
        "",
      ].join("\n"),
      [],
    ],
    [
      "h1-nbsp-archive-before-table",
      [
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "#\u00A0Archive",
        "",
        ...TABLE,
        "",
      ].join("\n"),
      [],
    ],
    [
      "h2-nbsp-current-before-real",
      [
        "##\u00A0Current state",
        "",
        "empty first",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        ...TABLE,
        "",
      ].join("\n"),
      [],
    ],
    [
      "h2-trailing-nbsp-current-before-real",
      [
        "## Current state\u00A0",
        "",
        "empty first",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        ...TABLE,
        "",
      ].join("\n"),
      [],
    ],
    [
      "h3-current-before-h2-current",
      [
        "### Current state",
        "",
        "empty first",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        ...TABLE,
        "",
      ].join("\n"),
      [],
    ],
    [
      "h2-feff-not-heading",
      [
        "##\uFEFFCurrent state",
        "",
        "not a heading",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        ...TABLE,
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

void test("batched Markdown structure differential matches real orch_plans.py in one Python call", () => {
  const spaces = [" ", "\t", "\u00A0", "\u0085", "\u2003", "\u001F", "\uFEFF"];
  const cases: { name: string; text: string }[] = [];
  for (const sp of spaces) {
    cases.push(
      {
        name: `fence-bt-${sp.charCodeAt(0).toString(16)}`,
        text: ["## Current state", "", `${sp}\`\`\``, ...TABLE, `${sp}\`\`\``, ""].join("\n"),
      },
      {
        name: `fence-tilde-${sp.charCodeAt(0).toString(16)}`,
        text: ["## Current state", "", `${sp}~~~`, ...TABLE, `${sp}~~~`, ""].join("\n"),
      },
      {
        name: `close-archive-${sp.charCodeAt(0).toString(16)}`,
        text: ["## Current state", "", `##${sp}Archive`, "", ...TABLE, ""].join("\n"),
      },
      {
        name: `dup-current-${sp.charCodeAt(0).toString(16)}`,
        text: [`##${sp}Current state`, "", "## Current state", "", ...TABLE, ""].join("\n"),
      },
    );
  }
  const pyScript = [
    "import json, sys, tempfile, os",
    `sys.path.insert(0, ${JSON.stringify(join(import.meta.dirname, "../../../skills/agent-orchestration/scripts"))})`,
    "import orch, orch_item_dispatch, orch_plans",
    "cases = json.loads(sys.stdin.read())",
    "opts = orch._board_options(orch, {})",
    "out = []",
    "with tempfile.TemporaryDirectory() as d:",
    "  for c in cases:",
    "    p = os.path.join(d, 'p.md')",
    "    with open(p, 'w', encoding='utf-8') as f: f.write(c['text'])",
    "    plan = orch_plans._read_plan(orch, p)",
    "    ready = [r['id'] for r in orch_item_dispatch._ready_items(orch, plan, opts, {})]",
    "    out.append(ready)",
    "print(json.dumps(out))",
  ].join("\n");
  const py = spawnSync("python3", ["-I", "-c", pyScript], {
    input: JSON.stringify(cases),
    encoding: "utf8",
  });
  assert.equal(py.status, 0, py.stderr);
  const pyResults = JSON.parse(py.stdout) as string[][];

  for (let i = 0; i < cases.length; i += 1) {
    const item = cases[i];
    assert.ok(item !== undefined);
    withDir((dir) => {
      writePlan(dir, "p.md", item.text);
      assert.deepEqual(tsReady(dir), pyResults[i], `differential mismatch for ${item.name}`);
    });
  }
});

void test("FIRST_TABLE: earlier table with Needs owner blocks second Items table like orch.py", () => {
  const cases: [string, string][] = [
    [
      "decision-table-before-items",
      [
        "## Current state",
        "",
        "| Decision | Needs owner |",
        "| --- | --- |",
        "| Use X | no |",
        "",
        "| ID | Item | State | Needs owner | After | PR / issue |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | t | pending | no | | |",
        "",
      ].join("\n"),
    ],
    [
      "glossary-row-before-items",
      [
        "## Current state",
        "",
        "| Term | Meaning |",
        "| --- | --- |",
        "| Needs owner | who decides |",
        "",
        "| ID | Item | State | Needs owner | After | PR / issue |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | t | pending | no | | |",
        "",
      ].join("\n"),
    ],
    [
      "step-table-before-items",
      [
        "## Current state",
        "",
        "| Step | Needs owner | State |",
        "| --- | --- | --- |",
        "| s1 | no | done |",
        "",
        "| ID | Item | State | Needs owner | After | PR / issue |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | t | pending | no | | |",
        "",
      ].join("\n"),
    ],
  ];
  for (const [name, text] of cases) {
    withDir((dir) => {
      writePlan(dir, "p.md", text);
      const py = orchReady(dir, "p.md");
      assert.deepEqual(py, [], `orch.py for ${name}`);
      assert.deepEqual(tsReady(dir), py, `TS vs orch.py for ${name}`);
    });
  }
});

void test("PAUSE_REPO: ref pause holds item when Repo: follows Python fence/section rules", () => {
  const cases: [string, string][] = [
    [
      "tab-fenced-fake-repo",
      [
        "## Current state",
        "",
        "- Repo: x/y",
        "",
        "\t```",
        "- Repo: o/r",
        "\t```",
        "",
        '<!-- orch:paused {"ref x/y#6": "why"} -->',
        "",
        "| ID | Item | State | Needs owner | After | PR / issue |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | t | pending | no | | #6 |",
        "",
      ].join("\n"),
    ],
    [
      "nbsp-notes-fake-repo",
      [
        "## Current state",
        "",
        "- Repo: x/y",
        "",
        '<!-- orch:paused {"ref x/y#6": "why"} -->',
        "",
        "| ID | Item | State | Needs owner | After | PR / issue |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | t | pending | no | | #6 |",
        "",
        "##\u00A0Notes",
        "",
        "- Repo: o/r",
        "",
      ].join("\n"),
    ],
    [
      "lone-cr-pause-repo",
      [
        "## Current state",
        "- Repo: x/y",
        '<!-- orch:paused {"ref x/y#6": "why"} -->',
        "| ID | Item | State | Needs owner | After | PR / issue |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | t | pending | no | | #6 |",
        "",
      ].join("\r"),
    ],
  ];
  for (const [name, text] of cases) {
    withDir((dir) => {
      writePlan(dir, "p.md", text);
      const py = orchReady(dir, "p.md");
      assert.deepEqual(py, [], `orch.py for ${name}`);
      assert.deepEqual(tsReady(dir), py, `TS vs orch.py for ${name}`);
    });
  }
});

void test("LONG_S: Current state with long-s (U+017F) is not recognized as Current state", () => {
  withDir((dir) => {
    writePlan(
      dir,
      "p.md",
      ["## Current \u017Ftate", "", "- Owner thread: owner-a", "", ...TABLE, ""].join("\n"),
    );
    const py = spawnSync(
      "python3",
      ["-I", ORCH_PY, "item", "ready", "p.md", "--plans-dir", dir, "--json"],
      { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: dir, _AO_HANDED_OFF: "1" } },
    );
    assert.equal(py.status, 1, "orch.py must not recognize Current \\u017Ftate");
    assert.deepEqual(tsReady(dir), []);
  });
});
