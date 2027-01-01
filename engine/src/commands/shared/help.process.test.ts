import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import test, { after } from "node:test";

import { runDispatchCheck } from "../../commands-dispatch/entry.ts";
import { runLedgerCommand } from "../../commands-ledger/entry.ts";
import { runRetroCommand } from "../../commands-retro/entry.ts";
import { runSelect } from "../../commands-routing/entry.ts";
import { landCheckCmd } from "../landing/entry-p9b.ts";
import { runPlansItem } from "../plans/entry.ts";

const { testCliEntry } = await import("../../../tooling/test-cli-entry.ts");

// Compare with orch.py where the format is stable across supported Python versions.
// Value-taking aliases in native help use the pinned Python 3.14 compact format.
const root = new URL("../../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [`${root}skills/agent-orchestration/scripts/orch.py`] };
const landCheckHelp = {
  status: "handled",
  exitCode: 0,
  stdout: readFileSync(new URL("./land-check-help.fixture.txt", import.meta.url), "utf8"),
  stderr: "",
};

const box = mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/help-`);
after(() => rmSync(box, { recursive: true, force: true }));
// A hostile host: help must not care that assets and ledger are unreadable garbage.
const assets = `${box}/assets.yaml`;
writeFileSync(assets, "\0not: [yaml");
mkdirSync(`${box}/ledger.jsonl`);

const commands = ["select", "log", "dispatch-check", "retro-check", "item", "land-check"] as const;
type Command = (typeof commands)[number];
type Vars = Readonly<Record<string, string>>;

const baseEnv: Vars = { HOME: box, PATH: process.env.PATH ?? "" };

/** Runs the handler with `vars` as the caller's environment (`dispatch-check` reads the process's). */
function engine(command: Command, argv: string[], vars: Vars = {}, tty = false) {
  const names = [
    "FORCE_COLOR",
    "PYTHON_COLORS",
    "NO_COLOR",
    "TERM",
    "PYTHONIOENCODING",
    "PYTHONUTF8",
  ];
  const saved = names.map((name) => [name, process.env[name]] as const);
  const wasTty = process.stdout.isTTY;
  for (const name of names) delete process.env[name];
  Object.assign(process.env, vars);
  Object.defineProperty(process.stdout, "isTTY", { value: tty, configurable: true });
  try {
    const scope = { cwd: box, assetsPath: assets };
    const env = { ...baseEnv, ...vars };
    if (command === "land-check") return landCheckCmd(argv, { cwd: box, env });
    if (command === "select") {
      const found = runSelect(argv, { cwd: box, assetsPath: assets, repoRoot: box, env });
      if (found.kind === "defer") return { status: "defer" };
      const { exitCode, stdout, stderr } = found;
      return { status: "handled", exitCode, stdout, stderr };
    }
    if (command === "log") return runLedgerCommand(command, argv, { ...scope, env });
    if (command === "retro-check") return runRetroCommand(command, argv, { ...scope, env });
    if (command === "item") return runPlansItem(argv, { ...scope, home: box, repoRoot: box, env });
    return runDispatchCheck(argv, { ...scope, repoRoot: box });
  } finally {
    Object.defineProperty(process.stdout, "isTTY", { value: wasTty, configurable: true });
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function python(command: Command, argv: string[], vars: Vars) {
  const run = spawnSync(orch.file, [...orch.lead, command, ...argv], {
    cwd: box,
    env: { ...baseEnv, PYTHONDONTWRITEBYTECODE: "1", _AO_HANDED_OFF: "1", ...vars },
    encoding: "utf8",
  });
  return { status: "handled", exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
}

const plain: readonly Vars[] = [
  {},
  { COLUMNS: "30", LINES: "5" },
  { COLUMNS: "400" },
  { NO_COLOR: "1" },
];

/** The bridge starts Python with `-I`, which ignores `PYTHON_*` but still reads `FORCE_COLOR`. */
function bridge(command: Command, vars: Vars) {
  const run = spawnSync("python3", ["-I", `${root}engine/bridge.py`, "--cli", command, "--help"], {
    cwd: box,
    env: { ...baseEnv, PYTHONDONTWRITEBYTECODE: "1", ...vars },
    encoding: "utf8",
  });
  return { status: "handled", exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
}

for (const command of commands) {
  void test(`${command} --help defers where the bridge would colour it`, () => {
    for (const vars of [{ FORCE_COLOR: "1", PYTHON_COLORS: "0" }, { FORCE_COLOR: "1" }])
      assert.equal(engine(command, ["--help"], vars).status, "defer", JSON.stringify(vars));
  });

  // Python writes its help in that encoding, so even ASCII text comes out as other bytes.
  void test(`${command} --help defers where Python writes another encoding`, () => {
    for (const vars of [
      { PYTHONIOENCODING: "utf-16" },
      { PYTHONIOENCODING: "latin-1" },
      { PYTHONUTF8: "2" },
    ])
      assert.equal(engine(command, ["--help"], vars).status, "defer", JSON.stringify(vars));
  });

  void test(`${command} --help without a terminal prints native help`, () => {
    for (const vars of [{}, { TERM: "xterm-256color" }])
      assert.deepEqual(
        engine(command, ["--help"], vars),
        command === "land-check" ? landCheckHelp : bridge(command, vars),
        JSON.stringify(vars),
      );
  });

  void test(`${command} --help and -h print the expected help`, () => {
    for (const flag of ["--help", "-h"])
      for (const vars of plain)
        assert.deepEqual(
          engine(command, [flag], vars),
          command === "land-check" ? landCheckHelp : python(command, [flag], vars),
          `${flag} ${JSON.stringify(vars)}`,
        );
  });

  void test(`${command} help that Python may colour or parse further defers`, () => {
    for (const vars of [{ FORCE_COLOR: "1" }, { PYTHON_COLORS: "1" }, { PYTHON_COLORS: "0" }])
      assert.equal(engine(command, ["--help"], vars).status, "defer", JSON.stringify(vars));
    assert.equal(engine(command, ["--help"], {}, true).status, "defer", "terminal");
    for (const argv of [
      ...(command === "log" || command === "retro-check" || command === "select"
        ? []
        : [["--full", "--help"]]),
      ...(command === "land-check" ? [["--ref", "PR-1", "--help"]] : []),
      ...(command === "log" || command === "retro-check" ? [] : [["--help", "--full"]]),
      ...(command === "item" || command === "retro-check" ? [] : [["--help", "extra"]]),
      ...(command === "retro-check" ? [] : [["--help", "--help"]]),
      ...(command === "select" || command === "retro-check" || command === "land-check"
        ? []
        : [["--he"]]),
      ...(command === "retro-check" ? [] : [["--help=1"]]),
    ])
      if (command === "dispatch-check") {
        assert.deepEqual(engine(command, argv), python(command, argv, {}), argv.join(" "));
      } else {
        assert.equal(engine(command, argv).status, "defer", argv.join(" "));
      }
  });
}

void test("log and retro-check --full --help and --help --full match Python's bytes", () => {
  for (const command of ["log", "retro-check"] as const)
    for (const argv of [
      ["--full", "--help"],
      ["--help", "--full"],
    ])
      assert.deepEqual(engine(command, argv), python(command, argv, {}));
});

void test("dispatch-check prints canonical help when Python is disabled", () => {
  const env = { ...baseEnv, AO_ALLOW_PYTHON: "0", FORCE_COLOR: "1" };
  const argv = ["--full", "--help"];
  const result = runDispatchCheck(argv, { cwd: box, repoRoot: box, assetsPath: assets, env });
  assert.deepEqual(result, python("dispatch-check", argv, {}));
});

void test("select --full --help matches Python's bytes", () => {
  const argv = ["--full", "--help"];
  assert.deepEqual(engine("select", argv), python("select", argv, {}));
});

void test("select --he is ambiguous between --help and --head", () => {
  const argv = ["--he"];
  const expected = python("select", argv, {});
  assert.equal(expected.exitCode, 2);
  assert.deepEqual(engine("select", argv), expected);
});

// `item` takes two positionals: argparse prints the help once it reaches the flag, whatever plain
// words come before or after it.
void test("item help among plain words prints Python's bytes", () => {
  for (const argv of [
    ["p", "--help"],
    ["p", "a", "-h"],
    ["p", "a", "b", "--help"],
    ["--help", "p"],
    ["p", "--help", "a"],
    ["ready", "-h"],
  ])
    for (const vars of plain)
      assert.deepEqual(
        engine("item", argv, vars),
        python("item", argv, vars),
        `${argv.join(" ")} ${JSON.stringify(vars)}`,
      );
});

void test("item help beside another flag, or that Python may colour, defers", () => {
  for (const argv of [
    ["p", "--state", "x", "--help"],
    ["p", "--help", "--json"],
    ["p", "--json", "-h"],
    ["p", "-h", "--help"],
    ["p", "--he"],
    ["p", "--help=1"],
  ])
    assert.equal(engine("item", argv).status, "defer", argv.join(" "));
  assert.equal(engine("item", ["p", "--help"], { FORCE_COLOR: "1" }).status, "defer");
  assert.equal(engine("item", ["p", "a", "--help"], {}, true).status, "defer", "terminal");
});

void test("land-check handles its command prefix and --he, and defers a harness prefix", () => {
  assert.deepEqual(engine("land-check", ["land-check", "-h"]), landCheckHelp);
  assert.deepEqual(engine("land-check", ["--he"]), python("land-check", ["--he"], {}));
  assert.equal(engine("land-check", ["--harness", "t3", "land-check", "--help"]).status, "defer");
});

void test("land-check Python help differs only in the legacy checkout alias", () => {
  const compact = "  --repo, --repo-dir DIR                checkout governing the landing policy\n";
  const legacy = "  --repo DIR, --repo-dir DIR            checkout governing the landing policy\n";
  const result = bridge("land-check", {});
  assert.ok(landCheckHelp.stdout.includes(compact));
  assert.equal(result.exitCode, 0);
  assert.deepEqual({ ...result, stdout: result.stdout.replace(legacy, compact) }, landCheckHelp);
});

void test("CLI routes land-check help to the native handler", () => {
  for (const flag of ["--help", "-h"]) {
    const run = spawnSync(process.execPath, [testCliEntry(), "land-check", flag], {
      cwd: box,
      env: { HOME: box, PATH: "" },
      encoding: "utf8",
    });
    assert.deepEqual(
      { status: "handled", exitCode: run.status, stdout: run.stdout, stderr: run.stderr },
      landCheckHelp,
    );
  }
});
