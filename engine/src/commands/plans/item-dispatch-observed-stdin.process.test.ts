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
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { build, NOW } from "./item-harness.process.test.ts";

// Route contract for `item <plan> <id> --dispatch <step> ... --observed -` / `--observed=-`
// (briefing-rules-153.md #1):
//
// Answered in TypeScript (parity with Python `orch.py`, including plan, `.dispatch.json`, and ledger):
// - `--dispatch --thread --thread-harness --worker-run --selection --state --observed (-|=-)`
// - `--dispatch --thread --thread-harness --selection --worker-run --observed (-|=-)`
// - `--dispatch --thread --thread-harness --selection --observed (-|=-)`
// - `--dispatch --thread --thread-harness --observed -` (missing `--selection`, rc=1 refusal)
//
// Defers unchanged to Python (stdin bytes preserved via `stdin-handover.ts` when read):
// - Invalid JSON on stdin (`{bad`) — defers `selection settings need Python`; Python refuses rc=1
//   with `action: pass a readable JSON object with --observed FILE or --observed -\n`.
// - Empty stdin (`""`) — defers `selection settings need Python`; Python refuses rc=1 with the same message.
// - Mismatched/unknown `--selection` — defers `selection check needs Python`.
// - `--observed` with no value or followed by a known flag (`--state`) — defers `flag value needs argparse`.
// - Non-`--observed` flag given `-` (e.g. `--worker-run -`) — defers `flag value needs argparse`.
//
// Must never happen on any refusal or defer:
// - No writes to the plan file, `.dispatch.json`, `ledger.jsonl`, or `ledger.jsonl.gates.json`.
// - No host/owner config or telemetry reads/writes outside the isolated temp directories.

const root = new URL("../../../../", import.meta.url).pathname;
const hostShape = new URL("../../slice-router/host-shape/", import.meta.url).pathname;
const oracle = join(root, "skills/agent-orchestration/scripts/orch.py");
const entryHref = new URL("./entry.ts", import.meta.url).href;
const HARVEST_NOW = ["--now", "2026-12-01T12:00:00+00:00"];

const NODE_DRIVER = `
import { runPlansItem } from ${JSON.stringify(entryHref)};
import { guardDefer } from ${JSON.stringify(new URL("../../../tooling/parity/write-guard.ts", import.meta.url).href)};
import { stdinTaken } from ${JSON.stringify(new URL("../../stdin-handover.ts", import.meta.url).href)};

const args = JSON.parse(process.argv[1]);
const env = {
  cwd: process.cwd(),
  assetsPath: process.env.AGENT_ORCHESTRATION_ASSETS,
  home: process.env.AO_TEST_HOME,
  repoRoot: process.cwd(),
  env: process.env,
};
const result = guardDefer(["item", ...args], () => runPlansItem(args, env));
process.stdout.write(JSON.stringify({ result, stdinTaken: stdinTaken() }));
`;

type IsolatedEnv = Record<string, string>;

function isolatedEnv(box: { dir: string; home: string }): IsolatedEnv {
  const dirs = {
    XDG_CONFIG_HOME: join(box.dir, "xdg-config"),
    XDG_STATE_HOME: join(box.dir, "xdg-state"),
    XDG_CACHE_HOME: join(box.dir, "xdg-cache"),
    CODEX_HOME: join(box.dir, "codex-home"),
    CLAUDE_CONFIG_DIR: join(box.dir, "claude-config"),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  return {
    HOME: box.home,
    AO_TEST_HOME: box.home,
    ...dirs,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    AO_HOST_ID: "fixture",
    AGENT_ORCHESTRATION_ASSETS: join(box.home, "assets.yaml"),
    _AO_HANDED_OFF: "1",
  };
}

function setupHarvest() {
  const box = build({
    name: "harvest-observed-stdin",
    env: { AO_HOST_ID: "fixture" },
    args: [],
    files: {},
    git: "https://github.com/maintainers/orchard.git",
  });
  const env = isolatedEnv(box);
  writeFileSync(
    join(box.home, "assets.yaml"),
    readFileSync(join(hostShape, "home/.config/agent-orchestration/assets.yaml"), "utf8"),
  );
  writeFileSync(
    join(box.home, "ledger.jsonl"),
    readFileSync(join(hostShape, "home/.config/agent-orchestration/ledger.jsonl"), "utf8"),
  );
  writeFileSync(join(box.work, "harvest.md"), readFileSync(join(hostShape, "work/harvest.md")));
  const observedText = readFileSync(join(hostShape, "work/observed.json"), "utf8");
  const prepArgs = ["harvest.md", "item-7", "--dispatch", "review", ...HARVEST_NOW];
  const prep = spawnSync("python3", [oracle, "item", ...prepArgs], {
    cwd: box.work,
    env,
    encoding: "utf8",
  });
  assert.equal(prep.status, 0, `${prep.stdout}\n${prep.stderr}`);
  const match = pythonRegex(String.raw`^request: (launch-[0-9a-f]{32})`, "m").exec(prep.stdout);
  assert.ok(match !== null && match[1] !== undefined, prep.stdout);
  return { box, env, observedText, prepArgs, key: match[1] };
}

function snapshotFiles(box: { home: string; work: string }): Record<string, string | undefined> {
  const read = (path: string): string | undefined => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  };
  return {
    plan: read(join(box.work, "harvest.md")),
    dispatch: read(join(box.work, "harvest.md.dispatch.json")),
    ledger: read(join(box.home, "ledger.jsonl")),
    gates: read(join(box.home, "ledger.jsonl.gates.json")),
  };
}

function normalizeLedgerRow(line: string): Record<string, unknown> {
  const obj = JSON.parse(line) as Record<string, unknown>;
  delete obj.ts;
  delete obj.idempotency_key;
  return obj;
}

function runPy(box: { work: string }, env: IsolatedEnv, args: readonly string[], input: string) {
  return spawnSync("python3", [oracle, "item", ...args], {
    cwd: box.work,
    env,
    input,
    encoding: "utf8",
  });
}

function runTs(
  box: { dir: string; work: string },
  env: IsolatedEnv,
  args: readonly string[],
  input: string,
) {
  // Pass stdin via a regular file descriptor (not spawnSync's socketpair), matching stdin-handover.ts.
  const stdinPath = join(box.dir, "stdin.json");
  writeFileSync(stdinPath, input);
  const fd = openSync(stdinPath, "r");
  let child;
  try {
    child = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", NODE_DRIVER, JSON.stringify(args)],
      {
        cwd: box.work,
        env,
        stdio: [fd, "pipe", "pipe"],
        encoding: "utf8",
      },
    );
  } finally {
    closeSync(fd);
    rmSync(stdinPath, { force: true });
  }
  assert.equal(child.status, 0, `driver failed: ${child.stdout}\n${child.stderr}`);
  return JSON.parse(child.stdout) as {
    result:
      | { status: "handled"; exitCode: number; stdout: string; stderr: string }
      | { status: "defer"; reason: string };
    stdinTaken: boolean;
  };
}

const REAL_SHAPES: ReadonlyArray<{
  name: string;
  buildArgs: (flag: readonly string[]) => string[];
}> = [
  {
    name: "7-flag shape (--worker-run --selection --state --observed)",
    buildArgs: (obs) => [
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
    ],
  },
  {
    name: "6-flag shape (--selection --worker-run --observed)",
    buildArgs: (obs) => [
      "--thread",
      "t-2",
      "--thread-harness",
      "t3",
      "--selection",
      "sel-fixture-1",
      "--worker-run",
      "run-child-1",
      ...obs,
    ],
  },
  {
    name: "5-flag shape (--selection --observed)",
    buildArgs: (obs) => [
      "--thread",
      "t-2",
      "--thread-harness",
      "t3",
      "--selection",
      "sel-fixture-1",
      ...obs,
    ],
  },
];

for (const shape of REAL_SHAPES) {
  for (const [formLabel, obs] of [
    ["--observed -", ["--observed", "-"]],
    ["--observed=-", ["--observed=-"]],
  ] as const) {
    void test(`item --dispatch accepts ${formLabel} for ${shape.name}`, () => {
      const pyS = setupHarvest();
      const tsS = setupHarvest();
      try {
        const recArgs = [...pyS.prepArgs, ...shape.buildArgs(obs)];
        const py = runPy(pyS.box, pyS.env, recArgs, pyS.observedText);
        assert.equal(py.status, 0, `${py.stdout}\n${py.stderr}`);
        const { result: ts, stdinTaken } = runTs(tsS.box, tsS.env, recArgs, tsS.observedText);
        assert.equal(stdinTaken, true);
        assert.equal(ts.status, "handled", ts.status === "defer" ? ts.reason : "");
        assert.equal(ts.exitCode, py.status);
        assert.equal(ts.stdout, py.stdout);
        assert.equal(ts.stderr, py.stderr);
        const pyFiles = snapshotFiles(pyS.box);
        const tsFiles = snapshotFiles(tsS.box);
        assert.equal(tsFiles.plan, pyFiles.plan);
        assert.equal(
          tsFiles.dispatch?.replaceAll(tsS.key, "<KEY>"),
          pyFiles.dispatch?.replaceAll(pyS.key, "<KEY>"),
        );
        const pyLines = (pyFiles.ledger ?? "").trim().split("\n");
        const tsLines = (tsFiles.ledger ?? "").trim().split("\n");
        assert.equal(tsLines.length, pyLines.length);
        assert.deepEqual(
          tsLines.slice(-2).map((l) => normalizeLedgerRow(l.replaceAll(tsS.key, "<KEY>"))),
          pyLines.slice(-2).map((l) => normalizeLedgerRow(l.replaceAll(pyS.key, "<KEY>"))),
        );
      } finally {
        rmSync(pyS.box.dir, { recursive: true, force: true });
        rmSync(tsS.box.dir, { recursive: true, force: true });
      }
    });
  }
}

for (const [label, stdin] of [
  ["invalid JSON on stdin", "{bad"],
  ["empty stdin", ""],
] as const) {
  void test(`negative control: ${label} refuses/defers with zero writes`, () => {
    const s = setupHarvest();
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
        "-",
      ];
      const before = snapshotFiles(s.box);
      const { result: ts, stdinTaken } = runTs(s.box, s.env, recArgs, stdin);
      assert.equal(stdinTaken, true);
      assert.equal(ts.status, "defer");
      assert.notEqual(ts.reason, "flag value needs argparse");
      assert.deepEqual(snapshotFiles(s.box), before);
      const py = runPy(s.box, s.env, recArgs, stdin);
      assert.equal(py.status, 1);
      assert.equal(
        py.stdout,
        "action: pass a readable JSON object with --observed FILE or --observed -\n",
      );
      assert.deepEqual(snapshotFiles(s.box), before);
    } finally {
      rmSync(s.box.dir, { recursive: true, force: true });
    }
  });
}

void test("negative control: missing --selection with --observed - refuses identically with zero writes", () => {
  const s = setupHarvest();
  try {
    const recArgs = [...s.prepArgs, "--thread", "t-2", "--thread-harness", "t3", "--observed", "-"];
    const before = snapshotFiles(s.box);
    const { result: ts } = runTs(s.box, s.env, recArgs, s.observedText);
    const py = runPy(s.box, s.env, recArgs, s.observedText);
    assert.equal(py.status, 1);
    assert.equal(ts.status, "handled", ts.status === "defer" ? ts.reason : "");
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.deepEqual(snapshotFiles(s.box), before);
  } finally {
    rmSync(s.box.dir, { recursive: true, force: true });
  }
});

void test("negative control: mismatched --selection with --observed - defers with zero writes", () => {
  const s = setupHarvest();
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
      "sel-wrong",
      "--state",
      "in progress",
      "--observed",
      "-",
    ];
    const before = snapshotFiles(s.box);
    const { result: ts, stdinTaken } = runTs(s.box, s.env, recArgs, s.observedText);
    assert.equal(stdinTaken, false);
    assert.equal(ts.status, "defer");
    assert.equal(ts.reason, "selection check needs Python");
    assert.deepEqual(snapshotFiles(s.box), before);
  } finally {
    rmSync(s.box.dir, { recursive: true, force: true });
  }
});

for (const [formLabel, obs] of [
  ["--observed -", ["--observed", "-"]],
  ["--observed=-", ["--observed=-"]],
] as const) {
  void test(`R1: unknown --selection with ${formLabel} leaves shared file descriptor unread`, () => {
    const s = setupHarvest();
    const stdinPath = join(s.box.dir, "shared-stdin.json");
    writeFileSync(stdinPath, s.observedText);
    const fd = openSync(stdinPath, "r");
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
        "sel-unknown-r1",
        "--state",
        "in progress",
        ...obs,
      ];
      const before = snapshotFiles(s.box);
      const child = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", NODE_DRIVER, JSON.stringify(recArgs)],
        { cwd: s.box.work, env: s.env, stdio: [fd, "pipe", "pipe"], encoding: "utf8" },
      );
      assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
      const parsed = JSON.parse(child.stdout) as {
        result: { status: "defer"; reason: string } | { status: "handled" };
        stdinTaken: boolean;
      };
      assert.equal(parsed.stdinTaken, false);
      assert.equal(parsed.result.status, "defer");
      assert.equal(parsed.result.reason, "selection check needs Python");
      const remaining = Buffer.alloc(Buffer.byteLength(s.observedText) + 1);
      const bytesRead = readSync(fd, remaining, 0, remaining.length, null);
      assert.equal(
        remaining.subarray(0, bytesRead).toString("utf8"),
        s.observedText,
        "expected shared stdin file descriptor bytes to remain completely unread",
      );
      assert.deepEqual(snapshotFiles(s.box), before);
    } finally {
      closeSync(fd);
      rmSync(stdinPath, { force: true });
      rmSync(s.box.dir, { recursive: true, force: true });
    }
  });

  void test(`R1: unknown --selection with ${formLabel} does not block on an open FIFO pipe`, async () => {
    const s = setupHarvest();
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
        "sel-unknown-r1",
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
      // Keep writerFd open without EOF: reading the FIFO would wait ~1000 ms (DEFAULT_WAIT_MS).
      let stdout = "";
      let stderr = "";
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      assert.equal(exitCode, 0, `${stdout}\n${stderr}`);
      const parsed = JSON.parse(stdout) as {
        result: { status: "defer"; reason: string } | { status: "handled" };
        stdinTaken: boolean;
      };
      assert.equal(parsed.stdinTaken, false);
      assert.equal(parsed.result.status, "defer");
      assert.equal(parsed.result.reason, "selection check needs Python");
      assert.deepEqual(snapshotFiles(s.box), before);
    } finally {
      closeSync(writerFd);
      closeSync(readerFd);
      rmSync(fifoPath, { force: true });
      rmSync(s.box.dir, { recursive: true, force: true });
    }
  });
}

function setupHarvestWithLedger(transform: (ledger: string) => string) {
  const s = setupHarvest();
  const ledgerPath = join(s.box.home, "ledger.jsonl");
  writeFileSync(ledgerPath, transform(readFileSync(ledgerPath, "utf8")));
  return s;
}

const R1_MISMATCH_CASES: ReadonlyArray<{
  name: string;
  reason: string;
  transform: (ledger: string) => string;
}> = [
  {
    name: "receipt for another item",
    reason: "the receipt names another ref",
    transform: (ledger) =>
      ledger
        .split("\n")
        .map((line) =>
          line.includes('"event":"select-receipt"')
            ? line
                .replace('"ref":"item-7"', '"ref":"item-other"')
                .replace('"local_id":"item-7"', '"local_id":"item-other"')
            : line,
        )
        .join("\n"),
  },
  {
    name: "receipt bound to another item with the same worker",
    reason: "receipt already bound",
    transform: (ledger) =>
      ledger +
      JSON.stringify({
        ts: "2026-12-01T10:12:30+00:00",
        event: "select",
        repo: "orchard",
        ref: "item-other",
        run_id: "sel-fixture-1",
        worker_run: "run-child-1",
        worker: "t-2",
        exact_run: true,
        role: "implementer",
        complexity: "standard",
        risk: "low",
        provider: "codex",
        model: "gpt-6-2-sol",
        effort: "low",
        host_id: "0123456789abcdef0123456789abcdef",
        idempotency_key: "bound-other-item-r1",
        skill_version: "0.140.0",
      }) +
      "\n",
  },
];

for (const scenario of R1_MISMATCH_CASES) {
  for (const [formLabel, obs] of [
    ["--observed -", ["--observed", "-"]],
    ["--observed=-", ["--observed=-"]],
  ] as const) {
    void test(`R1: ${scenario.name} with ${formLabel} leaves shared file descriptor unread`, () => {
      const s = setupHarvestWithLedger(scenario.transform);
      const stdinPath = join(s.box.dir, "shared-stdin.json");
      writeFileSync(stdinPath, s.observedText);
      const fd = openSync(stdinPath, "r");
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
        const child = spawnSync(
          process.execPath,
          ["--input-type=module", "-e", NODE_DRIVER, JSON.stringify(recArgs)],
          { cwd: s.box.work, env: s.env, stdio: [fd, "pipe", "pipe"], encoding: "utf8" },
        );
        assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
        const parsed = JSON.parse(child.stdout) as {
          result: { status: "defer"; reason: string } | { status: "handled" };
          stdinTaken: boolean;
        };
        assert.equal(parsed.stdinTaken, false);
        assert.equal(parsed.result.status, "defer");
        assert.equal(parsed.result.reason, scenario.reason);
        const remaining = Buffer.alloc(Buffer.byteLength(s.observedText) + 1);
        const bytesRead = readSync(fd, remaining, 0, remaining.length, null);
        assert.equal(
          remaining.subarray(0, bytesRead).toString("utf8"),
          s.observedText,
          "expected shared stdin file descriptor bytes to remain completely unread",
        );
        assert.deepEqual(snapshotFiles(s.box), before);
        const py = runPy(s.box, s.env, recArgs, s.observedText);
        assert.equal(py.status, 1, `${py.stdout}\n${py.stderr}`);
        assert.deepEqual(snapshotFiles(s.box), before);
      } finally {
        closeSync(fd);
        rmSync(stdinPath, { force: true });
        rmSync(s.box.dir, { recursive: true, force: true });
      }
    });

    void test(`R1: ${scenario.name} with ${formLabel} does not block on an open FIFO pipe`, async () => {
      const s = setupHarvestWithLedger(scenario.transform);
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
        child.stdout?.on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr?.on("data", (chunk: string) => {
          stderr += chunk;
        });
        const exitCode = await new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
        assert.equal(exitCode, 0, `${stdout}\n${stderr}`);
        const parsed = JSON.parse(stdout) as {
          result: { status: "defer"; reason: string } | { status: "handled" };
          stdinTaken: boolean;
        };
        assert.equal(parsed.stdinTaken, false);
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

for (const [label, extra] of [
  ["--observed with no value", ["--observed"]],
  ["--observed followed by known flag", ["--observed", "--state", "in progress"]],
] as const) {
  void test(`negative control: ${label} defers flag value needs argparse with zero writes`, () => {
    const s = setupHarvest();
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
      const { result: ts, stdinTaken } = runTs(s.box, s.env, recArgs, "");
      assert.equal(stdinTaken, false);
      assert.equal(ts.status, "defer");
      assert.equal(ts.reason, "flag value needs argparse");
      assert.deepEqual(snapshotFiles(s.box), before);
      const py = runPy(s.box, s.env, recArgs, "");
      assert.equal(py.status, 2);
      assert.ok(py.stderr.includes("argument --observed: expected one argument"), py.stderr);
      assert.deepEqual(snapshotFiles(s.box), before);
    } finally {
      rmSync(s.box.dir, { recursive: true, force: true });
    }
  });
}

void test("negative control: non---observed flag given - still defers flag value needs argparse", () => {
  const s = setupHarvest();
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
    const { result: ts, stdinTaken } = runTs(s.box, s.env, recArgs, "");
    assert.equal(stdinTaken, false);
    assert.equal(ts.status, "defer");
    assert.equal(ts.reason, "flag value needs argparse");
    assert.deepEqual(snapshotFiles(s.box), before);
  } finally {
    rmSync(s.box.dir, { recursive: true, force: true });
  }
});
