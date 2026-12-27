import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { pythonOutputIsUtf8 } from "../../host/text.ts";
import { runPolicy, runSeverity, type SelectionResult } from "./entry.ts";

// `policy` and `severity` answer only where Python reads and writes UTF-8 on every host. The rows
// come from running Python 3.10 and 3.14 under each combination of these variables.
const root = new URL("../../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const NOT_UTF8 = "Python output is not UTF-8";

type Vars = Record<string, string>;
const { spawnSync } = childProcess;
const LATIN = "en_US.iso88591";

const set = (name: string, value: string | undefined): Vars =>
  value === undefined ? {} : { [name]: value };
/** The variables Python picks its encoding from, and whether it is then UTF-8 without a notice. */
const ROWS: [Vars, boolean][] = [];
for (const locale of [undefined, "C", "POSIX", "C.UTF-8", "en_US.UTF-8", LATIN])
  for (const mode of [undefined, "0", "1"])
    for (const coerce of [undefined, "0", "1", "warn"])
      ROWS.push([
        {
          ...set("LANG", locale),
          ...set("PYTHONUTF8", mode),
          ...set("PYTHONCOERCECLOCALE", coerce),
        },
        // Without the UTF-8 mode, `0` leaves the answer to the locales the host has installed.
        coerce !== "warn" && (mode === "1" || (mode === undefined && locale !== LATIN)),
      ]);
for (const io of ["utf-8", "UTF_8", "utf8", "utf-8:replace", ":replace", "latin-1", "utf-8-sig"])
  for (const [vars, utf8] of [
    [{}, true],
    [{ LANG: "en_US.UTF-8" }, true],
    [{ LANG: LATIN }, false],
    [{ LANG: LATIN, PYTHONUTF8: "1" }, true],
    [{ LANG: "C.UTF-8", PYTHONUTF8: "0" }, false],
  ] as [Vars, boolean][])
    ROWS.push([{ ...vars, PYTHONIOENCODING: io }, utf8 && !["latin-1", "utf-8-sig"].includes(io)]);
// Python knows an error handler only by its exact name.
const HANDLERS = ["strict", "ignore", "replace", "backslashreplace", "xmlcharrefreplace"].concat(
  ["namereplace", "surrogateescape", "surrogatepass", ""],
  ["replcae", "Replace", "replace ", " replace", "replace:x", ":replace", "surrogate_escape"],
);
for (const [at, handler] of HANDLERS.entries())
  for (const codec of ["UTF_8", ""])
    ROWS.push([
      { LC_ALL: "C.UTF-8", PYTHONIOENCODING: `${codec}:${handler}` },
      at <= HANDLERS.indexOf(""),
    ]);
// Variables with which Python 3.10 and 3.14 print and answer the same as without them. Any other may
// print a diagnostic or stop Python, so the command never answers with one, even if it is empty.
for (const [name, ...values] of [
  ["PYTHONDONTWRITEBYTECODE", "", "x"],
  ["PYTHONUNBUFFERED", "", "1"],
  ["PYTHONHASHSEED", "", "0", "random", "999999999"],
  ["PYTHONNOUSERSITE", "", "1"],
  ["PYTHONPYCACHEPREFIX", "", "/nonexistent/pyc"],
  ["PYTHONPATH", "", "/nonexistent/lib:."],
  ["PYTHONSAFEPATH", "", "1"],
  // Not Python's: node-gyp takes its interpreter from it.
  ["PYTHON", "/usr/bin/python3"],
] as [string, ...string[]][])
  for (const value of values) ROWS.push([{ LANG: "C.UTF-8", [name]: value }, true]);
for (const [name, value] of [
  ["PYTHONPROFILEIMPORTTIME", "1"],
  ["PYTHONPROFILEIMPORTTIME", ""],
  ["PYTHONVERBOSE", "1"],
  ["PYTHONWARNINGS", "error"],
  ["PYTHONDEVMODE", "1"],
  ["PYTHONFOO", "1"],
  ["PYTHONPATHS", "1"],
  ["PYTHON_COLORS", "1"],
  // Python stops at these.
  ["PYTHONHOME", "/nonexistent"],
  ["PYTHONHASHSEED", "-1"],
  ["PYTHONHASHSEED", "abc"],
  ["PYTHONHASHSEED", "1x"],
  ["PYTHONHASHSEED", "4294967296"],
] as [string, string][])
  ROWS.push([{ LANG: "C.UTF-8", PYTHONUTF8: "1", [name]: value }, false]);
// The first of LC_ALL, LC_CTYPE and LANG that is not empty names the locale.
ROWS.push(
  [{ LC_ALL: LATIN, LC_CTYPE: "C.UTF-8", LANG: "C.UTF-8" }, false],
  [{ LC_ALL: "C.UTF-8", LC_CTYPE: LATIN, LANG: LATIN }, true],
  [{ LC_CTYPE: LATIN, LANG: "C.UTF-8" }, false],
  [{ LC_CTYPE: "C", LANG: LATIN }, true],
  [{ LC_ALL: "", LC_CTYPE: "", LANG: LATIN }, false],
  [{ LC_ALL: "", LC_CTYPE: "C.utf8", LANG: LATIN }, true],
  [{ LC_ALL: "", LC_CTYPE: "", LANG: "" }, true],
  [{ LANG: "es_CO.UTF-8.x" }, false],
  [{ LANG: "C.UTF-8", PYTHONUTF8: "" }, true],
  [{ LANG: "C.UTF-8", PYTHONUTF8: "2" }, false],
  [{ LANG: "C.UTF-8", PYTHONIOENCODING: "", PYTHONCOERCECLOCALE: "" }, true],
);

type Box = { cwd: string; assetsPath: string; env: Vars };
/** A repository where the root, a link, a `source:` file and the assets are all beyond ASCII. */
function boxed(vars: Vars, use: (box: Box) => void): void {
  const sandbox = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "selection-encoding-")));
  try {
    const work = join(sandbox, "señal");
    const assetsPath = join(sandbox, "añadidos.yaml");
    for (const dir of [".agents", "docs", "in"]) fs.mkdirSync(join(work, dir), { recursive: true });
    assert.equal(spawnSync("git", ["init", "-q", work]).status, 0);
    fs.writeFileSync(join(work, "docs/ñ.md"), "x\n");
    fs.writeFileSync(
      join(work, ".agents/orchestration.md"),
      "- Land: [café …](../docs/ñ.md) [d](año.md)\n- High risk: source:docs/ñ.md\n",
    );
    const levels = ["P0", "P1", "P2", "P3", "P4"].map((level) => `    ${level}: é… ${level}\n`);
    fs.writeFileSync(assetsPath, `preferences:\n  severity_scale:\n${levels.join("")}`);
    use({
      cwd: join(work, "in"),
      assetsPath,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: sandbox,
        PYTHONDONTWRITEBYTECODE: "1",
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        ...vars,
      },
    });
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

const COMMANDS = [
  ["policy", ["--check", "--full"], runPolicy, 1],
  ["severity", [], runSeverity, 0],
] as const;

type Command = (typeof COMMANDS)[number];
function spawned(file: string, args: string[], { cwd, env }: Box, extra: Vars = {}) {
  const run = spawnSync(file, args, { cwd, encoding: "utf8", env: { ...env, ...extra } });
  return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
}

/** The native binary of `AO_TEST_RELEASE`: Python's bytes, or the fallback, which only exits 97. */
function sameOnBinary([command, argv]: Command, box: Box, oracle: unknown): void {
  const binary = process.env.AO_TEST_RELEASE ?? "";
  if (binary === "") return;
  const stub = join(box.assetsPath, "../stub.py");
  fs.writeFileSync(stub, "raise SystemExit(97)\n");
  const run = spawned(binary, [command, ...argv], box, { AO_ENGINE: "ts", AO_PYTHON_CLI: stub });
  if (oracle === undefined) assert.equal(run.exitCode, 97, run.stdout);
  else assert.deepEqual(run, oracle);
}

for (const [vars, utf8] of ROWS)
  void test(`policy and severity ${utf8 ? "answer" : "defer"} under ${JSON.stringify(vars)}`, () => {
    assert.equal(pythonOutputIsUtf8(vars), utf8);
    boxed(vars, (box) => {
      for (const row of COMMANDS) {
        const [command, argv, run, exits] = row;
        const actual = guardDefer([command, ...argv], () => run([...argv], box));
        if (!utf8) assert.deepEqual(actual, { kind: "defer", reason: NOT_UTF8 });
        const oracle = utf8 ? spawned("python3", [orch, command, ...argv], box) : undefined;
        if (oracle !== undefined) {
          assert.deepEqual(actual, { kind: "handled", ...oracle } as SelectionResult);
          assert.equal(oracle.exitCode, exits);
          assert.ok(oracle.stdout.includes("é"), oracle.stdout);
        }
        sameOnBinary(row, box, oracle);
      }
    });
  });

type Call = (...args: unknown[]) => unknown;
/** Every synchronous `node:fs` and `node:child_process` call `body` makes. */
function calls(body: () => void): string[] {
  const seen: string[] = [];
  for (const host of [fs, childProcess] as unknown as Record<string, Call>[])
    for (const [name, original] of Object.entries(host)) {
      // `lchmodSync` is only a function on macOS.
      if (!name.endsWith("Sync") || typeof original !== "function") continue;
      mock.method(host, name, (...args: unknown[]) => {
        seen.push(name);
        return original(...args);
      });
    }
  syncBuiltinESMExports();
  try {
    body();
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  return seen;
}

void test("policy and severity read nothing before they defer another encoding", () => {
  const forms: [Command[2], string[]][] = [
    [runSeverity, []],
    [runSeverity, ["--full"]],
    [runPolicy, ["--check"]],
    [runPolicy, ["--repo", "..", "--review-required", "yes"]],
    [runPolicy, ["--context-tokens", "5", "--context-window", "9"]],
  ];
  boxed({}, (box) => {
    const kind = (vars: Vars, [run, argv]: (typeof forms)[number]): string =>
      run(argv, { ...box, env: { ...box.env, ...vars } }).kind;
    for (const form of forms) {
      const seen = calls(() => assert.equal(kind({}, form), "handled"));
      assert.ok(seen.includes("readFileSync"), "the probe sees the reads");
      if (form[1][0] === "--check") assert.ok(seen.includes("spawnSync"), "the probe sees Git");
      for (const [vars, utf8] of ROWS)
        if (!utf8)
          assert.deepEqual(
            calls(() => assert.equal(kind(vars, form), "defer")),
            [],
            JSON.stringify(vars),
          );
    }
  });
});

void test("without its own variables, a command goes by the process environment", () => {
  const { PYTHONIOENCODING: before } = process.env;
  boxed({}, ({ cwd, assetsPath }) => {
    try {
      process.env.PYTHONIOENCODING = "latin-1";
      for (const run of [runPolicy, runSeverity])
        assert.deepEqual(run([], { cwd, assetsPath }), { kind: "defer", reason: NOT_UTF8 });
    } finally {
      if (before === undefined) delete process.env.PYTHONIOENCODING;
      else process.env.PYTHONIOENCODING = before;
    }
  });
});
