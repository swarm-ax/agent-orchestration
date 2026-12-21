import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import process from "node:process";
import { isDeepStrictEqual } from "node:util";

import { bridge, lossy, lossyEnvironment } from "../dispatcher.ts";
import { exitStatus } from "../exit-status.ts";
import {
  IdempotencyConflictError,
  lookupReceipt,
  openStateStore,
  recordReceipt,
  type StateStore,
} from "../state-store/entry.ts";
import { finalAction, pickAction } from "./actions.ts";
import {
  validateDag,
  type DagGuard,
  type DagObject,
  type DagSpec,
  type DagStep,
  type DagValue,
} from "./dag.ts";
export { resolveTemplate, validateDag } from "./entry.ts";
export type { DagObject } from "./entry.ts";

export const DEFAULT_MAX_BATCH_BYTES = 1024 * 1024;
export const DEFAULT_MAX_BATCH_LINE_BYTES = 64 * 1024;
const MAX_BATCH_STEPS = 64;
const DEFAULT_TTL_MS = 86_400_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BUFFER = 1024 * 1024;
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
const GATE_OPS = new Set(["land-check", "select", "dispatch-check", "review-round", "scope"]);
const isGateOp = (op: string): boolean => GATE_OPS.has(op.trim().split(" ")[0] ?? "");

type RawStepOutput = { exitCode: number; stdout: string; stderr: string };
type StepExecutor = (
  argv: string[],
  ctx: { stepId: string; operation: string; idempotencyKey?: string; iteration?: number },
) => RawStepOutput;
type StepRef = { id: string; operation: string };
type BatchStepInput = StepRef & { args: DagObject; idempotencyKey?: string };
type BatchLimits = { maxInputBytes?: number; maxLineBytes?: number; maxSteps?: number };

type ExecutionStepResult = StepRef &
  (
    | { status: "completed"; exitCode: 0; output: DagObject; stdout: string; replayed: boolean }
    | {
        status: "held" | "failed";
        exitCode: number;
        error: string;
        action?: string;
        stdout: string;
        stderr: string;
        replayed: boolean;
      }
    | { status: "skipped"; reason: "guard" | "hold" | "failure" }
    | { status: "dry-run"; argv: string[] }
  );

type PipeExecuteOptions = {
  executor?: StepExecutor;
  idempotencyKey?: string;
  store?: StateStore;
  nowMs?: () => number;
  ttlMs?: number;
  maxOutputBytes?: number;
  stateDbPath?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
};
type StopSummary = { ok: boolean; exitCode: number; haltedAt?: string; action?: string };
type PipeResult = StopSummary & {
  steps: ExecutionStepResult[];
  truncated: boolean;
  omitted: number;
};
type BatchResult = StopSummary & { results: ExecutionStepResult[] };

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isArr = (v: DagValue): v is readonly DagValue[] => Array.isArray(v);
const nonEmpty = (v: string | undefined): v is string => v !== undefined && v !== "";

function checkSafe(v: unknown, label: string): void {
  if (v === null || typeof v !== "object") return;
  if (Array.isArray(v)) return v.forEach((x) => checkSafe(x, label));
  for (const [k, x] of Object.entries(v)) {
    if (RESERVED.has(k)) throw new Error(`${label}: invalid key "${k}"`);
    checkSafe(x, label);
  }
}

function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const r = v as Record<string, unknown>;
  return `{${Object.keys(r)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(r[k])}`)
    .join(",")}}`;
}

const stepKeyOf = (base: string | undefined, id: string, iter?: number) =>
  !nonEmpty(base) ? undefined : iter === undefined ? `${base}:${id}` : `${base}:${id}:${iter}`;

function toArgv(operation: string, args: DagObject, key?: string): string[] {
  const argv = operation.trim().split(" ").filter(Boolean);
  for (const [k, v] of Object.entries(args)) {
    if (k === "argv" && Array.isArray(v) && v.every((x) => typeof x === "string")) argv.push(...v);
    else if (v === true) argv.push(`--${k}`);
    else if (v === false || v === null) continue;
    else if (Array.isArray(v)) {
      for (const x of v) argv.push(`--${k}`, typeof x === "object" ? JSON.stringify(x) : String(x));
    } else argv.push(`--${k}`, typeof v === "object" ? JSON.stringify(v) : String(v));
  }
  const hasKey = argv.some((t) => t === "--idempotency-key" || t.startsWith("--idempotency-key="));
  if (nonEmpty(key) && !hasKey) argv.push("--idempotency-key", key);
  return argv;
}

export function checkPipeKillSwitch(env: NodeJS.ProcessEnv = process.env): void {
  if (env.AO_PIPE === "0")
    throw new Error("Pipeline execution is disabled by AO_PIPE=0; unset AO_PIPE or use --dry-run");
}

function defaultRunner(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): RawStepOutput {
  if (argv.some(lossy) || lossyEnvironment())
    return { exitCode: 2, stdout: "", stderr: "action: use UTF-8 arguments without U+FFFD" };
  const child = spawnSync("python3", ["-I", bridge, "--cli", ...argv], {
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: DEFAULT_MAX_BUFFER,
  });
  if (child.error) {
    const code = (child.error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT")
      return {
        exitCode: 124,
        stdout: child.stdout,
        stderr: `action: step timed out after ${timeoutMs}ms; clear lock or retry`,
      };
    return { exitCode: 1, stdout: "", stderr: child.error.message };
  }
  return {
    exitCode: exitStatus(child.status, child.signal),
    stdout: child.stdout,
    stderr: child.stderr,
  };
}

function parseJsonOut(stdout: string): DagObject {
  const t = stdout.trim();
  if (!t) return {};
  try {
    const p: unknown = JSON.parse(t);
    return isObj(p) ? (p as DagObject) : { value: p as DagValue };
  } catch {
    // Primitives print text; their decision is the final `action:` line, so expose it for guards.
    const action = finalAction(t);
    return action === undefined ? { stdout: t } : { stdout: t, action };
  }
}

function toOutcome(id: string, operation: string, raw: RawStepOutput): ExecutionStepResult {
  const action = pickAction(raw.stdout, raw.stderr);
  const held =
    raw.exitCode === 3 ||
    raw.stdout.includes("action: hold") ||
    raw.stderr.includes("action: hold");
  if (raw.exitCode === 0 && !held)
    return {
      id,
      operation,
      status: "completed",
      exitCode: 0,
      output: parseJsonOut(raw.stdout),
      stdout: raw.stdout,
      replayed: false,
    };
  const exitCode = raw.exitCode !== 0 ? raw.exitCode : 3;
  const error =
    action ?? (raw.stderr.trim() || raw.stdout.trim() || `Step "${id}" exited ${exitCode}`);
  return {
    id,
    operation,
    status: held ? "held" : "failed",
    exitCode,
    error,
    ...(action !== undefined ? { action } : {}),
    stdout: raw.stdout,
    stderr: raw.stderr,
    replayed: false,
  };
}

function runOne(
  step: BatchStepInput,
  opts: PipeExecuteOptions,
  iter?: number,
): ExecutionStepResult {
  const exec =
    opts.executor ??
    ((argv) => defaultRunner(argv, opts.env, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const key = stepKeyOf(step.idempotencyKey ?? opts.idempotencyKey, step.id, iter);
  const gate = isGateOp(step.operation);
  const fp = createHash("sha256")
    .update(canonical({ operation: step.operation, args: step.args }))
    .digest("hex");
  const now = (opts.nowMs ?? Date.now)();
  if (!gate && opts.store !== undefined && key !== undefined) {
    const cached = lookupReceipt(opts.store, key, now);
    if (cached !== undefined) {
      if (cached.fingerprint !== fp) throw new IdempotencyConflictError(key);
      return {
        ...(JSON.parse(cached.responseJson) as Extract<ExecutionStepResult, { replayed: boolean }>),
        replayed: true,
      };
    }
  }
  const raw = exec(toArgv(step.operation, step.args, key), {
    stepId: step.id,
    operation: step.operation,
    ...(key !== undefined ? { idempotencyKey: key } : {}),
    ...(iter === undefined ? {} : { iteration: iter }),
  });
  const outcome = toOutcome(step.id, step.operation, raw);
  if (!gate && outcome.status === "completed" && opts.store !== undefined && key !== undefined)
    recordReceipt(opts.store, {
      key,
      fingerprint: fp,
      responseJson: JSON.stringify(outcome),
      nowMs: now,
      ttlMs: opts.ttlMs ?? DEFAULT_TTL_MS,
    });
  return outcome;
}

function resolve(
  value: DagValue,
  outputs: ReadonlyMap<string, DagObject>,
  item?: DagValue,
): DagValue {
  if (typeof value === "string" && value.startsWith("$")) {
    const [id, ...fields] = value.slice(1).split(".");
    let cur: DagValue | undefined = id === "item" ? item : outputs.get(id ?? "");
    for (const f of fields) {
      if (cur === undefined || cur === null || typeof cur !== "object" || !Object.hasOwn(cur, f))
        throw new Error(`Missing binding: ${value}`);
      cur = (cur as DagObject)[f];
    }
    if (cur === undefined) throw new Error(`Missing binding: ${value}`);
    return cur;
  }
  if (value === null || typeof value !== "object") return value;
  if (isArr(value)) return value.map((e) => resolve(e, outputs, item));
  return Object.fromEntries(Object.entries(value).map(([k, e]) => [k, resolve(e, outputs, item)]));
}

function guardOk(g: DagGuard, out: ReadonlyMap<string, DagObject>): boolean {
  const val = resolve(g.value, out);
  if (!("operand" in g)) return Boolean(val) === (g.op === "truthy");
  const op = resolve(g.operand, out);
  if (g.op === "in") return Array.isArray(op) && op.some((e) => isDeepStrictEqual(e, val));
  if (g.op === "startsWith")
    return typeof val === "string" && typeof op === "string" && val.startsWith(op);
  return g.op === "equals" ? isDeepStrictEqual(val, op) : !isDeepStrictEqual(val, op);
}

// validateDag proves every binding names a declared output, so a binding that is missing at run
// time means its producer was skipped or printed no such field: skip the dependent (fail closed).
function guardPasses(g: DagGuard, out: ReadonlyMap<string, DagObject>): boolean {
  try {
    return guardOk(g, out);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Missing binding")) return false;
    throw error;
  }
}

function runDagStep(
  step: DagStep,
  out: Map<string, DagObject>,
  opts: PipeExecuteOptions,
): ExecutionStepResult {
  if (step.when && !guardPasses(step.when, out))
    return { id: step.id, operation: step.operation, status: "skipped", reason: "guard" };
  if (!step.for_each) {
    const res = runOne(
      { id: step.id, operation: step.operation, args: resolve(step.args ?? {}, out) as DagObject },
      opts,
    );
    if (res.status === "completed") out.set(step.id, res.output);
    return res;
  }
  const items = resolve(step.for_each.items, out);
  if (!isArr(items) || items.length > step.for_each.maxIterations)
    return {
      id: step.id,
      operation: step.operation,
      status: "failed",
      exitCode: 2,
      error: `for_each limit ${step.for_each.maxIterations}`,
      stdout: "",
      stderr: "",
      replayed: false,
    };
  const collected: DagObject[] = [];
  let replayed = items.length > 0;
  for (let i = 0; i < items.length; i++) {
    const res = runOne(
      {
        id: step.id,
        operation: step.operation,
        args: resolve(step.args ?? {}, out, items[i]) as DagObject,
      },
      opts,
      i,
    );
    if (res.status !== "completed") return res;
    replayed &&= res.replayed;
    collected.push(res.output);
  }
  out.set(step.id, { items: collected });
  return {
    id: step.id,
    operation: step.operation,
    status: "completed",
    exitCode: 0,
    output: { items: collected },
    stdout: "",
    replayed,
  };
}

function withStore<T>(opts: PipeExecuteOptions, fn: (o: PipeExecuteOptions) => T): T {
  if (opts.store !== undefined || !nonEmpty(opts.stateDbPath)) return fn(opts);
  const store = openStateStore(opts.stateDbPath);
  try {
    return fn({ ...opts, store });
  } finally {
    store.close();
  }
}

function stopOnHold<S extends StepRef>(
  items: readonly S[],
  run: (s: S) => ExecutionStepResult,
): BatchResult {
  const results: ExecutionStepResult[] = [];
  let halted:
    | { reason: "hold" | "failure"; exitCode: number; haltedAt: string; action?: string }
    | undefined;
  for (const item of items) {
    if (halted) {
      results.push({
        id: item.id,
        operation: item.operation,
        status: "skipped",
        reason: halted.reason,
      });
      continue;
    }
    const r = run(item);
    results.push(r);
    if (r.status === "held" || r.status === "failed")
      halted = {
        reason: r.status === "held" ? "hold" : "failure",
        exitCode: r.exitCode,
        haltedAt: r.id,
        ...(r.action !== undefined ? { action: r.action } : {}),
      };
  }
  if (!halted) return { ok: true, exitCode: 0, results };
  return {
    ok: false,
    exitCode: halted.exitCode,
    haltedAt: halted.haltedAt,
    ...(halted.action !== undefined ? { action: halted.action } : {}),
    results,
  };
}

function project(raw: BatchResult, maxBytes: number): PipeResult {
  let prefix = 0;
  let count = 0;
  for (const step of raw.results) {
    const bytes = Buffer.byteLength(JSON.stringify(step)) + Number(count > 0);
    const left = raw.results.length - count - 1;
    const env = Buffer.byteLength(
      JSON.stringify({
        ok: raw.ok,
        exitCode: raw.exitCode,
        steps: [],
        truncated: left > 0,
        omitted: left,
      }),
    );
    if (prefix + bytes + env > maxBytes) break;
    prefix += bytes;
    count++;
  }
  const omitted = raw.results.length - count;
  const { results, ...summary } = raw;
  return { ...summary, steps: results.slice(0, count), truncated: omitted > 0, omitted };
}

export function executePipe(spec: DagSpec, opts: PipeExecuteOptions = {}): PipeResult {
  checkPipeKillSwitch(opts.env);
  const ordered = validateDag(spec);
  return withStore(opts, (o) => {
    const out = new Map<string, DagObject>();
    return project(
      stopOnHold(ordered, (s) => runDagStep(s, out, o)),
      o.maxOutputBytes ?? 2048,
    );
  });
}

function parseLine(raw: string, n: number, maxBytes: number, seen: Set<string>): BatchStepInput {
  const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
  if (!line.trim()) throw new Error(`Batch line ${n} is empty`);
  if (Buffer.byteLength(line, "utf8") > maxBytes)
    throw new Error(`Batch line ${n} exceeds ${maxBytes} bytes`);
  let p: unknown;
  try {
    p = JSON.parse(line);
  } catch (e) {
    throw new Error(`Batch line ${n} invalid JSON: ${String(e)}`);
  }
  if (!isObj(p) || typeof p.operation !== "string" || !p.operation.trim())
    throw new Error(`Batch line ${n} requires an object with non-empty operation`);
  const id = p.id ?? `step-${n}`;
  if (typeof id !== "string" || !id.trim() || RESERVED.has(id) || seen.has(id))
    throw new Error(`Batch line ${n} has an invalid or duplicate id`);
  seen.add(id);
  const args = p.args ?? {};
  if (!isObj(args)) throw new Error(`Batch line ${n}: args must be an object`);
  checkSafe(args, `Batch line ${n}`);
  const key = p.idempotencyKey;
  if (key !== undefined && (typeof key !== "string" || !key))
    throw new Error(`Batch line ${n}: idempotencyKey must be a non-empty string`);
  return {
    id,
    operation: p.operation.trim(),
    args: args as DagObject,
    ...(key !== undefined ? { idempotencyKey: key } : {}),
  };
}

export function parseJsonlBatch(input: string, limits: BatchLimits = {}): BatchStepInput[] {
  const maxIn = limits.maxInputBytes ?? DEFAULT_MAX_BATCH_BYTES;
  if (Buffer.byteLength(input, "utf8") > maxIn)
    throw new Error(`Batch input exceeds ${maxIn} bytes`);
  const trimmed = input.endsWith("\r\n")
    ? input.slice(0, -2)
    : input.endsWith("\n")
      ? input.slice(0, -1)
      : input;
  if (!trimmed) throw new Error("Batch input is empty");
  const lines = trimmed.split("\n");
  if (lines.length > (limits.maxSteps ?? MAX_BATCH_STEPS))
    throw new Error("Batch exceeds max steps");
  const seen = new Set<string>();
  return lines.map((line, i) =>
    parseLine(line, i + 1, limits.maxLineBytes ?? DEFAULT_MAX_BATCH_LINE_BYTES, seen),
  );
}

export function executeBatch(
  steps: readonly BatchStepInput[],
  opts: PipeExecuteOptions & { dryRun?: boolean } = {},
): BatchResult {
  if (opts.dryRun === true)
    return {
      ok: true,
      exitCode: 0,
      results: steps.map((s) => ({
        id: s.id,
        operation: s.operation,
        status: "dry-run",
        argv: toArgv(s.operation, s.args, stepKeyOf(s.idempotencyKey ?? opts.idempotencyKey, s.id)),
      })),
    };
  checkPipeKillSwitch(opts.env);
  return withStore(opts, (o) => stopOnHold(steps, (s) => runOne(s, o)));
}
