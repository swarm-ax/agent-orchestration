import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import type { TestContext } from "node:test";

const HOST_PATH_RE =
  /(?:^|[\s"'`(=:])(?:file:\/\/)?(?:\/(?:home|Users|tmp|var|opt|root|private)\/|[A-Za-z]:\\)/u;
const DATE_RE = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)?\b/u;
const PYTHON3_VERSION_RE = /^Python\s+3\.\d+/u;
const PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_ORACLE_TIMEOUT_MS = 10_000;

type GoldenAllowEntry = {
  pattern: RegExp;
  reason: string;
};

export type PythonOracleOptions = {
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
};

export type GoldenOptions<T> = {
  env?: NodeJS.ProcessEnv;
  allow?: readonly GoldenAllowEntry[];
  validate?: (value: T) => void;
};

type ProbeResult =
  | { status: "available"; bin: string }
  | { status: "skipped" }
  | { status: "missing" }
  | { status: "invalid"; message: string };

function resolvePython3(env: NodeJS.ProcessEnv): string | null {
  const pathValue = env["PATH"] ?? "";
  for (const entry of pathValue.split(delimiter)) {
    if (entry === "") continue;
    const candidate = join(entry, "python3");
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function probePython3(env: NodeJS.ProcessEnv = process.env): ProbeResult {
  if (env["AO_ALLOW_PYTHON"] === "0") return { status: "skipped" };
  const bin = resolvePython3(env);
  if (bin === null) return { status: "missing" };
  const probe = spawnSync(bin, ["--version"], {
    env,
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  if (probe.error !== undefined) {
    const code = (probe.error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT") {
      return {
        status: "invalid",
        message: `python3 --version timed out after ${PROBE_TIMEOUT_MS}ms`,
      };
    }
    return { status: "missing" };
  }
  if (probe.signal === "SIGKILL") {
    return {
      status: "invalid",
      message: `python3 --version timed out after ${PROBE_TIMEOUT_MS}ms`,
    };
  }
  const banner = `${probe.stdout}${probe.stderr}`.trim();
  if (probe.status !== 0) {
    return {
      status: "invalid",
      message: `python3 --version exited with status ${String(probe.status)}: ${banner}`,
    };
  }
  if (!PYTHON3_VERSION_RE.test(banner)) {
    return {
      status: "invalid",
      message: `python3 must be Python 3.x; got: ${banner || "(empty version output)"}`,
    };
  }
  return { status: "available", bin };
}

function requirePython3(env: NodeJS.ProcessEnv): string {
  const probe = probePython3(env);
  if (probe.status === "missing") {
    throw new Error("python3 not found; set AO_ALLOW_PYTHON=0 to skip the live oracle explicitly");
  }
  if (probe.status === "skipped") {
    throw new Error("python3 oracle skipped because AO_ALLOW_PYTHON=0");
  }
  if (probe.status === "invalid") {
    throw new Error(probe.message);
  }
  return probe.bin;
}

function isAllowed(text: string, allow: readonly GoldenAllowEntry[]): boolean {
  return allow.some((entry) => entry.pattern.test(text));
}

function checkCleanString(text: string, path: string, allow: readonly GoldenAllowEntry[]): void {
  if (isAllowed(text, allow)) return;
  if (HOST_PATH_RE.test(text) || DATE_RE.test(text)) {
    throw new Error(
      `golden fixture contains disallowed host path or date at ${path}: ${JSON.stringify(text)}`,
    );
  }
}

function assertCleanGolden(value: unknown, allow: readonly GoldenAllowEntry[], path = "$"): void {
  if (typeof value === "string") {
    checkCleanString(value, path, allow);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertCleanGolden(item, allow, `${path}[${index}]`));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      checkCleanString(key, `${path}.<key:${key}>`, allow);
      assertCleanGolden(item, allow, `${path}.${key}`);
    }
  }
}

function validateAllowList(allow: readonly GoldenAllowEntry[]): void {
  for (const entry of allow) {
    if (entry.reason.trim() === "") {
      throw new Error("golden allowlist entry requires a non-empty reason");
    }
  }
}

export function runPythonOracle(args: string[], options: PythonOracleOptions = {}): string {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_ORACLE_TIMEOUT_MS;
  const bin = requirePython3(env);
  const result = spawnSync(bin, args, {
    env,
    input: options.input,
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT") {
      throw new Error(`python3 oracle timed out after ${timeoutMs}ms`);
    }
    if (code === "ENOENT") {
      throw new Error(
        "python3 not found; set AO_ALLOW_PYTHON=0 to skip the live oracle explicitly",
      );
    }
    throw result.error;
  }
  if (result.signal === "SIGKILL") {
    throw new Error(`python3 oracle timed out after ${timeoutMs}ms`);
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim();
    throw new Error(
      `python3 oracle exited with status ${String(result.status)}${detail === "" ? "" : `: ${detail}`}`,
    );
  }
  return result.stdout;
}

export function runWithPythonOracle<R extends void | Promise<void>>(
  t: Pick<TestContext, "skip">,
  fn: () => R,
  env: NodeJS.ProcessEnv = process.env,
): R | undefined {
  const probe = probePython3(env);
  if (probe.status === "skipped") {
    t.skip("python oracle skipped: AO_ALLOW_PYTHON=0");
    return undefined;
  }
  if (probe.status === "missing") {
    throw new Error("python3 not found; set AO_ALLOW_PYTHON=0 to skip the live oracle explicitly");
  }
  if (probe.status === "invalid") {
    throw new Error(probe.message);
  }
  return fn();
}

/**
 * Reads a checked-in golden fixture by default, or atomically refreshes it when UPDATE_GOLDEN=1.
 * Callers must compute updated values by invoking `runPythonOracle`, never from TypeScript.
 */
export function readOrUpdateGolden<T>(
  fixturePath: string,
  computeFromPython: () => T,
  options: GoldenOptions<T> = {},
): T {
  const env = options.env ?? process.env;
  const allow = options.allow ?? [];
  validateAllowList(allow);

  if (env["UPDATE_GOLDEN"] === "1") {
    if (Object.hasOwn(process.env, "CI") || Object.hasOwn(env, "CI")) {
      throw new Error("UPDATE_GOLDEN=1 is forbidden when CI is set");
    }
    const probe = probePython3(env);
    if (probe.status !== "available") {
      throw new Error(
        "UPDATE_GOLDEN=1 requires live python3; leave AO_ALLOW_PYTHON unset/1 and ensure Python 3.x is on PATH",
      );
    }
    const value = computeFromPython();
    options.validate?.(value);
    assertCleanGolden(value, allow);
    const dir = dirname(fixturePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${fixturePath}.${String(process.pid)}.${String(Date.now())}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
      renameSync(tmp, fixturePath);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
    return value;
  }
  const value = JSON.parse(readFileSync(fixturePath, "utf8")) as T;
  assertCleanGolden(value, allow);
  return value;
}
