// Differential parity for shared reader `plans/records.ts` (PR 5c-2):
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

// - readReceipts / pendingRequests / openRequests accept every receipt shape Python accepts
//   (milestone dicts with non-string values / integer keys; launch/complete carrying milestone keys)
// - defer-plan, tick-single-plan, and pause-scan handle `ref ` pauses and foreign Ref cells
//   natively via pauseMatcher / pauseScope / matchingPauseScope instead of deferring.
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { loadSelectedPlan } from "../../commands-routing/defer-plan.ts";
import { requireNoPause } from "../../commands-routing/pause-scan.ts";
import { runTickCommand } from "../board/tick.ts";
import { openRequests, pendingRequests, readPauseSnapshot, readReceipts } from "./records.ts";

const here = import.meta.dirname;
const orch = join(here, "../../../../skills/agent-orchestration/scripts/orch.py");
const cli = join(here, "../../cli.ts");

function makeBox(prefix: string): {
  root: string;
  home: string;
  work: string;
  assets: string;
  env: Record<string, string>;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, "home");
  const work = join(root, "work");
  const bin = join(root, "bin");
  mkdirSync(join(home, "plans"), { recursive: true });
  mkdirSync(join(home, ".config/agent-orchestration"), { recursive: true });
  mkdirSync(join(home, ".local/state"), { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(bin, "gh"), 0o755);
  const assets = join(home, ".config/agent-orchestration/assets.yaml");
  writeFileSync(
    assets,
    "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n",
  );
  writeFileSync(join(home, ".config/agent-orchestration/ledger.jsonl"), "");
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local/state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  return {
    root,
    home,
    work,
    assets,
    env,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function runPy(box: ReturnType<typeof makeBox>, args: string[]) {
  return spawnSync("python3", [orch, ...args], {
    cwd: box.work,
    env: { ...box.env, _AO_HANDED_OFF: "1" },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
}

function runCliNoPy(box: ReturnType<typeof makeBox>, args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: box.work,
    env: { ...box.env, AO_ALLOW_PYTHON: "0", AO_ENGINE: "ts" },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
}

const PLAN_WITH_FOREIGN = (mark = ""): string =>
  [
    "# Plan",
    "",
    "## Current state",
    "- Repo: owner/repo",
    ...(mark ? [mark] : []),
    "",
    "| ID | Item | State | PR / issue | Needs owner | Threads |",
    "| --- | --- | --- | --- | --- | --- |",
    "| a | First | pending | owner/repo#42 | no | |",
    "| b | Second | pending | owner/repo#43 | no | |",
    "| c | Third | pending | https://github.com/owner/repo/pull/44 | no | |",
    "",
  ].join("\n");

const LAUNCH_KEY = `launch-${"1".repeat(32)}`;
const COMPLETE_KEY = `complete-${"2".repeat(32)}`;
const MILESTONE_KEY = `milestone-${"3".repeat(32)}`;

const RICH_RECEIPTS = `{
  "${LAUNCH_KEY}": {
    "item": "a",
    "step": "impl",
    "state": "pending",
    "event": {"2": "x", "1": "y"},
    "report": 1.0
  },
  "${COMPLETE_KEY}": {
    "item": "c",
    "step": "run-1",
    "state": "pending",
    "target": "done",
    "thread": "t-1",
    "before": {"n": 2},
    "changes": {}
  },
  "${MILESTONE_KEY}": {
    "item": "b",
    "thread": "t-2",
    "step": "ev-1",
    "state": "in progress",
    "report": false,
    "event": {"f": 1.0, "big": 12345678901234567890, "2": "x", "1": "y"},
    "before": {"k": 1},
    "changes": {"state": "review"}
  }
}\n`;

void test("readReceipts/openRequests accept milestone non-string dicts and extra launch/complete fields", () => {
  const box = makeBox("records-receipts-");
  try {
    const planPath = join(box.work, "p.md");
    writeFileSync(planPath, PLAN_WITH_FOREIGN());
    writeFileSync(`${planPath}.dispatch.json`, RICH_RECEIPTS);

    const parsed = readReceipts(planPath);
    assert.deepEqual(pendingRequests(parsed), [{ key: LAUNCH_KEY, item: "a", step: "impl" }]);
    assert.deepEqual(openRequests(planPath), [{ key: LAUNCH_KEY, item: "a", step: "impl" }]);

    const py = runPy(box, ["item", "ready", planPath, "--json"]);
    assert.equal(py.status, 0, py.stderr);
    const ts = runCliNoPy(box, ["item", "ready", planPath, "--json"]);
    assert.equal(ts.status, 0, ts.stderr);
    assert.equal(ts.stdout, py.stdout);
  } finally {
    box.cleanup();
  }
});

void test("item ready handles ref pauses and foreign Ref cells identically with AO_ALLOW_PYTHON=0", () => {
  const box = makeBox("records-ready-ref-");
  try {
    const planPath = join(box.work, "p.md");
    writeFileSync(
      planPath,
      PLAN_WITH_FOREIGN('<!-- orch:paused {"ref owner/repo#42": "wait"} -->'),
    );
    const py = runPy(box, ["item", "ready", planPath]);
    assert.equal(py.status, 0, py.stderr);
    const ts = runCliNoPy(box, ["item", "ready", planPath]);
    assert.equal(ts.status, 0, ts.stderr);
    assert.equal(ts.stdout, py.stdout);
    assert.ok(!ts.stdout.includes("ready: a "), ts.stdout);
    assert.ok(ts.stdout.includes("ready: b "), ts.stdout);
    assert.ok(ts.stdout.includes("ready: c "), ts.stdout);
  } finally {
    box.cleanup();
  }
});

void test("defer-plan handles ref pauses and foreign Ref cells without deferring", () => {
  const box = makeBox("records-defer-plan-");
  try {
    const planPath = join(box.home, ".config/agent-orchestration/plans/p.md");
    mkdirSync(dirname(planPath), { recursive: true });
    writeFileSync(
      planPath,
      PLAN_WITH_FOREIGN('<!-- orch:paused {"ref owner/repo#42": "wait"} -->'),
    );
    const selected = loadSelectedPlan("p.md", "b", {
      cwd: box.work,
      assetsPath: box.assets,
      repoRoot: box.work,
      env: { ...box.env, AO_ALLOW_PYTHON: "0" },
    });
    assert.ok("independentLines" in selected, JSON.stringify(selected));
    assert.deepEqual(selected.independentLines, ["independent: c Third"]);
    assert.equal(selected.hasIndependent, true);
  } finally {
    box.cleanup();
  }
});

void test("pause-scan handles ref pauses, foreign Ref cells, snapshots and symlink names", () => {
  const box = makeBox("records-pause-scan-");
  try {
    const planPath = join(box.home, "plans/p.md");
    writeFileSync(
      planPath,
      PLAN_WITH_FOREIGN('<!-- orch:paused {"ref owner/repo#42": "wait"} -->'),
    );
    writeFileSync(
      join(box.home, "plans/p.threads.json"),
      JSON.stringify({
        repo: "repo",
        threads: [{ id: "t-1", ref: "owner/repo#42", state: "running", role: "implementer" }],
      }),
    );
    // Unpaused item b does not throw even with a ref pause, foreign refs and snapshot present.
    assert.doesNotThrow(() => requireNoPause(box.home, "b"));
    // Paused item a (matching via foreign Ref cell) throws.
    assert.throws(() => requireNoPause(box.home, "a"), { message: "a plan may pause this item" });

    // Symlinked plan uses symlink basename (alias), not target basename (real).
    const real = join(box.root, "real.md");
    writeFileSync(real, PLAN_WITH_FOREIGN('<!-- orch:paused {"plan": "stop"} -->'));
    rmSync(planPath);
    rmSync(join(box.home, "plans/p.threads.json"));
    symlinkSync(real, join(box.home, "plans/alias.md"));
    assert.doesNotThrow(() => requireNoPause(box.home, "real"));
    assert.throws(() => requireNoPause(box.home, "alias"), {
      message: "a plan may pause this item",
    });
  } finally {
    box.cleanup();
  }
});

void test("tick handles ref pauses, foreign Ref cells and rich receipts identically to Python", () => {
  const pyBox = makeBox("records-tick-py-");
  const tsBox = makeBox("records-tick-ts-");
  try {
    const snap = JSON.stringify({
      repo: "repo",
      owner_thread: "t-owner",
      threads: [
        { id: "t-owner", ref: "b", state: "running", role: "orchestrator" },
        { id: "t-42", ref: "a", state: "running", role: "implementer" },
        { id: "t-43", ref: "b", state: "running", role: "implementer" },
      ],
    });
    for (const box of [pyBox, tsBox]) {
      const planPath = join(box.work, "p.md");
      writeFileSync(
        planPath,
        PLAN_WITH_FOREIGN('<!-- orch:paused {"ref owner/repo#42": "wait"} -->'),
      );
      writeFileSync(`${planPath}.dispatch.json`, RICH_RECEIPTS);
      writeFileSync(join(box.work, "p.threads.json"), snap);
    }
    const tickEnv = {
      PATH: tsBox.env.PATH,
      HOME: tsBox.home,
      XDG_CONFIG_HOME: tsBox.env.XDG_CONFIG_HOME,
      XDG_STATE_HOME: tsBox.env.XDG_STATE_HOME,
      AGENT_ORCHESTRATION_ASSETS: tsBox.assets,
      LANG: "C.UTF-8",
    };
    const py = runPy(pyBox, ["tick", "--managed", join(pyBox.work, "p.threads.json")]);
    assert.equal(py.status, 0, py.stderr);
    const ts = runTickCommand(["--managed", join(tsBox.work, "p.threads.json")], {
      cwd: tsBox.work,
      home: tsBox.home,
      assetsPath: tsBox.assets,
      env: tickEnv,
    });
    assert.equal(ts.kind, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, py.status, ts.stderr);
    assert.equal(
      ts.stdout.replaceAll(tsBox.root, "<ROOT>"),
      py.stdout.replaceAll(pyBox.root, "<ROOT>"),
    );
  } finally {
    pyBox.cleanup();
    tsBox.cleanup();
  }
});

void test("tick keeps active child thread on row pointed to by a paused item's Ref and matches full p.tick.json", () => {
  const pyBox = makeBox("records-tick-child-py-");
  const tsBox = makeBox("records-tick-child-ts-");
  try {
    const planText = [
      "# Plan",
      "",
      "## Current state",
      "- Repo: owner/repo",
      '<!-- orch:paused {"item b": "wait"} -->',
      "",
      "| ID | Item | State | PR / issue | Needs owner | Threads |",
      "| --- | --- | --- | --- | --- | --- |",
      "| a | First | pending | | no | t-child |",
      "| b | Second | pending | a | no | |",
      "| c | Third | pending | | no | |",
      "",
    ].join("\n");
    const snap = JSON.stringify({
      repo: "repo",
      owner_thread: "t-owner",
      threads: [
        { id: "t-owner", ref: "c", state: "running", role: "orchestrator" },
        { id: "t-child", ref: "unassigned", state: "running", role: "implementer" },
      ],
    });
    for (const box of [pyBox, tsBox]) {
      writeFileSync(join(box.work, "p.md"), planText);
      writeFileSync(join(box.work, "p.threads.json"), snap);
    }
    const tickEnv = {
      PATH: tsBox.env.PATH,
      HOME: tsBox.home,
      XDG_CONFIG_HOME: tsBox.env.XDG_CONFIG_HOME,
      XDG_STATE_HOME: tsBox.env.XDG_STATE_HOME,
      AGENT_ORCHESTRATION_ASSETS: tsBox.assets,
      LANG: "C.UTF-8",
    };
    const py = runPy(pyBox, ["tick", "--managed", join(pyBox.work, "p.threads.json")]);
    assert.equal(py.status, 0, py.stderr);
    const ts = runTickCommand(["--managed", join(tsBox.work, "p.threads.json")], {
      cwd: tsBox.work,
      home: tsBox.home,
      assetsPath: tsBox.assets,
      env: tickEnv,
    });
    assert.equal(ts.kind, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, py.status, ts.stderr);
    assert.equal(
      ts.stdout.replaceAll(tsBox.root, "<ROOT>"),
      py.stdout.replaceAll(pyBox.root, "<ROOT>"),
    );

    const pyStatePath = join(pyBox.work, "p.tick.json");
    const tsStatePath = join(tsBox.work, "p.tick.json");
    assert.ok(existsSync(pyStatePath), "Python did not write p.tick.json");
    assert.ok(existsSync(tsStatePath), "TS did not write p.tick.json");
    const normalizeState = (raw: string): Record<string, unknown> => {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) {
        if (
          typeof v === "string" &&
          v.length >= 19 &&
          v[4] === "-" &&
          v[7] === "-" &&
          v[10] === "T" &&
          v[13] === ":" &&
          v[16] === ":"
        ) {
          parsed[k] = "<TS>";
        }
      }
      return parsed;
    };
    const pyState = normalizeState(readFileSync(pyStatePath, "utf8"));
    const tsState = normalizeState(readFileSync(tsStatePath, "utf8"));
    assert.deepEqual(tsState, pyState);
    assert.ok(
      JSON.stringify(tsState).includes("t-child"),
      `expected t-child in p.tick.json: ${JSON.stringify(tsState)}`,
    );
  } finally {
    pyBox.cleanup();
    tsBox.cleanup();
  }
});

void test("settled receipt with newline in step matches Python item ready --json with AO_ALLOW_PYTHON=0", () => {
  const box = makeBox("records-settled-nl-");
  try {
    const planPath = join(box.work, "p.md");
    writeFileSync(planPath, PLAN_WITH_FOREIGN());
    const boundKey = `launch-${"4".repeat(32)}`;
    writeFileSync(
      `${planPath}.dispatch.json`,
      JSON.stringify({
        [boundKey]: {
          item: "a",
          step: "first\nsecond",
          state: "in progress",
          thread: "t-1",
        },
      }) + "\n",
    );
    assert.deepEqual(pendingRequests(readReceipts(planPath)), []);
    assert.deepEqual(openRequests(planPath), []);

    const py = runPy(box, ["item", "ready", planPath, "--json"]);
    assert.equal(py.status, 0, py.stderr);
    const ts = runCliNoPy(box, ["item", "ready", planPath, "--json"]);
    assert.equal(ts.status, 0, ts.stderr);
    assert.equal(ts.stdout, py.stdout);
  } finally {
    box.cleanup();
  }
});

void test("pause-scan handles qualified non-matching refs natively and still defers bare numbers", () => {
  const box = makeBox("records-pause-scan-qual-");
  try {
    const planPath = join(box.home, "plans/p.md");
    writeFileSync(
      planPath,
      PLAN_WITH_FOREIGN('<!-- orch:paused {"ref owner/repo#42": "wait"} -->'),
    );
    assert.doesNotThrow(() => requireNoPause(box.home, "owner/repo#99"));
    assert.doesNotThrow(() => requireNoPause(box.home, "https://github.com/owner/repo/pull/99"));
    assert.throws(() => requireNoPause(box.home, "owner/repo#42"), {
      message: "a plan may pause this item",
    });
    assert.throws(() => requireNoPause(box.home, "#99"), {
      message: "a plan may pause this item",
    });
  } finally {
    box.cleanup();
  }
});

void test("readPauseSnapshot and readReceipts follow regular-file symlinks while guarding dangling, oversized and FIFO targets", () => {
  const box = makeBox("records-symlink-");
  try {
    const planPath = join(box.work, "p.md");
    writeFileSync(planPath, PLAN_WITH_FOREIGN());
    const realSnap = join(box.root, "real.threads.json");
    writeFileSync(
      realSnap,
      JSON.stringify({
        repo: "repo",
        threads: [{ id: "t-1", ref: "owner/repo#42", state: "running", role: "implementer" }],
      }),
    );
    symlinkSync(realSnap, join(box.work, "p.threads.json"));
    const snap = readPauseSnapshot(planPath);
    assert.equal(snap.threads.get("t-1")?.ref, "owner/repo#42");

    const realReceipts = join(box.root, "real.dispatch.json");
    writeFileSync(realReceipts, RICH_RECEIPTS);
    symlinkSync(realReceipts, `${planPath}.dispatch.json`);
    assert.deepEqual(openRequests(planPath), [{ key: LAUNCH_KEY, item: "a", step: "impl" }]);
    const py = runPy(box, ["item", "ready", planPath, "--json"]);
    assert.equal(py.status, 0, py.stderr);
    const ts = runCliNoPy(box, ["item", "ready", planPath, "--json"]);
    assert.equal(ts.status, 0, ts.stderr);
    assert.equal(ts.stdout, py.stdout);

    // Oversized file (> 1 MiB) still defers.
    writeFileSync(realSnap, " ".repeat(1024 * 1024 + 1));
    assert.throws(() => readPauseSnapshot(planPath), { message: "a pause lists child threads" });
    writeFileSync(realReceipts, " ".repeat(1024 * 1024 + 1));
    assert.throws(() => readReceipts(planPath), {
      message: "dispatch receipts are not a plain file",
    });

    // Dangling symlink still defers.
    rmSync(realSnap);
    rmSync(realReceipts);
    assert.throws(() => readPauseSnapshot(planPath), { message: "a pause lists child threads" });
    assert.throws(() => readReceipts(planPath), {
      message: "dispatch receipts are not a plain file",
    });

    // FIFO target still defers without blocking.
    if (process.platform === "linux") {
      const fifo = join(box.root, "pipe");
      assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
      rmSync(join(box.work, "p.threads.json"));
      rmSync(`${planPath}.dispatch.json`);
      symlinkSync(fifo, join(box.work, "p.threads.json"));
      symlinkSync(fifo, `${planPath}.dispatch.json`);
      assert.throws(() => readPauseSnapshot(planPath), { message: "a pause lists child threads" });
      assert.throws(() => readReceipts(planPath), {
        message: "dispatch receipts are not a plain file",
      });
    }
  } finally {
    box.cleanup();
  }
});
