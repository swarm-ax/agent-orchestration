import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { dispatchSliceA } from "./slice-a.ts";
import { dispatchSliceC } from "./slice-c.ts";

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
  checkout?: "escaped-origin" | "common-dir" | "landed";
  busy?: boolean;
  mayDefer?: boolean;
  link?: boolean;
  unreadable?: boolean;
  policy?: string;
  resolution?: string;
  hold?: "deferred" | "recorded";
};

function pending(ref: string, gate = "surface"): Record<string, object> {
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
const target = ["prod-check", "--target", "host-a", ...nowFlag];
const targetLabel = "item-" + createHash("sha256").update('"host-a"').digest("hex").slice(0, 24);
const prodPending = JSON.stringify(pending(`demo/${targetLabel}`, "prod-check"));
const production = "- Prod: host-a\n";

const cases: Case[] = [
  {
    name: "prod-check keeps an unrelated pending gate",
    args: target,
    state: surfacePending,
  },
  {
    name: "prod-check resolves a production hold through a plan exception",
    args: [...target, "--plan-exception"],
    policy: production,
    state: prodPending,
    resolution: "resolved-exception",
  },
  {
    name: "prod-check resolves production approval through an override",
    args: [...target, "--active-incident", "INC-1", "--change-approved"],
    policy: production + "- Prod-changes: ask\n",
    state: prodPending,
    resolution: "resolved-override",
  },
  {
    name: "prod-check keeps the exact verified landing inputs",
    args: [
      "prod-check",
      "--target",
      "host-a",
      "--landed",
      "--observation-until",
      "2026-12-25T07:00:00.123456-05:00",
      "--now",
      "2026-12-25T12:00:00.123457Z",
    ],
    checkout: "landed",
    policy: production,
    state: prodPending.replace(
      "original",
      createHash("sha256")
        .update(
          JSON.stringify({
            incident: "",
            inside_window: false,
            landed: true,
            mode: "delegate",
            policy: ["host-a"],
            until: "2026-12-25T07:00:00.123456-05:00",
            window_override: "ask",
          }),
        )
        .digest("hex"),
    ),
    resolution: "resolved-unchanged",
  },
  {
    name: "prod-check waits for the Python writer and resolves the replacement hold",
    args: target,
    state: prodPending,
    busy: true,
    resolution: "resolved-changed",
  },
  {
    name: "prod-check reports and clears malformed JSON",
    args: target,
    state: "{\n",
  },
  ...[
    { name: "pending landing", args: [], policy: production },
    {
      name: "the observation window",
      args: ["--plan-exception", "--observation-until", "2026-12-25T10:00:00.123-03:00"],
      policy: production,
    },
    {
      name: "production approval",
      args: ["--plan-exception"],
      policy: production + "- Prod-changes: ask\n",
    },
    {
      name: "unverified landing",
      args: ["--landed"],
      policy: production,
    },
  ].map(({ name, args, policy }): Case => ({
    name: `prod-check recorded hold for ${name}`,
    args: [...target, ...args],
    policy,
    state: prodPending,
    hold: "recorded",
  })),
  {
    name: "prod-check preserves the escaped checkout-derived gate scope",
    args: target,
    checkout: "escaped-origin",
    mayDefer: true,
    state: JSON.stringify({
      ...pending(`widget/${targetLabel}`, "prod-check"),
      ...pending(`item-2c7c7f2b113383b077ac1fbc/${targetLabel}`, "prod-check"),
    }),
  },
  {
    name: "prod-check defers Git location overrides before reading the child policy",
    args: target,
    checkout: "common-dir",
    hold: "deferred",
    state: prodPending,
  },
  {
    name: "prod-check defers a symlinked index",
    args: target,
    state: surfacePending,
    link: true,
  },
  {
    name: "prod-check defers a mode-000 index",
    args: target,
    state: prodPending,
    unreadable: true,
  },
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
  policy = "",
): string {
  if (checkout === undefined) {
    writeFileSync(assetsPath, "version: 1\n");
    writeFileSync(join(root, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n" + policy);
    return root;
  }
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(result.status, 0, result.stderr);
  };
  if (checkout === "escaped-origin") {
    git("init", "--quiet");
    git("remote", "add", "origin", "https://example.invalid/acme/widget%20.git");
    return root;
  }
  if (checkout === "landed") {
    git("init", "-q", "-b", "main");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "Base",
    );
    git("remote", "add", "origin", "https://example.invalid/acme/demo.git");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    writeFileSync(join(root, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n" + policy);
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
    '## Orchestration\n- Repo-name: demo\n- Surface: {"orchestrator_min_phases": 1}\n' + production,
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
  if (entry.checkout === "common-dir" || entry.hold !== undefined) assert.equal(status, 3, stderr);
  if (entry.checkout === "escaped-origin") {
    assert.equal(status, 0, stderr);
    const prod = entry.args[0] === "prod-check";
    const pendingWidget = prod
      ? pending(`widget/${targetLabel}`, "prod-check")
      : pending("widget/unreferenced");
    assert.equal(state[1], JSON.stringify(pendingWidget) + "\n");
  }
  if (entry.resolution !== undefined) {
    assert.equal(status, 0, stderr);
    assert.equal(state[0]?.includes(`"reason":"${entry.resolution}"`), true);
    assert.equal(state[1], null);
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
      const cwd = fixtureCheckout(entry.checkout, root, env, assetsPath, entry.policy);
      const plan = join(root, "p.md");
      writeFileSync(plan, "# Unrelated plan\n\nRepo: acme/widget\n");
      if (entry.link === true) symlinkSync(indexFile, index);
      const setup = () => {
        writeFileSync(indexFile, entry.state);
        if (existsSync(ledger)) unlinkSync(ledger);
      };
      const snapshot = () =>
        [ledger, indexFile, plan].map((file) =>
          existsSync(file) ? readFileSync(file, "utf8") : null,
        );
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
      const dispatch = command === "prod-check" ? dispatchSliceC : dispatchSliceA;
      const actual = dispatch(command, args, context);
      if (held !== undefined) assert.equal(await held.finished, 0);
      if (entry.unreadable === true) chmodSync(index, 0o600);
      const state = snapshot();
      if (entry.link === true || entry.unreadable === true || entry.hold === "deferred") {
        assert.deepEqual(Object.keys(actual).sort(), ["reason", "status"]);
        assert.equal(actual.status, "defer");
        if (entry.checkout === "common-dir")
          assert.ok(actual.reason.includes("Git state variables"));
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
        timeout: PROCESS_HANG_TIMEOUT_MS,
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
