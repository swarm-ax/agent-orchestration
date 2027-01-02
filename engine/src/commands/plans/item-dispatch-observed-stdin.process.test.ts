/**
 * Differential tests for `item --dispatch ... --observed -` and `--observed=-` (stdin JSON).
 *
 * Route table (architect control #153):
 *
 * Answered in TS (handled, matching Python exit code, stdout, stderr, plan, receipt, and ledger):
 * - Shape 1: `item <plan> <id> --dispatch <step> --thread <tid> --thread-harness <h>
 *   --worker-run <run> --selection <sel> --state <state> --observed -` (and `--observed=-`)
 * - Shape 2: `item <plan> <id> --dispatch <step> --thread <tid> --thread-harness <h>
 *   --selection <sel> --worker-run <run> --observed -`
 * - Shape 3: `item <plan> <id> --dispatch <step> --thread <tid> --thread-harness <h>
 *   --selection <sel> --observed -`
 * - Negative control: `--observed -` with missing `--selection` (refuses identically, 0 writes)
 *
 * Defers unchanged (0 writes, no lock, no output before defer):
 * - Negative control: `--observed -` with invalid JSON or empty stdin
 *   (defers `"selection settings need Python"`, 0 writes; Python refuses non-zero)
 * - Negative control: `--observed -` with mismatched/unknown `--selection`
 *   (defers `"selection check needs Python"`, 0 writes)
 * - Negative control: `--observed` with no value or followed by a known flag (`--state`)
 *   (defers `"flag value needs argparse"`, 0 writes)
 * - Negative control: non-`--observed` flag (`--dispatch`, `--thread`, `--thread-harness`,
 *   `--worker-run`, `--selection`, `--state`) given `-` (defers `"flag value needs argparse"`, 0 writes)
 *
 * Must never happen:
 * - Zero writes to plan, dispatch receipt, or ledger on any refused or deferred call.
 * - Zero output (stdout/stderr) before any defer.
 * - Zero reads/writes outside the isolated temp HOME, XDG_*, CODEX_HOME, and CLAUDE_CONFIG_DIR.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { build, tree, type Case } from "./item-harness.process.test.ts";

const hostShape = new URL("../../slice-router/host-shape/", import.meta.url).pathname;
const pyScript = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const entry = new URL("./entry.ts", import.meta.url).pathname;
const guardModule = new URL("../../../tooling/parity/write-guard.ts", import.meta.url).pathname;

const HARVEST_NOW = ["--now", "2026-12-01T12:00:00+00:00"];
const KEY_RE = pythonRegex(String.raw`^request: (launch-[0-9a-f]{32})`, "m");

function isolatedEnv(
  box: { dir: string; home: string },
  extra?: Record<string, string>,
): NodeJS.ProcessEnv {
  const xdgConfig = join(box.dir, "xdg-config");
  const xdgState = join(box.dir, "xdg-state");
  const xdgCache = join(box.dir, "xdg-cache");
  const codexHome = join(box.dir, "codex-home");
  const claudeDir = join(box.dir, "claude-config");
  for (const dir of [xdgConfig, xdgState, xdgCache, codexHome, claudeDir]) {
    mkdirSync(dir, { recursive: true });
  }
  return {
    HOME: box.home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    XDG_CACHE_HOME: xdgCache,
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: claudeDir,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    AGENT_ORCHESTRATION_ASSETS: join(box.home, "assets.yaml"),
    AO_HOST_ID: "fixture",
    _AO_HANDED_OFF: "1",
    ...extra,
  };
}

function setupHarvestBox() {
  const base: Case = {
    name: "harvest-stdin",
    env: { AO_HOST_ID: "fixture" },
    args: [],
    files: {},
    git: "https://github.com/maintainers/orchard.git",
  };
  const box = build(base);
  const assetsSrc = readFileSync(
    join(hostShape, "home/.config/agent-orchestration/assets.yaml"),
    "utf8",
  );
  const ledgerSrc = readFileSync(
    join(hostShape, "home/.config/agent-orchestration/ledger.jsonl"),
    "utf8",
  );
  writeFileSync(join(box.home, "assets.yaml"), assetsSrc);
  writeFileSync(join(box.home, "ledger.jsonl"), ledgerSrc);
  writeFileSync(join(box.work, "harvest.md"), readFileSync(join(hostShape, "work/harvest.md")));
  const observedJson = readFileSync(join(hostShape, "work/observed.json"), "utf8");
  return { box, observedJson };
}

function runPy(
  box: { dir: string; home: string; work: string },
  args: readonly string[],
  stdin?: string,
) {
  return spawnSync("python3", [pyScript, "item", ...args], {
    cwd: box.work,
    encoding: "utf8",
    input: stdin,
    env: isolatedEnv(box),
  });
}

type TsOutcome =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };

function runTs(
  box: { dir: string; home: string; work: string },
  args: readonly string[],
  stdin?: string,
  via: "file" | "pipe" = "file",
): TsOutcome {
  const scriptPath = join(box.dir, "run-item-stdin.ts");
  const env = isolatedEnv(box);
  writeFileSync(
    scriptPath,
    `import { guardDefer } from ${JSON.stringify(guardModule)};\n` +
      `import { runPlansItem } from ${JSON.stringify(entry)};\n` +
      `const args = ${JSON.stringify(args)};\n` +
      `const res = guardDefer(["item", ...args], () => runPlansItem(args, {\n` +
      `  cwd: ${JSON.stringify(box.work)},\n` +
      `  assetsPath: ${JSON.stringify(join(box.home, "assets.yaml"))},\n` +
      `  home: ${JSON.stringify(box.home)},\n` +
      `  repoRoot: ${JSON.stringify(box.work)},\n` +
      `  env: ${JSON.stringify({ PATH: env.PATH, AO_HOST_ID: env.AO_HOST_ID, HOME: env.HOME, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, XDG_STATE_HOME: env.XDG_STATE_HOME, XDG_CACHE_HOME: env.XDG_CACHE_HOME, CODEX_HOME: env.CODEX_HOME, CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR })},\n` +
      `}));\n` +
      `process.stdout.write(JSON.stringify(res));\n`,
  );
  const stdinPath = join(box.dir, "stdin.json");
  if (stdin !== undefined) writeFileSync(stdinPath, stdin);
  let proc;
  if (via === "pipe" && stdin !== undefined) {
    proc = spawnSync(
      "/bin/sh",
      ["-c", 'cat "$1" | "$2" "$3"', "sh", stdinPath, process.execPath, scriptPath],
      { cwd: box.work, encoding: "utf8", env },
    );
  } else {
    const fd = stdin !== undefined ? openSync(stdinPath, "r") : "ignore";
    try {
      proc = spawnSync(process.execPath, [scriptPath], {
        cwd: box.work,
        encoding: "utf8",
        stdio: [fd, "pipe", "pipe"],
        env,
      });
    } finally {
      if (typeof fd === "number") closeSync(fd);
    }
  }
  assert.equal(
    proc.status,
    0,
    `TS harness failed:\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`,
  );
  return JSON.parse(proc.stdout) as TsOutcome;
}

function normalizeLedgerRow(line: string, key: string): Record<string, unknown> {
  const obj = JSON.parse(line) as Record<string, unknown>;
  delete obj.ts;
  delete obj.idempotency_key;
  if (obj.request === key) obj.request = "<KEY>";
  return obj;
}

function prepareDispatch(box: { dir: string; home: string; work: string }, prepArgs: string[]) {
  const res = runPy(box, prepArgs);
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  const key = KEY_RE.exec(res.stdout)?.[1];
  assert.ok(key !== undefined, `missing request key in:\n${res.stdout}`);
  return key;
}

const VALID_SHAPES: readonly { name: string; args: (prep: string[]) => string[] }[] = [
  {
    name: "shape 1: --dispatch --thread --thread-harness --worker-run --selection --state --observed -",
    args: (prep) => [
      ...prep,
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
    ],
  },
  {
    name: "shape 1 inline: --observed=-",
    args: (prep) => [
      ...prep,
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
      "--observed=-",
    ],
  },
  {
    name: "shape 2: --dispatch --thread --thread-harness --selection --worker-run --observed -",
    args: (prep) => [
      ...prep,
      "--thread",
      "t-2",
      "--thread-harness",
      "t3",
      "--selection",
      "sel-fixture-1",
      "--worker-run",
      "run-child-1",
      "--observed",
      "-",
    ],
  },
  {
    name: "shape 3: --dispatch --thread --thread-harness --selection --observed -",
    args: (prep) => [
      ...prep,
      "--thread",
      "t-2",
      "--thread-harness",
      "t3",
      "--selection",
      "sel-fixture-1",
      "--observed",
      "-",
    ],
  },
];

for (const shape of VALID_SHAPES) {
  void test(shape.name, () => {
    const pySetup = setupHarvestBox();
    const tsSetup = setupHarvestBox();
    const prepArgs = ["harvest.md", "item-7", "--dispatch", "review", ...HARVEST_NOW];
    const pyKey = prepareDispatch(pySetup.box, prepArgs);
    const tsKey = prepareDispatch(tsSetup.box, prepArgs);

    const recArgs = shape.args(prepArgs);
    const py = runPy(pySetup.box, recArgs, pySetup.observedJson);
    assert.equal(py.status, 0, `${py.stdout}\n${py.stderr}`);
    const ts = runTs(tsSetup.box, recArgs, tsSetup.observedJson);
    assert.equal(ts.status, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, py.status, `${py.stdout}\n${py.stderr}`);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);

    assert.equal(
      readFileSync(join(tsSetup.box.work, "harvest.md"), "utf8"),
      readFileSync(join(pySetup.box.work, "harvest.md"), "utf8"),
    );
    assert.equal(
      readFileSync(join(tsSetup.box.work, "harvest.md.dispatch.json"), "utf8").replaceAll(
        tsKey,
        "<KEY>",
      ),
      readFileSync(join(pySetup.box.work, "harvest.md.dispatch.json"), "utf8").replaceAll(
        pyKey,
        "<KEY>",
      ),
    );
    const pyLedger = readFileSync(join(pySetup.box.home, "ledger.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => normalizeLedgerRow(line, pyKey));
    const tsLedger = readFileSync(join(tsSetup.box.home, "ledger.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => normalizeLedgerRow(line, tsKey));
    assert.deepEqual(tsLedger, pyLedger);
  });
}

void test("shape 1 via pipe: --observed - reads FIFO stdin and matches Python", () => {
  const pySetup = setupHarvestBox();
  const tsSetup = setupHarvestBox();
  const prepArgs = ["harvest.md", "item-7", "--dispatch", "review", ...HARVEST_NOW];
  const pyKey = prepareDispatch(pySetup.box, prepArgs);
  const tsKey = prepareDispatch(tsSetup.box, prepArgs);

  const recArgs = [
    ...prepArgs,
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
  const py = runPy(pySetup.box, recArgs, pySetup.observedJson);
  assert.equal(py.status, 0, `${py.stdout}\n${py.stderr}`);
  const ts = runTs(tsSetup.box, recArgs, tsSetup.observedJson, "pipe");
  assert.equal(ts.status, "handled", JSON.stringify(ts));
  assert.equal(ts.exitCode, py.status, `${py.stdout}\n${py.stderr}`);
  assert.equal(ts.stdout, py.stdout);
  assert.equal(ts.stderr, py.stderr);
  assert.equal(
    readFileSync(join(tsSetup.box.work, "harvest.md.dispatch.json"), "utf8").replaceAll(
      tsKey,
      "<KEY>",
    ),
    readFileSync(join(pySetup.box.work, "harvest.md.dispatch.json"), "utf8").replaceAll(
      pyKey,
      "<KEY>",
    ),
  );
});

void test("negative: invalid JSON on stdin defers safely with 0 writes and Python refuses", () => {
  const pySetup = setupHarvestBox();
  const tsSetup = setupHarvestBox();
  const prepArgs = ["harvest.md", "item-7", "--dispatch", "review", ...HARVEST_NOW];
  prepareDispatch(pySetup.box, prepArgs);
  prepareDispatch(tsSetup.box, prepArgs);

  const recArgs = [
    ...prepArgs,
    "--thread",
    "t-2",
    "--thread-harness",
    "t3",
    "--worker-run",
    "run-child-1",
    "--selection",
    "sel-fixture-1",
    "--observed",
    "-",
  ];
  const beforeWork = tree(tsSetup.box.work);
  const beforeHome = tree(tsSetup.box.home);
  const py = runPy(pySetup.box, recArgs, "{not-json");
  const ts = runTs(tsSetup.box, recArgs, "{not-json");
  assert.notEqual(py.status, 0);
  assert.equal(ts.status, "defer", JSON.stringify(ts));
  assert.equal(ts.reason, "selection settings need Python");
  assert.deepEqual(tree(tsSetup.box.work), beforeWork);
  assert.deepEqual(tree(tsSetup.box.home), beforeHome);
});

void test("negative: empty stdin defers safely with 0 writes and Python refuses", () => {
  const pySetup = setupHarvestBox();
  const tsSetup = setupHarvestBox();
  const prepArgs = ["harvest.md", "item-7", "--dispatch", "review", ...HARVEST_NOW];
  prepareDispatch(pySetup.box, prepArgs);
  prepareDispatch(tsSetup.box, prepArgs);

  const recArgs = [
    ...prepArgs,
    "--thread",
    "t-2",
    "--thread-harness",
    "t3",
    "--worker-run",
    "run-child-1",
    "--selection",
    "sel-fixture-1",
    "--observed",
    "-",
  ];
  const beforeWork = tree(tsSetup.box.work);
  const beforeHome = tree(tsSetup.box.home);
  const py = runPy(pySetup.box, recArgs, "");
  const ts = runTs(tsSetup.box, recArgs, "");
  assert.notEqual(py.status, 0);
  assert.equal(ts.status, "defer", JSON.stringify(ts));
  assert.equal(ts.reason, "selection settings need Python");
  assert.deepEqual(tree(tsSetup.box.work), beforeWork);
  assert.deepEqual(tree(tsSetup.box.home), beforeHome);
});

void test("negative: missing --selection with --observed - refuses identically with 0 writes", () => {
  const pySetup = setupHarvestBox();
  const tsSetup = setupHarvestBox();
  const prepArgs = ["harvest.md", "item-7", "--dispatch", "review", ...HARVEST_NOW];
  prepareDispatch(pySetup.box, prepArgs);
  prepareDispatch(tsSetup.box, prepArgs);

  const recArgs = [
    ...prepArgs,
    "--thread",
    "t-2",
    "--thread-harness",
    "t3",
    "--worker-run",
    "run-child-1",
    "--observed",
    "-",
  ];
  const beforeWork = tree(tsSetup.box.work);
  const beforeHome = tree(tsSetup.box.home);
  const py = runPy(pySetup.box, recArgs, pySetup.observedJson);
  const ts = runTs(tsSetup.box, recArgs, tsSetup.observedJson);
  assert.notEqual(py.status, 0);
  assert.equal(ts.status, "handled", JSON.stringify(ts));
  assert.equal(ts.exitCode, py.status, `${py.stdout}\n${py.stderr}`);
  assert.equal(ts.stdout, py.stdout);
  assert.equal(ts.stderr, py.stderr);
  assert.deepEqual(tree(tsSetup.box.work), beforeWork);
  assert.deepEqual(tree(tsSetup.box.home), beforeHome);
});

void test("negative: mismatched --selection with --observed - defers with 0 writes", () => {
  const tsSetup = setupHarvestBox();
  const prepArgs = ["harvest.md", "item-7", "--dispatch", "review", ...HARVEST_NOW];
  prepareDispatch(tsSetup.box, prepArgs);

  const recArgs = [
    ...prepArgs,
    "--thread",
    "t-2",
    "--thread-harness",
    "t3",
    "--worker-run",
    "run-child-1",
    "--selection",
    "sel-does-not-exist",
    "--observed",
    "-",
  ];
  const beforeWork = tree(tsSetup.box.work);
  const beforeHome = tree(tsSetup.box.home);
  const ts = runTs(tsSetup.box, recArgs, tsSetup.observedJson);
  assert.equal(ts.status, "defer", JSON.stringify(ts));
  assert.equal(ts.reason, "selection check needs Python");
  assert.deepEqual(tree(tsSetup.box.work), beforeWork);
  assert.deepEqual(tree(tsSetup.box.home), beforeHome);
});

void test("negative: --observed with no value or followed by known flag still defers with 0 writes", () => {
  for (const tail of [["--observed"], ["--observed", "--state", "in progress"]] as const) {
    const tsSetup = setupHarvestBox();
    const prepArgs = ["harvest.md", "item-7", "--dispatch", "review", ...HARVEST_NOW];
    prepareDispatch(tsSetup.box, prepArgs);
    const recArgs = [
      ...prepArgs,
      "--thread",
      "t-2",
      "--thread-harness",
      "t3",
      "--selection",
      "sel-fixture-1",
      ...tail,
    ];
    const beforeWork = tree(tsSetup.box.work);
    const beforeHome = tree(tsSetup.box.home);
    const ts = runTs(tsSetup.box, recArgs, tsSetup.observedJson);
    assert.equal(ts.status, "defer", `${tail.join(" ")}: ${JSON.stringify(ts)}`);
    assert.equal(ts.reason, "flag value needs argparse");
    assert.deepEqual(tree(tsSetup.box.work), beforeWork);
    assert.deepEqual(tree(tsSetup.box.home), beforeHome);
  }
});

void test("negative: non-observed flags given - still defer flag value needs argparse with 0 writes", () => {
  const flags = [
    "--dispatch",
    "--thread",
    "--thread-harness",
    "--worker-run",
    "--selection",
    "--state",
  ] as const;
  for (const flag of flags) {
    const tsSetup = setupHarvestBox();
    const prepArgs = ["harvest.md", "item-7", "--dispatch", "review", ...HARVEST_NOW];
    prepareDispatch(tsSetup.box, prepArgs);
    const recArgs = [
      "harvest.md",
      "item-7",
      ...(flag === "--dispatch" ? ["--dispatch", "-"] : ["--dispatch", "review"]),
      ...HARVEST_NOW,
      "--thread",
      flag === "--thread" ? "-" : "t-2",
      "--thread-harness",
      flag === "--thread-harness" ? "-" : "t3",
      "--worker-run",
      flag === "--worker-run" ? "-" : "run-child-1",
      "--selection",
      flag === "--selection" ? "-" : "sel-fixture-1",
      ...(flag === "--state" ? ["--state", "-"] : []),
      "--observed",
      "-",
    ];
    const beforeWork = tree(tsSetup.box.work);
    const beforeHome = tree(tsSetup.box.home);
    const ts = runTs(tsSetup.box, recArgs, tsSetup.observedJson);
    assert.equal(ts.status, "defer", `${flag}: ${JSON.stringify(ts)}`);
    assert.equal(ts.reason, "flag value needs argparse");
    assert.deepEqual(tree(tsSetup.box.work), beforeWork);
    assert.deepEqual(tree(tsSetup.box.home), beforeHome);
  }
});
