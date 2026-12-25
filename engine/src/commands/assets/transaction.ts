import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";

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
const MAX_ATTEMPTS = 3;
const MAX_SYMLINK_HOPS = 40;

export type AssetsStat = Pick<
  fs.BigIntStats,
  "dev" | "ino" | "size" | "mtimeNs" | "mode" | "isFile" | "isSymbolicLink"
>;
export type AssetsSnapshot = { readonly bytes: Buffer; readonly exists: boolean };
export type AssetsTransform = (snapshot: AssetsSnapshot) => Buffer | undefined;
export type AssetsReadResult = { readonly bytes: Buffer; readonly stats: AssetsStat };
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

type CheckedSnapshot =
  | { readonly exists: false; readonly bytes: Buffer; readonly stamp: undefined }
  | { readonly exists: true; readonly bytes: Buffer; readonly stamp: string };

const errnoCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;

const fingerprint = (info: AssetsStat): string =>
  `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.mode}`;

const nonRegular = (path: string): AssetsTargetError =>
  new AssetsTargetError(`Assets target is not a regular file: ${path}`);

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
    const stats = fs.fstatSync(fd, { bigint: true });
    if (!stats.isFile()) throw nonRegular(path);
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

function fsyncNodeDir(dir: string): void {
  if (process.platform === "win32") return;
  const fd = fs.openSync(dir, fs.constants.O_RDONLY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function nodeAssetsFileOps(): AssetsFileOps {
  return {
    lstat: (path) => fs.lstatSync(path, { bigint: true, throwIfNoEntry: false }),
    readlink: (path) => fs.readlinkSync(path, "utf8"),
    realpathCwd: () => fs.realpathSync.native(process.cwd()),
    mkdirp: (dir) => {
      fs.mkdirSync(dir, { recursive: true });
    },
    readFile: readNodeFile,
    writeStaged: writeNodeStaged,
    rename: (stagedPath, targetPath) => fs.renameSync(stagedPath, targetPath),
    fsyncDir: fsyncNodeDir,
    unlink: (path) => fs.unlinkSync(path),
    readdir: (dir) => fs.readdirSync(dir),
  };
}

const DEFAULT_FILE_OPS = nodeAssetsFileOps();

function stepPath(base: string, name: string): string {
  if (name !== "..") return base === "/" ? `/${name}` : `${base}/${name}`;
  const slash = base.lastIndexOf("/");
  return slash <= 0 ? "/" : base.slice(0, slash);
}

function safeLstat(path: string, ops: Pick<AssetsFileOps, "lstat">): AssetsStat | undefined {
  try {
    return ops.lstat(path);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT") return undefined;
    throw new AssetsTargetError(`Assets path is not accessible (${code ?? "error"}): ${path}`);
  }
}

export function resolveAssetsTarget(
  inputPath: string,
  ops: Pick<AssetsFileOps, "lstat" | "readlink" | "realpathCwd"> = DEFAULT_FILE_OPS,
): string {
  if (inputPath === "" || inputPath.endsWith("/")) throw nonRegular(inputPath);
  const queue = inputPath.split("/").reverse();
  let current = inputPath.startsWith("/") ? "/" : ops.realpathCwd();
  let hops = 0;
  while (queue.length > 0) {
    const part = queue.pop();
    if (part === undefined || part === "" || part === ".") continue;
    if (part === "..") {
      current = stepPath(current, "..");
      continue;
    }
    const next = stepPath(current, part);
    const info = safeLstat(next, ops);
    if (info === undefined || !info.isSymbolicLink()) {
      current = next;
      continue;
    }
    if (++hops > MAX_SYMLINK_HOPS)
      throw new AssetsTargetError(`Too many levels of symbolic links: ${inputPath}`);
    const target = ops.readlink(next);
    if (queue.length === 0 && target.endsWith("/")) throw nonRegular(inputPath);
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
  const before = safeLstat(realPath, ops);
  if (before === undefined) {
    if (!allowMissing) throw new AssetsTargetError(`Assets target does not exist: ${realPath}`);
    return { exists: false, bytes: Buffer.alloc(0), stamp: undefined };
  }
  if (!before.isFile()) throw nonRegular(realPath);
  const opened = ops.readFile(realPath);
  if (opened === undefined) return "changed";
  const stamp = fingerprint(before);
  const after = safeLstat(realPath, ops);
  const stable =
    after !== undefined &&
    after.isFile() &&
    stamp === fingerprint(opened.stats) &&
    stamp === fingerprint(after) &&
    BigInt(opened.bytes.length) === before.size;
  return stable ? { exists: true, bytes: opened.bytes, stamp } : "changed";
}

const snapshotMatches = (base: CheckedSnapshot, current: CheckedSnapshot): boolean =>
  !base.exists
    ? !current.exists
    : current.exists && current.stamp === base.stamp && current.bytes.equals(base.bytes);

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
    if (info !== undefined && info.isFile() && info.mtimeNs < cutoffNs)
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
    if (current === "changed" || !snapshotMatches(base, current)) return false;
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
  const nowMs = options?.nowMs ?? Date.now;
  const realPath = resolveAssetsTarget(assetsPath, ops);

  const pre = safeLstat(realPath, ops);
  if (pre !== undefined && !pre.isFile()) throw nonRegular(realPath);
  if (pre === undefined) {
    if (!create) throw new AssetsTargetError(`Assets target does not exist: ${realPath}`);
    ops.mkdirp(dirname(realPath));
  }

  const lockPath = assetsLockPath(realPath);
  const lockOptions = options?.wait === undefined ? { argv } : { wait: options.wait, argv };
  return withAssetsLock(
    realPath,
    () => {
      sweepStaleTemps(dirname(realPath), nowMs(), ops);
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const base = readSnapshot(realPath, ops, create);
        if (base === "changed") continue;
        const next = transform({ bytes: Buffer.from(base.bytes), exists: base.exists });
        if (next === undefined || (base.exists && next.equals(base.bytes))) {
          return {
            wrote: false,
            targetPath: realPath,
            lockPath,
            attempts: attempt,
            bytes: base.bytes,
          };
        }
        if (commitStaged(realPath, base, next, attempt, durability, ops, options?.hooks)) {
          return { wrote: true, targetPath: realPath, lockPath, attempts: attempt, bytes: next };
        }
      }
      throw new AssetsContentionError("concurrent-modification", realPath, argv);
    },
    lockOptions,
  );
}
