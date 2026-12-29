import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export type CutPoint = { readonly index: number; readonly op: string; readonly target: string };
type RestoreHandle = () => void;
type Hook = (cut: CutPoint) => void;

const FS_PATH_OPS = [
  "openSync",
  "statSync",
  "lstatSync",
  "existsSync",
  "accessSync",
  "readdirSync",
  "readFileSync",
  "writeFileSync",
  "renameSync",
  "mkdirSync",
] as const;
const BEGIN_IMMEDIATE_RE = /\bBEGIN\s+IMMEDIATE\b/iu;

const MAX_SYMLINK_HOPS = 40;

function pathText(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  return raw instanceof URL ? fileURLToPath(raw) : undefined;
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

function resolveFollowingDangling(rawPath: string): string | undefined {
  const full = isAbsolute(rawPath) ? rawPath : `${process.cwd()}/${rawPath}`;
  const queue = full.split("/").filter((s) => s !== "" && s !== ".");
  let current = "/";
  let hops = 0;
  while (queue.length > 0) {
    const seg = queue.shift();
    if (seg === undefined) break;
    if (seg === "..") {
      current = dirname(current);
      continue;
    }
    const next = current === "/" ? `/${seg}` : `${current}/${seg}`;
    let linked: string | undefined;
    try {
      if (fs.lstatSync(next).isSymbolicLink()) linked = fs.readlinkSync(next);
    } catch (error) {
      const code = errnoCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
    }
    if (linked !== undefined) {
      if (++hops > MAX_SYMLINK_HOPS) return undefined;
      const targetParts = linked.split("/").filter((s) => s !== "" && s !== ".");
      if (isAbsolute(linked)) current = "/";
      queue.unshift(...targetParts);
      continue;
    }
    current = next;
  }
  return current;
}

function insideRoot(raw: unknown, realRoot: string): string | undefined {
  const text = pathText(raw);
  if (text === undefined) return undefined;
  const real = resolveFollowingDangling(text);
  if (real === undefined) return undefined;
  return real === realRoot || real.startsWith(`${realRoot}/`)
    ? real.slice(realRoot.length) || "."
    : undefined;
}

function isGitCommand(command: unknown): boolean {
  const name = basename(String(command)).toLowerCase();
  return name === "git" || name === "git.exe";
}

function childTarget(
  command: unknown,
  args: readonly unknown[],
  realRoot: string,
): string | undefined {
  const hasArgs = Array.isArray(args[0]);
  const list = hasArgs ? (args[0] as unknown[]).map(String) : [];
  const rawOpts = hasArgs ? args[1] : args[0];
  const opts =
    rawOpts !== null && typeof rawOpts === "object"
      ? (rawOpts as Record<string, unknown>)
      : undefined;
  const cIdx = isGitCommand(command) ? list.indexOf("-C") : -1;
  const cwdRaw = cIdx >= 0 && list[cIdx + 1] !== undefined ? list[cIdx + 1] : opts?.cwd;
  if (cwdRaw !== undefined) {
    if (insideRoot(cwdRaw, realRoot) === undefined) return undefined;
  } else {
    const inCwd = insideRoot(process.cwd(), realRoot) !== undefined;
    const inArg = list.some((a) => isAbsolute(a) && insideRoot(a, realRoot) !== undefined);
    if (!inCwd && !inArg) return undefined;
  }
  return `${String(command)} ${list.join(" ")}`.trim().slice(0, 120);
}

function patch(
  list: RestoreHandle[],
  target: object,
  key: string,
  impl: (...a: unknown[]) => unknown,
): void {
  const original = Object.getOwnPropertyDescriptor(target, key);
  if (original === undefined) throw new Error(`cannot intercept ${key}`);
  Object.defineProperty(target, key, { ...original, value: impl });
  list.push(() => void Object.defineProperty(target, key, original));
}

function installFsHooks(
  restored: RestoreHandle[],
  realRoot: string,
  guard: <T>(fn: () => T) => T,
  fire: (op: string, target: string) => void,
  isInHook: () => boolean,
): void {
  const openFds = new Map<number, string>();
  let lastReadFd: number | undefined;
  const emit = (op: string, target: string): void => {
    lastReadFd = op === "readSync" ? lastReadFd : undefined;
    fire(op, target);
  };
  for (const op of FS_PATH_OPS) {
    const orig = fs[op] as (...a: unknown[]) => unknown;
    patch(restored, fs, op, (...a: unknown[]) => {
      if (isInHook()) return orig(...a);
      const rel = guard(() => {
        const first = insideRoot(a[0], realRoot);
        if (first !== undefined || op !== "renameSync") return first;
        return insideRoot(a[1], realRoot);
      });
      if (rel !== undefined) guard(() => emit(op, rel));
      const result = orig(...a);
      if (op === "openSync" && rel !== undefined && typeof result === "number")
        openFds.set(result, rel);
      return result;
    });
  }
  const origFstat = fs.fstatSync as (...a: unknown[]) => unknown;
  patch(restored, fs, "fstatSync", (...a: unknown[]) => {
    const rel = !isInHook() && typeof a[0] === "number" ? openFds.get(a[0]) : undefined;
    if (rel !== undefined) guard(() => emit("fstatSync", rel));
    return origFstat(...a);
  });
  const origRead = fs.readSync as (...a: unknown[]) => unknown;
  patch(restored, fs, "readSync", (...a: unknown[]) => {
    const fd = typeof a[0] === "number" ? a[0] : undefined;
    const rel = !isInHook() && fd !== undefined ? openFds.get(fd) : undefined;
    if (rel !== undefined && lastReadFd !== fd)
      guard(() => {
        lastReadFd = fd;
        emit("readSync", rel);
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
}

function installChildAndSqliteHooks(
  restored: RestoreHandle[],
  realRoot: string,
  guard: <T>(fn: () => T) => T,
  fire: (op: string, target: string) => void,
  isInHook: () => boolean,
): void {
  for (const op of ["spawnSync", "execFileSync"] as const) {
    const orig = childProcess[op] as (...a: unknown[]) => unknown;
    patch(restored, childProcess, op, (...a: unknown[]) => {
      if (isInHook()) return orig(...a);
      const target = guard(() => childTarget(a[0], a.slice(1), realRoot));
      if (target !== undefined) guard(() => fire(`${op}:before`, target));
      const result = orig(...a);
      if (target !== undefined) guard(() => fire(`${op}:after`, target));
      return result;
    });
  }
  const origExec = Reflect.get<object, string>(DatabaseSync.prototype, "exec") as (
    this: DatabaseSync,
    sql: string,
  ) => void;
  patch(restored, DatabaseSync.prototype, "exec", function (this: DatabaseSync, ...a: unknown[]) {
    const matched = !isInHook() && typeof a[0] === "string" && BEGIN_IMMEDIATE_RE.test(a[0]);
    if (matched) guard(() => fire("sqlite.exec:before", "BEGIN IMMEDIATE"));
    const result = origExec.apply(this, a as [string]);
    if (matched) guard(() => fire("sqlite.exec:after", "BEGIN IMMEDIATE"));
    return result;
  });
}

export function installInterceptors(sandboxRoot: string, beforeCut: Hook): () => void {
  const restored: RestoreHandle[] = [];
  const realRoot = fs.realpathSync(sandboxRoot);
  let index = 0;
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
    beforeCut({ index: index++, op, target });
  };
  installFsHooks(restored, realRoot, guard, fire, () => inHook);
  installChildAndSqliteHooks(restored, realRoot, guard, fire, () => inHook);
  syncBuiltinESMExports();
  return () => {
    for (let i = restored.length - 1; i >= 0; i--) restored[i]?.();
    syncBuiltinESMExports();
  };
}
