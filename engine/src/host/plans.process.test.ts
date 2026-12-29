import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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
    keys=("id","item","state","ref","after","updated","needs","decision","group","readiness","blockers","threads")
    found.append({"slug":name[:-3],"span":bool(plan["span"]),"closed":plan["closed"],
                  "updated":int(plan["updated"].timestamp()),
                  "rows":[{k:r[k] for k in keys} for r in rows] if plan["layout"] else None})
print(json.dumps(found))`;

/** What the batch tick reads of each plan: `read_pause_plan`, its rows, holds and held items. */
const TICK_ORACLE = `import json,os,sys
sys.path.insert(0,sys.argv[1])
import orch
found=[]
for name in sorted(os.listdir(sys.argv[2])):
    if not name.endswith(".md") or name.endswith(".log.md"): continue
    plan=orch.read_pause_plan(os.path.join(sys.argv[2],name))
    rows=[{"id":r["id"],"threads":r["threads"],"harnesses":r["thread_harnesses"],
           "held":orch.plan_hold(plan,ref=r["id"]) is not None} for r in orch._item_rows(plan)]
    found.append({"slug":name[:-3],"holds":orch.plan_holds(plan),"rows":rows if plan["layout"] else None})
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

const ASKED =
  "## Current state\n\n| ID | State | Needs owner | Asked at | Rejected decisions |\n|-|-|-|-|-|\n" +
  '| q1 | pending | yes: which? | 2026-03-01T00:00:00+00:00 | ["0f"] |\n';

/** Absolute and relative links, a chain, and a `..` that only the kernel's reading gets right. */
function linked({ home, plans }: Box): void {
  mkdirSync(join(home, "deep/inner"), { recursive: true });
  const target = join(home, "deep/target.md");
  writeFileSync(target, plan("| t1 | T | pending | #3 | no | | |\n"));
  utimesSync(target, 1_700_000_000, 1_700_000_000);
  symlinkSync(target, join(plans, "absolute.md"));
  symlinkSync("absolute.md", join(plans, "chain.md"));
  symlinkSync("../deep/inner", join(plans, "hop"));
  symlinkSync("hop/../target.md", join(plans, "dotted.md"));
  writeFileSync(join(plans, "asked.md"), ASKED);
}

function compared(at: Box): void {
  const done = spawnSync("python3", ["-I", "-c", ORACLE, scripts, at.plans], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: at.home },
  });
  assert.equal(done.status, 0, done.stderr);
  const found = open(at, undefined, true);
  assert.equal(found.dir, at.plans);
  const mine = found.plans?.map(({ slug, span, closed, rows, mtime }) => ({
    slug,
    span,
    closed,
    updated: Math.floor(mtime),
    rows:
      rows?.map(
        ({ note: _note, problem: _problem, harnesses: _harnesses, needs, decision, ...read }) => {
          const {
            decisions: _decisions,
            asked: _asked,
            rejected: _rejected,
            decisionsCol: _decisionsCol,
            askedCol: _askedCol,
            ...row
          } = read;
          return { ...row, needs, decision };
        },
      ) ?? null,
  }));
  assert.deepEqual(mine, JSON.parse(done.stdout));
}

void test("the plans folder beside the assets reads as the oracle reads it", () => {
  using(FILES, "providers: []\n", compared);
});

void test("linked plans and the owner-question columns read as the oracle reads them", () => {
  using({}, "providers: []\n", (at) => {
    linked(at);
    compared(at);
  });
});

const TICKED = {
  "held.md": plan(
    "| h1 | H | in progress | #7 | no | | |\n| h2 | I | in progress | | no | | |\n",
    '<!-- orch:paused {"ref #7": "x", "item h2": "y"} -->\n',
  ),
  "whole.md": plan("| w1 | W | in progress | | no | | |\n", '<!-- orch:paused {"plan": "x"} -->\n'),
  "tagged.md":
    "## Current state\n\n| ID | State | Needs owner | Threads | Thread harnesses |\n|-|-|-|-|-|\n" +
    '| t1 | in progress | no | a, b,  , a | {"a": "t3", "b": "Codex", "c": "t3"} |\n' +
    "| t2 | in progress | no | a | [1] |\n| t3 | in progress | no | a | {nope |\n",
};

void test("the batch tick reads holds, threads and harnesses as the oracle reads them", () => {
  using({ ...FILES, ...TICKED }, "providers: []\n", (at) => {
    linked(at);
    const done = spawnSync("python3", ["-I", "-c", TICK_ORACLE, scripts, at.plans], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: at.home },
    });
    assert.equal(done.status, 0, done.stderr);
    const input = { cwd: at.home, assetsPath: at.assets, env: {} };
    const mine = openPlans(input, undefined, undefined, "tick").plans?.map((read) => ({
      slug: read.slug,
      holds: read.holds,
      rows:
        read.rows?.map(({ id, threads, harnesses }) => ({
          id,
          threads,
          harnesses,
          held: read.held.has(id),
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
  using(FILES, "preferences: {board: {state_prefixes: {done: [en curso]}}}\n", (at) => {
    const [first] = open(at, undefined, true).plans ?? [];
    assert.equal(first?.rows?.[0]?.group, "done", "the configured prefixes group the rows");
  });
  using(
    { "w.md": "## Current state\n\n| ID | Work | Needs owner |\n|-|-|-|\n" },
    undefined,
    (at) => {
      assert.deepEqual(open(at).plans?.[0]?.rows, []);
    },
  );
  using({}, undefined, (at) => {
    writeFileSync(join(at.home, "file"), "x");
    defers(() => open(at, "file"), "plans folder is not a readable directory");
  });
  for (const [target, message] of [
    ["gone", "plan is a dangling link or unreadable"],
    ["..", "plan is not a plain file"],
  ] as const)
    using({}, undefined, (at) => {
      symlinkSync(target, join(at.plans, "linked.md"));
      defers(() => open(at), message);
    });
  using({}, undefined, (at) => {
    const bytes = [Buffer.from(join(at.home, "n-")), Buffer.from([0xff]), Buffer.from(".md")];
    const target = Buffer.concat(bytes);
    writeFileSync(target, ASKED);
    writeFileSync(join(at.home, "n-\ufffd.md"), "# another file\n");
    symlinkSync(target, join(at.plans, "alias.md"));
    defers(() => open(at), "plan path needs Python");
  });
  using({ "r.md": ASKED.replace("Rejected decisions", "Asked at") }, undefined, (at) => {
    const [repeated] = open(at).plans ?? [];
    assert.equal(repeated?.rows?.length, 1);
  });
});
