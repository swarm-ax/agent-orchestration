import { spawn } from "node:child_process";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { TestContext } from "node:test";

import { signalGroup } from "../src/lifecycle-supervisor.ts";

const HOST_PATH_RE =
  /(?:^|[\s"'`(=:[\],{}])(?:file:\/\/(?:localhost)?(?=\/))?(?:\/(?:home|Users|tmp|var|opt|root|private)\/|[A-Za-z]:\\)/u;
const DATE_RE =
  /(?:^|[^0-9])\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?(?=[^0-9]|$)/u;
const PYTHON3_RE = /^Python\s+3\.\d+/u;
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const DEFAULT_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

type AllowEntry = { value: string; reason: string };
type RunResult = {
  status: number | null;
  stdout: Buffer;
  stderr: Buffer;
  timedOut: boolean;
  overflow: boolean;
  error: NodeJS.ErrnoException | undefined;
};
type OracleOptions = {
  env?: NodeJS.ProcessEnv;
  input?: string | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
};
type GoldenSpec = Omit<OracleOptions, "env"> & { args: string[]; format: "lines" | "json" };
type GoldenOptions<T> = {
  env?: NodeJS.ProcessEnv;
  allow?: readonly AllowEntry[];
  validate: (parsed: T, rawStdout: Buffer) => void;
};

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  signalGroup(pid, "SIGKILL");
}

// Detached process group kills descendants sharing pipes; setsid children leave the group.
async function runOracle(args: string[], opts: OracleOptions): Promise<RunResult> {
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  return new Promise<RunResult>((resolve) => {
    const child = spawn("python3", args, { env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    let timedOut = false;
    let overflow = false;
    let spawnError: NodeJS.ErrnoException | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, timeoutMs);
    const push = (buf: Buffer[], chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        overflow = true;
        killGroup(child.pid);
        return;
      }
      buf.push(chunk);
    };
    child.stdout.on("data", (c: Buffer) => push(out, c));
    child.stderr.on("data", (c: Buffer) => push(err, c));
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? "");
    child.on("error", (e: NodeJS.ErrnoException) => {
      spawnError = e;
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({
        status,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err),
        timedOut,
        overflow,
        error: spawnError,
      });
    });
  });
}

async function probePython3(
  env: NodeJS.ProcessEnv,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<"available" | "skipped" | "missing" | { invalid: string }> {
  if (env["AO_ALLOW_PYTHON"] === "0") return "skipped";
  const r = await runOracle(["--version"], { env, timeoutMs });
  if (r.error?.code === "ENOENT") return "missing";
  if (r.error !== undefined) return { invalid: r.error.message };
  if (r.timedOut) return { invalid: `python3 --version timed out after ${timeoutMs}ms` };
  const banner = `${r.stdout.toString("utf8")}${r.stderr.toString("utf8")}`.trim();
  if (r.status !== 0)
    return { invalid: `python3 --version exited with status ${String(r.status)}: ${banner}` };
  return PYTHON3_RE.test(banner)
    ? "available"
    : { invalid: `python3 must be Python 3.x; got: ${banner || "(empty)"}` };
}

function checkClean(value: unknown, allowed: ReadonlySet<string>, path = "$"): void {
  if (typeof value === "string") {
    if (!allowed.has(value) && (HOST_PATH_RE.test(value) || DATE_RE.test(value))) {
      throw new Error(
        `golden fixture contains disallowed host path or date at ${path}: ${JSON.stringify(value)}`,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => checkClean(v, allowed, `${path}[${i}]`));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      checkClean(k, allowed, `${path}.<key:${k}>`);
      checkClean(v, allowed, `${path}.${k}`);
    }
  }
}

function allowSet(allow: readonly AllowEntry[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const e of allow) {
    if (e.reason.trim() === "")
      throw new Error("golden allowlist entry requires a non-empty reason");
    out.add(e.value);
  }
  return out;
}

function assertSafeTarget(filePath: string): void {
  try {
    if (lstatSync(filePath).isSymbolicLink())
      throw new Error(`refusing to overwrite symlink golden fixture: ${filePath}`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const dir = dirname(filePath);
  try {
    if (lstatSync(dir).isSymbolicLink())
      throw new Error(`refusing to write golden fixture through symlink parent: ${dir}`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

export async function runPythonOracle(args: string[], opts: OracleOptions = {}): Promise<Buffer> {
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const probe = await probePython3(env, Math.min(timeoutMs, PROBE_TIMEOUT_MS));
  if (probe === "missing")
    throw new Error("python3 not found; set AO_ALLOW_PYTHON=0 to skip the live oracle explicitly");
  if (probe === "skipped") throw new Error("python3 oracle skipped because AO_ALLOW_PYTHON=0");
  if (probe !== "available") throw new Error(probe.invalid);
  const r = await runOracle(args, { env, input: opts.input, timeoutMs, maxBytes });
  if (r.error?.code === "ENOENT")
    throw new Error("python3 not found; set AO_ALLOW_PYTHON=0 to skip the live oracle explicitly");
  if (r.error !== undefined) throw r.error;
  if (r.timedOut) throw new Error(`python3 oracle timed out after ${timeoutMs}ms`);
  if (r.overflow) throw new Error(`python3 oracle output exceeded ${maxBytes} bytes`);
  if (r.status !== 0) {
    const d = r.stderr.toString("utf8").trim();
    throw new Error(
      `python3 oracle exited with status ${String(r.status)}${d === "" ? "" : `: ${d}`}`,
    );
  }
  return r.stdout;
}

export async function runWithPythonOracle(
  t: Pick<TestContext, "skip">,
  fn: () => void | Promise<void>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const probe = await probePython3(env);
  if (probe === "skipped") {
    t.skip("python oracle skipped: AO_ALLOW_PYTHON=0");
    return;
  }
  if (probe === "missing")
    throw new Error("python3 not found; set AO_ALLOW_PYTHON=0 to skip the live oracle explicitly");
  if (probe !== "available") throw new Error(probe.invalid);
  await fn();
}

export async function readOrUpdateGolden<T>(
  fixturePath: string,
  spec: GoldenSpec,
  opts: GoldenOptions<T>,
): Promise<T> {
  const env = opts.env ?? process.env;
  const allowed = allowSet(opts.allow ?? []);
  if (env["UPDATE_GOLDEN"] === "1") {
    if (Object.hasOwn(process.env, "CI") || Object.hasOwn(env, "CI"))
      throw new Error("UPDATE_GOLDEN=1 is forbidden when CI is set");
    if ((await probePython3(env, spec.timeoutMs ?? PROBE_TIMEOUT_MS)) !== "available") {
      throw new Error(
        "UPDATE_GOLDEN=1 requires live python3; leave AO_ALLOW_PYTHON unset/1 and ensure Python 3.x is on PATH",
      );
    }
    assertSafeTarget(fixturePath);
    const raw = await runPythonOracle(spec.args, {
      env,
      input: spec.input,
      timeoutMs: spec.timeoutMs,
      maxBytes: spec.maxBytes,
    });
    const text = STRICT_UTF8.decode(raw);
    const parsed = (
      spec.format === "json"
        ? JSON.parse(text)
        : text.endsWith("\n")
          ? text.slice(0, -1).split("\n")
          : (() => {
              throw new Error("python3 oracle output must end with a trailing newline");
            })()
    ) as T;
    opts.validate(parsed, raw);
    const json = `${JSON.stringify(parsed, null, 2)}\n`;
    checkClean(JSON.parse(json) as unknown, allowed);
    mkdirSync(dirname(fixturePath), { recursive: true });
    const tmp = `${fixturePath}.${String(process.pid)}.${String(Date.now())}.tmp`;
    const fd = openSync(tmp, "wx");
    try {
      writeFileSync(fd, json, "utf8");
      closeSync(fd);
      renameSync(tmp, fixturePath);
    } catch (e) {
      try {
        closeSync(fd);
      } catch {
        // Descriptor may already be closed.
      }
      rmSync(tmp, { force: true });
      throw e;
    }
    return parsed;
  }
  const value = JSON.parse(readFileSync(fixturePath, "utf8")) as T;
  checkClean(value, allowed);
  return value;
}
