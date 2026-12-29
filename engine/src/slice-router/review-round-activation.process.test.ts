// #617 B7a P10a: review-round activation under `ts` only, wire-node fallback to followRound,
// and explicit proof that a `hybrid` call NEVER writes with both engines.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

import {
  NODE_SLICES,
  PORTED_COMMANDS,
  SLICE_B_COMMANDS,
  dispatchSliceB,
  isSliceB,
  routeCommand,
  type RouteContext,
  type SliceBContext,
} from "./entry.ts";
import { readRecords } from "./record.ts";
import { due } from "./shadow.ts";
import { runNodePorted } from "./wire-node.ts";

const cli = new URL("../cli.ts", import.meta.url).pathname;
const box = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-p10a-activation-")));
after(() => rmSync(box, { recursive: true, force: true }));

function makeRepo(name: string) {
  const dir = join(box, name);
  mkdirSync(dir, { recursive: true });
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: box,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", "--template=");
  writeFileSync(join(dir, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  writeFileSync(join(dir, "app.ts"), "export const v = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "app.ts"), "export const v = 2;\n");
  git("add", "-A");
  git("commit", "-qm", "change");
  return { dir, base, head: git("rev-parse", "HEAD") };
}

function makeSandbox(name: string, assetsText = "preferences:\n  runtime:\n    engine: ts\n") {
  const home = join(box, `home-${name}`);
  const cfg = join(home, ".config/agent-orchestration");
  const state = join(home, ".local/state");
  mkdirSync(cfg, { recursive: true });
  mkdirSync(join(state, "agent-orchestration"), { recursive: true });
  const assets = join(cfg, "assets.yaml");
  const ledger = join(cfg, "ledger.jsonl");
  writeFileSync(assets, assetsText);
  writeFileSync(ledger, "");
  writeFileSync(join(state, "agent-orchestration", "host-id"), "host-p10a\n");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    XDG_STATE_HOME: state,
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-p10a",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { home, state, assets, ledger, env };
}

const readRows = (ledger: string): Record<string, unknown>[] =>
  !existsSync(ledger)
    ? []
    : readFileSync(ledger, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as Record<string, unknown>);

void test("review-round remains on Node by default and outside hybrid activation", () => {
  assert.ok(PORTED_COMMANDS.includes("review-round"), "PORTED_COMMANDS must include review-round");
  assert.ok(
    (SLICE_B_COMMANDS as readonly string[]).includes("review-round"),
    "SLICE_B_COMMANDS must include review-round",
  );
  assert.equal(isSliceB("review-round"), true);
  assert.ok(
    NODE_SLICES.includes("review-round"),
    "NODE_SLICES must include review-round for forms that need the Node port",
  );
  assert.equal(NODE_SLICES.includes("scope"), false, "scope stays native");
  const tsAssets = { preferences: { runtime: { engine: "ts" } } };
  const both = routeCommand("review-round", {
    assets: tsAssets,
    env: {},
    nativeAvailable: true,
    nodeAvailable: true,
  });
  assert.equal(both.runtime, "node");
  assert.ok(both.reason.includes("node_slices"), both.reason);
  const forcedNative = routeCommand("review-round", {
    assets: {
      preferences: { runtime: { engine: "ts", slice_overrides: { "review-round": "native" } } },
    },
    env: {},
    nativeAvailable: true,
    nodeAvailable: true,
  });
  assert.equal(forcedNative.runtime, "node");
  assert.ok(forcedNative.reason.includes("node_slices"), forcedNative.reason);
  const nativeOnly = routeCommand("review-round", {
    assets: tsAssets,
    env: {},
    nativeAvailable: true,
    nodeAvailable: false,
  });
  assert.equal(nativeOnly.runtime, "python-bridge");
  assert.ok(nativeOnly.reason.includes("node_slices"), nativeOnly.reason);
  assert.equal(
    routeCommand("scope", {
      assets: tsAssets,
      env: {},
      nativeAvailable: true,
      nodeAvailable: false,
    }).runtime,
    "native",
  );
  assert.equal(
    due(
      { HOME: box, XDG_STATE_HOME: join(box, "shadow-state"), AO_ENGINE_SHADOW: "1" },
      ["review-round", "--self", "--ref", "PR-1", "--run-id", "s1"],
      box,
      () => 0,
    ),
    undefined,
    "review-round must never enter shadow FORMS",
  );
});

void test("dispatchSliceB runs review-round natively under ts and respects python pins", () => {
  const repo = makeRepo("slice-b-rr");
  const sb = makeSandbox("slice-b-rr");
  const makeCtx = (route: Partial<RouteContext> = {}): SliceBContext => ({
    cwd: repo.dir,
    home: sb.home,
    route: {
      assets: { preferences: { runtime: { engine: "ts" } } },
      env: sb.env,
      nativeAvailable: true,
      nodeAvailable: true,
      ...route,
    },
  });
  const argv = [
    "--self",
    "--ref",
    "PR-10",
    "--run-id",
    "s1",
    "--repo-dir",
    repo.dir,
    "--ledger",
    sb.ledger,
    "--now",
    "2026-12-25T10:00:00Z",
  ];
  assert.deepEqual(dispatchSliceB("review-round", argv, makeCtx({ assets: {} })), {
    status: "defer",
    reason: "runtime engine python",
  });
  assert.deepEqual(
    dispatchSliceB(
      "review-round",
      argv,
      makeCtx({
        assets: {
          preferences: {
            runtime: { engine: "ts", slice_overrides: { "review-round": "python" } },
          },
        },
      }),
    ),
    { status: "defer", reason: "explicit override" },
  );
  const handled = dispatchSliceB("review-round", argv, makeCtx());
  assert.equal(handled.status, "handled", JSON.stringify(handled));
  assert.equal(handled.exitCode, 0);
  assert.ok(handled.stdout.includes("self-review: 1/2 for PR-10"), handled.stdout);
  assert.equal(readRows(sb.ledger).length, 1);
});

await test("runNodePorted handles review-round natively under ts and falls back to follow on defer", async () => {
  const repo = makeRepo("wire-node-rr");
  const sb = makeSandbox("wire-node-rr");
  let followCalls = 0;
  const follow = new Map([
    [
      "review-round",
      () => {
        followCalls += 1;
        return Promise.resolve(9);
      },
    ],
  ]);
  let stdout = "";
  let stderr = "";
  const rc = await runNodePorted(
    [
      "review-round",
      "--self",
      "--ref",
      "PR-11",
      "--run-id",
      "s1",
      "--repo-dir",
      repo.dir,
      "--ledger",
      sb.ledger,
      "--now",
      "2026-12-25T10:00:00Z",
    ],
    {
      env: sb.env,
      cwd: repo.dir,
      follow,
      stdout: (t) => {
        stdout += t;
      },
      stderr: (t) => {
        stderr += t;
      },
    },
  );
  assert.equal(rc, 0, stderr);
  assert.equal(followCalls, 0, "native TS handler must not call followRound");
  assert.ok(stdout.includes("self-review: 1/2 for PR-11"), stdout);
  assert.equal(readRows(sb.ledger).length, 1);

  // Deferred form (--brief) falls back to followRound without writing anything.
  const deferredRc = await runNodePorted(
    ["review-round", "--brief", "--ref", "PR-11", "--repo-dir", repo.dir, "--ledger", sb.ledger],
    {
      env: sb.env,
      cwd: repo.dir,
      follow,
      stdout: () => undefined,
      stderr: () => undefined,
    },
  );
  assert.equal(deferredRc, 9, "deferred review-round must fall back to followRound");
  assert.equal(followCalls, 1);
  assert.equal(readRows(sb.ledger).length, 1);
});

await test("hybrid call NEVER writes review-round with both engines", async () => {
  const repo = makeRepo("hybrid-no-double");
  const sb = makeSandbox("hybrid-no-double", "version: 1\n");
  const argv = [
    "review-round",
    "--self",
    "--ref",
    "PR-12",
    "--run-id",
    "s1",
    "--repo-dir",
    repo.dir,
    "--ledger",
    sb.ledger,
    "--now",
    "2026-12-25T10:00:00Z",
  ];
  // 1) Engine router itself under hybrid + AO_ENGINE_SHADOW=1 defers before writing or calling Python.
  let pythonCalled = 0;
  const routerRc = await runNodePorted(argv, {
    env: { ...sb.env, AO_ENGINE: "hybrid", AO_ENGINE_SHADOW: "1" },
    cwd: repo.dir,
    random: () => 0,
    python: () => {
      pythonCalled += 1;
      return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    },
    stdout: () => undefined,
    stderr: () => undefined,
  });
  assert.equal(routerRc, undefined, "hybrid must defer review-round to Python");
  assert.equal(pythonCalled, 0, "hybrid must not shadow-compare review-round");
  assert.equal(readRows(sb.ledger).length, 0, "TS engine must write 0 rows under hybrid");

  // 2) Full CLI end-to-end under hybrid + AO_ENGINE_SHADOW=1 writes exactly ONE row (Python only).
  const done = spawnSync(process.execPath, [cli, ...argv], {
    cwd: repo.dir,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...sb.env, AO_ENGINE: "hybrid", AO_ENGINE_SHADOW: "1" },
  });
  assert.equal(done.status, 0, done.stderr);
  assert.ok(done.stdout.includes("self-review: 1/2 for PR-12"), done.stdout);
  const rows = readRows(sb.ledger);
  assert.equal(
    rows.length,
    1,
    `expected exactly 1 row, got ${rows.length}: ${JSON.stringify(rows)}`,
  );
  const [first] = rows;
  assert.ok(first !== undefined);
  assert.equal(first.event, "self-review");
  assert.equal(first.run_id, "s1");

  const { records } = readRecords(sb.env);
  const rr = records.filter((r) => r.command === "review-round");
  assert.ok(rr.length >= 1, "hybrid must record the deferred review-round call");
  for (const row of rr) {
    assert.equal(row.defer, "stage not approved");
    assert.equal(row.shadow, undefined);
  }
});

await test("Architect Check #66: two-write fail-closed guard stops after ledger.jsonl and after .gates.json without starting Python", () => {
  const repo = makeRepo("two-write-guard");
  const bin = join(box, "py-spy-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "python3"), '#!/bin/sh\necho py-ran >> "$PY_MARK"\nexit 0\n');
  chmodSync(join(bin, "python3"), 0o755);

  const hook = join(box, "rr-fault-hook.mjs");
  writeFileSync(
    hook,
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const mode = process.env.RR_FAULT ?? "";
if (mode === "post-ledger") {
  let ledgerWrote = false;
  const writeSync = fs.writeSync;
  fs.writeSync = function (fd, data, ...rest) {
    const out = writeSync.call(fs, fd, data, ...rest);
    if (String(data).includes('"event":"review-round"')) ledgerWrote = true;
    return out;
  };
  const close = DatabaseSync.prototype.close;
  DatabaseSync.prototype.close = function () {
    close.call(this);
    if (ledgerWrote) throw new Error("injected fault after ledger.jsonl write");
  };
  syncBuiltinESMExports();
}
if (mode === "post-gates") {
  const renameSync = fs.renameSync;
  fs.renameSync = function (from, to) {
    renameSync.call(fs, from, to);
    if (String(to).endsWith(".gates.json")) {
      throw new Error("injected fault after .gates.json write");
    }
  };
  syncBuiltinESMExports();
}
`,
  );

  for (const [mode, expectGates, expectSuffix] of [
    ["post-ledger", false, "ledger.jsonl"],
    ["post-gates", true, "ledger.jsonl.gates.json"],
  ] as const) {
    const sb = makeSandbox(`guard-${mode}`);
    const pyMark = join(sb.home, "py-ran.mark");
    const argv = [
      "review-round",
      "--ref",
      `PR-guard-${mode}`,
      "--run-id",
      "r1",
      "--result",
      "findings",
      "--finding-class",
      "security=1",
      "--base",
      repo.base,
      "--head",
      repo.head,
      "--evidence",
      "ev1",
      "--repo-dir",
      repo.dir,
      "--ledger",
      sb.ledger,
      "--now",
      "2026-12-25T10:00:00Z",
    ];
    const done = spawnSync(process.execPath, ["--import", hook, cli, ...argv], {
      cwd: repo.dir,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...sb.env,
        PATH: `${bin}:${sb.env.PATH ?? ""}`,
        PY_MARK: pyMark,
        RR_FAULT: mode,
      },
    });
    if (mode === "post-gates") {
      assert.equal(done.status, 0, `${mode}: expected exit 0, got ${done.status}: ${done.stderr}`);
      assert.ok(
        done.stdout.includes(
          "note: gate telemetry could not be recorded; restore the local ledger and gate index\n",
        ),
        `${mode}: missing gate telemetry warning: ${done.stdout}`,
      );
      assert.ok(
        done.stdout.includes("action: fix the findings and re-review the delta\n"),
        `${mode}: missing action line: ${done.stdout}`,
      );
    } else {
      assert.equal(done.status, 1, `${mode}: expected exit 1, got ${done.status}: ${done.stderr}`);
      assert.ok(
        done.stderr.includes(`error: engine failed after writing `) &&
          done.stderr.includes(expectSuffix),
        `${mode}: missing write-guard error naming ${expectSuffix}: ${done.stderr}`,
      );
      assert.ok(
        done.stderr.includes(`action: run tail -n 5 `) && done.stderr.includes(expectSuffix),
        `${mode}: missing action check for ${expectSuffix}: ${done.stderr}`,
      );
    }
    assert.equal(existsSync(pyMark), false, `${mode}: Python must NEVER start after write`);
    assert.equal(
      readRows(sb.ledger).filter((r) => r.event === "review-round").length,
      1,
      `${mode}: ledger.jsonl must contain exactly 1 review-round row`,
    );
    assert.equal(
      existsSync(`${sb.ledger}.gates.json`),
      expectGates,
      `${mode}: .gates.json presence mismatch`,
    );
  }
});

await test("review-round exhausts its 30 s budget without Python or ledger writes", async (t) => {
  const repo = makeRepo("lock-budget");
  const sb = makeSandbox("lock-budget");
  const lock = sb.ledger + ".reviews.lock.sqlite";
  writeFileSync(lock, "", { mode: 0o600 });
  const db = new DatabaseSync(lock);
  db.exec("BEGIN IMMEDIATE");
  let waited = 0;
  let stdout = "";
  let bridge = 0;
  t.mock.method(performance, "now", () => waited);
  t.mock.method(Atomics, "wait", () => {
    if (waited === 30_000) db.exec("ROLLBACK");
    waited += 1000;
    return "timed-out";
  });
  try {
    const rc = await runNodePorted(
      [
        "review-round",
        "--self",
        "--ref",
        "PR-12",
        "--run-id",
        "s1",
        "--ledger",
        sb.ledger,
        "--repo-dir",
        repo.dir,
        "--now",
        "2026-12-25T10:00:00Z",
      ],
      {
        env: { ...sb.env, AO_ENGINE: "ts" },
        cwd: repo.dir,
        stdout: (s) => (stdout += s),
        stderr: (s) => assert.fail(s),
        follow: new Map([["review-round", () => Promise.resolve(++bridge)]]),
      },
    );
    assert.equal(rc, 1);
    assert.equal(
      stdout,
      `action: reviews lock busy for >30s (${lock}); check active orch processes and rerun review-round\n`,
    );
    assert.equal(bridge, 0);
    assert.equal(readFileSync(sb.ledger, "utf8"), "");
  } finally {
    db.close();
  }
});

void test("non-git self-review keeps the native local path", () => {
  const sb = makeSandbox("non-git-self");
  writeFileSync(join(sb.home, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  const result = dispatchSliceB(
    "review-round",
    ["--self", "--ref", "topic", "--run-id", "s1", "--repo", "demo"].concat([
      "--repo-dir",
      sb.home,
      "--ledger",
      sb.ledger,
    ]),
    {
      cwd: sb.home,
      route: {
        assets: { preferences: { runtime: { engine: "ts" } } },
        env: sb.env,
        nativeAvailable: false,
        nodeAvailable: true,
      },
    },
  );
  assert.equal(result.status, "handled", JSON.stringify(result));
  assert.equal(readRows(sb.ledger).length, 1);
});

for (const scenario of ["unrelated", "retry", "contended"] as const) {
  void test(`review-round keeps scoped admission on ${scenario} lock acquisition`, (t) => {
    const repo = makeRepo(scenario);
    const sb = makeSandbox(scenario);
    let locks = 0;
    let time = 0;
    const rawExec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")?.value as (
      this: DatabaseSync,
      sql: string,
    ) => void;
    const exec = (db: DatabaseSync, sql: string) => rawExec.call(db, sql);
    t.mock.method(performance, "now", () => time);
    t.mock.method(Atomics, "wait", () => ((time += 5000), "timed-out"));
    const db = new DatabaseSync(sb.ledger + ".reviews.lock.sqlite");
    chmodSync(sb.ledger + ".reviews.lock.sqlite", 0o600);
    exec(db, "BEGIN IMMEDIATE");
    const wait = Atomics.wait;
    t.mock.method(Atomics, "wait", (...args: Parameters<typeof Atomics.wait>) => {
      exec(db, "ROLLBACK");
      return wait(...args);
    });
    t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
      exec(this, sql);
      if (sql === "BEGIN IMMEDIATE" && this.location()?.endsWith(".reviews.lock.sqlite") === true) {
        locks++;
        if (locks === 1 || scenario === "contended") {
          const row = {
            event: "select",
            role: "reviewer",
            repo: scenario === "unrelated" ? "elsewhere" : "demo",
            ref: scenario === "unrelated" ? "PR-99" : "topic",
            run_id: `race-${locks}`,
          };
          writeFileSync(sb.ledger, JSON.stringify(row) + "\n", { flag: "a" });
        }
      }
    });
    try {
      const result = dispatchSliceB(
        "review-round",
        [
          "--self",
          "--ref",
          "topic",
          "--run-id",
          "s1",
          "--repo-dir",
          repo.dir,
          "--ledger",
          sb.ledger,
        ],
        {
          cwd: repo.dir,
          route: {
            assets: { preferences: { runtime: { engine: "ts" } } },
            env: sb.env,
            nativeAvailable: false,
            nodeAvailable: true,
          },
        },
      );
      if (scenario === "contended") {
        assert.equal(result.status, "defer", JSON.stringify(result));
        assert.equal(result.reason, "the ledger changed meanwhile");
        assert.equal(locks, 3);
      } else {
        assert.equal(result.status, "handled", JSON.stringify(result));
        assert.equal(result.exitCode, 0, result.stdout);
        assert.equal(locks, scenario === "retry" ? 2 : 1);
      }
    } finally {
      db.close();
    }
  });
}
