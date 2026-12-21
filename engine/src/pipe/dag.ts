import { Buffer } from "node:buffer";
import { isDeepStrictEqual } from "node:util";

type Scalar = string | number | boolean | null;
export type DagValue = Scalar | readonly DagValue[] | DagObject;
export type DagObject = { readonly [field: string]: DagValue };
export type DagGuard =
  | { readonly op: "truthy" | "falsy"; readonly value: DagValue }
  | {
      readonly op: "equals" | "notEquals" | "in" | "startsWith";
      readonly value: DagValue;
      readonly operand: DagValue;
    };

export type DagStep = {
  readonly id: string;
  readonly operation: string;
  readonly after?: readonly string[];
  readonly args?: DagObject;
  /** Named top-level fields that other steps may bind. Loops expose an items array. */
  readonly outputs?: readonly string[];
  readonly when?: DagGuard;
  /** With `when`: a guard that does not pass stops the run instead of skipping this step. */
  readonly gate?: boolean;
  readonly for_each?: { readonly items: DagValue; readonly maxIterations: number };
};

export type DagSpec = {
  readonly steps: readonly DagStep[];
  readonly maxIterations?: number;
};

export type DagRunner = (
  operation: string,
  args: DagObject,
  context: { stepId: string; idempotencyKey?: string; iteration?: number },
) => DagObject | Promise<DagObject>;

export type DagStepResult =
  | { id: string; status: "completed"; output: DagObject }
  | { id: string; status: "failed"; error: string }
  | { id: string; status: "skipped"; reason: "guard" | "failure" };

type JournalRecord = { result: DagStepResult; iterations?: readonly DagObject[] };
/** Reuse a key only for the same spec and inputs. The runner receives a stable key and iteration. */
export type DagJournal = Map<string, JournalRecord>;
export type DagOptions = {
  idempotencyKey?: string;
  journal?: DagJournal;
  maxOutputBytes?: number;
};
export type DagResult = {
  ok: boolean;
  steps: DagStepResult[];
  truncated: boolean;
  omitted: number;
};

const activeRuns = new WeakMap<DagJournal, Set<string>>();
const guardOps = new Set(["equals", "notEquals", "truthy", "falsy", "in", "startsWith"]);
const reserved = new Set(["__proto__", "constructor", "prototype"]);

function safeSegment(segment: string): boolean {
  return segment.length > 0 && !reserved.has(segment);
}

function reference(value: string): string[] {
  const path = value.slice(1).split(".");
  if (!path.every(safeSegment)) throw new Error(`Invalid binding path: ${value}`);
  return path;
}

function isArray(value: DagValue): value is readonly DagValue[] {
  return Array.isArray(value);
}

function mapValue(value: DagValue, bind: (value: string) => DagValue): DagValue {
  if (typeof value === "string" && value.startsWith("$")) return bind(value);
  if (value === null || typeof value !== "object") return value;
  if (isArray(value)) return value.map((item) => mapValue(item, bind));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (!safeSegment(key)) throw new Error(`Invalid argument key: ${key}`);
      return [key, mapValue(item, bind)];
    }),
  );
}

function checkLimit(value: number, ceiling: number): void {
  if (!Number.isInteger(value) || value < 1 || value > ceiling) {
    throw new Error(`maxIterations must be an integer from 1 to ${ceiling}`);
  }
}

function dependencies(step: DagStep, steps: ReadonlyMap<string, DagStep>): Set<string> {
  const deps = new Set(step.after);
  function checkBinding(value: string, allowItem: boolean): string {
    const [id, field] = reference(value);
    if (id === "item" && allowItem) return value;
    const target = id === undefined ? undefined : steps.get(id);
    const fields = target?.for_each ? ["items"] : (target?.outputs ?? []);
    if (!target || field === undefined || !fields.includes(field)) {
      throw new Error(`Unknown binding: ${value}`);
    }
    deps.add(target.id);
    return value;
  }
  if (step.for_each) mapValue(step.for_each.items, (value) => checkBinding(value, false));
  const perIteration = (value: string) => checkBinding(value, step.for_each !== undefined);
  if (step.args) mapValue(step.args, perIteration);
  if (step.gate === true && !step.when) throw new Error(`Gate ${step.id} requires a guard`);
  if (step.when) {
    if (!guardOps.has(step.when.op)) throw new Error(`Unknown guard in ${step.id}`);
    mapValue(step.when.value, (value) => checkBinding(value, false));
    const unary = ["truthy", "falsy"].includes(step.when.op);
    if (unary === Object.hasOwn(step.when, "operand")) {
      throw new Error(`Invalid guard operand in ${step.id}`);
    }
    if ("operand" in step.when) mapValue(step.when.operand, (value) => checkBinding(value, false));
  }
  return deps;
}

export function validateDag(spec: DagSpec): DagStep[] {
  const ceiling = spec.maxIterations ?? 16;
  checkLimit(ceiling, 64);
  const steps = new Map<string, DagStep>();
  for (const step of spec.steps) {
    if (!safeSegment(step.id) || step.id === "item" || step.id.includes(".")) {
      throw new Error(`Invalid step ID: ${step.id}`);
    }
    if (steps.has(step.id)) throw new Error(`Duplicate step ID: ${step.id}`);
    if (step.for_each) checkLimit(step.for_each.maxIterations, ceiling);
    steps.set(step.id, step);
  }
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, DagStep[]>();
  const ready: DagStep[] = [];
  for (const step of steps.values()) {
    const deps = dependencies(step, steps);
    incoming.set(step.id, deps.size);
    if (deps.size === 0) ready.push(step);
    for (const dep of deps) {
      if (!steps.has(dep)) throw new Error(`Unknown dependency: ${dep}`);
      const followers = outgoing.get(dep) ?? [];
      followers.push(step);
      outgoing.set(dep, followers);
    }
  }
  for (const step of ready) {
    for (const follower of outgoing.get(step.id) ?? []) {
      const count = (incoming.get(follower.id) ?? 0) - 1;
      incoming.set(follower.id, count);
      if (count === 0) ready.push(follower);
    }
  }
  if (ready.length !== steps.size) throw new Error("DAG contains a cycle");
  return ready;
}

function lookup(value: string, outputs: ReadonlyMap<string, DagObject>, item?: DagValue): DagValue {
  const [id, ...fields] = reference(value);
  let resolved = id === "item" ? item : outputs.get(id ?? "");
  for (const field of fields) {
    if (resolved === undefined || resolved === null || typeof resolved !== "object") {
      throw new Error(`Missing binding: ${value}`);
    }
    const fieldsByName: DagObject = resolved as DagObject;
    if (!Object.hasOwn(fieldsByName, field)) throw new Error(`Missing binding: ${value}`);
    resolved = fieldsByName[field];
  }
  if (resolved === undefined) throw new Error(`Missing binding: ${value}`);
  return resolved;
}

/** True when `value` starts with the operand string, or with any string in an operand array. */
export function startsWith(value: DagValue, operand: DagValue): boolean {
  if (typeof value !== "string") return false;
  const prefixes = isArray(operand) ? operand : [operand];
  return prefixes.some((prefix) => typeof prefix === "string" && value.startsWith(prefix));
}

function matches(guard: DagGuard, bind: (value: string) => DagValue): boolean {
  const value = mapValue(guard.value, bind);
  if (!("operand" in guard)) return Boolean(value) === (guard.op === "truthy");
  const operand = mapValue(guard.operand, bind);
  if (guard.op === "in") {
    if (!isArray(operand)) throw new Error("The in guard requires an array operand");
    return operand.some((item) => isDeepStrictEqual(item, value));
  }
  if (guard.op === "startsWith") return startsWith(value, operand);
  return guard.op === "equals"
    ? isDeepStrictEqual(value, operand)
    : !isDeepStrictEqual(value, operand);
}

// validateDag proves each binding names a declared output, so one that is missing at run time
// belongs to a skipped producer: the guard does not pass.
function passes(guard: DagGuard, bind: (value: string) => DagValue): boolean {
  try {
    return matches(guard, bind);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Missing binding")) return false;
    throw error;
  }
}

async function runStep(
  step: DagStep,
  runner: DagRunner,
  outputs: ReadonlyMap<string, DagObject>,
  idempotencyKey: string | undefined,
  iterations: DagObject[],
): Promise<DagStepResult> {
  const bind = (value: string) => lookup(value, outputs);
  const context = { stepId: step.id, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) };
  if (iterations.length === 0 && step.when && !passes(step.when, bind)) {
    if (step.gate === true) throw new Error(`Guard for ${step.id} did not clear`);
    return { id: step.id, status: "skipped", reason: "guard" };
  }
  if (!step.for_each) {
    const args = mapValue(step.args ?? {}, bind) as DagObject;
    const output = structuredClone(await runner(step.operation, structuredClone(args), context));
    return { id: step.id, status: "completed", output };
  }
  const items = mapValue(step.for_each.items, bind);
  if (!isArray(items) || items.length > step.for_each.maxIterations) {
    throw new Error(`for_each requires an array of at most ${step.for_each.maxIterations} items`);
  }
  for (let iteration = iterations.length; iteration < items.length; iteration++) {
    const args = mapValue(step.args ?? {}, (value) => lookup(value, outputs, items[iteration]));
    iterations.push(
      structuredClone(
        await runner(step.operation, structuredClone(args as DagObject), { ...context, iteration }),
      ),
    );
  }
  return { id: step.id, status: "completed", output: { items: iterations } };
}

function journalKey(key: string, stepId: string): string {
  return JSON.stringify([key, stepId]);
}

async function executeStep(
  step: DagStep,
  runner: DagRunner,
  outputs: Map<string, DagObject>,
  options: DagOptions,
  blocked: boolean,
): Promise<DagStepResult> {
  const { journal, idempotencyKey } = options;
  const key = idempotencyKey === undefined ? undefined : journalKey(idempotencyKey, step.id);
  const cached = key === undefined ? undefined : journal?.get(key);
  if (blocked) {
    const result: DagStepResult = { id: step.id, status: "skipped", reason: "failure" };
    if (key !== undefined && cached === undefined) journal?.set(key, { result });
    return result;
  }
  if (cached?.result.status === "completed") {
    outputs.set(step.id, cached.result.output);
    return cached.result;
  }
  if (cached?.result.status === "skipped" && cached.result.reason === "guard") return cached.result;
  const iterations = [...(cached?.iterations ?? [])];
  let result: DagStepResult;
  try {
    result = await runStep(step, runner, outputs, idempotencyKey, iterations);
  } catch (error) {
    result = {
      id: step.id,
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (key !== undefined) journal?.set(key, { result, iterations });
  if (result.status === "completed") outputs.set(step.id, result.output);
  return result;
}

function envelopeBytes(ok: boolean, omitted: number): number {
  return Buffer.byteLength(JSON.stringify({ ok, steps: [], truncated: omitted > 0, omitted }));
}

function project(steps: DagStepResult[], ok: boolean, maxBytes: number): DagResult {
  let prefixBytes = 0;
  let count = 0;
  for (const step of steps) {
    const bytes = Buffer.byteLength(JSON.stringify(step)) + (count === 0 ? 0 : 1);
    if (prefixBytes + bytes + envelopeBytes(ok, steps.length - count - 1) > maxBytes) break;
    prefixBytes += bytes;
    count++;
  }
  const omitted = steps.length - count;
  return { ok, steps: structuredClone(steps.slice(0, count)), truncated: omitted > 0, omitted };
}

export async function executeDag(
  spec: DagSpec,
  runner: DagRunner,
  options: DagOptions = {},
): Promise<DagResult> {
  const ordered = validateDag(spec);
  const maxBytes = options.maxOutputBytes ?? 2048;
  const minBytes = Math.max(envelopeBytes(false, 0), envelopeBytes(false, ordered.length));
  if (!Number.isSafeInteger(maxBytes) || maxBytes < minBytes) {
    throw new Error(`maxOutputBytes must be a safe integer of at least ${minBytes}`);
  }
  const { journal, idempotencyKey } = options;
  if (journal && (idempotencyKey === undefined || idempotencyKey.length === 0))
    throw new Error("A journal requires a nonempty idempotencyKey");
  const active = journal ? (activeRuns.get(journal) ?? new Set<string>()) : undefined;
  if (active && idempotencyKey !== undefined) {
    if (active.has(idempotencyKey)) throw new Error("This journal key is already running");
    active.add(idempotencyKey);
    if (journal) activeRuns.set(journal, active);
  }
  try {
    const outputs = new Map<string, DagObject>();
    const results: DagStepResult[] = [];
    let ok = true;
    for (const step of ordered) {
      const result = await executeStep(step, runner, outputs, options, !ok);
      results.push(result);
      if (result.status === "failed") ok = false;
    }
    return project(results, ok, maxBytes);
  } finally {
    if (idempotencyKey !== undefined) active?.delete(idempotencyKey);
  }
}
