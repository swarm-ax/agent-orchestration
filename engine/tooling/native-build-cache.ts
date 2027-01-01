import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";

import { tryLock } from "./scratch-dir.ts";
export { exchangeEntry } from "./native-build-exchange.ts";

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
const GENERATED = /^state-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The name in `stage`, or a new one for anything but a file that holds a generated name. */
function readStateName(stage: string): string {
  const path = join(stage, STATE_NAME);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  const text = entry?.isFile() === true ? readFileSync(path, "utf8") : "";
  return GENERATED.test(text) ? text : `state-${randomUUID()}`;
}

/** Replaces the file by a rename, so that a link there is not followed. */
function writeStateName(stage: string, name: string): void {
  const staged = join(stage, `${STATE_NAME}-${randomUUID()}`);
  try {
    writeFileSync(staged, name, { flag: "wx", mode: 0o600 });
    renameSync(staged, join(stage, STATE_NAME));
  } finally {
    rmSync(staged, { force: true });
  }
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
  let stateName = "";
  try {
    lock = tryLock(join(stage, "build.lock.sqlite"));
    if (lock !== undefined) {
      stateName = readStateName(stage);
      // scriptc caches a program before it links it and before any guard reads its records, and a hit
      // prints none. The state path is part of its key: until this build passes, the next one gets
      // another, also after a crash.
      writeStateName(stage, `state-${randomUUID()}`);
    }
  } catch {
    // An unusable lock or name leaves this build with its own output path.
    lock?.close();
    lock = undefined;
  }
  if (lock === undefined) {
    return build(join(state, "orch"), join(state, "build-state"));
  }

  const binary = join(stage, "orch");
  const compilerState = join(stage, stateName);
  try {
    // The compiler must produce a fresh binary, including on a cache hit.
    rmSync(binary, { force: true });
    rmSync(compilerState, { recursive: true, force: true });
    // scriptc's frontend key includes SCRIPTC_STATE_DIR as well as -o.
    const result = build(binary, compilerState);
    try {
      writeStateName(stage, stateName);
    } catch {
      // The next build lowers again under the new name.
    }
    return result;
  } finally {
    try {
      rmSync(compilerState, { recursive: true, force: true });
      rmSync(binary, { force: true });
    } finally {
      lock.close();
    }
  }
}
