/**
 * Route contract for `item <plan> <item> --dispatch <step> --selection <id> --observed (-|FILE)`:
 *
 * - `--observed -` / `--observed=-` (stdin):
 *   - Runs read-only pre-`_dispatch_observed` checks in Python's `orch_dispatch_check.py:441-458`
 *     order before calling `normalizeObserved`, so stdin is never drained and an open FIFO never
 *     blocks on: missing/duplicate/invalid/expired receipt, orchestrator role, duplicate bindings
 *     for the same selection, malformed ledger line, shorthand scope hold, wrong `repo`, wrong
 *     `bound.ref` / `bound.repo`, wrong `receipt.ref`, invalid `--worker-run`, wrong `bound.worker`
 *     (including `worker: ""`), invalid `thread`, `item.length > 160`, active retro reservation, or
 *     dispatch gate hold.
 *   - Never writes on any native defer.
 *   - Keeps `normalizeObserved` immediately before `requireAttempt` when proceeding, so the
 *     5-flag form (omitting `--worker-run`) reads its worker turn from stdin JSON.
 * - `--observed FILE`:
 *   - Preserves BASE's exact order (`normalizeObserved` before receipt/retro checks), so an active
 *     retro reservation with a mismatched `childThreadId` still returns native exit 1 matching
 *     BASE and Python.
 * - Negative controls:
 *   - `--observed` with no value, `--observed --state ...`, and `--worker-run -` still defer
 *     `"flag value needs argparse"` with zero writes.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { build, type Case } from "./item-harness.process.test.ts";

const hostShape = new URL("../../slice-router/host-shape/", import.meta.url).pathname;
const entryUrl = new URL("./entry.ts", import.meta.url).href;
const writeGuardUrl = new URL("../../../tooling/parity/write-guard.ts", import.meta.url).href;
const NOW = ["--now", "2026-12-01T12:00:00+00:00"];
const OBSERVED_FORMS = [
  ["--observed -", ["--observed", "-"]],
  ["--observed=-", ["--observed=-"]],
] as const;

const NODE_DRIVER = `
import { runPlansItem } from ${JSON.stringify(entryUrl)};
import { guardDefer } from ${JSON.stringify(writeGuardUrl)};

const args = JSON.parse(process.argv[1]);
const env = {
  cwd: process.cwd(),
  assetsPath: process.env.AGENT_ORCHESTRATION_ASSETS,
  home: process.env.HOME,
  repoRoot: process.cwd(),
  env: { ...process.env },
};
const result = guardDefer(["item", ...args], () => runPlansItem(args, env));
console.log(JSON.stringify({ result }));
`;

type Box = ReturnType<typeof build>;
type Setup = {
  box: Box;
  env: Record<string, string>;
  prepArgs: string[];
  observedText: string;
  observedPath: string;
};

function isolatedEnv(box: Box): Record<string, string> {
  const xdgConfig = join(box.dir, "xdg-config");
  const xdgState = join(box.dir, "xdg-state");
  const xdgCache = join(box.dir, "xdg-cache");
  const codexHome = join(box.dir, "codex-home");
  const claudeConfig = join(box.dir, "claude-config");
  for (const dir of [xdgConfig, xdgState, xdgCache, codexHome, claudeConfig])
    mkdirSync(dir, { recursive: true });
  return {
    HOME: box.home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    XDG_CACHE_HOME: xdgCache,
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: claudeConfig,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    AO_HOST_ID: "fixture",
    AGENT_ORCHESTRATION_ASSETS: join(box.home, "assets.yaml"),
    _AO_HANDED_OFF: "1",
  };
}

function setupHarvest(transform?: (lines: string[]) => string[]): Setup {
  const base: Case = {
    name: "observed-stdin",
    env: { AO_HOST_ID: "fixture" },
    args: [],
    files: {},
    git: "https://github.com/maintainers/orchard.git",
  };
  const box = build(base);
  const env = isolatedEnv(box);
  writeFileSync(
    join(box.home, "assets.yaml"),
    readFileSync(join(hostShape, "home/.config/agent-orchestration/assets.yaml"), "utf8"),
  );
  const rawLedger = readFileSync(
    join(hostShape, "home/.config/agent-orchestration/ledger.jsonl"),
    "utf8",
  );
  const lines = rawLedger
    .trimEnd()
    .split("\n")
    .map((l) => l.replaceAll("{box}", box.dir).replaceAll("{now}", "2026-12-01T11:55:00+00:00"));
  const finalLines = transform ? transform(lines) : lines;
  writeFileSync(join(box.home, "ledger.jsonl"), finalLines.join("\n") + "\n");
  writeFileSync(join(box.work, "harvest.md"), readFileSync(join(hostShape, "work/harvest.md")));
  const observedText = readFileSync(join(hostShape, "work/observed.json"), "utf8");
  const observedPath = join(box.work, "observed.json");
  writeFileSync(observedPath, observedText);
  const prepArgs = ["harvest.md", "item-7", "--dispatch", "implement", ...NOW];
  return { box, env, prepArgs, observedText, observedPath };
}

function snapshotFiles(box: Box): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of [
    join(box.work, "harvest.md"),
    join(box.work, "harvest.md.dispatch.json"),
    join(box.home, "ledger.jsonl"),
    join(box.home, "ledger.jsonl.gates.json"),
  ]) {
    try {
      out[name] = readFileSync(name, "utf8");
    } catch {
      out[name] = "<missing>";
    }
  }
  return out;
}

function runTsWithFd(
  box: Box,
  env: Record<string, string>,
  recArgs: string[],
  stdinFd: number,
):
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string } {
  const out = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", NODE_DRIVER, JSON.stringify(recArgs)],
    { cwd: box.work, env, stdio: [stdinFd, "pipe", "pipe"], encoding: "utf8", timeout: 10000 },
  );
  assert.equal(out.status, 0, `${out.stdout}\n${out.stderr}`);
  const parsed = JSON.parse(out.stdout) as {
    result:
      | { status: "handled"; exitCode: number; stdout: string; stderr: string }
      | { status: "defer"; reason: string };
  };
  return parsed.result;
}

function runPyWithFd(box: Box, env: Record<string, string>, recArgs: string[], stdinFd: number) {
  const root = new URL("../../../../", import.meta.url).pathname;
  return spawnSync(
    "python3",
    [join(root, "skills/agent-orchestration/scripts/orch.py"), "item", ...recArgs],
    { cwd: box.work, env, stdio: [stdinFd, "pipe", "pipe"], encoding: "utf8", timeout: 10000 },
  );
}

function readRemainingFromFd(fd: number): Buffer {
  const chunks: Buffer[] = [];
  const buf = Buffer.alloc(1024);
  for (;;) {
    const n = readSync(fd, buf, 0, buf.length, null);
    if (n === 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks);
}

function addBoundSelect(lines: string[], overrides: Record<string, unknown>): string[] {
  const row = {
    ts: "2026-12-01T10:12:30+00:00",
    event: "select",
    repo: "orchard",
    ref: "item-7",
    run_id: "sel-fixture-1",
    role: "implementer",
    worker_run: "run-child-1",
    worker: "t-2",
    exact_run: true,
    ref_identity: { version: 1, kind: "local", namespace: "orchard", local_id: "item-7" },
    ...overrides,
  };
  return [...lines, JSON.stringify(row)];
}

function dropRetro(lines: string[]): string[] {
  return lines.filter((l) => !l.includes('"event":"retro"'));
}

const PRE_STDIN_F1_SCENARIOS = [
  {
    name: "duplicate bindings for same selection",
    transform: (lines: string[]) =>
      addBoundSelect(addBoundSelect(dropRetro(lines), { idempotency_key: "dup-1" }), {
        idempotency_key: "dup-2",
      }),
    reason: "multiple bindings for selection",
  },
  {
    name: "bound worker empty string",
    transform: (lines: string[]) => addBoundSelect(dropRetro(lines), { worker: "" }),
    reason: "bound receipt carries a different worker",
  },
] as const;

for (const [formLabel, obs] of OBSERVED_FORMS) {
  for (const scenario of PRE_STDIN_F1_SCENARIOS) {
    void test(`F1: ${scenario.name} with ${formLabel} preserves all stdin bytes on shared fd (TS and Python)`, () => {
      const s = setupHarvest(scenario.transform);
      const stdinFile = join(s.box.dir, "shared-stdin.json");
      writeFileSync(stdinFile, s.observedText);
      const expectedBytes = Buffer.byteLength(s.observedText, "utf8");
      const tsFd = openSync(stdinFile, constants.O_RDONLY);
      const pyFd = openSync(stdinFile, constants.O_RDONLY);
      try {
        const recArgs = [
          ...s.prepArgs,
          "--thread",
          "t-2",
          "--thread-harness",
          "t3",
          "--worker-run",
          "run-child-1",
          "--selection",
          "sel-fixture-1",
          "--state",
          "in progress",
          ...obs,
        ];
        const before = snapshotFiles(s.box);
        const ts = runTsWithFd(s.box, s.env, recArgs, tsFd);
        assert.equal(ts.status, "defer", JSON.stringify(ts));
        assert.equal(ts.reason, scenario.reason);
        const tsRemaining = readRemainingFromFd(tsFd);
        assert.equal(
          tsRemaining.length,
          expectedBytes,
          `expected ${expectedBytes} unread bytes after TS defer, got ${tsRemaining.length}`,
        );
        assert.equal(tsRemaining.toString("utf8"), s.observedText);
        assert.deepEqual(snapshotFiles(s.box), before);

        const py = runPyWithFd(s.box, s.env, recArgs, pyFd);
        assert.equal(py.status, 1, `${py.stdout}\n${py.stderr}`);
        if (scenario.reason === "bound receipt carries a different worker") {
          const pyRemaining = readRemainingFromFd(pyFd);
          assert.equal(
            pyRemaining.length,
            expectedBytes,
            `expected ${expectedBytes} unread bytes after Python exit, got ${pyRemaining.length}`,
          );
        }
      } finally {
        closeSync(tsFd);
        closeSync(pyFd);
        rmSync(s.box.dir, { recursive: true, force: true });
      }
    });

    void test(`F1: ${scenario.name} with ${formLabel} returns immediately on an open FIFO`, async () => {
      const s = setupHarvest(scenario.transform);
      const fifoPath = join(s.box.dir, "stdin.fifo");
      const mk = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
      assert.equal(mk.status, 0, mk.stderr);
      const readerFd = openSync(fifoPath, constants.O_RDONLY | constants.O_NONBLOCK);
      const writerFd = openSync(fifoPath, constants.O_WRONLY);
      try {
        const recArgs = [
          ...s.prepArgs,
          "--thread",
          "t-2",
          "--thread-harness",
          "t3",
          "--worker-run",
          "run-child-1",
          "--selection",
          "sel-fixture-1",
          "--state",
          "in progress",
          ...obs,
        ];
        const before = snapshotFiles(s.box);
        const child = spawn(
          process.execPath,
          ["--input-type=module", "-e", NODE_DRIVER, JSON.stringify(recArgs)],
          { cwd: s.box.work, env: s.env, stdio: [readerFd, "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (c: string) => {
          stdout += c;
        });
        child.stderr?.on("data", (c: string) => {
          stderr += c;
        });
        const exitCode = await new Promise<number | null>((resolve, reject) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error("timed out waiting on open FIFO"));
          }, 5000);
          child.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
          child.once("close", (code) => {
            clearTimeout(timer);
            resolve(code);
          });
        });
        assert.equal(exitCode, 0, `${stdout}\n${stderr}`);
        const parsed = JSON.parse(stdout) as {
          result: { status: "defer"; reason: string } | { status: "handled" };
        };
        assert.equal(parsed.result.status, "defer");
        assert.equal(parsed.result.reason, scenario.reason);
        assert.deepEqual(snapshotFiles(s.box), before);
      } finally {
        closeSync(writerFd);
        closeSync(readerFd);
        rmSync(fifoPath, { force: true });
        rmSync(s.box.dir, { recursive: true, force: true });
      }
    });
  }
}

void test("F2: --observed FILE with active retro reservation and mismatched childThreadId returns native exit 1 matching Python", () => {
  const s = setupHarvest();
  const mismatchPath = join(s.box.work, "mismatch.json");
  writeFileSync(mismatchPath, s.observedText.replace('"t-2"', '"t-other"'));
  try {
    const recArgs = [
      ...s.prepArgs,
      "--thread",
      "t-2",
      "--thread-harness",
      "t3",
      "--worker-run",
      "run-child-1",
      "--selection",
      "sel-fixture-1",
      "--state",
      "in progress",
      "--observed",
      mismatchPath,
    ];
    const before = snapshotFiles(s.box);
    const stdinFile = join(s.box.dir, "empty-stdin.txt");
    writeFileSync(stdinFile, "");
    const tsFd = openSync(stdinFile, constants.O_RDONLY);
    const pyFd = openSync(stdinFile, constants.O_RDONLY);
    try {
      const ts = runTsWithFd(s.box, s.env, recArgs, tsFd);
      assert.equal(ts.status, "handled", JSON.stringify(ts));
      assert.equal(ts.exitCode, 1);
      assert.equal(ts.stdout, "action: use an observation for the recorded worker and run\n");
      assert.deepEqual(snapshotFiles(s.box), before);

      const py = runPyWithFd(s.box, s.env, recArgs, pyFd);
      assert.equal(py.status, 1, `${py.stdout}\n${py.stderr}`);
      assert.ok(
        py.stdout.includes("use an observation for the recorded worker and run"),
        py.stdout,
      );
    } finally {
      closeSync(tsFd);
      closeSync(pyFd);
    }
  } finally {
    rmSync(s.box.dir, { recursive: true, force: true });
  }
});

const PRE_STDIN_OTHER_SCENARIOS = [
  {
    name: "unknown selection",
    selection: "sel-does-not-exist",
    transform: (lines: string[]) => dropRetro(lines),
    workerRun: "run-child-1",
    reason: "selection check needs Python",
  },
  {
    name: "receipt belongs to another item",
    selection: "sel-fixture-1",
    transform: (lines: string[]) =>
      dropRetro(lines).map((l) =>
        l.includes('"select-receipt"') ? l.replace('"ref":"item-7"', '"ref":"item-8"') : l,
      ),
    workerRun: "run-child-1",
    reason: "the receipt names another ref",
  },
  {
    name: "bound to another item (same worker)",
    selection: "sel-fixture-1",
    transform: (lines: string[]) => addBoundSelect(dropRetro(lines), { ref: "item-8" }),
    workerRun: "run-child-1",
    reason: "receipt already bound",
  },
  {
    name: "wrong bound worker (non-empty)",
    selection: "sel-fixture-1",
    transform: (lines: string[]) => addBoundSelect(dropRetro(lines), { worker: "t-other" }),
    workerRun: "run-child-1",
    reason: "bound receipt carries a different worker",
  },
  {
    name: "malformed ledger line",
    selection: "sel-fixture-1",
    transform: (lines: string[]) => [...dropRetro(lines), "{not-valid-json"],
    workerRun: "run-child-1",
    reason: "ledger line needs Python",
  },
  {
    name: "orchestrator role",
    selection: "sel-fixture-1",
    transform: (lines: string[]) =>
      dropRetro(lines).map((l) =>
        l.includes('"select-receipt"')
          ? l.replace('"role":"implementer"', '"role":"orchestrator"')
          : l,
      ),
    workerRun: "run-child-1",
    reason: "selection check needs Python",
  },
] as const;

for (const scenario of PRE_STDIN_OTHER_SCENARIOS) {
  void test(`pre-stdin defer: ${scenario.name} leaves stdin unread with zero writes`, () => {
    const s = setupHarvest(scenario.transform);
    const stdinFile = join(s.box.dir, "shared-stdin.json");
    writeFileSync(stdinFile, s.observedText);
    const expectedBytes = statSync(stdinFile).size;
    const tsFd = openSync(stdinFile, constants.O_RDONLY);
    try {
      const recArgs = [
        ...s.prepArgs,
        "--thread",
        "t-2",
        "--thread-harness",
        "t3",
        "--worker-run",
        scenario.workerRun,
        "--selection",
        scenario.selection,
        "--state",
        "in progress",
        "--observed",
        "-",
      ];
      const before = snapshotFiles(s.box);
      const ts = runTsWithFd(s.box, s.env, recArgs, tsFd);
      assert.equal(ts.status, "defer", JSON.stringify(ts));
      assert.equal(ts.reason, scenario.reason);
      assert.equal(readRemainingFromFd(tsFd).length, expectedBytes);
      assert.deepEqual(snapshotFiles(s.box), before);
    } finally {
      closeSync(tsFd);
      rmSync(s.box.dir, { recursive: true, force: true });
    }
  });
}

for (const [label, obs] of OBSERVED_FORMS) {
  for (const withWorkerRun of [true, false]) {
    void test(`shape ${label} (withWorkerRun=${String(withWorkerRun)}) handles empty/invalid stdin JSON cleanly with zero writes`, () => {
      const s = setupHarvest((lines) => dropRetro(lines));
      const stdinFile = join(s.box.dir, "bad-stdin.txt");
      writeFileSync(stdinFile, "{bad");
      const tsFd = openSync(stdinFile, constants.O_RDONLY);
      try {
        const recArgs = [
          ...s.prepArgs,
          "--thread",
          "t-2",
          "--thread-harness",
          "t3",
          ...(withWorkerRun ? ["--worker-run", "run-child-1"] : []),
          "--selection",
          "sel-fixture-1",
          "--state",
          "in progress",
          ...obs,
        ];
        const before = snapshotFiles(s.box);
        const ts = runTsWithFd(s.box, s.env, recArgs, tsFd);
        assert.equal(ts.status, "defer", JSON.stringify(ts));
        assert.notEqual(ts.reason, "flag value needs argparse");
        assert.deepEqual(snapshotFiles(s.box), before);
      } finally {
        closeSync(tsFd);
        rmSync(s.box.dir, { recursive: true, force: true });
      }
    });
  }
}

for (const [label, obs] of OBSERVED_FORMS) {
  for (const withWorkerRun of [true, false]) {
    void test(`shape ${label} (withWorkerRun=${String(withWorkerRun)}) accepts valid observed JSON on stdin matching Python`, () => {
      const tsSetup = setupHarvest((lines) => dropRetro(lines));
      const pySetup = setupHarvest((lines) => dropRetro(lines));
      const tsStdin = join(tsSetup.box.dir, "valid-stdin.json");
      const pyStdin = join(pySetup.box.dir, "valid-stdin.json");
      writeFileSync(tsStdin, tsSetup.observedText);
      writeFileSync(pyStdin, pySetup.observedText);
      const tsFd = openSync(tsStdin, constants.O_RDONLY);
      const pyFd = openSync(pyStdin, constants.O_RDONLY);
      try {
        const recArgs = [
          ...tsSetup.prepArgs,
          "--thread",
          "t-2",
          "--thread-harness",
          "t3",
          ...(withWorkerRun ? ["--worker-run", "run-child-1"] : []),
          "--selection",
          "sel-fixture-1",
          "--state",
          "in progress",
          ...obs,
        ];
        const ts = runTsWithFd(tsSetup.box, tsSetup.env, recArgs, tsFd);
        const py = runPyWithFd(pySetup.box, pySetup.env, recArgs, pyFd);
        assert.equal(ts.status, "handled", JSON.stringify(ts));
        assert.equal(ts.exitCode, py.status, `${py.stdout}\n${py.stderr}`);
        assert.equal(ts.stdout, py.stdout);
        assert.equal(ts.stderr, py.stderr);
        const norm = (b: Box) =>
          Object.fromEntries(
            Object.entries(snapshotFiles(b)).map(([k, v]) => [
              k.replaceAll(b.dir, "<box>"),
              v.replaceAll(b.dir, "<box>"),
            ]),
          );
        const tsGates = JSON.parse(
          norm(tsSetup.box)["<box>/home/ledger.jsonl.gates.json"] ?? "{}",
        ) as Record<string, unknown>;
        const pyGates = JSON.parse(
          norm(pySetup.box)["<box>/home/ledger.jsonl.gates.json"] ?? "{}",
        ) as Record<string, unknown>;
        assert.equal(Object.keys(tsGates).length, Object.keys(pyGates).length);
        assert.equal(
          norm(tsSetup.box)["<box>/work/harvest.md"],
          norm(pySetup.box)["<box>/work/harvest.md"],
        );
      } finally {
        closeSync(tsFd);
        closeSync(pyFd);
        rmSync(tsSetup.box.dir, { recursive: true, force: true });
        rmSync(pySetup.box.dir, { recursive: true, force: true });
      }
    });
  }
}

for (const [label, extra] of [
  ["--observed with no value", ["--observed"]],
  ["--observed followed by known flag", ["--observed", "--state", "in progress"]],
] as const) {
  void test(`negative control: ${label} defers flag value needs argparse with zero writes`, () => {
    const s = setupHarvest();
    const stdinFile = join(s.box.dir, "empty.txt");
    writeFileSync(stdinFile, "");
    const tsFd = openSync(stdinFile, constants.O_RDONLY);
    const pyFd = openSync(stdinFile, constants.O_RDONLY);
    try {
      const recArgs = [
        ...s.prepArgs,
        "--thread",
        "t-2",
        "--thread-harness",
        "t3",
        "--worker-run",
        "run-child-1",
        "--selection",
        "sel-fixture-1",
        ...extra,
      ];
      const before = snapshotFiles(s.box);
      const ts = runTsWithFd(s.box, s.env, recArgs, tsFd);
      assert.equal(ts.status, "defer");
      assert.equal(ts.reason, "flag value needs argparse");
      assert.deepEqual(snapshotFiles(s.box), before);
      const py = runPyWithFd(s.box, s.env, recArgs, pyFd);
      assert.equal(py.status, 2);
      assert.ok(py.stderr.includes("argument --observed: expected one argument"), py.stderr);
    } finally {
      closeSync(tsFd);
      closeSync(pyFd);
      rmSync(s.box.dir, { recursive: true, force: true });
    }
  });
}

void test("negative control: non---observed flag given - still defers flag value needs argparse", () => {
  const s = setupHarvest();
  const stdinFile = join(s.box.dir, "empty.txt");
  writeFileSync(stdinFile, "");
  const tsFd = openSync(stdinFile, constants.O_RDONLY);
  try {
    const recArgs = [
      "harvest.md",
      "item-7",
      "--dispatch",
      "review",
      ...NOW,
      "--thread",
      "t-2",
      "--thread-harness",
      "t3",
      "--worker-run",
      "-",
    ];
    const before = snapshotFiles(s.box);
    const ts = runTsWithFd(s.box, s.env, recArgs, tsFd);
    assert.equal(ts.status, "defer");
    assert.equal(ts.reason, "flag value needs argparse");
    assert.deepEqual(snapshotFiles(s.box), before);
  } finally {
    closeSync(tsFd);
    rmSync(s.box.dir, { recursive: true, force: true });
  }
});

void test("F2 ordering parity: bound ref vs receipt ref vs bound worker match Python", () => {
  const cases = [
    {
      name: "bound ref checked before receipt ref and worker",
      transform: (lines: string[]) =>
        addBoundSelect(
          dropRetro(lines).map((l) =>
            l.includes('"select-receipt"') ? l.replace('"ref":"item-7"', '"ref":"item-8"') : l,
          ),
          { ref: "item-9", worker: "t-other" },
        ),
      workerRun: "run-child-1",
      pyContains: "receipt already bound",
      tsReason: "receipt already bound",
    },
    {
      name: "receipt ref checked before bound worker",
      transform: (lines: string[]) =>
        addBoundSelect(
          dropRetro(lines).map((l) =>
            l.includes('"select-receipt"') ? l.replace('"ref":"item-7"', '"ref":"item-8"') : l,
          ),
          { ref: "item-7", worker: "t-other" },
        ),
      workerRun: "run-child-1",
      pyContains: "same --ref used for select",
      tsReason: "the receipt names another ref",
    },
    {
      name: "bound worker checked when refs and worker_run are valid",
      transform: (lines: string[]) => addBoundSelect(dropRetro(lines), { worker: "t-other" }),
      workerRun: "run-child-1",
      pyContains: "worker and turn already bound",
      tsReason: "bound receipt carries a different worker",
    },
  ] as const;

  for (const c of cases) {
    const s = setupHarvest(c.transform);
    const stdinFile = join(s.box.dir, "shared-stdin.json");
    writeFileSync(stdinFile, s.observedText);
    const expectedBytes = Buffer.byteLength(s.observedText, "utf8");
    const tsFd = openSync(stdinFile, constants.O_RDONLY);
    const pyFd = openSync(stdinFile, constants.O_RDONLY);
    try {
      const recArgs = [
        ...s.prepArgs,
        "--thread",
        "t-2",
        "--thread-harness",
        "t3",
        "--worker-run",
        c.workerRun,
        "--selection",
        "sel-fixture-1",
        "--state",
        "in progress",
        "--observed",
        "-",
      ];
      const before = snapshotFiles(s.box);
      const ts = runTsWithFd(s.box, s.env, recArgs, tsFd);
      assert.equal(ts.status, "defer", `${c.name}: ${JSON.stringify(ts)}`);
      assert.equal(ts.reason, c.tsReason, c.name);
      assert.equal(readRemainingFromFd(tsFd).length, expectedBytes, c.name);
      assert.deepEqual(snapshotFiles(s.box), before, c.name);

      const py = runPyWithFd(s.box, s.env, recArgs, pyFd);
      assert.equal(py.status, 1, `${c.name}: ${py.stdout}\n${py.stderr}`);
      assert.ok(py.stdout.includes(c.pyContains), `${c.name}: ${py.stdout}`);
      assert.equal(readRemainingFromFd(pyFd).length, expectedBytes, c.name);
    } finally {
      closeSync(tsFd);
      closeSync(pyFd);
      rmSync(s.box.dir, { recursive: true, force: true });
    }
  }
});

function prepareDispatch(s: Setup): void {
  const emptyFile = join(s.box.dir, "prep-empty.txt");
  writeFileSync(emptyFile, "");
  const fd = openSync(emptyFile, constants.O_RDONLY);
  try {
    const py = runPyWithFd(s.box, s.env, s.prepArgs, fd);
    assert.equal(py.status, 0, `${py.stdout}\n${py.stderr}`);
  } finally {
    closeSync(fd);
    rmSync(emptyFile, { force: true });
  }
}

for (const [label, obs] of OBSERVED_FORMS) {
  void test(`R1: ${label} rejects explicit --worker-run != observed childRunId with zero writes matching Python`, () => {
    const tsSetup = setupHarvest((lines) => dropRetro(lines));
    const pySetup = setupHarvest((lines) => dropRetro(lines));
    prepareDispatch(tsSetup);
    prepareDispatch(pySetup);
    const tsStdin = join(tsSetup.box.dir, "r1-stdin.json");
    const pyStdin = join(pySetup.box.dir, "r1-stdin.json");
    writeFileSync(tsStdin, tsSetup.observedText);
    writeFileSync(pyStdin, pySetup.observedText);
    const tsFd = openSync(tsStdin, constants.O_RDONLY);
    const pyFd = openSync(pyStdin, constants.O_RDONLY);
    try {
      const recArgs = [
        ...tsSetup.prepArgs,
        "--thread",
        "t-2",
        "--thread-harness",
        "t3",
        "--worker-run",
        "run-different",
        "--selection",
        "sel-fixture-1",
        "--state",
        "in progress",
        ...obs,
      ];
      const tsBefore = snapshotFiles(tsSetup.box);
      const pyBefore = snapshotFiles(pySetup.box);
      const ts = runTsWithFd(tsSetup.box, tsSetup.env, recArgs, tsFd);
      const py = runPyWithFd(pySetup.box, pySetup.env, recArgs, pyFd);
      assert.equal(ts.status, "handled", JSON.stringify(ts));
      assert.equal(ts.exitCode, 1, JSON.stringify(ts));
      assert.equal(py.status, 1, `${py.stdout}\n${py.stderr}`);
      assert.equal(ts.stdout, py.stdout);
      assert.equal(ts.stderr, py.stderr);
      assert.deepEqual(snapshotFiles(tsSetup.box), tsBefore);
      assert.deepEqual(snapshotFiles(pySetup.box), pyBefore);
    } finally {
      closeSync(tsFd);
      closeSync(pyFd);
      rmSync(tsSetup.box.dir, { recursive: true, force: true });
      rmSync(pySetup.box.dir, { recursive: true, force: true });
    }
  });

  void test(`R1: ${label} rejects bound receipt turn != observed childRunId with zero writes matching Python`, () => {
    const bindOther = (lines: string[]) =>
      addBoundSelect(dropRetro(lines), { worker_run: "run-bound-other", worker: "t-2" });
    const tsSetup = setupHarvest(bindOther);
    const pySetup = setupHarvest(bindOther);
    prepareDispatch(tsSetup);
    prepareDispatch(pySetup);
    const tsStdin = join(tsSetup.box.dir, "r1-bound-stdin.json");
    const pyStdin = join(pySetup.box.dir, "r1-bound-stdin.json");
    writeFileSync(tsStdin, tsSetup.observedText);
    writeFileSync(pyStdin, pySetup.observedText);
    const tsFd = openSync(tsStdin, constants.O_RDONLY);
    const pyFd = openSync(pyStdin, constants.O_RDONLY);
    try {
      const recArgs = [
        ...tsSetup.prepArgs,
        "--thread",
        "t-2",
        "--thread-harness",
        "t3",
        "--selection",
        "sel-fixture-1",
        "--state",
        "in progress",
        ...obs,
      ];
      const tsBefore = snapshotFiles(tsSetup.box);
      const pyBefore = snapshotFiles(pySetup.box);
      const ts = runTsWithFd(tsSetup.box, tsSetup.env, recArgs, tsFd);
      const py = runPyWithFd(pySetup.box, pySetup.env, recArgs, pyFd);
      assert.equal(ts.status, "handled", JSON.stringify(ts));
      assert.equal(ts.exitCode, 1, JSON.stringify(ts));
      assert.equal(py.status, 1, `${py.stdout}\n${py.stderr}`);
      assert.equal(ts.stdout, py.stdout);
      assert.equal(ts.stderr, py.stderr);
      assert.deepEqual(snapshotFiles(tsSetup.box), tsBefore);
      assert.deepEqual(snapshotFiles(pySetup.box), pyBefore);
    } finally {
      closeSync(tsFd);
      closeSync(pyFd);
      rmSync(tsSetup.box.dir, { recursive: true, force: true });
      rmSync(pySetup.box.dir, { recursive: true, force: true });
    }
  });
}

void test("R1 counterexample: matching childRunId with prepared dispatch succeeds with exit 0 matching Python", () => {
  const tsSetup = setupHarvest((lines) => dropRetro(lines));
  const pySetup = setupHarvest((lines) => dropRetro(lines));
  prepareDispatch(tsSetup);
  prepareDispatch(pySetup);
  const tsStdin = join(tsSetup.box.dir, "r1-match-stdin.json");
  const pyStdin = join(pySetup.box.dir, "r1-match-stdin.json");
  writeFileSync(tsStdin, tsSetup.observedText);
  writeFileSync(pyStdin, pySetup.observedText);
  const tsFd = openSync(tsStdin, constants.O_RDONLY);
  const pyFd = openSync(pyStdin, constants.O_RDONLY);
  try {
    const recArgs = [
      ...tsSetup.prepArgs,
      "--thread",
      "t-2",
      "--thread-harness",
      "t3",
      "--worker-run",
      "run-child-1",
      "--selection",
      "sel-fixture-1",
      "--state",
      "in progress",
      "--observed",
      "-",
    ];
    const ts = runTsWithFd(tsSetup.box, tsSetup.env, recArgs, tsFd);
    const py = runPyWithFd(pySetup.box, pySetup.env, recArgs, pyFd);
    assert.equal(ts.status, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, 0, JSON.stringify(ts));
    assert.equal(py.status, 0, `${py.stdout}\n${py.stderr}`);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
  } finally {
    closeSync(tsFd);
    closeSync(pyFd);
    rmSync(tsSetup.box.dir, { recursive: true, force: true });
    rmSync(pySetup.box.dir, { recursive: true, force: true });
  }
});
