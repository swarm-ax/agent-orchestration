import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runPlansItem } from "./entry.ts";
import type { PlansEnv } from "./plan-file.ts";

const ORCH = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;

function makeBox(
  planText: string,
  options?: { cache?: string; ghScript?: string; assets?: string; env?: Record<string, string> },
) {
  const dir = mkdtempSync(join(tmpdir(), "item-sync-"));
  const home = join(dir, "home");
  const cfg = join(home, ".config/agent-orchestration");
  const work = join(dir, "work");
  const bin = join(dir, "bin");
  mkdirSync(join(cfg, "plans"), { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const assets = join(cfg, "assets.yaml");
  writeFileSync(assets, options?.assets ?? "version: 1\npreferences: {}\n");
  writeFileSync(join(cfg, "plans/harvest.md"), planText);
  if (options?.cache !== undefined) writeFileSync(join(cfg, ".forge-states.json"), options.cache);
  if (options?.ghScript !== undefined) {
    const gh = join(bin, "gh");
    writeFileSync(gh, options.ghScript);
    chmodSync(gh, 0o755);
  }
  const env: Record<string, string> = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    PATH: `${bin}:/usr/bin:/bin`,
    LANG: "C.UTF-8",
    ...options?.env,
  };
  const plansEnv: PlansEnv = {
    cwd: work,
    home,
    repoRoot: work,
    assetsPath: assets,
    env,
  };
  return { dir, cfg, env, plansEnv, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function oracle(box: ReturnType<typeof makeBox>, argv: string[]) {
  const r = spawnSync("python3", [ORCH, ...argv], {
    cwd: box.plansEnv.cwd,
    env: { ...box.env, PYTHONDONTWRITEBYTECODE: "1", _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });
  return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr };
}

const OPEN_PLAN = `# Harvest

Repo: maintainers/orchard

## Current state

- Owner thread: t-1

### Items

| ID     | Item   | State   | PR / issue | Needs owner | Threads | Note |
| ------ | ------ | ------- | ---------- | ----------- | ------- | ---- |
| item-7 | Prune  | pending | #7         | no          | t-1     | note |
| item-8 | Graft  | done    | #8         | no          |         | ok   |
`;

const CLOSED_PLAN = `# Harvest

## Current state

- Owner thread: t-1

<!-- orch:closed 2026-12-01T00:00:00+00:00 done -->
`;

const NO_OWNER_PLAN = `# Harvest

Repo: maintainers/orchard

## Current state

### Items

| ID     | Item   | State   | PR / issue | Needs owner | Threads | Note |
| ------ | ------ | ------- | ---------- | ----------- | ------- | ---- |
| item-7 | Prune  | pending | #7         | no          | t-1     | note |
`;

const NUMERIC_THREAD_PLAN = `# Harvest

Repo: maintainers/orchard

## Current state

- Owner thread: t-1

### Items

| ID     | Item  | State   | PR / issue | Needs owner | Threads | Thread harnesses         | Note |
| ------ | ----- | ------- | ---------- | ----------- | ------- | ------------------------ | ---- |
| item-7 | Prune | pending | #7         | no          | 20, 3   | {"20": "t3", "3": "t3"}  | note |
`;

const REVIEW_AND_DROPPED_PLAN = `# Harvest

Repo: maintainers/orchard

## Current state

- Owner thread: t-1

### Items

| ID     | Item  | State                                                | PR / issue | Needs owner | Threads | Note |
| ------ | ----- | ---------------------------------------------------- | ---------- | ----------- | ------- | ---- |
| item-7 | Prune | done; dropped obsolete follow-up                     | #7         | no          | t-1     | note |
| item-8 | Graft | pending (waiting for review, waiting for review)     | #8         | no          | t-1     | note |
`;

const NO_REFS_PLAN = `# Harvest

Repo: maintainers/orchard

## Current state

- Owner thread: t-1

### Items

| ID     | Item   | State   | PR / issue | Needs owner | Threads | Note |
| ------ | ------ | ------- | ---------- | ----------- | ------- | ---- |
| item-7 | Prune  | pending |            | no          | t-1     | note |
`;

void test("item sync matches Python when gh is unavailable", () => {
  for (const args of [
    ["item", "sync", "harvest"],
    ["item", "sync", "harvest", "--apply"],
    ["item", "sync", "harvest", "--receipt"],
  ]) {
    const a = makeBox(OPEN_PLAN);
    const b = makeBox(OPEN_PLAN);
    try {
      const ts = runPlansItem(args.slice(1), a.plansEnv);
      const py = oracle(b, args);
      assert.equal(ts.status, "handled");
      assert.equal(ts.exitCode, py.exitCode);
      assert.equal(ts.stdout, py.stdout);
      assert.equal(ts.stderr, py.stderr);
      assert.equal(
        readFileSync(join(a.cfg, ".forge-states.json.lock"), "utf8"),
        readFileSync(join(b.cfg, ".forge-states.json.lock"), "utf8"),
      );
    } finally {
      a.cleanup();
      b.cleanup();
    }
  }
});

void test("item sync handles closed plans and plans without forge refs", () => {
  const closedA = makeBox(CLOSED_PLAN);
  const closedB = makeBox(CLOSED_PLAN);
  const emptyA = makeBox(NO_REFS_PLAN);
  const emptyB = makeBox(NO_REFS_PLAN);
  try {
    const cts = runPlansItem(["sync", "harvest"], closedA.plansEnv);
    const cpy = oracle(closedB, ["item", "sync", "harvest"]);
    assert.deepEqual(cts, { status: "handled", ...cpy });

    const ets = runPlansItem(["sync", "harvest", "--receipt"], emptyA.plansEnv);
    const epy = oracle(emptyB, ["item", "sync", "harvest", "--receipt"]);
    assert.deepEqual(ets, { status: "handled", ...epy });
  } finally {
    closedA.cleanup();
    closedB.cleanup();
    emptyA.cleanup();
    emptyB.cleanup();
  }
});

void test("item sync defers when forge state cache exists or gh returns a state", () => {
  const cached = makeBox(OPEN_PLAN, { cache: "{}\n" });
  const live = makeBox(OPEN_PLAN, {
    ghScript: '#!/bin/sh\nprintf \'{"data":{"repository":{"r7":{"issueState":"CLOSED"}}}}\'\n',
  });
  const observer = makeBox(OPEN_PLAN, { env: { AO_FORGE_OBSERVER_CACHE: "/tmp/obs.json" } });
  const ttlZero = makeBox(OPEN_PLAN, {
    assets: "version: 1\npreferences:\n  board:\n    forge_cache_ttl_seconds: 0\n",
  });
  const timeoutSet = makeBox(OPEN_PLAN, {
    assets: "version: 1\npreferences:\n  board:\n    forge_timeout_seconds: 5\n",
  });
  const numeric = makeBox(NUMERIC_THREAD_PLAN);
  try {
    assert.equal(runPlansItem(["sync", "harvest"], cached.plansEnv).status, "defer");
    assert.equal(runPlansItem(["sync", "harvest"], live.plansEnv).status, "defer");
    assert.equal(runPlansItem(["sync", "harvest", "--apply"], observer.plansEnv).status, "defer");
    assert.equal(runPlansItem(["sync", "harvest"], ttlZero.plansEnv).status, "defer");
    assert.equal(runPlansItem(["sync", "harvest"], timeoutSet.plansEnv).status, "defer");
    assert.equal(runPlansItem(["sync", "harvest", "--receipt"], numeric.plansEnv).status, "defer");
  } finally {
    cached.cleanup();
    live.cleanup();
    observer.cleanup();
    ttlZero.cleanup();
    timeoutSet.cleanup();
    numeric.cleanup();
  }
});

void test("item sync matches Python without Owner thread, dropped/review states, and large gh output", () => {
  const noOwnerA = makeBox(NO_OWNER_PLAN);
  const noOwnerB = makeBox(NO_OWNER_PLAN);
  const statesA = makeBox(REVIEW_AND_DROPPED_PLAN);
  const statesB = makeBox(REVIEW_AND_DROPPED_PLAN);
  const bigGh = `#!/bin/sh\n${process.execPath} -e 'console.log(JSON.stringify({data:{repository:{r7:{issueState:"CLOSED",body:"x".repeat(1200000)}}}}))'\n`;
  const bigA = makeBox(OPEN_PLAN, { ghScript: bigGh });
  const bigB = makeBox(OPEN_PLAN, { ghScript: bigGh });
  try {
    assert.deepEqual(runPlansItem(["sync", "harvest", "--receipt"], noOwnerA.plansEnv), {
      status: "handled",
      ...oracle(noOwnerB, ["item", "sync", "harvest", "--receipt"]),
    });
    assert.deepEqual(runPlansItem(["sync", "harvest", "--receipt"], statesA.plansEnv), {
      status: "handled",
      ...oracle(statesB, ["item", "sync", "harvest", "--receipt"]),
    });
    // Large valid gh response returning CLOSED must defer (never silently swallow ENOBUFS).
    assert.equal(runPlansItem(["sync", "harvest"], bigA.plansEnv).status, "defer");
  } finally {
    noOwnerA.cleanup();
    noOwnerB.cleanup();
    statesA.cleanup();
    statesB.cleanup();
    bigA.cleanup();
    bigB.cleanup();
  }
});
