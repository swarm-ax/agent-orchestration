import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { spawnUtf8Exec, type Exec } from "../../core/entry.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

type Row = Record<string, unknown>;
type Range = readonly [string, string];
type PolicyOpts = {
  max_rounds: number;
  block_followups_before_cap: boolean;
  round_counting: "patch" | "review";
  chain_automatic_merges: boolean;
  text_only_paths: string[];
};
const REF = "github.com/org/demo#7";

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(next: () => number, items: readonly T[]): T =>
  items[Math.floor(next() * items.length)] as T;

interface World {
  readonly dir: string;
  readonly repo: string;
  readonly ledger: string;
  readonly receipt: string;
  readonly state: string;
  readonly args: string[];
  readonly env: Readonly<Record<string, string>>;
  readonly target: Range;
  readonly ranges: readonly Range[];
}

function buildWorld(t: TestContext, kind: number, policy: PolicyOpts): World {
  const md = `## Orchestration\n- Repo-name: demo\n- Land: squash merge\n- Review-options: ${JSON.stringify(policy)}\n`;
  const fx = makeRepoFixture(md);
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.org", ...args], {
      cwd: fx.repo,
      env: fx.env,
      encoding: "utf8",
    }).trim();
  const commit = (file: string, body = "change\n") => {
    writeFileSync(fx.repo + "/" + file, body);
    git("add", file);
    git("commit", "-qm", "c-" + file);
    return git("rev-parse", "HEAD");
  };
  let target: Range;
  let ranges: Range[];
  if (kind === 0) {
    const h2 = commit("mid.ts", "m1\n");
    const h3 = commit("README.md", "doc1\n");
    target = [fx.base, h3];
    ranges = [[fx.base, fx.head], [fx.base, h2], target];
  } else if (kind === 1) {
    git("checkout", "-q", "--detach", fx.base);
    const b2 = commit("up.ts", "u1\n");
    git("cherry-pick", fx.head);
    const h2 = git("rev-parse", "HEAD");
    const h3 = commit("README.md", "doc2\n");
    target = [b2, h3];
    ranges = [[fx.base, fx.head], [b2, h2], target];
  } else if (kind === 2) {
    git("checkout", "-q", "--detach", fx.base);
    const b2 = commit("up.ts", "u2\n");
    git("checkout", "-q", "feat");
    git("merge", "--no-ff", "--no-commit", b2);
    writeFileSync(fx.repo + "/up.ts", "merged\n");
    git("add", "up.ts");
    git("commit", "-qm", "merge");
    const m = git("rev-parse", "HEAD");
    const h2 = commit("fix.ts", "f1\n");
    target = [b2, h2];
    ranges = [[fx.base, fx.head], [b2, m], target];
  } else {
    const h2 = commit("a.ts", "a1\n");
    git("commit", "--allow-empty", "-qm", "same-tree");
    const h3 = git("rev-parse", "HEAD");
    target = [fx.base, h3];
    ranges = [[fx.base, fx.head], [fx.base, h2], target];
  }
  git("update-ref", "refs/remotes/origin/main", target[0]);
  const ledger = fx.dir + "/ledger.jsonl";
  const receipt = fx.dir + "/receipt";
  const state = fx.dir + "/forge";
  writeFileSync(
    state,
    JSON.stringify({
      repo: "github.com/org/demo",
      target: REF,
      base: target[0],
      head: target[1],
      base_ref: "main",
      draft: false,
      merge_queue: false,
    }),
  );
  const args = [
    "--target",
    REF,
    "--ref",
    REF,
    "--repo-dir",
    fx.repo,
    "--risk",
    "low",
    "--forge-state",
    state,
    "--ledger",
    ledger,
    "--assets",
    fx.assets,
    "--write-receipt",
    receipt,
  ];
  return { dir: fx.dir, repo: fx.repo, ledger, receipt, state, args, env: fx.env, target, ranges };
}

function makeRows(next: () => number, ranges: readonly Range[]): Row[] {
  const classes: ReadonlyArray<Record<string, number> | undefined> = [
    undefined,
    { "follow-up": 1 },
    { "accepted-risk": 1 },
    { security: 1 },
    { "false-pass": 1 },
    { other: 1 },
  ];
  const count = 2 + Math.floor(next() * 3);
  const rows: Row[] = [];
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = "r" + String(i + 1);
    ids.push(id);
    const [b, h] = pick(next, ranges);
    const result = pick(next, ["clean", "clean", "findings"] as const);
    const fc = pick(next, classes);
    const role = pick(next, ["reviewer", "reviewer", "implementer", undefined] as const);
    const row: Row = { ...cleanRow(REF, b, h, id), result };
    if (fc !== undefined) row.finding_classes = fc;
    if (role !== undefined) row.role = role;
    if (next() < 0.45) row.patch_id = pick(next, ["p1", "p2"] as const);
    if (next() < 0.25) {
      row.hygiene_delta = true;
      row.charge_v1 = 0;
    }
    if (next() < 0.15)
      rows.push({ event: "select", ref: REF, repo: "demo", role: "implementer", run_id: id });
    rows.push(row);
  }
  if (next() < 0.35 && ids.length > 0) {
    const id = pick(next, ids);
    const [b, h] = pick(next, ranges);
    const row: Row = {
      ...cleanRow(REF, b, h, id),
      result: pick(next, ["clean", "findings"] as const),
    };
    if (next() < 0.5) row.finding_classes = pick(next, classes);
    rows.push(row);
  }
  return rows;
}

function checkCase(world: World, rows: Row[], label: string): { deferred: boolean } {
  for (const name of readdirSync(world.dir))
    if (name.includes(".lock.sqlite")) rmSync(world.dir + "/" + name, { force: true });
  rmSync(world.receipt, { force: true });
  const before = rows.map((r) => JSON.stringify(r) + "\n").join("");
  writeFileSync(world.ledger, before);
  const files = readdirSync(world.dir);
  let replayed = false;
  const exec: Exec = (request) => {
    if (request.env["GIT_OBJECT_DIRECTORY"]?.includes("orch-replay-") === true) replayed = true;
    return spawnUtf8Exec(request);
  };
  const actual = landCheckCmd(world.args, { exec, cwd: world.repo, env: world.env });
  if (actual.status === "defer") {
    assert.equal(replayed, false, actual.reason);
    assert.deepEqual(Object.keys(actual).sort(), ["reason", "status"], label);
    assert.ok(actual.reason.length > 0, label);
    assert.deepEqual(readdirSync(world.dir), files, label + " wrote files on defer");
    assert.equal(readFileSync(world.ledger, "utf8"), before, label + " modified ledger on defer");
    return { deferred: true };
  }
  const read = () =>
    existsSync(world.receipt) ? (JSON.parse(readFileSync(world.receipt, "utf8")) as Row) : null;
  const saved = read();
  rmSync(world.receipt, { force: true });
  writeFileSync(world.ledger, before);
  const py = runPy(world.args, world.repo, world.env);
  if (py.exitCode === 3) {
    assert.notEqual(
      actual.exitCode,
      0,
      `${label}: FALSE-PASS!\nPY:\n${py.stdout}\nTS:\n${actual.stdout}`,
    );
  }
  assert.deepEqual(actual, { status: "handled", ...py }, `${label}: DIVERGED`);
  if (py.exitCode === 0) assert.deepEqual(saved, read(), `${label}: receipt mismatch`);
  return { deferred: false };
}

void test("seeded differential sweep matches Python and never false-passes or locks on defer", (t) => {
  const seed = Number(process.env.AO_L2B_DIFF_SEED ?? "2248");
  const total = Number(process.env.AO_L2B_DIFF_COUNT ?? "20");
  const next = rng(seed);
  const policyGrid: PolicyOpts[] = [
    {
      max_rounds: 2,
      block_followups_before_cap: true,
      round_counting: "patch",
      chain_automatic_merges: false,
      text_only_paths: ["README.md"],
    },
    {
      max_rounds: 3,
      block_followups_before_cap: true,
      round_counting: "patch",
      chain_automatic_merges: true,
      text_only_paths: ["README.md"],
    },
    {
      max_rounds: 3,
      block_followups_before_cap: false,
      round_counting: "review",
      chain_automatic_merges: false,
      text_only_paths: [],
    },
    {
      max_rounds: 4,
      block_followups_before_cap: true,
      round_counting: "review",
      chain_automatic_merges: true,
      text_only_paths: ["README.md"],
    },
  ];
  const worlds = policyGrid.map((pol, i) => buildWorld(t, i, pol));
  let handled = 0;
  let deferred = 0;
  for (let i = 0; i < total; i++) {
    const world = worlds[i % worlds.length] as World;
    const rows = makeRows(next, world.ranges);
    const res = checkCase(world, rows, `seed=${seed} case=${i} world=${i % worlds.length}`);
    if (res.deferred) deferred++;
    else handled++;
  }
  assert.ok(handled + deferred === total && handled > 0, `handled=${handled} deferred=${deferred}`);
});
