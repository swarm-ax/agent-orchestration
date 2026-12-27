import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { dispatchSliceA } from "./slice-a.ts";

const oracle = new URL("../../../skills/agent-orchestration/scripts/", import.meta.url).pathname;
const now = "2026-12-25T12:00:00+00:00";
const holdLock = `
import os, sqlite3, sys, time
db = sqlite3.connect(sys.argv[1])
os.chmod(sys.argv[1], 0o600)
db.execute('BEGIN IMMEDIATE')
open(sys.argv[2], 'w').close()
time.sleep(0.4)
os.replace(sys.argv[3] + ".next", sys.argv[3])
db.rollback()
`;

const python = `
import sys, types, uuid
sys.path.insert(0, sys.argv[1])
import orch
keys = iter(sys.argv[2].split(','))
uuid.uuid4 = lambda: types.SimpleNamespace(hex=next(keys))
sys.argv = ['orch.py', *sys.argv[3:]]
raise SystemExit(orch.main())
`;

type Case = {
  name: string;
  args: string[];
  state: string;
  checkout?: "escaped-origin" | "common-dir";
  busy?: boolean;
  mayDefer?: boolean;
  link?: boolean;
  unreadable?: boolean;
};

function pending(ref: string): Record<string, object> {
  const gate = "surface";
  return {
    [`${gate}:${ref}`]: {
      gate,
      ref,
      reason: "pending-land",
      inputs: "original",
      grants: {},
      retry_after: null,
      followups: [],
    },
  };
}

const surfacePending = JSON.stringify(pending("demo/unreferenced"));
const nowFlag = ["--now", now];
const cases: Case[] = [
  {
    name: "surface resolves a hold under the Python lock",
    args: ["surface", "--approved", "--phases", "3", ...nowFlag],
    state: surfacePending,
    busy: true,
  },
  {
    name: "surface records an approval hold",
    args: ["surface", "--phases", "3", ...nowFlag],
    state: "{}",
  },
  {
    name: "surface with an explicit repository leaves an unrelated hold intact",
    args: ["surface", "--repo", "demo", ...nowFlag],
    state: surfacePending,
  },
  {
    name: "surface preserves the checkout-derived gate scope",
    args: ["surface", ...nowFlag],
    checkout: "escaped-origin",
    mayDefer: true,
    state: JSON.stringify({
      ...pending("widget/unreferenced"),
      ...pending("item-2c7c7f2b113383b077ac1fbc/unreferenced"),
    }),
  },
  {
    name: "surface uses the root policy of a checkout with GIT_COMMON_DIR",
    args: ["surface", "--phases", "1", ...nowFlag],
    checkout: "common-dir",
    mayDefer: true,
    state: "{}",
  },
  {
    name: "a symlinked index defers without modifying either path",
    args: ["surface", ...nowFlag],
    state: JSON.stringify(pending("other/unreferenced")),
    link: true,
  },
  {
    name: "an unreadable index defers without creating a lock",
    args: ["surface", "--phases", "3", ...nowFlag],
    state: surfacePending,
    unreadable: true,
  },
];

function fixtureCheckout(
  checkout: Case["checkout"],
  root: string,
  env: NodeJS.ProcessEnv,
  assetsPath: string,
): string {
  if (checkout === undefined) {
    writeFileSync(assetsPath, "version: 1\n");
    writeFileSync(join(root, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
    return root;
  }
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: root, env, encoding: "utf8", timeout: 5_000 });
    assert.equal(result.status, 0, result.stderr);
  };
  if (checkout === "escaped-origin") {
    git("init", "--quiet");
    git("remote", "add", "origin", "https://example.invalid/acme/widget%20.git");
    return root;
  }
  const common = join(root, "common");
  git("init", "--quiet", "--separate-git-dir", common);
  unlinkSync(join(root, ".git"));
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  env.GIT_COMMON_DIR = common;
  const child = join(root, "child");
  mkdirSync(child);
  writeFileSync(
    join(root, "AGENTS.md"),
    '## Orchestration\n- Repo-name: demo\n- Surface: {"orchestrator_min_phases": 1}\n',
  );
  writeFileSync(join(child, "AGENTS.md"), "## Orchestration\n- Repo-name: nested\n");
  return child;
}

function assertOracleFixture(
  entry: Case,
  status: number | null,
  stderr: string,
  state: (string | null)[],
  before: (string | null)[],
): void {
  if (entry.checkout === "common-dir") assert.equal(status, 3, stderr);
  if (entry.checkout === "escaped-origin") {
    assert.equal(status, 0, stderr);
    assert.equal(state[1], JSON.stringify(pending("widget/unreferenced")) + "\n");
  }
  if (entry.link === true) {
    assert.equal(status, 0, stderr);
    assert.deepEqual(state, before);
  }
}

async function holdPythonLock(
  lock: string,
  index: string,
  next: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ finished: Promise<number | null> }> {
  const ready = lock + ".ready";
  writeFileSync(index, JSON.stringify(pending("other/unreferenced")));
  writeFileSync(index + ".next", next);
  const child = spawn("python3", ["-c", holdLock, lock, ready, index], { cwd, env });
  const finished = new Promise<number | null>((done) => child.once("exit", done));
  for (let i = 0; !existsSync(ready) && i < 100; i++)
    await new Promise((done) => setTimeout(done, 5));
  assert.ok(existsSync(ready));
  return { finished };
}

for (const entry of cases) {
  await test(entry.name, async () => {
    const root = mkdtempSync(join(tmpdir(), "gate-writer-"));
    try {
      const assetsPath = join(root, "assets.yaml");
      const ledger = join(root, "ledger.jsonl");
      const index = ledger + ".gates.json";
      const indexFile = entry.link === true ? join(root, "linked.json") : index;
      const lock = index + ".lock.sqlite";
      const env: NodeJS.ProcessEnv = {
        HOME: root,
        PATH: process.env.PATH,
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_HANDED_OFF: "1",
        AO_HOST_ID: "test-host",
        TZ: "UTC",
        LANG: "C.UTF-8",
      };
      const cwd = fixtureCheckout(entry.checkout, root, env, assetsPath);
      if (entry.link === true) symlinkSync(indexFile, index);
      const setup = () => {
        writeFileSync(indexFile, entry.state);
        if (existsSync(ledger)) unlinkSync(ledger);
      };
      const snapshot = () =>
        [ledger, indexFile].map((file) => (existsSync(file) ? readFileSync(file, "utf8") : null));
      setup();
      const before = snapshot();
      if (entry.unreadable === true) chmodSync(index, 0);
      const held =
        entry.busy === true ? await holdPythonLock(lock, index, entry.state, cwd, env) : undefined;
      const [command = "", ...args] = entry.args;
      const context = {
        cwd,
        assetsPath,
        route: {
          assets: { preferences: { runtime: { engine: "ts" } } },
          env,
          nativeAvailable: true,
          nodeAvailable: true,
        },
      };
      const actual = dispatchSliceA(command, args, context);
      if (held !== undefined) assert.equal(await held.finished, 0);
      if (entry.unreadable === true) chmodSync(index, 0o600);
      const state = snapshot();
      if (entry.link === true || entry.unreadable === true) {
        assert.equal(actual.status, "defer");
        assert.deepEqual(state, before);
        assert.equal(existsSync(lock), false);
        if (entry.link === true) assert.equal(readlinkSync(index), indexFile);
      } else if (entry.mayDefer === true && actual.status === "defer") {
        assert.deepEqual(state, before);
        assert.equal(existsSync(lock), false);
      } else {
        assert.equal(actual.status, "handled", JSON.stringify(actual));
      }
      // Use the native row's random seal for the oracle so the ledger comparison is exact.
      const keys =
        (state[0] ?? "")
          .trim()
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => (JSON.parse(line) as { idempotency_key: string }).idempotency_key)
          .join(",") || "synthetic";
      setup();
      if (entry.unreadable === true) return;
      const expected = spawnSync("python3", ["-c", python, oracle, keys, ...entry.args], {
        cwd,
        env,
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.ifError(expected.error);
      assertOracleFixture(entry, expected.status, expected.stderr, snapshot(), before);
      if (actual.status === "defer") return;
      assert.deepEqual(actual, {
        status: "handled",
        exitCode: expected.status,
        stdout: expected.stdout,
        stderr: expected.stderr,
      });
      assert.deepEqual(state, snapshot());
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
}
