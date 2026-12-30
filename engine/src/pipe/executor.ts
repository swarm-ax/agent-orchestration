import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { dirname } from "node:path";
import process from "node:process";
import { isDeepStrictEqual } from "node:util";

import {
  IdempotencyConflictError,
  lookupReceipt,
  openStateReader,
  openStateStore,
  recordReceipt,
  type StateReader,
  type StateStore,
} from "../state-store/entry.ts";
import { guardedPath } from "../state-store/handle-guard.ts";
import {
  startsWith,
  validateDag,
  type DagGuard,
  type DagObject,
  type DagSpec,
  type DagStep,
  type DagValue,
} from "./dag.ts";
import {
  buildArgv,
  canonical,
  checkSafe,
  RESERVED,
  finalAction,
  holds,
  pickAction,
} from "./step-io.ts";
import { defaultRunner } from "./step-runner.ts";
export { resolveTemplate } from "./entry.ts";
export type { DagObject } from "./entry.ts";

export const DEFAULT_MAX_BATCH_BYTES = 1024 * 1024;
export const DEFAULT_MAX_BATCH_LINE_BYTES = 64 * 1024;
const MAX_BATCH_STEPS = 64;
const DEFAULT_MAX_OUTPUT_BYTES = 16_384;
const DEFAULT_TTL_MS = 86_400_000;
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
  backend?: "python" | "ts";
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

const stepKeyOf = (base: string | undefined, id: string, iter?: number) =>
  !nonEmpty(base) ? undefined : iter === undefined ? `${base}:${id}` : `${base}:${id}:${iter}`;

export function checkPipeKillSwitch(env: NodeJS.ProcessEnv = process.env): void {
  if (env.AO_PIPE === "0")
    throw new Error("Pipeline execution is disabled by AO_PIPE=0; unset AO_PIPE or use --dry-run");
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
  const held = raw.exitCode === 3 || holds(raw.stdout, raw.stderr);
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

type GetStore = {
  (create: true): StateStore | undefined;
  (create: false): StateReader | StateStore | undefined;
};

function runOne(
  step: BatchStepInput,
  opts: PipeExecuteOptions,
  getStore: GetStore,
  iter?: number,
): ExecutionStepResult {
  const exec =
    opts.executor ?? ((argv) => defaultRunner(argv, opts.env, opts.timeoutMs, opts.backend));
  const key = stepKeyOf(step.idempotencyKey ?? opts.idempotencyKey, step.id, iter);
  const gate = isGateOp(step.operation);
  const fp = createHash("sha256")
    .update(canonical({ operation: step.operation, args: step.args }))
    .digest("hex");
  const now = (opts.nowMs ?? Date.now)();
  if (!gate && key !== undefined) {
    const store = getStore(false);
    const cached = store === undefined ? undefined : lookupReceipt(store, key, now);
    if (cached !== undefined) {
      if (cached.fingerprint !== fp) throw new IdempotencyConflictError(key);
      return {
        ...(JSON.parse(cached.responseJson) as Extract<ExecutionStepResult, { replayed: boolean }>),
        replayed: true,
      };
    }
  }
  const raw = exec(buildArgv(step.operation, step.args, key, gate), {
    stepId: step.id,
    operation: step.operation,
    ...(key !== undefined ? { idempotencyKey: key } : {}),
    ...(iter === undefined ? {} : { iteration: iter }),
  });
  const outcome = toOutcome(step.id, step.operation, raw);
  if (!gate && outcome.status === "completed" && key !== undefined) {
    const store = getStore(true);
    if (store !== undefined)
      recordReceipt(store, {
        key,
        fingerprint: fp,
        responseJson: JSON.stringify(outcome),
        nowMs: now,
        ttlMs: opts.ttlMs ?? DEFAULT_TTL_MS,
      });
  }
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
  if (g.op === "startsWith") return startsWith(val, op);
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

function decision(binding: string, out: ReadonlyMap<string, DagObject>): string | undefined {
  try {
    const value = resolve(binding, out);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

function runDagStep(
  step: DagStep,
  out: Map<string, DagObject>,
  opts: PipeExecuteOptions,
  getStore: GetStore,
): ExecutionStepResult {
  if (step.when && !guardPasses(step.when, out)) {
    if (step.gate !== true)
      return { id: step.id, operation: step.operation, status: "skipped", reason: "guard" };
    // The primitive before this step exited 0 but did not clear it: stop and say why.
    const said = step.when.value;
    const action = typeof said === "string" ? decision(said, out) : undefined;
    return {
      id: step.id,
      operation: step.operation,
      status: "held",
      exitCode: 3,
      error: action ?? `Step "${step.id}" did not clear its guard`,
      ...(action === undefined ? {} : { action }),
      stdout: "",
      stderr: "",
      replayed: false,
    };
  }
  if (!step.for_each) {
    const res = runOne(
      { id: step.id, operation: step.operation, args: resolve(step.args ?? {}, out) as DagObject },
      opts,
      getStore,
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
      getStore,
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

function validateStateDb(raw: string): "absent" | "empty" | "ready" {
  const path = guardedPath(raw, "shared");
  const parent = dirname(path);
  const dir = statSync(parent, { throwIfNoEntry: false });
  if (dir === undefined || !dir.isDirectory())
    throw new Error(`State store directory does not exist: ${parent}`);
  accessSync(parent, fsConstants.W_OK | fsConstants.X_OK);
  const file = statSync(path, { throwIfNoEntry: false });
  if (file === undefined) return "absent";
  if (!file.isFile()) throw new Error(`State store path is not a regular file: ${path}`);
  accessSync(path, fsConstants.R_OK | fsConstants.W_OK);
  if (file.size === 0) return "empty";
  const reader = openStateReader(raw);
  reader.close();
  return "ready";
}

function withStore<T>(opts: PipeExecuteOptions, fn: (getStore: GetStore) => T): T {
  let state: "absent" | "empty" | "ready" | undefined;
  if (opts.store === undefined && nonEmpty(opts.stateDbPath))
    state = validateStateDb(opts.stateDbPath);
  let opened: StateStore | undefined;
  let reader: StateReader | undefined;
  const getStore = ((create: boolean): StateReader | StateStore | undefined => {
    if (opts.store !== undefined) return opts.store;
    if (!nonEmpty(opts.stateDbPath)) return undefined;
    if (opened !== undefined) return opened;
    if (!create) {
      if (state !== "ready") return undefined;
      reader ??= openStateReader(opts.stateDbPath);
      return reader;
    }
    reader?.close();
    reader = undefined;
    opened = openStateStore(opts.stateDbPath);
    state = "ready";
    return opened;
  }) as GetStore;
  try {
    return fn(getStore);
  } finally {
    reader?.close();
    opened?.close();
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
  if (!halted) {
    const last = results.findLast((r) => r.status === "completed");
    const said = last?.status === "completed" ? last.output.action : undefined;
    return {
      ok: true,
      exitCode: 0,
      ...(typeof said === "string" ? { action: said } : {}),
      results,
    };
  }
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
    const { results: _all, ...head } = raw;
    const env = Buffer.byteLength(
      JSON.stringify({ ...head, steps: [], truncated: left > 0, omitted: left }),
    );
    if (prefix + bytes + env > maxBytes) break;
    prefix += bytes;
    count++;
  }
  const omitted = raw.results.length - count;
  const { results, ...summary } = raw;
  return { ...summary, steps: results.slice(0, count), truncated: omitted > 0, omitted };
}

/** The steps in run order. Refuses any step a pipe may not run, before one runs (also for --dry-run). */
export function validatePipe(spec: DagSpec): DagStep[] {
  const ordered = validateDag(spec);
  for (const step of ordered) buildArgv(step.operation, step.args ?? {});
  return ordered;
}

export function executePipe(spec: DagSpec, opts: PipeExecuteOptions = {}): PipeResult {
  checkPipeKillSwitch(opts.env);
  const ordered = validatePipe(spec);
  return withStore(opts, (getStore) => {
    const out = new Map<string, DagObject>();
    return project(
      stopOnHold(ordered, (s) => runDagStep(s, out, opts, getStore)),
      opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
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
  for (const step of steps) buildArgv(step.operation, step.args); // refuse before any step runs
  if (opts.dryRun === true)
    return {
      ok: true,
      exitCode: 0,
      results: steps.map((s) => ({
        id: s.id,
        operation: s.operation,
        status: "dry-run",
        argv: buildArgv(
          s.operation,
          s.args,
          stepKeyOf(s.idempotencyKey ?? opts.idempotencyKey, s.id),
          isGateOp(s.operation),
        ),
      })),
    };
  checkPipeKillSwitch(opts.env);
  return withStore(opts, (getStore) => stopOnHold(steps, (s) => runOne(s, opts, getStore)));
}
