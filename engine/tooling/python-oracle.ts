import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TestContext } from "node:test";

const HOST_PATH_RE = /(?:^|[\s:=])(?:\/(?:home|Users|tmp|var|opt|root|private)\/|[A-Za-z]:\\)/u;
const ISO_TIMESTAMP_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u;

function pythonOracleAvailability(
  env: NodeJS.ProcessEnv = process.env,
): "available" | "skipped" | "missing" {
  if (env["AO_ALLOW_PYTHON"] === "0") return "skipped";
  const probe = spawnSync("python3", ["--version"], {
    env,
    stdio: "ignore",
    timeout: 5_000,
  });
  return probe.error === undefined && probe.status === 0 ? "available" : "missing";
}

function assertCleanGolden(value: unknown, path = "$"): void {
  if (typeof value === "string") {
    if (HOST_PATH_RE.test(value) || ISO_TIMESTAMP_RE.test(value)) {
      throw new Error(
        `golden fixture contains disallowed host path or timestamp at ${path}: ${JSON.stringify(value)}`,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertCleanGolden(item, `${path}[${index}]`));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      assertCleanGolden(item, `${path}.${key}`);
    }
  }
}

export function runWithPythonOracle(
  t: Pick<TestContext, "skip">,
  fn: () => void,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const status = pythonOracleAvailability(env);
  if (status === "skipped") {
    t.skip("python oracle skipped: AO_ALLOW_PYTHON=0");
    return;
  }
  if (status === "missing") {
    throw new Error("python3 not found; set AO_ALLOW_PYTHON=0 to skip the live oracle explicitly");
  }
  fn();
}

export function readOrUpdateGolden<T>(
  fixturePath: string,
  computeFromPython: () => T,
  env: NodeJS.ProcessEnv = process.env,
): T {
  if (env["UPDATE_GOLDEN"] === "1") {
    if ((env["CI"] ?? "") !== "") {
      throw new Error("UPDATE_GOLDEN=1 is forbidden when CI is set");
    }
    if (pythonOracleAvailability(env) !== "available") {
      throw new Error(
        "UPDATE_GOLDEN=1 requires live python3; leave AO_ALLOW_PYTHON unset/1 and ensure python3 is on PATH",
      );
    }
    const value = computeFromPython();
    assertCleanGolden(value);
    mkdirSync(dirname(fixturePath), { recursive: true });
    writeFileSync(fixturePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    return value;
  }
  const value = JSON.parse(readFileSync(fixturePath, "utf8")) as T;
  assertCleanGolden(value);
  return value;
}
