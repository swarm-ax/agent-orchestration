import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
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

import { dispatchSliceA } from "./slice-a.ts";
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
db.rollback()
`;

const python = `
import datetime, sys, types, uuid
sys.path.insert(0, sys.argv[1])
import orch
stamp = datetime.datetime.fromisoformat(sys.argv[2])
keys = iter(sys.argv[3].split(','))
uuid.uuid4 = lambda: types.SimpleNamespace(hex=next(keys))
orch.get_now = lambda value=None: stamp
sys.argv = ['orch.py', *sys.argv[4:]]
raise SystemExit(orch.main())
`;

type Case = {
  name: string;
  args: string[];
  state: string | ((file: string) => string);
  noAssets?: boolean;
  policy?: string;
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
const target = ["--target", "host-a"];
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
    name: "prod-check defers a pending-land hold",
    defers: true,
    args: ["prod-check", ...target, ...nowFlag],
    state: "{}",
    policy: "- Prod: host-a\n",
  },
  {
    name: "prod-check leaves an unrelated hold in place",
    args: ["prod-check", ...target, ...nowFlag],
    state: surfacePending,
  },
  {
    name: "decide writes the plan and resolves its pending gate",
    args: ["decide", "p.md", "a", "yes", ...nowFlag],
    state: decidePending,
  },
  {
    name: "decide without assets resolves a gate under the plan repository basename",
    args: ["decide", "p.md", "a", "yes", ...nowFlag],
    noAssets: true,
    header: "Repo: acme/widget\n",
    state: (file) => decidePending(file, "widget"),
  },
  {
    name: "prod-check holds during observation even with a plan exception",
    defers: true,
    args: [
      "prod-check",
      ...target,
      "--plan-exception",
      "--observation-until",
      "2026-12-25T10:00:00.123-03:00",
      ...nowFlag,
    ],
    state: "{}",
    policy: "- Prod: host-a\n",
  },
  {
    name: "prod-check holds for production approval",
    defers: true,
    args: ["prod-check", ...target, "--plan-exception", ...nowFlag],
    state: "{}",
    policy: "- Prod: host-a\n- Prod-changes: ask\n",
  },
  {
    name: "prod-check resolves its hold through a plan exception",
    args: ["prod-check", ...target, "--plan-exception", ...nowFlag],
    state: pending("prod-check", itemHash("host-a")),
    policy: "- Prod: host-a\n",
  },
  {
    name: "prod-check reports and clears malformed JSON",
    args: ["prod-check", ...target, ...nowFlag],
    state: "{\n",
  },
  {
    name: "item edits beside a pending gate",
    args: ["item", "p.md", "a", "--note", "updated", ...nowFlag],
    noAssets: true,
    state: surfacePending,
  },
  {
    name: "a symlinked index defers without modifying either path",
    args: ["surface"],
    state: surfacePending,
    link: true,
  },
];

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
      writeFileSync(
        join(cwd, "AGENTS.md"),
        "## Orchestration\n- Repo-name: demo\n" + (entry.policy ?? ""),
      );
      if (entry.link === true) symlinkSync(indexFile, index);
      const setup = () => {
        writeFileSync(planPath, plan.replace("\n\n", `\n\n${entry.header ?? ""}`));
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
        const child = spawn("python3", ["-c", holdLock, lock, ready], { cwd, env });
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
          env,
          nativeAvailable: true,
          nodeAvailable: true,
        },
      };
      const actual = (command === "surface" ? dispatchSliceA : dispatchSliceC)(
        command,
        args,
        context,
      );
      if (finished !== undefined) assert.equal(await finished, 0);
      const state = snapshot();
      if (entry.link === true) {
        assert.equal(actual.status, "defer");
        assert.deepEqual(state, before);
        assert.equal(existsSync(lock), false);
        return;
      }
      if (entry.defers === true) {
        assert.equal(actual.status, "defer");
        assert.deepEqual(state, before);
        const held = spawnSync("python3", ["-c", python, oracle, now, "synthetic", ...entry.args], {
          cwd,
          env,
          encoding: "utf8",
          timeout: 10_000,
        });
        assert.equal(held.status, 3, held.stderr);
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
      setup();
      const expected = spawnSync("python3", ["-c", python, oracle, now, keys, ...entry.args], {
        cwd,
        env,
        encoding: "utf8",
        timeout: 10_000,
      });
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
