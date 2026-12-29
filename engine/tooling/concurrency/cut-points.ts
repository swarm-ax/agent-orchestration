import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs, { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import { fileURLToPath } from "node:url";

export type CutPoint = { readonly index: number; readonly op: string; readonly target: string };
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
type RestoreHandle = { mock: { restore: () => void } };
type Hook = (cut: CutPoint) => void;

const FS_PATH_OPS = [
  "openSync",
  "statSync",
  "lstatSync",
  "readdirSync",
  "readFileSync",
  "writeFileSync",
  "renameSync",
  "mkdirSync",
] as const;
const BEGIN_IMMEDIATE_RE = /\bBEGIN\s+IMMEDIATE\b/iu;

export const TRANSIENT_DEFER_RE =
  /rotated while reading|changed while being read|inputs changed|plan changed/iu;

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const formatCut = (c: CutPoint): string => `cut #${c.index} (${c.op} ${c.target})`;
const show = <T>(o: CutPointOutcome<T>): string =>
  o.ok ? JSON.stringify(o.value) : `ERROR: ${o.message}`;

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

const insideRoot = (raw: unknown, root: string, realRoot: string): string | undefined => {
  const text =
    typeof raw === "string"
      ? raw
      : Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : raw instanceof URL
          ? fileURLToPath(raw)
          : undefined;
  if (text === undefined) return undefined;
  const abs = resolve(text);
  if (abs === root || abs.startsWith(`${root}/`)) return abs.slice(root.length) || ".";
  let probe = abs;
  const suffix: string[] = [];
  for (;;) {
    try {
      const base = fs.realpathSync(probe);
      const real = suffix.length === 0 ? base : join(base, ...suffix.reverse());
      return real === realRoot || real.startsWith(`${realRoot}/`)
        ? real.slice(realRoot.length) || "."
        : undefined;
    } catch {
      const parent = dirname(probe);
      if (parent === probe) return undefined;
      suffix.push(basename(probe));
      probe = parent;
    }
  }
};

function patch(
  list: RestoreHandle[],
  target: object,
  key: string,
  impl: (...a: unknown[]) => unknown,
): void {
  list.push(mock.method(target as Record<string, (...a: unknown[]) => unknown>, key, impl));
}

function installInterceptors(sandboxRoot: string, beforeCut: Hook): () => void {
  const restored: RestoreHandle[] = [];
  const openFds = new Map<number, string>();
  const realRoot = fs.realpathSync(sandboxRoot);
  let index = 0;
  let lastReadFd: number | undefined;
  let inHook = false;
  const guard = <T>(fn: () => T): T => {
    inHook = true;
    try {
      return fn();
    } finally {
      inHook = false;
    }
  };
  const fire = (op: string, target: string): void => {
    lastReadFd = op === "readSync" ? lastReadFd : undefined;
    beforeCut({ index: index++, op, target });
  };
  for (const op of FS_PATH_OPS) {
    const orig = fs[op] as (...a: unknown[]) => unknown;
    patch(restored, fs, op, (...a: unknown[]) => {
      if (inHook) return orig(...a);
      const rel = guard(() => insideRoot(a[0], sandboxRoot, realRoot));
      if (rel !== undefined) guard(() => fire(op, rel));
      const result = orig(...a);
      if (op === "openSync" && rel !== undefined && typeof result === "number")
        openFds.set(result, rel);
      return result;
    });
  }
  const origFstat = fs.fstatSync as (...a: unknown[]) => unknown;
  patch(restored, fs, "fstatSync", (...a: unknown[]) => {
    const rel = !inHook && typeof a[0] === "number" ? openFds.get(a[0]) : undefined;
    if (rel !== undefined) guard(() => fire("fstatSync", rel));
    return origFstat(...a);
  });
  const origRead = fs.readSync as (...a: unknown[]) => unknown;
  patch(restored, fs, "readSync", (...a: unknown[]) => {
    const fd = typeof a[0] === "number" ? a[0] : undefined;
    const rel = !inHook && fd !== undefined ? openFds.get(fd) : undefined;
    if (rel !== undefined && lastReadFd !== fd)
      guard(() => {
        lastReadFd = fd;
        fire("readSync", rel);
      });
    return origRead(...a);
  });
  const origClose = fs.closeSync as (...a: unknown[]) => unknown;
  patch(restored, fs, "closeSync", (...a: unknown[]) => {
    if (typeof a[0] === "number") {
      openFds.delete(a[0]);
      if (lastReadFd === a[0]) lastReadFd = undefined;
    }
    return origClose(...a);
  });
  for (const op of ["spawnSync", "execFileSync"] as const) {
    const orig = childProcess[op] as (...a: unknown[]) => unknown;
    patch(restored, childProcess, op, (...a: unknown[]) => {
      const args = Array.isArray(a[1]) ? a[1].map(String) : [];
      if (!inHook) guard(() => fire(op, `${String(a[0])} ${args.join(" ")}`.trim().slice(0, 120)));
      return orig(...a);
    });
  }
  const origExec = Reflect.get<object, string>(DatabaseSync.prototype, "exec") as (
    this: DatabaseSync,
    sql: string,
  ) => void;
  patch(restored, DatabaseSync.prototype, "exec", function (this: DatabaseSync, ...a: unknown[]) {
    if (!inHook && typeof a[0] === "string" && BEGIN_IMMEDIATE_RE.test(a[0]))
      guard(() => fire("sqlite.exec", "BEGIN IMMEDIATE"));
    return origExec.apply(this, a as [string]);
  });
  syncBuiltinESMExports();
  return () => {
    for (let i = restored.length - 1; i >= 0; i--) restored[i]?.mock.restore();
    syncBuiltinESMExports();
  };
}

function withBox<S, T>(
  setup: SandboxSetup<S>,
  hook: (b: ReturnType<SandboxSetup<S>>, c: CutPoint) => void,
  fn: (b: ReturnType<SandboxSetup<S>>) => T,
): T {
  const box = setup();
  const off = installInterceptors(box.root, (cut) => hook(box, cut));
  try {
    return fn(box);
  } finally {
    off();
    box.cleanup();
  }
}

const execSyncHook = <S, T>(
  setup: SandboxSetup<S>,
  run: (s: S, r: string) => T,
  hook: (b: ReturnType<SandboxSetup<S>>, c: CutPoint) => void,
): CutPointOutcome<T> => withBox(setup, hook, (b) => captureSync(() => run(b.state, b.root)));

async function execAsyncHook<S, T>(
  setup: SandboxSetup<S>,
  run: (s: S, r: string) => Promise<T>,
  hook: (b: ReturnType<SandboxSetup<S>>, c: CutPoint) => void,
): Promise<CutPointOutcome<T>> {
  const box = setup();
  const off = installInterceptors(box.root, (cut) => hook(box, cut));
  try {
    return await captureAsync(() => run(box.state, box.root));
  } finally {
    off();
    box.cleanup();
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

function shot<S>(index: number, mutate: (s: S, r: string) => void) {
  let fired = false;
  return {
    didFire: () => fired,
    hook: (box: ReturnType<SandboxSetup<S>>, cur: CutPoint) => {
      if (!fired && cur.index === index) {
        fired = true;
        mutate(box.state, box.root);
      }
    },
  };
}

export function runCutPointMatrix<S, T>(
  setup: SandboxSetup<S>,
  run: (state: S, root: string) => T,
  mutate: (state: S, root: string) => void,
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
  const runs = cutPoints.map((cutPoint) => {
    const s = shot(cutPoint.index, mutate);
    return { cutPoint, outcome: execSyncHook(setup, run, s.hook), fired: s.didFire() };
  });
  return { cutPoints, before, after, runs };
}

export async function runCutPointMatrixAsync<S, T>(
  setup: SandboxSetup<S>,
  run: (state: S, root: string) => Promise<T>,
  mutate: (state: S, root: string) => void,
): Promise<CutPointReport<T>> {
  const cutPoints: CutPoint[] = [];
  const before = await execAsyncHook(setup, run, (_b, cut) => cutPoints.push(cut));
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
    const outcome = await execAsyncHook(setup, run, s.hook);
    runs.push({ cutPoint, fired: s.didFire(), outcome });
  }
  return { cutPoints, before, after, runs };
}

export function runPersistentMutation<S, T>(
  setup: SandboxSetup<S>,
  run: (state: S, root: string) => T,
  mutate: (state: S, root: string, iteration: number) => void,
  maxMutations = 16,
): PersistentResult<T> {
  let mutations = 0;
  const outcome = execSyncHook(setup, run, (box) => {
    if (mutations < maxMutations) mutate(box.state, box.root, ++mutations);
  });
  return { mutations, outcome };
}

export async function runPersistentMutationAsync<S, T>(
  setup: SandboxSetup<S>,
  run: (state: S, root: string) => Promise<T>,
  mutate: (state: S, root: string, iteration: number) => void,
  maxMutations = 16,
): Promise<PersistentResult<T>> {
  let mutations = 0;
  const outcome = await execAsyncHook(setup, run, (box) => {
    if (mutations < maxMutations) mutate(box.state, box.root, ++mutations);
  });
  return { mutations, outcome };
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

export function makeCutPointTempDir(prefix = "ao-cut-point-"): TempDir {
  const root = mkdtempSync(join(tmpdir(), prefix));
  return { root, cleanup: (): void => rmSync(root, { recursive: true, force: true }) };
}

export function assertLiveness<T>(report: CutPointReport<T>): void {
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

export function assertLinearizable<T>(report: CutPointReport<T>): void {
  const failures = report.runs
    .filter(
      (r) =>
        r.fired &&
        !outcomesEqual(r.outcome, report.before) &&
        !outcomesEqual(r.outcome, report.after),
    )
    .map(
      (r) =>
        `${formatCut(r.cutPoint)}: got ${show(r.outcome)}; expected ${show(report.before)} OR ${show(report.after)}`,
    );
  assert.equal(failures.length, 0, `Linearizability failed:\n${failures.join("\n")}`);
}

export function assertSafety<T>(
  report: CutPointReport<T>,
  isStaleApproval: (outcome: CutPointOutcome<T>, before: CutPointOutcome<T>) => boolean,
): void {
  const failures = report.runs
    .filter((r) => r.fired && isStaleApproval(r.outcome, report.before))
    .map((r) => `${formatCut(r.cutPoint)}: stale approval returned: ${show(r.outcome)}`);
  assert.equal(failures.length, 0, `Safety failed:\n${failures.join("\n")}`);
}
