import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { dispatchSliceC } from "./slice-c.ts";

const oracle = new URL("../../../skills/agent-orchestration/scripts/", import.meta.url).pathname;
const now = "2026-12-25T12:00:00+00:00";
const plan = `# Test plan

Owner thread: t-1

## Current state

### Items

| ID | Item | State | PR / issue | Needs owner | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- |
| a | Test item | pending | | yes: proceed? | | | |
`;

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
  state: string | ((file: string) => string);
  noAssets?: boolean;
  leavesPending?: boolean;
  repo?: string;
  origin?: boolean;
  gitEnv?: Record<string, string>;
  unreadable?: boolean;
  noOwner?: boolean;
  /** Extra plan header lines. */
  header?: string;
  busy?: boolean;
  defers?: boolean;
  link?: boolean;
};

function pending(gate: string, item: string): string {
  const ref = `demo/${item}`;
  return JSON.stringify({
    [`${gate}:${ref}`]: {
      gate,
      ref,
      reason: "pending-land",
      inputs: "original",
      grants: {},
      retry_after: null,
      followups: [],
    },
  });
}

const surfacePending = pending("surface", "unreferenced");
const itemHash = (text: string) =>
  `item-${createHash("sha256").update(JSON.stringify(text)).digest("hex").slice(0, 24)}`;
function decidePending(file: string, repo = "demo"): string {
  const scope = createHash("sha256")
    .update(JSON.stringify([file, null]))
    .digest("hex")
    .slice(0, 12);
  return pending("decide", itemHash(`${scope}:${itemHash("a")}`)).replaceAll("demo/", `${repo}/`);
}

const nowFlag = ["--now", now];
const decide = ["decide", "p.md", "a", "yes", ...nowFlag];
const cases: Case[] = [
  {
    name: "decide resolves its pending gate under the Python lock",
    args: decide,
    state: surfacePending,
    busy: true,
  },
  ...["", "/", "\\"].map((suffix): Case => ({
    name: `decide without assets follows the oracle's plan Repo (suffix ${JSON.stringify(suffix)})`,
    args: decide,
    noAssets: true,
    header: `Repo: acme/widget${suffix}\n`,
    // Trailing separators fail the oracle's forge grammar; the checkout is deliberately different.
    repo: "demo",
    leavesPending: suffix !== "",
    state: (file) => decidePending(file, "widget"),
  })),
  {
    name: "decide keeps the unspaced gate pending for an origin with trailing whitespace",
    args: decide,
    noAssets: true,
    origin: true,
    state: (file) =>
      JSON.stringify({
        ...JSON.parse(decidePending(file, "widget")),
        ...JSON.parse(decidePending(file, itemHash("widget"))),
      }),
  },
  ...["GIT_COMMON_DIR", "GIT_WORK_TREE"].map((key): Case => ({
    name: `decide defers ${key} before policy`,
    args: decide,
    gitEnv: { [key]: "" },
    defers: true,
    state: decidePending,
  })),
  {
    name: "decide defers a hold without an owner",
    args: decide,
    noOwner: true,
    defers: true,
    state: decidePending,
  },
  {
    name: "decide defers an unsupported retry_after without writing",
    args: decide,
    state: (file) => decidePending(file).replace('"retry_after":null', '"retry_after":"x"'),
    defers: true,
  },
  {
    name: "item edits beside a pending gate",
    args: ["item", "p.md", "a", "--note", "updated", ...nowFlag],
    noAssets: true,
    state: surfacePending,
  },
  ...["decide", "item"].flatMap((command) =>
    [{ link: true }, { unreadable: true }].map((index): Case => ({
      name: `${command} defers a ${index.link === true ? "symlinked" : "mode-000"} index`,
      args: command === "decide" ? decide : ["item", "p.md", "a", "--note", "updated", ...nowFlag],
      state: surfacePending,
      ...index,
    })),
  ),
];

const expectsDefer = (entry: Case): boolean =>
  entry.defers === true || entry.link === true || entry.unreadable === true;

function verifyDeferred(
  entry: Case,
  actual: ReturnType<typeof dispatchSliceC>,
  state: (string | null)[],
  before: (string | null)[],
  lock: string,
  planPath: string,
): void {
  assert.deepEqual(Object.keys(actual).sort(), ["reason", "status"]);
  assert.equal(actual.status, "defer");
  if (entry.gitEnv !== undefined) assert.ok(actual.reason.includes("Git state variables"));
  assert.deepEqual(state, before);
  assert.equal(existsSync(lock), false);
  assert.equal(existsSync(planPath + ".items.lock.sqlite"), false);
}

function verifyResolved(entry: Case, state: (string | null)[], planPath: string): void {
  assert.ok(state[0]?.includes('"reason":"resolved-changed"') === true);
  if (entry.origin === true) {
    assert.equal(state[1], decidePending(planPath, "widget") + "\n");
    assert.ok(state[0].includes(`"ref":"${itemHash("widget")}/`));
  } else assert.equal(state[1], null);
}

for (const entry of cases) {
  await test(entry.name, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "gate-writer-"));
    try {
      const assetsPath = join(cwd, "assets.yaml");
      const ledger = join(cwd, "ledger.jsonl");
      const index = ledger + ".gates.json";
      const indexFile = entry.link === true ? join(cwd, "linked.json") : index;
      const planPath = join(cwd, "p.md");
      const lock = index + ".lock.sqlite";
      const ready = join(cwd, "ready");
      const env = {
        HOME: cwd,
        PATH: process.env.PATH,
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_HANDED_OFF: "1",
        AO_HOST_ID: "test-host",
        TZ: "UTC",
        LANG: "C.UTF-8",
      };
      if (entry.noAssets !== true) writeFileSync(assetsPath, "version: 1\n");
      if (entry.origin === true) {
        for (const args of [
          ["init", "-q"],
          ["remote", "add", "origin", "https://example.test/acme/widget%20.git"],
        ]) {
          const git = spawnSync("git", args, {
            cwd,
            env,
            encoding: "utf8",
            timeout: PROCESS_HANG_TIMEOUT_MS,
          });
          assert.equal(git.status, 0, git.stderr);
        }
      } else {
        writeFileSync(
          join(cwd, "AGENTS.md"),
          `## Orchestration\n- Repo-name: ${entry.repo ?? "demo"}\n`,
        );
      }
      if (entry.link === true) symlinkSync(indexFile, index);
      const setup = () => {
        const body = entry.noOwner === true ? plan.replace("Owner thread: t-1\n", "") : plan;
        writeFileSync(planPath, body.replace("\n\n", `\n\n${entry.header ?? ""}`));
        writeFileSync(
          indexFile,
          typeof entry.state === "string" ? entry.state : entry.state(planPath),
        );
        if (existsSync(ledger)) unlinkSync(ledger);
      };
      const snapshot = () =>
        [ledger, indexFile, planPath].map((file) =>
          existsSync(file) ? readFileSync(file, "utf8") : null,
        );
      setup();
      const before = snapshot();
      let finished: Promise<number | null> | undefined;
      if (entry.busy === true) {
        writeFileSync(index + ".next", decidePending(planPath));
        const child = spawn("python3", ["-c", holdLock, lock, ready, index], { cwd, env });
        finished = new Promise<number | null>((done) => child.once("exit", done));
        for (let i = 0; !existsSync(ready) && i < 100; i++)
          await new Promise((done) => setTimeout(done, 5));
        assert.ok(existsSync(ready));
      }
      const [command = "", ...args] = entry.args;
      const context = {
        cwd,
        assetsPath,
        route: {
          assets: { preferences: { runtime: { engine: "ts" } } },
          env: { ...env, ...entry.gitEnv },
          nativeAvailable: true,
          nodeAvailable: true,
        },
      };
      if (entry.unreadable === true) chmodSync(indexFile, 0);
      const actual = dispatchSliceC(command, args, context);
      if (entry.unreadable === true) chmodSync(indexFile, 0o600);
      if (finished !== undefined) assert.equal(await finished, 0);
      const state = snapshot();
      const oracleRun = (keys: string) =>
        spawnSync("python3", ["-c", python, oracle, keys, ...entry.args], {
          cwd,
          env,
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
        });
      if (expectsDefer(entry)) {
        verifyDeferred(entry, actual, state, before, lock, planPath);
        return;
      }
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      // Use the native row's random seal for the oracle so the ledger comparison is exact.
      const keys = (state[0] ?? "")
        .trim()
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => (JSON.parse(line) as { idempotency_key: string }).idempotency_key)
        .join(",");
      if (entry.leavesPending === true) {
        assert.equal(state[0], null);
        assert.equal(state[1], before[1]);
      } else if (command === "decide") {
        verifyResolved(entry, state, planPath);
      }
      setup();
      if (entry.busy === true) writeFileSync(index, decidePending(planPath));
      const expected = oracleRun(keys);
      assert.ifError(expected.error);
      assert.deepEqual(actual, {
        status: "handled",
        exitCode: expected.status,
        stdout: expected.stdout,
        stderr: expected.stderr,
      });
      assert.deepEqual(state, snapshot());
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  });
}

for (const missing of ["item-999", "bad"]) {
  await test(`R4: decide --reject matches Python missing-item diagnostic for ${missing}`, () => {
    const cwd = mkdtempSync(join(tmpdir(), "decide-reject-r4-"));
    try {
      const assetsPath = join(cwd, "assets.yaml");
      const plansDir = join(cwd, "plans");
      mkdirSync(plansDir, { recursive: true });
      writeFileSync(assetsPath, "version: 1\n");
      writeFileSync(
        join(plansDir, "harvest.md"),
        plan.replace("| a | First |", "| item-9 | Water |"),
      );
      const env = {
        HOME: cwd,
        PATH: process.env.PATH,
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_HANDED_OFF: "1",
        TZ: "UTC",
        LANG: "C.UTF-8",
      };
      const argv = ["--reject", "harvest", missing];
      const actual = dispatchSliceC("decide", argv, {
        cwd,
        route: {
          assets: { preferences: { runtime: { engine: "ts" } } },
          env,
          nativeAvailable: true,
          nodeAvailable: true,
        },
        repoRoot: cwd,
      });
      const expected = spawnSync("python3", [join(oracle, "orch.py"), "decide", ...argv], {
        cwd,
        env,
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      assert.ifError(expected.error);
      assert.deepEqual(actual, {
        status: "handled",
        exitCode: expected.status,
        stdout: expected.stdout,
        stderr: expected.stderr,
      });
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  });
}

for (const [label, rows] of [
  ["single title", "| item-10 | Sharpen | pending | #10 | no | | | |\n"],
  [
    "duplicate title",
    "| item-10 | Sharpen | pending | #10 | no | | | |\n| item-11 | Sharpen | pending | #11 | no | | | |\n",
  ],
] as const) {
  await test(`R4a: decide --reject matches Python for ${label}`, () => {
    const cwd = mkdtempSync(join(tmpdir(), "decide-reject-r4a-"));
    try {
      const assetsPath = join(cwd, "assets.yaml");
      const plansDir = join(cwd, "plans");
      mkdirSync(plansDir, { recursive: true });
      writeFileSync(assetsPath, "version: 1\n");
      const content = plan.replace(
        "| a | Test item | pending | | yes: proceed? | | | |",
        rows.trimEnd(),
      );
      assert.notEqual(content, plan, "test template replacement must match plan fixture");
      writeFileSync(join(plansDir, "harvest.md"), content);
      const env = {
        HOME: cwd,
        PATH: process.env.PATH,
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_HANDED_OFF: "1",
        TZ: "UTC",
        LANG: "C.UTF-8",
      };
      const argv = ["--reject", "harvest", "Sharpen"];
      const actual = dispatchSliceC("decide", argv, {
        cwd,
        route: {
          assets: { preferences: { runtime: { engine: "ts" } } },
          env,
          nativeAvailable: true,
          nodeAvailable: true,
        },
        repoRoot: cwd,
      });
      const expected = spawnSync("python3", [join(oracle, "orch.py"), "decide", ...argv], {
        cwd,
        env,
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      assert.ifError(expected.error);
      assert.deepEqual(actual, {
        status: "handled",
        exitCode: expected.status,
        stdout: expected.stdout,
        stderr: expected.stderr,
      });
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  });
}

for (const extra of [
  ["--source"],
  ["--reuse"],
  ["--source", "t-1", "--reuse"],
  ["--reuse", "t-1", "--source"],
] as const) {
  await test(`R4: decide --reject with ${extra.join(" ")} defers with zero writes`, () => {
    const cwd = mkdtempSync(join(tmpdir(), "decide-reject-r4-"));
    try {
      const assetsPath = join(cwd, "assets.yaml");
      const plansDir = join(cwd, "plans");
      mkdirSync(plansDir, { recursive: true });
      writeFileSync(assetsPath, "version: 1\n");
      writeFileSync(join(plansDir, "harvest.md"), plan);
      const env = {
        HOME: cwd,
        PATH: process.env.PATH,
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_HANDED_OFF: "1",
        TZ: "UTC",
        LANG: "C.UTF-8",
      };
      const argv = ["--reject", "harvest", "a", ...extra];
      const actual = dispatchSliceC("decide", argv, {
        cwd,
        route: {
          assets: { preferences: { runtime: { engine: "ts" } } },
          env,
          nativeAvailable: true,
          nodeAvailable: true,
        },
        repoRoot: cwd,
      });
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.equal(existsSync(join(plansDir, "harvest.md.items.lock.sqlite")), false);
      const expected = spawnSync("python3", [join(oracle, "orch.py"), "decide", ...argv], {
        cwd,
        env,
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      assert.ifError(expected.error);
      assert.equal(expected.status, 2);
      assert.equal(expected.stderr.includes("expected one argument"), true, expected.stderr);
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  });
}

for (const [label, argv] of [
  ["F1: path-like plan arg", ["--reject", "./harvest.md", "a"]],
  ["F2: missing item with --source", ["--reject", "harvest", "--source", "t-1"]],
] as const) {
  await test(`${label} defers with zero writes`, () => {
    const cwd = mkdtempSync(join(tmpdir(), "decide-reject-f12-"));
    try {
      const assetsPath = join(cwd, "assets.yaml");
      const plansDir = join(cwd, "plans");
      mkdirSync(plansDir, { recursive: true });
      writeFileSync(assetsPath, "version: 1\n");
      const planPath = join(plansDir, "harvest.md");
      writeFileSync(planPath, plan);
      const env = {
        HOME: cwd,
        PATH: process.env.PATH,
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_HANDED_OFF: "1",
        TZ: "UTC",
        LANG: "C.UTF-8",
      };
      const actual = dispatchSliceC("decide", argv, {
        cwd,
        route: {
          assets: { preferences: { runtime: { engine: "ts" } } },
          env,
          nativeAvailable: true,
          nodeAvailable: true,
        },
        repoRoot: cwd,
      });
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.equal(existsSync(join(plansDir, "harvest.md.items.lock.sqlite")), false);
      assert.equal(readFileSync(planPath, "utf8"), plan);
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  });
}

await test("F3: plan name with spaces defers with zero writes and matches Python", () => {
  const cwd = mkdtempSync(join(tmpdir(), "decide-reject-f3-"));
  try {
    const assetsPath = join(cwd, "assets.yaml");
    const plansDir = join(cwd, "plans");
    mkdirSync(plansDir, { recursive: true });
    writeFileSync(assetsPath, "version: 1\n");
    const planPath = join(plansDir, "fall harvest.md");
    writeFileSync(planPath, plan);
    const env = {
      HOME: cwd,
      PATH: process.env.PATH,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      PYTHONDONTWRITEBYTECODE: "1",
      _AO_HANDED_OFF: "1",
      TZ: "UTC",
      LANG: "C.UTF-8",
    };
    const argv = ["--reject", "fall harvest", "a"];
    const actual = dispatchSliceC("decide", argv, {
      cwd,
      route: {
        assets: { preferences: { runtime: { engine: "ts" } } },
        env,
        nativeAvailable: true,
        nodeAvailable: true,
      },
      repoRoot: cwd,
    });
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.equal(existsSync(join(plansDir, "fall harvest.md.items.lock.sqlite")), false);
    assert.equal(readFileSync(planPath, "utf8"), plan);
    const expected = spawnSync("python3", [join(oracle, "orch.py"), "decide", ...argv], {
      cwd,
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.ifError(expected.error);
    assert.equal(expected.status, 0, expected.stderr);
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});

await test("F4: extra positional argument defers with zero writes and matches Python", () => {
  const cwd = mkdtempSync(join(tmpdir(), "decide-reject-f4-"));
  try {
    const assetsPath = join(cwd, "assets.yaml");
    const plansDir = join(cwd, "plans");
    mkdirSync(plansDir, { recursive: true });
    writeFileSync(assetsPath, "version: 1\n");
    const planPath = join(plansDir, "harvest.md");
    writeFileSync(planPath, plan);
    const env = {
      HOME: cwd,
      PATH: process.env.PATH,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      PYTHONDONTWRITEBYTECODE: "1",
      _AO_HANDED_OFF: "1",
      TZ: "UTC",
      LANG: "C.UTF-8",
    };
    const argv = ["--reject", "harvest", "a", "yes", "extra"];
    const actual = dispatchSliceC("decide", argv, {
      cwd,
      route: {
        assets: { preferences: { runtime: { engine: "ts" } } },
        env,
        nativeAvailable: true,
        nodeAvailable: true,
      },
      repoRoot: cwd,
    });
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.equal(existsSync(join(plansDir, "harvest.md.items.lock.sqlite")), false);
    assert.equal(readFileSync(planPath, "utf8"), plan);
    const expected = spawnSync("python3", [join(oracle, "orch.py"), "decide", ...argv], {
      cwd,
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.ifError(expected.error);
    assert.equal(expected.status, 2);
    assert.equal(expected.stderr.includes("unrecognized arguments: extra"), true, expected.stderr);
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});

await test("R3 F3: decide --reject skips FIFO plans/worker.log.md without blocking", () => {
  const cwd = mkdtempSync(join(tmpdir(), "decide-reject-r3-f3-"));
  try {
    const assetsPath = join(cwd, "assets.yaml");
    const plansDir = join(cwd, "plans");
    mkdirSync(plansDir, { recursive: true });
    writeFileSync(assetsPath, "version: 1\n");
    writeFileSync(join(plansDir, "harvest.md"), plan);
    const fifo = join(plansDir, "worker.log.md");
    const mkfifo = spawnSync("mkfifo", [fifo], {
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.ifError(mkfifo.error);
    assert.equal(mkfifo.status, 0, mkfifo.stderr);
    const env = {
      HOME: cwd,
      PATH: process.env.PATH,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      PYTHONDONTWRITEBYTECODE: "1",
      _AO_HANDED_OFF: "1",
      TZ: "UTC",
      LANG: "C.UTF-8",
    };
    const argv = ["--reject", "harvest", "a"];
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
          import { dispatchSliceC } from ${JSON.stringify(new URL("./slice-c.ts", import.meta.url).href)};
          const res = dispatchSliceC("decide", ${JSON.stringify(argv)}, {
            cwd: ${JSON.stringify(cwd)},
            route: {
              assets: { preferences: { runtime: { engine: "ts" } } },
              env: ${JSON.stringify(env)},
              nativeAvailable: true,
              nodeAvailable: true,
            },
            repoRoot: ${JSON.stringify(cwd)},
          });
          process.stdout.write(JSON.stringify(res));
        `,
      ],
      { cwd, env, encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
    );
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const actual = JSON.parse(child.stdout) as ReturnType<typeof dispatchSliceC>;
    const expected = spawnSync("python3", [join(oracle, "orch.py"), "decide", ...argv], {
      cwd,
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.ifError(expected.error);
    assert.equal(expected.status, 0, expected.stderr);
    assert.deepEqual(actual, {
      status: "handled",
      exitCode: expected.status,
      stdout: expected.stdout,
      stderr: expected.stderr,
    });
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});

await test("F6: decide --reject reports invalid Needs owner cell for incomplete row missing trailing cell", () => {
  const cwd = mkdtempSync(join(tmpdir(), "decide-reject-f6-"));
  try {
    const assetsPath = join(cwd, "assets.yaml");
    const plansDir = join(cwd, "plans");
    mkdirSync(plansDir, { recursive: true });
    writeFileSync(assetsPath, "version: 1\n");
    const incomplete = plan.replace(
      "| a | Test item | pending | | yes: proceed? | | | |",
      "| a | Test item | pending | | no | | |",
    );
    assert.notEqual(incomplete, plan, "test template replacement must match plan fixture");
    writeFileSync(join(plansDir, "harvest.md"), incomplete);
    const env = {
      HOME: cwd,
      PATH: process.env.PATH,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      PYTHONDONTWRITEBYTECODE: "1",
      _AO_HANDED_OFF: "1",
      TZ: "UTC",
      LANG: "C.UTF-8",
    };
    const argv = ["--reject", "harvest", "a"];
    const actual = dispatchSliceC("decide", argv, {
      cwd,
      route: {
        assets: { preferences: { runtime: { engine: "ts" } } },
        env,
        nativeAvailable: true,
        nodeAvailable: true,
      },
      repoRoot: cwd,
    });
    const expected = spawnSync("python3", [join(oracle, "orch.py"), "decide", ...argv], {
      cwd,
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.ifError(expected.error);
    assert.equal(expected.status, 1);
    assert.equal(
      expected.stdout,
      "action: use the ID of an existing item with a valid Needs owner cell\n",
    );
    assert.deepEqual(actual, {
      status: "handled",
      exitCode: expected.status,
      stdout: expected.stdout,
      stderr: expected.stderr,
    });
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});

for (const badCell of ["{}", "[null]"]) {
  await test(`R1: decide --reject rejects wrong-shape Rejected decisions cell ${badCell} with Python parity`, () => {
    const cwd = mkdtempSync(join(tmpdir(), "decide-reject-r1-"));
    try {
      const assetsPath = join(cwd, "assets.yaml");
      const plansDir = join(cwd, "plans");
      mkdirSync(plansDir, { recursive: true });
      writeFileSync(assetsPath, "version: 1\n");
      const badRejected = `# Test plan

Owner thread: t-1

## Current state

### Items

| ID | Item | State | PR / issue | Needs owner | Note | After | Updated | Rejected decisions |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| item-9 | Test item | pending | | yes: proceed? | | | | ${badCell} |
`;
      const planPath = join(plansDir, "harvest.md");
      writeFileSync(planPath, badRejected);
      const env = {
        HOME: cwd,
        PATH: process.env.PATH,
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_HANDED_OFF: "1",
        TZ: "UTC",
        LANG: "C.UTF-8",
      };
      const argv = ["--reject", "harvest", "item-9"];
      const actual = dispatchSliceC("decide", argv, {
        cwd,
        route: {
          assets: { preferences: { runtime: { engine: "ts" } } },
          env,
          nativeAvailable: true,
          nodeAvailable: true,
        },
        repoRoot: cwd,
      });
      const expected = spawnSync("python3", [join(oracle, "orch.py"), "decide", ...argv], {
        cwd,
        env,
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      assert.ifError(expected.error);
      assert.equal(expected.status, 1);
      assert.equal(expected.stdout, "action: repair the item's Rejected decisions cell\n");
      assert.deepEqual(actual, {
        status: "handled",
        exitCode: expected.status,
        stdout: expected.stdout,
        stderr: expected.stderr,
      });
      assert.equal(readFileSync(planPath, "utf8"), badRejected);
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  });
}

await test("R1: decide --reject handles truncated JSON in Rejected decisions cell without changing the plan", () => {
  const cwd = mkdtempSync(join(tmpdir(), "decide-reject-r1-json-"));
  try {
    const assetsPath = join(cwd, "assets.yaml");
    const plansDir = join(cwd, "plans");
    mkdirSync(plansDir, { recursive: true });
    writeFileSync(assetsPath, "version: 1\n");
    const badRejected = `# Test plan

Owner thread: t-1

## Current state

### Items

| ID | Item | State | PR / issue | Needs owner | Note | After | Updated | Rejected decisions |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| item-9 | Test item | pending | | yes: proceed? | | | | [ |
`;
    const planPath = join(plansDir, "harvest.md");
    writeFileSync(planPath, badRejected);
    const env = {
      HOME: cwd,
      PATH: process.env.PATH,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      PYTHONDONTWRITEBYTECODE: "1",
      _AO_HANDED_OFF: "1",
      TZ: "UTC",
      LANG: "C.UTF-8",
    };
    const argv = ["--reject", "harvest", "item-9"];
    const actual = dispatchSliceC("decide", argv, {
      cwd,
      route: {
        assets: { preferences: { runtime: { engine: "ts" } } },
        env,
        nativeAvailable: true,
        nodeAvailable: true,
      },
      repoRoot: cwd,
    });
    assert.equal(readFileSync(planPath, "utf8"), badRejected);
    const expected = spawnSync("python3", [join(oracle, "orch.py"), "decide", ...argv], {
      cwd,
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.ifError(expected.error);
    assert.equal(expected.status, 1);
    assert.equal(expected.stdout, "action: Expecting value: line 1 column 2 (char 1)\n");
    assert.deepEqual(actual, {
      status: "handled",
      exitCode: expected.status,
      stdout: "action: repair the item's Rejected decisions cell\n",
      stderr: expected.stderr,
    });
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});

const answered = `[{"at":"2026-12-01T00:00:00+00:00","text":"ship it","source":"t-2"}]`;
const advised = `${plan.slice(0, plan.indexOf("| ID |"))}| ID | Item | State | PR / issue | Needs owner | Updated | decisions |
| --- | --- | --- | --- | --- | --- | --- |
| a | Test item | pending | | yes: proceed? | | ${answered} |
`;

for (const [label, argv, content, writes] of [
  ["F2: empty --reuse value", ["--reject", "harvest", "a", "--reuse", ""], plan, false],
  ["R2: relative plan path", ["--reject", "plans/harvest.md", "a"], plan, false],
  ["R2: relative plan path with advice", ["--reject", "plans/harvest.md", "a"], advised, true],
] as const) {
  await test(`${label}: decide --reject matches Python`, () => {
    const cwd = mkdtempSync(join(tmpdir(), "decide-reject-r2-"));
    try {
      const assetsPath = join(cwd, "assets.yaml");
      const plansDir = join(cwd, "plans");
      mkdirSync(plansDir, { recursive: true });
      writeFileSync(assetsPath, "version: 1\n");
      const planPath = join(plansDir, "harvest.md");
      const env = {
        HOME: cwd,
        PATH: process.env.PATH,
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_HANDED_OFF: "1",
        TZ: "UTC",
        LANG: "C.UTF-8",
      };
      const full = [...argv, "--now", now];
      writeFileSync(planPath, content);
      const expected = spawnSync("python3", [join(oracle, "orch.py"), "decide", ...full], {
        cwd,
        env,
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      assert.ifError(expected.error);
      const expectedPlan = readFileSync(planPath, "utf8");
      assert.equal(expectedPlan !== content, writes);
      writeFileSync(planPath, content);
      const actual = dispatchSliceC("decide", full, {
        cwd,
        route: {
          assets: { preferences: { runtime: { engine: "ts" } } },
          env,
          nativeAvailable: true,
          nodeAvailable: true,
        },
        repoRoot: cwd,
      });
      assert.deepEqual(actual, {
        status: "handled",
        exitCode: expected.status,
        stdout: expected.stdout,
        stderr: expected.stderr,
      });
      assert.equal(readFileSync(planPath, "utf8"), expectedPlan);
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  });
}

await test("F1: decide --reject handles legacy Items table without ID column without changing the plan", () => {
  const cwd = mkdtempSync(join(tmpdir(), "decide-reject-f1-no-id-"));
  try {
    const assetsPath = join(cwd, "assets.yaml");
    const plansDir = join(cwd, "plans");
    mkdirSync(plansDir, { recursive: true });
    writeFileSync(assetsPath, "version: 1\n");
    const legacy = `# Legacy plan

Owner thread: t-1

## Current state

### Items

| Item | What | State | Needs owner |
| --- | --- | --- | --- |
| work | Do work | pending | yes: proceed? |
| other | Do other | pending | no |
`;
    const planPath = join(plansDir, "legacy.md");
    writeFileSync(planPath, legacy);
    const env = {
      HOME: cwd,
      PATH: process.env.PATH,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      PYTHONDONTWRITEBYTECODE: "1",
      _AO_HANDED_OFF: "1",
      TZ: "UTC",
      LANG: "C.UTF-8",
    };
    const argv = ["--reject", "legacy", "work"];
    const actual = dispatchSliceC("decide", argv, {
      cwd,
      route: {
        assets: { preferences: { runtime: { engine: "ts" } } },
        env,
        nativeAvailable: true,
        nodeAvailable: true,
      },
      repoRoot: cwd,
    });
    assert.equal(readFileSync(planPath, "utf8"), legacy);
    const expected = spawnSync("python3", [join(oracle, "orch.py"), "decide", ...argv], {
      cwd,
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.ifError(expected.error);
    assert.equal(expected.status, 0, expected.stderr);
    assert.equal(expected.stdout, "action: continue with the open owner question\n");
    assert.deepEqual(actual, {
      status: "handled",
      exitCode: expected.status,
      stdout: expected.stdout,
      stderr: expected.stderr,
    });
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});
