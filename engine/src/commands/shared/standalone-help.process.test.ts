import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import contract from "../../../contracts/cli-v1.json" with { type: "json" };
import { testCliEntry } from "../../../tooling/test-cli-entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { standaloneHelp } from "./help.ts";

const cli = testCliEntry();
const skill = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
const oracle = process.env.ORCH_BIN;
const native = process.env.AO_TEST_NATIVE_BIN;
const box = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "selection-help-"));
after(() => rmSync(box, { recursive: true, force: true }));

const env = {
  HOME: box,
  XDG_CONFIG_HOME: join(box, "config"),
  XDG_STATE_HOME: join(box, "state"),
  LC_ALL: "C",
  NO_COLOR: "1",
};
const pythonEnv = { ...env, PATH: process.env.PATH, AO_NATIVE: "0", PYTHONDONTWRITEBYTECODE: "1" };

function run(file: string, args: string[], vars: NodeJS.ProcessEnv) {
  const { error, status, stdout, stderr } = spawnSync(file, args, { cwd: box, env: vars });
  if (error !== undefined) throw error;
  return { status, stdout, stderr };
}

const hidden = {
  backlog: ["--idempotency-key"],
  check: ["--idempotency-key"],
  classify: ["--idempotency-key"],
  defer: ["--assets", "--catalog", "--idempotency-key", "--ledger", "--now", "--plan"],
  digest: ["--idempotency-key"],
  escalate: ["--approved", "--idempotency-key"],
  exhaust: ["--assets", "--catalog", "--idempotency-key", "--ledger", "--now"],
  followups: ["--idempotency-key"],
  handback: ["--idempotency-key"],
  hook: [],
  history: ["--all", "--by-skill-version", "--check", "--idempotency-key", "--json", "--ledger"],
  launch: [
    "--brief-role",
    "--doc-review",
    "--head",
    "--idempotency-key",
    "--ledger",
    "--no-doc-review",
    "--parent",
    "--phase",
    "--ref",
    "--review-required",
    "--run-id",
    "--run-resume",
  ],
  "ledger-check": ["--idempotency-key"],
  "operator-turn": ["--idempotency-key"],
  pause: ["--idempotency-key"],
  "plan-check": ["--assets", "--idempotency-key"],
  probe: ["--idempotency-key"],
  resume: ["--idempotency-key"],
  "runtime-evidence": ["--idempotency-key"],
  severity: ["--idempotency-key"],
  status: ["--idempotency-key"],
  surface: ["--idempotency-key"],
} as const satisfies Record<keyof typeof standaloneHelp, readonly string[]>;

const descriptionGap = pythonRegex(" {2,}");
const longOptions = pythonRegex("--[a-z-]+", "g");

// Read declarations only. Flag references in usage, examples and descriptions are not declarations.
function visibleOptions(help: string): string[] {
  return help
    .split("\n")
    .filter((line) => line.startsWith("  -"))
    .flatMap((line) => {
      const declaration = line.trim().split(descriptionGap, 1)[0] ?? "";
      const flags = declaration.match(longOptions) ?? [];
      assert.ok(
        flags.length <= 1 || declaration === flags.join(", "),
        `argparse formats aliases that take a value differently across Python versions: ${line}`,
      );
      return flags;
    })
    .filter((flag) => flag !== "--help");
}

for (const command of Object.keys(standaloneHelp) as (keyof typeof standaloneHelp)[]) {
  void test(`${command} help matches the Python bytes and CLI v1 options`, () => {
    const args = [command, "--help"];
    const expected =
      oracle !== undefined && oracle !== ""
        ? run(oracle, args, { ...pythonEnv, COLUMNS: "30" })
        : run("python3", [fileURLToPath(skill), ...args], { ...pythonEnv, COLUMNS: "30" });
    assert.equal(expected.status, 0);
    assert.equal(expected.stderr.length, 0);
    for (const flag of ["--help", "-h"]) {
      const found = run(process.execPath, [cli, command, flag], {
        ...env,
        PATH: "",
        COLUMNS: "400",
      });
      assert.deepEqual(found, expected);
      const options = [
        ...new Set([...visibleOptions(found.stdout.toString("utf8")), ...hidden[command]]),
      ];
      assert.deepEqual(options.sort(), contract.orch[command]);
    }
    if (native !== undefined) {
      assert.deepEqual(run(native, args, { ...env, PATH: "" }), expected);
    }
  });
}

void test("version-sensitive, environment-sensitive and expanded help goes through argparse", () => {
  const bridge = fileURLToPath(new URL("../../../bridge.py", import.meta.url));
  for (const { command, flags, vars } of [
    { command: "hook", flags: ["--help"], vars: { PYTHONWARNINGS: "default" } },
    { command: "probe", flags: ["--help"], vars: { FORCE_COLOR: "1", NO_COLOR: undefined } },
    { command: "exhaust", flags: ["-h"], vars: { PYTHONIOENCODING: "ascii" } },
    { command: "exhaust", flags: ["-h"], vars: { PYTHONUTF8: "0" } },
    { command: "failure", flags: ["--help"], vars: {} },
    { command: "failure", flags: ["--full", "--help"], vars: {} },
    { command: "policy", flags: ["-h"], vars: {} },
  ]) {
    const caller = { ...pythonEnv, ...vars };
    const args = [command, ...flags];
    const deferred = run(process.execPath, [cli, ...args], { ...caller, PATH: "" });
    assert.equal(deferred.status, 1, args.join(" "));
    assert.equal(deferred.stdout.length, 0, args.join(" "));
    assert.deepEqual(
      run(process.execPath, [cli, ...args], caller),
      run("python3", ["-I", bridge, "--cli", ...args], caller),
    );
  }
});
