import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { TestContext } from "node:test";

const HOST_PATH_RE =
  /(?:^|[\s"'`(=:[\]])(?:file:\/\/)?(?:\/(?:home|Users|tmp|var|opt|root|private)\/|[A-Za-z]:\\)/u;
const DATE_RE =
  /(?:^|[^0-9])\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?(?=[^0-9]|$)/u;
const PYTHON3_VERSION_RE = /^Python\s+3\.\d+/u;
const PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_ORACLE_TIMEOUT_MS = 10_000;
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

// Supervisor spawns python3 in a detached process group so timeout kills all descendants.
const GROUP_RUNNER = `
const { spawn } = require("node:child_process");
const args = JSON.parse(process.argv[1]);
const timeoutMs = Number(process.argv[2]);
const child = spawn("python3", args, { detached: true, stdio: ["pipe", "pipe", "pipe"] });
let timedOut = false;
const out = [];
const err = [];
const killGroup = () => {
  if (child.pid === undefined) return;
  try { process.kill(-child.pid, "SIGKILL"); } catch {}
};
const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
child.stdout.on("data", (chunk) => out.push(chunk));
child.stderr.on("data", (chunk) => err.push(chunk));
child.on("error", (error) => {
  clearTimeout(timer);
  process.stderr.write(error.code === "ENOENT" ? "ENOENT" : error.message);
  process.exit(127);
});
child.on("close", (code) => {
  clearTimeout(timer);
  if (timedOut) { process.exit(124); }
  if (out.length > 0) process.stdout.write(Buffer.concat(out));
  if (err.length > 0) process.stderr.write(Buffer.concat(err));
  process.exit(code ?? 1);
});
child.stdin.on("error", () => {});
child.stdin.end(Buffer.from(process.env.AO_ORACLE_INPUT_B64 || "", "base64"));
`;

type GoldenAllowEntry = { value: string; reason: string };

type PythonOracleOptions = {
  env?: NodeJS.ProcessEnv;
  input?: string | undefined;
  timeoutMs?: number | undefined;
};

type GoldenOracle<T> = {
  args: string[];
  input?: string;
  timeoutMs?: number;
  decode: (stdoutBytes: Buffer) => T;
};

type GoldenOptions<T> = {
  env?: NodeJS.ProcessEnv;
  allow?: readonly GoldenAllowEntry[];
  validate?: (value: T) => void;
};

type ProbeResult = "available" | "skipped" | "missing" | { invalid: string };

function probePython3(env: NodeJS.ProcessEnv = process.env): ProbeResult {
  if (env["AO_ALLOW_PYTHON"] === "0") return "skipped";
  const probe = spawnSync("python3", ["--version"], {
    env,
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  if (probe.error !== undefined) {
    const code = (probe.error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT") {
      return { invalid: `python3 --version timed out after ${PROBE_TIMEOUT_MS}ms` };
    }
    return "missing";
  }
  if (probe.signal === "SIGKILL") {
    return { invalid: `python3 --version timed out after ${PROBE_TIMEOUT_MS}ms` };
  }
  const banner = `${probe.stdout}${probe.stderr}`.trim();
  if (probe.status !== 0) {
    return { invalid: `python3 --version exited with status ${String(probe.status)}: ${banner}` };
  }
  if (!PYTHON3_VERSION_RE.test(banner)) {
    return { invalid: `python3 must be Python 3.x; got: ${banner || "(empty version output)"}` };
  }
  return "available";
}

function assertAvailable(env: NodeJS.ProcessEnv): void {
  const probe = probePython3(env);
  if (probe === "missing") {
    throw new Error("python3 not found; set AO_ALLOW_PYTHON=0 to skip the live oracle explicitly");
  }
  if (probe === "skipped") {
    throw new Error("python3 oracle skipped because AO_ALLOW_PYTHON=0");
  }
  if (probe !== "available") throw new Error(probe.invalid);
}

function checkCleanValue(value: unknown, allowValues: ReadonlySet<string>, path = "$"): void {
  if (typeof value === "string") {
    if (allowValues.has(value)) return;
    if (HOST_PATH_RE.test(value) || DATE_RE.test(value)) {
      throw new Error(
        `golden fixture contains disallowed host path or date at ${path}: ${JSON.stringify(value)}`,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => checkCleanValue(item, allowValues, `${path}[${index}]`));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      checkCleanValue(key, allowValues, `${path}.<key:${key}>`);
      checkCleanValue(item, allowValues, `${path}.${key}`);
    }
  }
}

function allowSet(allow: readonly GoldenAllowEntry[]): ReadonlySet<string> {
  const values = new Set<string>();
  for (const entry of allow) {
    if (entry.reason.trim() === "") {
      throw new Error("golden allowlist entry requires a non-empty reason");
    }
    values.add(entry.value);
  }
  return values;
}

export function decodeUtf8Strict(bytes: Buffer): string {
  return STRICT_UTF8.decode(bytes);
}

export function runPythonOracle(args: string[], options: PythonOracleOptions = {}): Buffer {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_ORACLE_TIMEOUT_MS;
  assertAvailable(env);
  const inputB64 =
    options.input === undefined ? "" : Buffer.from(options.input, "utf8").toString("base64");
  const result = spawnSync(
    process.execPath,
    ["-e", GROUP_RUNNER, JSON.stringify(args), String(timeoutMs)],
    {
      env: { ...env, AO_ORACLE_INPUT_B64: inputB64 },
      timeout: timeoutMs + 2_000,
      killSignal: "SIGKILL",
    },
  );
  if (result.status === 124 || result.signal === "SIGKILL") {
    throw new Error(`python3 oracle timed out after ${timeoutMs}ms`);
  }
  if (result.status !== 0) {
    const detail = result.stderr.toString("utf8").trim();
    if (detail === "ENOENT") {
      throw new Error(
        "python3 not found; set AO_ALLOW_PYTHON=0 to skip the live oracle explicitly",
      );
    }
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
  if (probe === "skipped") {
    t.skip("python oracle skipped: AO_ALLOW_PYTHON=0");
    return undefined;
  }
  if (probe === "missing") {
    throw new Error("python3 not found; set AO_ALLOW_PYTHON=0 to skip the live oracle explicitly");
  }
  if (probe !== "available") throw new Error(probe.invalid);
  return fn();
}

export function readOrUpdateGolden<T>(
  fixturePath: string,
  oracle: GoldenOracle<T>,
  options: GoldenOptions<T> = {},
): T {
  const env = options.env ?? process.env;
  const allowed = allowSet(options.allow ?? []);
  if (env["UPDATE_GOLDEN"] === "1") {
    if (Object.hasOwn(process.env, "CI") || Object.hasOwn(env, "CI")) {
      throw new Error("UPDATE_GOLDEN=1 is forbidden when CI is set");
    }
    if (probePython3(env) !== "available") {
      throw new Error(
        "UPDATE_GOLDEN=1 requires live python3; leave AO_ALLOW_PYTHON unset/1 and ensure Python 3.x is on PATH",
      );
    }
    if (existsSync(fixturePath) && lstatSync(fixturePath).isSymbolicLink()) {
      throw new Error(`refusing to overwrite symlink golden fixture: ${fixturePath}`);
    }
    const raw = runPythonOracle(oracle.args, {
      env,
      input: oracle.input,
      timeoutMs: oracle.timeoutMs,
    });
    const value = oracle.decode(raw);
    options.validate?.(value);
    const json = `${JSON.stringify(value, null, 2)}\n`;
    checkCleanValue(JSON.parse(json) as unknown, allowed);
    mkdirSync(dirname(fixturePath), { recursive: true });
    const tmp = `${fixturePath}.${String(process.pid)}.${String(Date.now())}.tmp`;
    try {
      writeFileSync(tmp, json, "utf8");
      renameSync(tmp, fixturePath);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
    return value;
  }
  const rawJson = readFileSync(fixturePath, "utf8");
  const value = JSON.parse(rawJson) as T;
  checkCleanValue(value, allowed);
  return value;
}
