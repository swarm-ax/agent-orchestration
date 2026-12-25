import { createHash } from "node:crypto";

import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import type { LockDbHandle, Settings } from "../../index-store/locks.ts";
import { lockFilePath, pySplit } from "../landing/forge/state-files.ts";
import { holdLockDb, tryLockDb } from "../shared/lock-db.ts";

const ASSETS_LOCK_WAIT: Settings = { timeout: 15_000, min: 1_000, max: 10_000 };
type AssetsContentionReason = "lock-timeout" | "concurrent-modification";
type AssetsLockOptions = {
  readonly wait?: Settings;
  readonly argv?: readonly string[];
  readonly hold?: typeof holdLockDb;
  readonly tryHold?: typeof tryLockDb;
};

export function quoteSingleLine(value: string): string {
  let hasControl = false;
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] ?? "";
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      hasControl = true;
      if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else out += `\\x${code.toString(16).padStart(2, "0")}`;
    } else if (ch === "\\" || ch === "'") out += `\\${ch}`;
    else out += ch;
  }
  return hasControl ? `$'${out}'` : shellQuote(value);
}

function formatContentionAction(path: string, argv: readonly string[]): string {
  const target = path.replaceAll("\r", " ").replaceAll("\n", " ");
  const command = argv.length > 0 ? argv.map(quoteSingleLine).join(" ") : "orch.py";
  return `action: another orch call is changing ${target}; rerun ${command} when it finishes`;
}

export class AssetsContentionError extends Error {
  readonly reason: AssetsContentionReason;
  readonly targetPath: string;
  readonly actionLine: string;

  constructor(reason: AssetsContentionReason, targetPath: string, argv: readonly string[]) {
    const actionLine = formatContentionAction(targetPath, argv);
    super(actionLine);
    this.name = "AssetsContentionError";
    this.reason = reason;
    this.targetPath = targetPath;
    this.actionLine = actionLine;
  }
}

export class AssetsTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssetsTargetError";
  }
}

export function assetsLockPath(realPath: string): string {
  const lock = `${realPath}.lock.sqlite`;
  const [directory, fileName] = pySplit(lock);
  if (Buffer.byteLength(lock) <= 504 && Buffer.byteLength(fileName) <= 255 - 8) return lock;
  const digest = createHash("sha256").update(realPath, "utf8").digest("hex");
  return lockFilePath(directory, `assets.${digest}.lock.sqlite`);
}

function acquireHandle(realPath: string, lockPath: string, opts?: AssetsLockOptions): LockDbHandle {
  const hold = opts?.hold ?? holdLockDb;
  const tryHold = opts?.tryHold ?? tryLockDb;
  try {
    return hold(lockPath, opts?.wait ?? ASSETS_LOCK_WAIT);
  } catch {
    let last: LockDbHandle | undefined;
    try {
      last = tryHold(lockPath);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new AssetsTargetError(`Assets lock is unusable (${lockPath}): ${detail}`);
    }
    if (last === undefined)
      throw new AssetsContentionError("lock-timeout", realPath, opts?.argv ?? []);
    return last;
  }
}

function releaseQuietly(handle: LockDbHandle): void {
  try {
    handle.release();
  } catch {
    return;
  }
}

export function withAssetsLock<T>(realPath: string, work: () => T, opts?: AssetsLockOptions): T {
  const handle = acquireHandle(realPath, assetsLockPath(realPath), opts);
  try {
    return work();
  } finally {
    releaseQuietly(handle);
  }
}
