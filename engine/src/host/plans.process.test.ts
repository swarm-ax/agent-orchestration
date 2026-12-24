import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openAssets } from "./assets.ts";
import { openPlans } from "./plans.ts";

const scripts = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts");
const ORACLE = `import json,os,sys
sys.path.insert(0,sys.argv[1])
import orch
options=orch._board_options({},{})
found=[]
for name in sorted(os.listdir(sys.argv[2])):
    if not name.endswith(".md") or name.endswith(".log.md"): continue
    plan=orch._read_plan(os.path.join(sys.argv[2],name))
    rows=orch._item_rows(plan)
    orch._project_items(rows,options)
    keys=("id","item","state","ref","after","updated","needs","decision","group","readiness","blockers")
    found.append({"slug":name[:-3],"span":bool(plan["span"]),"closed":plan["closed"],
                  "rows":[{k:r[k] for k in keys} for r in rows] if plan["layout"] else None})
print(json.dumps(found))`;

const HEAD =
  "| ID | Item | State | PR / issue | Needs owner | After | Updated |\n|---|---|---|---|---|---|---|\n";
const plan = (rows: string, fields = ""): string =>
  `# Plan\n\n## Current state (rewrite in place)\n\n${fields}\n${HEAD}${rows}`;

const FILES = {
  "beta.md": plan(
    "| b1 | Señal — B | done | #1 | no | | 2026-03-01 |\n" +
      "| b2 | two \\| three | blocked on CI | | maybe | b1, b9 | |\n" +
      "| b3 |  | pending | | yes: pick one | b3 | |\n" +
      "| b3 | again | in progress | #2 | no | b1,b1 | |\n",
  ),
  "alpha.md": plan("| a1 | A | en curso | | no | | |\n", "<!-- orch:closed 2026-03-01 -->\n"),
  "bare.md": "# brief\n",
  "empty.md": "## Current state\n\nNothing.\n",
  "old.log.md": "# log\n",
};

type Box = { home: string; assets: string; plans: string };
function box(files: Record<string, string>, assets?: string): Box {
  const home = mkdtempSync(join(tmpdir(), "host-plans-"));
  const plans = join(home, "plans");
  mkdirSync(plans);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(plans, name), text);
  const path = join(home, "assets.yaml");
  if (assets !== undefined) writeFileSync(path, assets);
  return { home, assets: path, plans };
}

const open = (at: Box, dir?: string, withAssets = false) => {
  const input = { cwd: at.home, assetsPath: at.assets, env: {} };
  return openPlans(input, withAssets ? openAssets(input) : undefined, dir);
};

const defers = (run: () => unknown, message: string) => assert.throws(run, { message });

function using(files: Record<string, string>, assets: string | undefined, run: (at: Box) => void) {
  const at = box(files, assets);
  try {
    run(at);
  } finally {
    rmSync(at.home, { recursive: true, force: true });
  }
}

void test("the plans folder beside the assets reads as the oracle reads it", () => {
  using(FILES, "providers: []\n", (at) => {
    const done = spawnSync("python3", ["-I", "-c", ORACLE, scripts, at.plans], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: at.home },
    });
    assert.equal(done.status, 0, done.stderr);
    const found = open(at, undefined, true);
    assert.equal(found.dir, at.plans);
    const mine = found.plans?.map(({ slug, span, closed, rows }) => ({
      slug,
      span,
      closed,
      rows:
        rows?.map(({ problem: _problem, needs, decision, ...row }) => ({
          ...row,
          needs,
          decision,
        })) ?? null,
    }));
    assert.deepEqual(mine, JSON.parse(done.stdout));
  });
});

void test("a named folder is read, and a missing one has no plans", () => {
  using({}, undefined, (at) => {
    assert.deepEqual(open(at, "plans"), { dir: at.plans, plans: [] });
    assert.deepEqual(open(at, "gone"), { dir: join(at.home, "gone"), plans: undefined });
  });
});

void test("what is not read exactly defers", () => {
  using(FILES, "preferences: {board: {state_prefixes: {done: [shipped]}}}\n", (at) => {
    defers(() => open(at, undefined, true), "custom board state prefixes need Python");
  });
  using(
    { "w.md": "## Current state\n\n| ID | Work | Needs owner |\n|-|-|-|\n" },
    undefined,
    (at) => {
      defers(() => open(at), "column needs Python");
    },
  );
  using({}, undefined, (at) => {
    writeFileSync(join(at.home, "file"), "x");
    defers(() => open(at, "file"), "plans folder is not a readable directory");
    symlinkSync(join(at.home, "file"), join(at.plans, "linked.md"));
    defers(() => open(at), "plan is a link");
  });
});
