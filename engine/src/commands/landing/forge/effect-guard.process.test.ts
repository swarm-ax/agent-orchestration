// B7 against Python: the effect guard and `orch_identity_admission.validate_effect` on 3,000
// seeded namespaces and live ranges. The oracle runs the real `Change` and the real drift check,
// with the retired identity layer around it stubbed to a bundle whose stamps did not change since
// admission, which is what the port admits. Then 3,000 seeded pairs of the assets land-check
// decided from and the file read again before the effect, against Python's `policy_revision`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { effectGuard, IDENTITY_CHANGED, PyValueError } from "./entry.ts";
import type { PyJson, PyObject } from "./entry.ts";
import { generator } from "./gh-harness.process.test.ts";

const SCRIPTS = join(import.meta.dirname, "../../../../../skills/agent-orchestration/scripts");
const cwd = mkdtempSync(join(resolve(process.env["TMPDIR"] ?? "."), "b7-guard-"));
after(() => rmSync(cwd, { recursive: true, force: true }));

const ORACLE = String.raw`
import argparse, json, sys
from types import SimpleNamespace as NS
sys.path.insert(0, sys.argv[1])
import orch
core = orch._review_outcome.args[0]
adm = core._sibling_module("orch_identity_admission")
router = core._sibling_module("orch_identity_shadow_router")
adm.revision = lambda core, path, root, assets: "stamps"
router.configure_context = lambda core, **kw: None
state = None
router._state = lambda change: state
router.ensure_bundle = lambda core, **kw: state.bundle
out = []
for op in json.load(sys.stdin):
    a = argparse.Namespace(cmd="land-check", **op["args"])
    with core._refs.change_input(core, a):
        request = NS(supplied_head=core._opt_str(a, "head"), project=None)
        snapshot = NS(request=request, reader="land-check", candidates=())
        bundle = NS(snapshot=snapshot, transfers=(), fetch_remotes=())
        effects = {"revision": ("p", "r", "a", "stamps"), "policy": None}
        state = NS(bundle=bundle, context={}, effects=effects)
        try:
            adm.validate_effect(core, live=op["live"])
            out.append(["ok"])
        except ValueError as exc:
            out.append(["raise", str(exc)])
print(json.dumps(out))
`;

type Op = { args: Record<string, PyJson>; live: Record<string, PyJson> | null };

function python(ops: readonly unknown[], oracle = ORACLE): unknown[] {
  const env = {
    ...process.env,
    PYTHONIOENCODING: "utf-8",
    AO_NO_DAEMON: "1",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const run = spawnSync("python3", ["-c", oracle, SCRIPTS], {
    cwd,
    env,
    input: JSON.stringify(ops),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(run.status, 0, String(run.error ?? run.stderr));
  return JSON.parse(run.stdout) as unknown[];
}

function port(op: Op): unknown[] {
  const live: PyObject | null = op.live === null ? null : new Map(Object.entries(op.live));
  try {
    // The assets land-check decided from, unchanged: the pairs below change them.
    effectGuard(op.args, { decided: "", read: () => "" })(live);
    return ["ok"];
  } catch (error) {
    if (error instanceof PyValueError) return ["raise", error.message];
    throw error;
  }
}

const [H, N] = ["2b", "4d"].map((pair) => pair.repeat(20)) as [string, string];
const REFS: PyJson[] = ["github.com/o/r#12", "github.com/o/r#13", "", " ", null, 7];
const HEADS: PyJson[] = [H, H, H.toUpperCase(), N, "", ` ${H}`, `${H}\n`, null, 7];
const LIVE: (Record<string, PyJson> | null)[] = [
  null,
  { head: H },
  { head: H, draft: true, linked_issues: [] },
  { head: N },
  { head: H.toUpperCase() },
  {},
  { head: 7 },
  { head: null },
];

void test("3,000 seeded effect guards match validate_effect's drift check (B7)", (t) => {
  const gen = generator(617_7);
  const ops: Op[] = Array.from({ length: 3000 }, () => {
    const args: Record<string, PyJson> = {};
    for (const [name, pool] of [
      ["target", REFS],
      ["ref", REFS],
      ["head", HEADS],
    ] as const) {
      // An attribute the namespace lacks reads as None.
      if (gen.next() < 0.85) args[name] = gen.pick(pool);
    }
    return { args, live: gen.pick(LIVE) };
  });
  const expected = python(ops);
  const seen = new Map<string, number>();
  ops.forEach((op, index) => {
    const got = port(op);
    assert.deepEqual(got, expected[index], JSON.stringify(op));
    const key = got[0] === "ok" ? "ok" : "hold";
    seen.set(key, (seen.get(key) ?? 0) + 1);
  });
  assert.equal(
    expected.filter((row) => JSON.stringify(row).includes(IDENTITY_CHANGED)).length,
    seen.get("hold"),
  );
  assert.ok(
    (seen.get("hold") ?? 0) > 500 && (seen.get("ok") ?? 0) > 500,
    JSON.stringify([...seen]),
  );
  t.diagnostic(`compared ${ops.length}, deferred 0; ${JSON.stringify([...seen])}`);
});

// Whether `validate_effect` sees a policy change: the raw file `ensure_bundle` loads, hashed as
// `policy_revision` hashes it at admission and again after the stamps moved.
const POLICY = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
import orch
core = orch._review_outcome.args[0]
adm = core._sibling_module("orch_identity_admission")
load = core._sibling_module("orch_assets").load_yaml
pairs = json.load(sys.stdin)
print(json.dumps([adm.policy_revision(load(a)) != adm.policy_revision(load(b)) for a, b in pairs]))
`;

/** A scalar written as `token`, which Python's loader reads as `python` (its type and value). */
class Raw {
  readonly token: string;
  readonly python: string;
  constructor(token: string, read: string) {
    this.token = token;
    this.python = read;
  }
}
type Tree = { [key: string]: Value };
type Value = null | boolean | number | string | string[] | Raw | Tree;
const ABSENT = Symbol("absent");
type Choice = Value | typeof ABSENT;
/** Where a slot sits, what it may hold, and whether land-check reads it. */
type Slot = readonly [path: readonly string[], pool: readonly Choice[], read: boolean];
const SLOTS: readonly Slot[] = [
  [["preferences", "review", "cross_family_high_risk"], [ABSENT, true, false], true],
  [["preferences", "review", "signal"], [ABSENT, "label", "comment"], true],
  [["preferences", "review", "max_rounds"], [ABSENT, 2, 3, new Raw("2.0", "float 2.0")], true],
  [["preferences", "landing", "merge_queue"], [ABSENT, true, false], true],
  [
    ["preferences", "land_hold_hours"],
    [
      ABSENT,
      null,
      0,
      4,
      new Raw("0.0", "float 0.0"),
      new Raw("-0.0", "float -0.0"),
      new Raw("\u0664", "int 4"),
      new Raw('"\u0664"', "str \u0664"),
    ],
    true,
  ],
  [["preferences", "worktrees", "retire"], [ABSENT, "advise", "off"], true],
  [["preferences", "prod_remote"], [ABSENT, "origin", "upstream"], true],
  [["preferences", "ledger", "repo_aliases"], [ABSENT, { "o/r": "o/s" }, { "o/r": "o/t" }], true],
  [
    ["harnesses"],
    [
      ABSENT,
      null,
      { codex: { preferences: { review: { signal: "comment" } } } },
      { claude: { preferences: { landing: { merge_queue: false } } } },
    ],
    true,
  ],
  [["preferences", "context", "refresh_percent"], [ABSENT, 80, 90], false],
  [["preferences", "ledger", "path"], [ABSENT, "/a", "/b"], false],
  [["preferences", "new_conversations"], [ABSENT, true, false], false],
  [["models"], [ABSENT, ["m"], ["m", "n"]], false],
  // `policy_revision` leaves these two out.
  [["followups"], [ABSENT, [], ["github.com/o/r#9"]], false],
  [["updated"], [ABSENT, null, "2026-12-23", "2026-12-24"], false],
];
const UNHASHED = new Set(["followups", "updated"]);

/** The YAML text of `tree`, each mapping's keys in an order `gen` picks. */
function emit(tree: Tree, gen: ReturnType<typeof generator>, indent = ""): string {
  const keys = Object.keys(tree)
    .map((key) => [gen.next(), key] as const)
    .sort((x, y) => x[0] - y[0])
    .map(([, key]) => key);
  return keys
    .map((key) => {
      const value = tree[key] as Value;
      if (value instanceof Raw) return `${indent}${key}: ${value.token}\n`;
      if (Array.isArray(value))
        return value.length === 0
          ? `${indent}${key}: []\n`
          : `${indent}${key}:\n${value.map((item) => `${indent}  - ${JSON.stringify(item)}\n`).join("")}`;
      if (value !== null && typeof value === "object")
        return `${indent}${key}:\n${emit(value, gen, `${indent}  `)}`;
      return `${indent}${key}: ${typeof value === "string" ? JSON.stringify(value) : String(value)}\n`;
    })
    .join("");
}

function document(choices: readonly Choice[], gen: ReturnType<typeof generator>): string {
  const tree: Tree = {};
  SLOTS.forEach(([path], index) => {
    const choice = choices[index] as Choice;
    if (choice === ABSENT) return;
    let node = tree;
    for (const part of path.slice(0, -1)) node = (node[part] ??= {}) as Tree;
    node[path.at(-1) as string] = choice;
  });
  return emit(tree, gen);
}

/** Whether `slot` holds the same value in both: a top-level null is absent to Python, and a number
 * is the int or float Python reads. */
function same([path]: Slot, x: Choice, y: Choice): boolean {
  const norm = (choice: Choice) => {
    if (path.length === 1 && choice === null) return ABSENT;
    if (choice instanceof Raw) return choice.python;
    return typeof choice === "number" ? `int ${String(choice)}` : choice;
  };
  // Only ABSENT, a symbol, has no JSON text.
  return JSON.stringify(norm(x)) === JSON.stringify(norm(y));
}

const numeric = (choice: Choice): boolean =>
  typeof choice === "number" || (choice instanceof Raw && !choice.python.startsWith("str"));

void test("3,000 seeded assets pairs: the guard holds every change landing reads, and only where policy_revision holds (B7)", (t) => {
  const gen = generator(617_8);
  const rows = Array.from({ length: 3000 }, () => {
    const decided = SLOTS.map(([, pool]) => gen.pick(pool));
    const current = SLOTS.map(([, pool], index) =>
      gen.next() < 0.12 ? gen.pick(pool) : (decided[index] as Choice),
    );
    const changed = SLOTS.filter(
      (slot, index) => !same(slot, decided[index] as Choice, current[index] as Choice),
    );
    const numbers = SLOTS.some(
      ([, , read], index) =>
        read && (numeric(decided[index] as Choice) || numeric(current[index] as Choice)),
    );
    // One key order for both, so the text changes only where a value does; unit rows reorder it.
    const seed = Math.floor(gen.next() * 2 ** 31);
    const pair = [document(decided, generator(seed)), document(current, generator(seed))] as const;
    return { pair, changed, numbers };
  });
  const held = python(
    rows.map((row) => row.pair),
    POLICY,
  );
  const seen = new Map<string, number>();
  rows.forEach(({ pair: [decided, current], changed, numbers }, index) => {
    const landing = changed.some(([, , read]) => read);
    const hashed = changed.some(([path]) => !UNHASHED.has(path[0] as string));
    let ours = false;
    try {
      effectGuard({ target: "github.com/o/r#12" }, { decided, read: () => current })(null);
    } catch (error) {
      if (!(error instanceof PyValueError) || error.message !== IDENTITY_CHANGED) throw error;
      ours = true;
    }
    const label = JSON.stringify([decided, current]);
    // Python holds every hashed change. The guard holds every change landing reads, and holds where
    // Python admits only when the text changed and landing reads a number: the engine reads `2` and
    // `2.0` alike, Python's loader an int and a float.
    assert.equal(held[index], hashed, label);
    if (landing) assert.ok(ours, label);
    else if (ours) assert.ok(numbers && decided !== current, label);
    const key = ours
      ? held[index] === true
        ? "both hold"
        : "the guard holds a number"
      : held[index] === true
        ? "python holds, not read by landing"
        : "both admit";
    seen.set(key, (seen.get(key) ?? 0) + 1);
  });
  // A change landing does not read holds anyway when landing reads a number, so that bucket is small.
  for (const [key, least] of [
    ["both hold", 300],
    ["both admit", 300],
    ["python holds, not read by landing", 30],
    ["the guard holds a number", 30],
  ] as const)
    assert.ok((seen.get(key) ?? 0) > least, JSON.stringify([...seen]));
  t.diagnostic(`compared ${rows.length}, deferred 0; ${JSON.stringify([...seen])}`);
});
