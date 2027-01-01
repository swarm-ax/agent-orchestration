import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";

import type { Settings } from "../../index-store/locks.ts";
import { markWrite } from "../../slice-router/wrote.ts";
import {
  AssetsContentionError,
  AssetsTargetError,
  assetsLockPath,
  withAssetsLock,
} from "./lock.ts";

export const ASSETS_TEMP_PREFIX = ".orch-";
export const ASSETS_TEMP_MAX_AGE_MS = 60 * 60 * 1000;
const TEMP_MAX_AGE_NS = BigInt(ASSETS_TEMP_MAX_AGE_MS) * 1_000_000n;

export type AssetsStat = {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly mode: bigint;
  readonly isFile: boolean;
  readonly isSymbolicLink: boolean;
};
export type AssetsSnapshot = { readonly bytes: Buffer; readonly exists: boolean };
export type AssetsTransform = (snapshot: AssetsSnapshot) => Buffer | undefined;
type AssetsReadResult = { readonly bytes: Buffer; readonly stats: AssetsStat };
export type AssetsHookContext = {
  readonly targetPath: string;
  readonly attempt: number;
  readonly stagedPath?: string;
};
export type AssetsHooks = {
  readonly beforeStage?: (ctx: AssetsHookContext) => void;
  readonly afterStage?: (ctx: AssetsHookContext) => void;
  readonly afterCheck?: (ctx: AssetsHookContext) => void;
  readonly afterRename?: (ctx: AssetsHookContext) => void;
};
export type AssetsFileOps = {
  readonly lstat: (path: string) => AssetsStat | undefined;
  readonly readlink: (path: string) => string;
  readonly realpathCwd: () => string;
  readonly mkdirp: (dir: string) => void;
  readonly readFile: (path: string) => AssetsReadResult | undefined;
  readonly writeStaged: (dir: string, bytes: Buffer, durability: boolean) => string;
  readonly rename: (stagedPath: string, targetPath: string) => void;
  readonly fsyncDir: (dir: string) => void;
  readonly unlink: (path: string) => void;
  readonly readdir: (dir: string) => string[];
};
export type AssetsTransactionOptions = {
  readonly argv?: readonly string[];
  readonly create?: boolean;
  readonly durability?: boolean;
  readonly wait?: Settings;
  readonly nowMs?: () => number;
  readonly ops?: Partial<AssetsFileOps>;
  readonly hooks?: AssetsHooks;
};
export type AssetsTransactionResult = {
  readonly wrote: boolean;
  readonly targetPath: string;
  readonly lockPath: string;
  readonly attempts: number;
  readonly bytes: Buffer;
};
type CheckedSnapshot = {
  readonly exists: boolean;
  readonly bytes: Buffer;
  readonly stamp?: string;
};

const errnoCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
const fingerprint = (s: AssetsStat): string => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.mode}`;
const nonRegular = (path: string): AssetsTargetError =>
  new AssetsTargetError(`Assets target is not a regular file: ${path}`);
const toAssetsStat = (s: fs.BigIntStats): AssetsStat => ({
  dev: s.dev,
  ino: s.ino,
  size: s.size,
  mtimeNs: s.mtimeNs,
  mode: s.mode,
  isFile: s.isFile(),
  isSymbolicLink: s.isSymbolicLink(),
});

function ignoreFailure(work: () => void): void {
  try {
    work();
  } catch {
    return;
  }
}

function readNodeFile(path: string): AssetsReadResult | undefined {
  let fd: number;
  try {
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    fd = fs.openSync(path, flags);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP" || code === "EISDIR" || code === "ENOTDIR") throw nonRegular(path);
    throw error;
  }
  try {
    const stats = toAssetsStat(fs.fstatSync(fd, { bigint: true }));
    if (!stats.isFile) throw nonRegular(path);
    return { bytes: fs.readFileSync(fd), stats };
  } finally {
    fs.closeSync(fd);
  }
}

function writeNodeStaged(dir: string, bytes: Buffer, durability: boolean): string {
  for (let tries = 0; tries < 100; tries++) {
    const stagedPath = join(dir, `${ASSETS_TEMP_PREFIX}${randomBytes(6).toString("hex")}`);
    let fd: number;
    try {
      fd = fs.openSync(stagedPath, "wx", 0o600);
    } catch (error) {
      if (errnoCode(error) === "EEXIST") continue;
      throw error;
    }
    let closed = false;
    try {
      for (let offset = 0; offset < bytes.length;) {
        const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
        if (written <= 0) throw new Error("Short write staging assets file");
        offset += written;
      }
      fs.fchmodSync(fd, 0o600);
      if (durability) fs.fsyncSync(fd);
      fs.closeSync(fd);
      closed = true;
      return stagedPath;
    } catch (error) {
      if (!closed) ignoreFailure(() => fs.closeSync(fd));
      ignoreFailure(() => fs.unlinkSync(stagedPath));
      throw error;
    }
  }
  throw new Error("Could not allocate unique staged assets file");
}

const DEFAULT_FILE_OPS: AssetsFileOps = {
  lstat: (path) => {
    const info = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return info === undefined ? undefined : toAssetsStat(info);
  },
  readlink: (path) => fs.readlinkSync(path, "utf8"),
  realpathCwd: () => fs.realpathSync.native(process.cwd()),
  mkdirp: (dir) => {
    fs.mkdirSync(dir, { recursive: true });
  },
  readFile: readNodeFile,
  writeStaged: writeNodeStaged,
  rename: (stagedPath, targetPath) => fs.renameSync(stagedPath, targetPath),
  fsyncDir: (dir) => {
    if (process.platform === "win32") return;
    const fd = fs.openSync(dir, fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  },
  unlink: (path) => fs.unlinkSync(path),
  readdir: (dir) => fs.readdirSync(dir),
};

export const nodeAssetsFileOps = (): AssetsFileOps => ({ ...DEFAULT_FILE_OPS });

const stepPath = (base: string, name: string): string =>
  name === ".."
    ? base.slice(0, base.lastIndexOf("/")) || "/"
    : base === "/"
      ? `/${name}`
      : `${base}/${name}`;

function safeLstat(path: string, lstat: AssetsFileOps["lstat"]): AssetsStat | undefined {
  try {
    return lstat(path);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT") return undefined;
    throw new AssetsTargetError(`Assets path is not accessible (${code ?? "error"}): ${path}`);
  }
}

const badEnd = (path: string, strict?: boolean, allowDot?: boolean) =>
  path.endsWith("/") ||
  (strict === true && (basename(path) === ".." || (allowDot !== true && basename(path) === ".")));

function stepDot(
  part: "." | "..",
  current: string,
  inputPath: string,
  ops: AssetsFileOps,
  { requireOpenable, allowDot }: { requireOpenable?: boolean; allowDot?: boolean },
): string {
  const mustCheck = requireOpenable === true && (part === ".." || allowDot === true);
  const stat = mustCheck ? safeLstat(current, ops.lstat) : undefined;
  const ok = (part === "." && stat === undefined) || ((stat?.mode ?? 0n) & 0o170000n) === 0o040000n;
  if (mustCheck && !ok)
    throw new AssetsTargetError(`Assets path has an unresolved parent: ${inputPath}`);
  return part === "." ? current : stepPath(current, "..");
}

export function resolveAssetsTarget(
  inputPath: string,
  ops: AssetsFileOps = DEFAULT_FILE_OPS,
  options: { requireOpenable?: boolean; followLeaf?: boolean; allowDot?: boolean } = {},
): string {
  const { requireOpenable, followLeaf, allowDot } = options;
  if (inputPath === "" || badEnd(inputPath, requireOpenable, allowDot)) throw nonRegular(inputPath);
  const queue = inputPath.split("/").reverse();
  let current = inputPath.startsWith("/") ? "/" : ops.realpathCwd();
  let hops = 0;
  const follows = (info: AssetsStat | undefined) =>
    info?.isSymbolicLink === true && (followLeaf !== false || queue.length > 0);
  while (queue.length > 0) {
    const part = queue.pop();
    if (part === undefined || part === "") continue;
    if (part === "." || part === "..") {
      current = stepDot(part, current, inputPath, ops, options);
      continue;
    }
    const next = stepPath(current, part);
    const info = safeLstat(next, ops.lstat);
    if (!follows(info)) {
      current = next;
      continue;
    }
    if (++hops > 40) throw new AssetsTargetError(`Too many levels of symbolic links: ${inputPath}`);
    const target = ops.readlink(next);
    if (queue.length === 0 && badEnd(target, requireOpenable, allowDot))
      throw nonRegular(inputPath);
    if (target.startsWith("/")) current = "/";
    for (const seg of target.split("/").reverse()) queue.push(seg);
  }
  if (current === "/" || current.includes("\ufffd")) throw nonRegular(inputPath);
  return current;
}

function readSnapshot(
  realPath: string,
  ops: AssetsFileOps,
  allowMissing: boolean,
): CheckedSnapshot | "changed" {
  const before = safeLstat(realPath, ops.lstat);
  if (before === undefined) {
    if (!allowMissing) throw new AssetsTargetError(`Assets target does not exist: ${realPath}`);
    return { exists: false, bytes: Buffer.alloc(0) };
  }
  if (!before.isFile) throw nonRegular(realPath);
  const opened = ops.readFile(realPath);
  if (opened === undefined) return "changed";
  const stamp = fingerprint(before);
  const after = safeLstat(realPath, ops.lstat);
  const stable =
    after !== undefined &&
    after.isFile &&
    stamp === fingerprint(opened.stats) &&
    stamp === fingerprint(after) &&
    BigInt(opened.bytes.length) === before.size;
  return stable ? { exists: true, bytes: opened.bytes, stamp } : "changed";
}

function sweepStaleTemps(dir: string, nowMs: number, ops: AssetsFileOps): void {
  let names: string[];
  try {
    names = ops.readdir(dir);
  } catch {
    return;
  }
  const cutoffNs = BigInt(Math.trunc(nowMs)) * 1_000_000n - TEMP_MAX_AGE_NS;
  for (const name of names) {
    if (!name.startsWith(ASSETS_TEMP_PREFIX)) continue;
    const candidate = join(dir, name);
    let info: AssetsStat | undefined;
    try {
      info = ops.lstat(candidate);
    } catch {
      continue;
    }
    if (info !== undefined && info.isFile && info.mtimeNs < cutoffNs)
      ignoreFailure(() => ops.unlink(candidate));
  }
}

function commitStaged(
  realPath: string,
  base: CheckedSnapshot,
  next: Buffer,
  attempt: number,
  durability: boolean,
  ops: AssetsFileOps,
  hooks: AssetsHooks | undefined,
): boolean {
  const targetDir = dirname(realPath);
  hooks?.beforeStage?.({ targetPath: realPath, attempt });
  const stagedPath = ops.writeStaged(targetDir, next, durability);
  let stagedExists = true;
  try {
    hooks?.afterStage?.({ targetPath: realPath, stagedPath, attempt });
    const current = readSnapshot(realPath, ops, true);
    const same =
      current !== "changed" &&
      (base.exists
        ? current.exists && current.stamp === base.stamp && current.bytes.equals(base.bytes)
        : !current.exists);
    if (!same) return false;
    hooks?.afterCheck?.({ targetPath: realPath, stagedPath, attempt });
    markWrite(realPath);
    ops.rename(stagedPath, realPath);
    stagedExists = false;
    if (durability) ops.fsyncDir(targetDir);
    hooks?.afterRename?.({ targetPath: realPath, attempt });
    return true;
  } finally {
    if (stagedExists) ignoreFailure(() => ops.unlink(stagedPath));
  }
}

export function editAssetsTransaction(
  assetsPath: string,
  transform: AssetsTransform,
  options?: AssetsTransactionOptions,
): AssetsTransactionResult {
  const ops: AssetsFileOps = { ...DEFAULT_FILE_OPS, ...options?.ops };
  const create = options?.create === true;
  const durability = options?.durability === true;
  const argv = options?.argv ?? [];
  const targetPath = resolveAssetsTarget(assetsPath, ops);
  const pre = safeLstat(targetPath, ops.lstat);
  if (pre !== undefined && !pre.isFile) throw nonRegular(targetPath);
  if (pre === undefined) {
    if (!create) throw new AssetsTargetError(`Assets target does not exist: ${targetPath}`);
    ops.mkdirp(dirname(targetPath));
  }
  const lockPath = assetsLockPath(targetPath);
  const lockOpts = options?.wait === undefined ? { argv } : { wait: options.wait, argv };
  return withAssetsLock(
    targetPath,
    () => {
      sweepStaleTemps(dirname(targetPath), (options?.nowMs ?? Date.now)(), ops);
      for (let attempt = 1; attempt <= 3; attempt++) {
        const base = readSnapshot(targetPath, ops, create);
        if (base === "changed") continue;
        const next = transform({ bytes: Buffer.from(base.bytes), exists: base.exists });
        if (next === undefined || (base.exists && next.equals(base.bytes)))
          return { wrote: false, targetPath, lockPath, attempts: attempt, bytes: base.bytes };
        if (commitStaged(targetPath, base, next, attempt, durability, ops, options?.hooks))
          return { wrote: true, targetPath, lockPath, attempts: attempt, bytes: next };
      }
      throw new AssetsContentionError("concurrent-modification", targetPath, argv);
    },
    lockOpts,
  );
}
