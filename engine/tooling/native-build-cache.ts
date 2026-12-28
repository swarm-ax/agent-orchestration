import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";

import { tryLock } from "./scratch-dir.ts";

function persistentCacheRoot(): string {
  for (const override of [process.env.AO_TEST_TMPDIR, process.env.TMPDIR]) {
    if (override !== undefined && override !== "") return resolve(override);
  }
  const root = "/var/tmp";
  try {
    if (statSync(root).isDirectory()) {
      accessSync(root, constants.W_OK | constants.X_OK);
      return root;
    }
  } catch {
    // The system temporary directory is the fallback on hosts without a usable /var/tmp.
  }
  return tmpdir();
}

export function buildCachePath(writesExecutable: boolean): string | undefined {
  const configured = process.env.SCRIPTC_CACHE_DIR ?? "";
  if (configured !== "") return configured;
  return writesExecutable
    ? join(persistentCacheRoot(), `ao-scriptc-cache-${process.getuid?.()}`)
    : undefined;
}

export function cacheDirectory(configured: string | undefined, fallback: string): string {
  if (configured !== undefined && configured !== "") {
    const path = resolve(configured);
    try {
      mkdirSync(path, { mode: 0o700, recursive: true });
      const entry = lstatSync(path);
      if (entry.isDirectory() && entry.uid === process.getuid?.()) {
        accessSync(path, constants.W_OK | constants.X_OK);
        if ((entry.mode & 0o7777) !== 0o700) chmodSync(path, 0o700);
        return path;
      }
    } catch {
      // An unavailable cache must not prevent an isolated build.
    }
  }
  mkdirSync(fallback, { mode: 0o700 });
  return fallback;
}

export function scriptcCacheLimit(): string {
  const limit = process.env.SCRIPTC_CACHE_MAX_MB?.trim() ?? "";
  if (limit === "") return "2048";
  if (!/^\d+$/u.test(limit))
    throw new Error("SCRIPTC_CACHE_MAX_MB must be a non-negative integer in MB");
  return limit;
}

const STATE_NAME = "state-name";

/**
 * Gives later builds another state path, which is part of scriptc's frontend key: scriptc has already
 * cached the program a guard refused, and a hit prints no lowering records for the guard to read.
 */
export function retireCompilerState(compilerState: string): void {
  writeFileSync(join(dirname(compilerState), STATE_NAME), `state-${randomUUID()}`);
}

export function withBuildOutput<T>(
  cache: string,
  state: string,
  entry: string,
  target: string,
  build: (binary: string, compilerState: string) => T,
): T {
  const key = createHash("sha256").update(resolve(entry)).digest("hex");
  const stage = cacheDirectory(join(cache, `native-${key}-${target}`), join(state, "out"));
  let lock: ReturnType<typeof tryLock>;
  try {
    lock = tryLock(join(stage, "build.lock.sqlite"));
  } catch {
    // An unusable lock leaves this build with its own output path.
  }
  if (lock === undefined) {
    return build(join(state, "orch"), join(state, "build-state"));
  }

  const binary = join(stage, "orch");
  const named = join(stage, STATE_NAME);
  const compilerState = join(stage, existsSync(named) ? readFileSync(named, "utf8") : "state");
  try {
    // The compiler must produce a fresh binary, including on a cache hit.
    rmSync(binary, { force: true });
    rmSync(compilerState, { recursive: true, force: true });
    // scriptc's frontend key includes SCRIPTC_STATE_DIR as well as -o.
    return build(binary, compilerState);
  } finally {
    try {
      rmSync(compilerState, { recursive: true, force: true });
      rmSync(binary, { force: true });
    } finally {
      lock.close();
    }
  }
}
