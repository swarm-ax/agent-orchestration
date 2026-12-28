import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, lstatSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

import { scratchRoot } from "./scratch-root.ts";

export function buildCachePath(writesExecutable: boolean): string | undefined {
  const configured = process.env.SCRIPTC_CACHE_DIR ?? "";
  if (configured !== "") return configured;
  return writesExecutable
    ? join(scratchRoot(), `ao-scriptc-cache-${process.getuid?.()}`)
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
  const limit = process.env.SCRIPTC_CACHE_MAX_MB ?? "";
  return limit === "" ? "2048" : limit;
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
  const lock = join(stage, "lock");
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch {
    // A busy or abandoned lock leaves this build with its own output path.
    return build(join(state, "orch"), join(state, "build-state"));
  }

  const binary = join(stage, "orch");
  try {
    // The compiler must produce a fresh binary, including on a cache hit.
    rmSync(binary, { force: true });
    // scriptc's frontend key includes SCRIPTC_STATE_DIR as well as -o.
    return build(binary, join(lock, "state"));
  } finally {
    try {
      rmSync(binary, { force: true });
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
}
