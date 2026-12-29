import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { installInterceptors, type CutPoint } from "./cut-point-hooks.ts";

export type { CutPoint };
export type CutPointOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown; readonly message: string };
type CutPointRunResult<T> = {
  readonly cutPoint: CutPoint;
  readonly fired: boolean;
  readonly outcome: CutPointOutcome<T>;
};
export type TempDir = { readonly root: string; readonly cleanup: () => void };
export type CutPointReport<T> = {
  readonly cutPoints: readonly CutPoint[];
  readonly before: CutPointOutcome<T>;
  readonly after: CutPointOutcome<T>;
  readonly runs: readonly CutPointRunResult<T>[];
};
export type PersistentResult<T> = {
  readonly mutations: number;
  readonly outcome: CutPointOutcome<T>;
};
export type SandboxSetup<S> = () => TempDir & { readonly state: S };
export type PickCuts = (cuts: readonly CutPoint[]) => readonly CutPoint[];
export type AssertCutOptions = { readonly allowUnfired?: boolean };

export class MutationBudgetExceededError extends Error {
  readonly maxMutations: number;
  constructor(maxMutations: number) {
    super(`Persistent mutation budget exceeded (${maxMutations})`);
    this.name = "MutationBudgetExceededError";
    this.maxMutations = maxMutations;
  }
}

export const TRANSIENT_DEFER_RE =
  /rotated while reading|changed while being read|inputs changed|plan changed/iu;

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const formatCut = (c: CutPoint): string => `cut #${c.index} (${c.op} ${c.target})`;
const show = <T>(o: CutPointOutcome<T>): string =>
  o.ok ? JSON.stringify(o.value) : `ERROR: ${o.message}`;

let activeOwner: "none" | "sync" | "async" = "none";
let asyncTail: Promise<void> = Promise.resolve();
const asyncContext = new AsyncLocalStorage<boolean>();

function captureSync<T>(fn: () => T): CutPointOutcome<T> {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, error, message: errMsg(error) };
  }
}

async function captureAsync<T>(fn: () => Promise<T>): Promise<CutPointOutcome<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, error, message: errMsg(error) };
  }
}

function withBox<S, T>(
  setup: SandboxSetup<S>,
  hook: (b: ReturnType<SandboxSetup<S>>, c: CutPoint) => void,
  fn: (b: ReturnType<SandboxSetup<S>>) => T,
): T {
  if (activeOwner !== "none" || asyncContext.getStore() === true)
    throw new Error("Concurrent cut-point interceptor already active");
  let box: ReturnType<SandboxSetup<S>> | undefined;
  let off: (() => void) | undefined;
  activeOwner = "sync";
  try {
    box = setup();
    const activeBox = box;
    off = installInterceptors(activeBox.root, (cut) => hook(activeBox, cut));
    return fn(activeBox);
  } finally {
    try {
      off?.();
    } finally {
      activeOwner = "none";
      box?.cleanup();
    }
  }
}

const execSyncHook = <S, T>(
  setup: SandboxSetup<S>,
  run: (s: S, r: string) => T,
  hook: (b: ReturnType<SandboxSetup<S>>, c: CutPoint) => void,
): CutPointOutcome<T> => withBox(setup, hook, (b) => captureSync(() => run(b.state, b.root)));

async function withAsyncMutex<T>(fn: () => Promise<T>): Promise<T> {
  if (activeOwner === "sync" || asyncContext.getStore() === true)
    throw new Error("Concurrent cut-point interceptor already active");
  const prev = asyncTail;
  let release: (() => void) | undefined;
  asyncTail = new Promise<void>((resolve) => {
    release = resolve;
  }).catch(() => {});
  await prev;
  activeOwner = "async";
  try {
    return await asyncContext.run(true, fn);
  } finally {
    activeOwner = "none";
    release?.();
  }
}

async function execAsyncHookLocked<S, T>(
  setup: SandboxSetup<S>,
  run: (s: S, r: string) => Promise<T>,
  hook: (b: ReturnType<SandboxSetup<S>>, c: CutPoint) => void,
): Promise<CutPointOutcome<T>> {
  let box: ReturnType<SandboxSetup<S>> | undefined;
  let off: (() => void) | undefined;
  try {
    box = setup();
    const activeBox = box;
    off = installInterceptors(activeBox.root, (cut) => hook(activeBox, cut));
    return await captureAsync(() => run(activeBox.state, activeBox.root));
  } finally {
    try {
      off?.();
    } finally {
      box?.cleanup();
    }
  }
}

export function discoverCutPoints<S, T>(
  setup: SandboxSetup<S>,
  run: (state: S, root: string) => T,
): { readonly cutPoints: readonly CutPoint[]; readonly outcome: CutPointOutcome<T> } {
  const cutPoints: CutPoint[] = [];
  const outcome = execSyncHook(setup, run, (_b, cut) => {
    cutPoints.push(cut);
  });
  return { cutPoints, outcome };
}

function shot<S>(index: number, mutate: (s: S, r: string, cut?: CutPoint) => void) {
  let fired = false;
  return {
    didFire: () => fired,
    hook: (box: ReturnType<SandboxSetup<S>>, cur: CutPoint) => {
      if (!fired && cur.index === index) {
        fired = true;
        mutate(box.state, box.root, cur);
      }
    },
  };
}

const isLockCut = (cut: CutPoint): boolean => cut.op.startsWith("sqlite.exec:");

export const cutsNear =
  (operation: RegExp, first: number, last: number): PickCuts =>
  (cuts) => {
    const groups = Map.groupBy(
      cuts.filter((cut) => isLockCut(cut) || operation.test(`${cut.op} ${cut.target}`)),
      (cut) => `${cut.op} ${cut.target}`,
    );
    const kept = [...groups.values()].flatMap((group) =>
      group.filter((cut, at) => isLockCut(cut) || at < first || at >= group.length - last),
    );
    return kept.sort((a, b) => a.index - b.index);
  };

export const untilLocked =
  (pick: PickCuts): PickCuts =>
  (cuts) => {
    const locked = cuts.findIndex((cut) => cut.op === "sqlite.exec:after");
    assert.ok(locked >= 0, "no BEGIN IMMEDIATE cut point");
    return pick(cuts.slice(0, locked + 1));
  };

export function runCutPointMatrix<S, T>(
  setup: SandboxSetup<S>,
  run: (state: S, root: string) => T,
  mutate: (state: S, root: string, cut?: CutPoint) => void,
  pick: PickCuts = (cuts) => cuts,
): CutPointReport<T> {
  const { cutPoints, outcome: before } = discoverCutPoints(setup, run);
  const after = withBox(
    setup,
    () => {},
    (b) => {
      mutate(b.state, b.root);
      return captureSync(() => run(b.state, b.root));
    },
  );
  const runs = pick(cutPoints).map((cutPoint) => {
    const s = shot(cutPoint.index, mutate);
    const outcome = execSyncHook(setup, run, s.hook);
    return { cutPoint, outcome, fired: s.didFire() };
  });
  return { cutPoints, before, after, runs };
}

export function runCutPointMatrixAsync<S, T>(
  setup: SandboxSetup<S>,
  run: (state: S, root: string) => Promise<T>,
  mutate: (state: S, root: string) => void,
): Promise<CutPointReport<T>> {
  return withAsyncMutex(async () => {
    const cutPoints: CutPoint[] = [];
    const before = await execAsyncHookLocked(setup, run, (_b, cut) => cutPoints.push(cut));
    const afterBox = setup();
    let after: CutPointOutcome<T>;
    try {
      mutate(afterBox.state, afterBox.root);
      after = await captureAsync(() => run(afterBox.state, afterBox.root));
    } finally {
      afterBox.cleanup();
    }
    const runs: CutPointRunResult<T>[] = [];
    for (const cutPoint of cutPoints) {
      const s = shot(cutPoint.index, mutate);
      const outcome = await execAsyncHookLocked(setup, run, s.hook);
      runs.push({ cutPoint, fired: s.didFire(), outcome });
    }
    return { cutPoints, before, after, runs };
  });
}

export function runPersistentMutation<S, T>(
  setup: SandboxSetup<S>,
  run: (state: S, root: string) => T,
  mutate: (state: S, root: string, iteration: number) => void,
  maxMutations = 16,
): PersistentResult<T> {
  let mutations = 0;
  let budgetExceeded: MutationBudgetExceededError | undefined;
  const outcome = execSyncHook(setup, run, (box) => {
    if (mutations >= maxMutations) {
      budgetExceeded = new MutationBudgetExceededError(maxMutations);
      throw budgetExceeded;
    }
    mutate(box.state, box.root, ++mutations);
  });
  if (budgetExceeded !== undefined) throw budgetExceeded;
  return { mutations, outcome };
}

export function runPersistentMutationAsync<S, T>(
  setup: SandboxSetup<S>,
  run: (state: S, root: string) => Promise<T>,
  mutate: (state: S, root: string, iteration: number) => void,
  maxMutations = 16,
): Promise<PersistentResult<T>> {
  return withAsyncMutex(async () => {
    let mutations = 0;
    let budgetExceeded: MutationBudgetExceededError | undefined;
    const outcome = await execAsyncHookLocked(setup, run, (box) => {
      if (mutations >= maxMutations) {
        budgetExceeded = new MutationBudgetExceededError(maxMutations);
        throw budgetExceeded;
      }
      mutate(box.state, box.root, ++mutations);
    });
    if (budgetExceeded !== undefined) throw budgetExceeded;
    return { mutations, outcome };
  });
}

function writeAtomic(targetPath: string, content: string): void {
  const stage = mkdtempSync(join(dirname(targetPath), ".cut-point-"));
  const temp = join(stage, basename(targetPath));
  try {
    writeFileSync(temp, content, "utf8");
    renameSync(temp, targetPath);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export const mutateLedgerFirstCreate = (path: string, line: string): void =>
  writeAtomic(path, line.endsWith("\n") ? line : `${line}\n`);

export const mutateLedgerRotate = (
  path: string,
  archiveLine: string,
  activeLine: string,
  archiveSeq = 1,
): void => {
  const arch = `${path}.archive-${String(archiveSeq).padStart(16, "0")}`;
  writeAtomic(arch, archiveLine.endsWith("\n") ? archiveLine : `${archiveLine}\n`);
  writeAtomic(path, activeLine.endsWith("\n") ? activeLine : `${activeLine}\n`);
};

export const mutatePlanAtomicRewrite = writeAtomic;

export function mutateSiblingBranch(gitDir: string, sha: string): void {
  const config = join(gitDir, "config");
  const section = '[branch "sibling"]\n\tremote = origin\n\tmerge = refs/heads/sibling\n';
  writeAtomic(config, readFileSync(config, "utf8") + section);
  writeAtomic(join(gitDir, "refs", "heads", "sibling"), `${sha}\n`);
}

export const mutateUnrelatedAssets = (path: string): void =>
  writeAtomic(path, `updated: 2026-12-25\n${readFileSync(path, "utf8")}`);

export const mutateLedgerAppend = (path: string, line: string): void =>
  existsSync(path)
    ? appendFileSync(path, line.endsWith("\n") ? line : `${line}\n`)
    : mutateLedgerFirstCreate(path, line);

export function makeCutPointTempDir(prefix = "ao-cut-point-"): TempDir {
  const root = mkdtempSync(join(tmpdir(), prefix));
  return { root, cleanup: (): void => rmSync(root, { recursive: true, force: true }) };
}

function assertReportPopulated<T>(
  report: CutPointReport<T>,
  label: string,
  options: AssertCutOptions,
): void {
  assert.ok(report.cutPoints.length > 0, `${label}: discovered 0 cut points`);
  assert.ok(report.runs.length > 0, `${label}: executed 0 cut-point runs`);
  if (options.allowUnfired === true) return;
  const unfired = report.runs.filter((r) => !r.fired).map((r) => formatCut(r.cutPoint));
  assert.equal(unfired.length, 0, `${label}: cut point(s) did not fire:\n${unfired.join("\n")}`);
}

export function assertLiveness<T>(report: CutPointReport<T>, options: AssertCutOptions = {}): void {
  assertReportPopulated(report, "Liveness", options);
  const failures = report.runs
    .filter((r) => r.fired && !r.outcome.ok)
    .map((r) => {
      const msg = r.outcome.ok ? "" : r.outcome.message;
      const tag = TRANSIENT_DEFER_RE.test(msg) ? "spurious transient defer" : "unexpected error";
      return `${formatCut(r.cutPoint)}: ${tag}: ${msg}`;
    });
  assert.equal(failures.length, 0, `Liveness failed:\n${failures.join("\n")}`);
}

function outcomesEqual<T>(left: CutPointOutcome<T>, right: CutPointOutcome<T>): boolean {
  if (left.ok !== right.ok) return false;
  if (!left.ok && !right.ok) return left.message === right.message;
  try {
    assert.deepStrictEqual(left.ok ? left.value : undefined, right.ok ? right.value : undefined);
    return true;
  } catch {
    return false;
  }
}

export function assertLinearizable<T>(
  report: CutPointReport<T>,
  options: AssertCutOptions = {},
): void {
  assertReportPopulated(report, "Linearizability", options);
  const bad = (r: CutPointRunResult<T>) =>
    r.fired && !outcomesEqual(r.outcome, report.before) && !outcomesEqual(r.outcome, report.after);
  const line = (r: CutPointRunResult<T>) =>
    `${formatCut(r.cutPoint)}: got ${show(r.outcome)}; expected ${show(report.before)} OR ${show(report.after)}`;
  const failures = report.runs.filter(bad).map(line);
  assert.equal(failures.length, 0, `Linearizability failed:\n${failures.join("\n")}`);
}

export function assertSafety<T>(
  report: CutPointReport<T>,
  isStaleApproval: (outcome: CutPointOutcome<T>, before: CutPointOutcome<T>) => boolean,
  options: AssertCutOptions = {},
): void {
  assertReportPopulated(report, "Safety", options);
  const failures = report.runs
    .filter((r) => r.fired && isStaleApproval(r.outcome, report.before))
    .map((r) => `${formatCut(r.cutPoint)}: stale approval returned: ${show(r.outcome)}`);
  assert.equal(failures.length, 0, `Safety failed:\n${failures.join("\n")}`);
}
