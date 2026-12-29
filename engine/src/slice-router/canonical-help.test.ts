import assert from "node:assert/strict";
import test from "node:test";

import { canonicalHelp } from "../commands/shared/canonical-help.ts";
import { helpText } from "../commands/shared/help.ts";
import { runPorted, type WireOptions } from "./wire.ts";

const env = { HOME: "/home/x", PATH: "", LC_ALL: "C", NO_COLOR: "1" };
const commands = [
  "board",
  "decide",
  "failure",
  "plan",
  "policy",
  "prod-check",
  "report",
  "scope",
  "usage",
  "worktrees",
] as const;

async function run(argv: string[], over: Partial<WireOptions>) {
  const log = { reads: 0, loads: 0, out: "", err: "" };
  const original = [...argv];
  const code = await runPorted(argv, {
    native: true,
    node: false,
    env,
    cwd: "/work",
    read: () => {
      log.reads++;
      return undefined;
    },
    load: () => {
      log.loads++;
      return Promise.resolve(() => ({ status: "defer", reason: "test" }));
    },
    stdout: (text) => (log.out += text),
    stderr: (text) => (log.err += text),
    ...over,
  });
  assert.deepEqual(argv, original);
  return { code, ...log };
}

const cutover = {
  defaultEngine: "ts",
  allowPython: false,
  lastPython: { tag: "v0.0.0-fixture", migrationReference: "references/no-python.md" },
} as const;

void test("without Python the router prints canonical help before reading anything", async () => {
  for (const command of commands)
    for (const flag of ["--help", "-h"])
      assert.deepEqual(await run([command, flag], cutover), {
        code: 0,
        reads: 0,
        loads: 0,
        out: canonicalHelp(command, [flag]),
        err: "",
      });
});

void test("with Python allowed the ten still defer without output", async () => {
  for (const command of commands)
    for (const argv of [["--help"], ["-h"]]) {
      assert.equal(helpText(command, argv, env), undefined);
      for (const AO_ENGINE of [undefined, "ts"]) {
        const found = await run([command, ...argv], { env: { ...env, AO_ENGINE } });
        assert.deepEqual([found.code, found.out, found.err], [undefined, "", ""], command);
      }
    }
});

void test("without Python the existing refusals still win over help", async () => {
  for (const vars of [{ AO_ENGINE: "python" }, { PYTHONUTF8: "0" }]) {
    const found = await run(["board", "--help"], { ...cutover, env: { ...env, ...vars } });
    assert.deepEqual([found.code, found.out, found.reads], [1, "", 0]);
    assert.notEqual(found.err, "");
  }
});
