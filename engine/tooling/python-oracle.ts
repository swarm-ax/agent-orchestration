import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TestContext } from "node:test";

function pythonOracleSkipReason(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env["AO_ALLOW_PYTHON"] === "0") return "AO_ALLOW_PYTHON=0";
  const probe = spawnSync("python3", ["--version"], {
    env,
    stdio: "ignore",
    timeout: 5_000,
  });
  if (probe.error !== undefined || probe.status !== 0) {
    return "python3 unavailable on PATH";
  }
  return null;
}

export function runWithPythonOracle(
  t: TestContext,
  fn: () => void,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const reason = pythonOracleSkipReason(env);
  if (reason !== null) {
    t.skip(`python oracle skipped: ${reason}`);
    return;
  }
  fn();
}

export function readOrUpdateGolden<T>(
  fixturePath: string,
  computeFromPython: () => T,
  env: NodeJS.ProcessEnv = process.env,
): T {
  if (env["UPDATE_GOLDEN"] === "1") {
    const reason = pythonOracleSkipReason(env);
    if (reason !== null) {
      throw new Error(`UPDATE_GOLDEN=1 requires Python oracle (${reason})`);
    }
    const value = computeFromPython();
    mkdirSync(dirname(fixturePath), { recursive: true });
    writeFileSync(fixturePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    return value;
  }
  return JSON.parse(readFileSync(fixturePath, "utf8")) as T;
}
