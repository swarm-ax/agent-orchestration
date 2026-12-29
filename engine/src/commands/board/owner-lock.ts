// POSIX `flock` compare-and-swap writer and Python-compatible JSON/repr helpers for board owner
// state (`.skill-versions.json`, `.board-nudges.json`), kept free of descriptor-passing
// `spawnSync` so the native binary compiles it cleanly.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { markWrite } from "../../slice-router/wrote.ts";
import { pyDumps } from "../../supervision/text.ts";
import { action, deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { isMap, type Json } from "./listing.ts";
import { parseJson, readState, type RawState } from "./read.ts";

const FLOCK_PATHS = ["/usr/bin/flock", "/bin/flock"];
const SHELL_PATH = "/bin/sh";
const CAS_RETRIES = 16;
// Arguments are groups of target, temp, mode and expected. Every group is compared before any is
// moved; a failed move exits 43 plus its group.
const CAS_SCRIPT =
  'n=$(($# / 4)); i=0; while [ "$i" -lt "$n" ]; do ' +
  'if [ "$3" = "absent" ]; then [ ! -e "$1" ] && [ ! -L "$1" ] || exit 42; ' +
  'else [ -f "$1" ] && [ ! -L "$1" ] && cmp -s -- "$4" "$1" || exit 42; fi; ' +
  'set -- "$@" "$1" "$2" "$3" "$4"; shift 4; i=$((i + 1)); done; i=0; while [ "$i" -lt "$n" ]; do ' +
  '[ -z "$2" ] || mv -f -- "$2" "$1" || exit $((43 + i)); shift 4; i=$((i + 1)); done';
const SLEEPER = new Int32Array(new SharedArrayBuffer(4));
const UNPRINTABLE = pythonRegex(String.raw`[^\x20-\x7e]`);
const INDEX_KEY = pythonRegex(String.raw`^(?:0|[1-9][0-9]*)\Z`);

export const failResult = (msg: string): { kind: "exit"; result: SelectionResult } => ({
  kind: "exit",
  result: handled(1, [action(msg)]),
});

const canRun = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export function findFlock(): string {
  const flock = canRun(SHELL_PATH) ? FLOCK_PATHS.find(canRun) : undefined;
  if (flock === undefined) return deferNow("owner lock needs Python");
  const res = spawnSync(flock, ["-h"], { stdio: "pipe", shell: false, timeout: 5_000 });
  if (res.error !== undefined) return deferNow("owner lock needs Python");
  const help = `${res.stdout.toString("utf8")}${res.stderr.toString("utf8")}`;
  if (!help.toLowerCase().includes("flock") || !help.includes("x") || !help.includes("n"))
    return deferNow("owner lock needs Python");
  return flock;
}

export function checkLockFile(lock: string): void {
  const info = lstatSync(lock, { throwIfNoEntry: false });
  if (info !== undefined && !info.isFile()) deferNow("owner lock is not a regular file");
}

export function touchLock(flock: string, lock: string): void {
  spawnSync(flock, ["-x", "-n", lock, "/bin/true"], {
    stdio: "pipe",
    shell: false,
    timeout: 5_000,
  });
}

function writeTemp(dir: string, bytes: Buffer): string {
  const temp = join(dir, ".orch-" + randomBytes(6).toString("hex"));
  let fd: number | undefined;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    for (let done = 0; done < bytes.length;) done += writeSync(fd, bytes, done);
    closeSync(fd);
    return temp;
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temp);
    } catch {
      // Never created.
    }
    throw error;
  }
}

type Target = { path: string; raw: RawState; text?: string | undefined };
/** `failed` is the target whose replacement did not complete. */
type Outcome = "ok" | "retry" | "defer" | { failed: number };

/** The nested `flock` call over every target; the temp files it needs are added to `temps`. */
function lockedArgs(flock: string, targets: readonly Target[], temps: string[]): string[] {
  const groups: string[] = [];
  for (const { path, raw, text } of targets) {
    const dir = dirname(path);
    const temp = text === undefined ? "" : writeTemp(dir, Buffer.from(text, "utf8"));
    if (temp !== "") temps.push(temp);
    const expected = raw.exists ? writeTemp(dir, raw.bytes) : "";
    if (expected !== "") temps.push(expected);
    groups.push(path, temp, raw.exists ? "match" : "absent", expected);
  }
  // `flock` creates a missing lock file. The existing ones are taken first, so that one which
  // cannot be had stops the call before anything is created.
  const absent = ({ path }: Target): number =>
    Number(lstatSync(path + ".lock", { throwIfNoEntry: false }) === undefined);
  const locks = [...targets]
    .sort((a, b) => absent(a) - absent(b))
    .flatMap(({ path }) => [flock, "-x", "-n", path + ".lock"]);
  return [...locks.slice(1), SHELL_PATH, "-c", CAS_SCRIPT, "sh", ...groups];
}

/** Replace every target while all their locks are held, or none. */
function casWriteAll(flock: string, targets: readonly Target[]): Outcome {
  const temps: string[] = [];
  try {
    const args = lockedArgs(flock, targets, temps);
    const mark = (out: Outcome): Outcome => {
      for (const { path, text } of targets) if (text !== undefined) markWrite(path);
      return out;
    };
    const end = Date.now() + 30_000;
    for (;;) {
      const res = spawnSync(flock, args, { stdio: "pipe", shell: false, timeout: 5_000 });
      if (res.status === 42) return "retry";
      if (res.status === 0) return mark("ok");
      if (res.error !== undefined || res.status === null || res.status > 128)
        return mark({ failed: 0 });
      if (res.status >= 43 && res.status < 43 + targets.length)
        return mark({ failed: res.status - 43 });
      if (res.status !== 1 || res.stderr.toString("utf8").trim() !== "" || Date.now() >= end)
        return "defer";
      Atomics.wait(SLEEPER, 0, 0, 20);
    }
  } catch {
    return "defer";
  } finally {
    for (const file of temps) {
      try {
        unlinkSync(file);
      } catch {
        // Already moved or never created.
      }
    }
  }
}

export function casWrite(
  flock: string,
  path: string,
  raw: RawState,
  text?: string,
): "ok" | "retry" | "err" | "defer" {
  const out = casWriteAll(flock, [{ path, raw, text }]);
  return typeof out === "string" ? out : "err";
}

/** One state file of a joint commit. `build` returns `false` to stop this write and the later ones. */
export type Change = {
  path: string;
  missing: string;
  raw: RawState;
  loaded: unknown;
  build: (cur: Json) => string | false | undefined;
  errMsg: string;
};

/** Commit the changes as one replacement: a deferral leaves every file as it was. */
export function casCommitAll(
  flock: string,
  changes: readonly Change[],
): { at: number; message: string } | undefined {
  for (let i = 0; i < CAS_RETRIES; i++) {
    const targets: Target[] = [];
    let [stopped, broken] = [false, -1];
    for (const [at, change] of changes.entries()) {
      const raw = i === 0 ? change.raw : readState(change.path, change.missing);
      const cur = i === 0 ? change.loaded : parseJson(raw.text);
      let text: string | false | undefined = false;
      if (!isMap(cur)) broken = at;
      else if (!stopped && broken < 0) text = change.build(cur);
      if (broken === 0) return { at: 0, message: change.errMsg };
      stopped ||= text === false;
      targets.push({ path: change.path, raw, text: text === false ? undefined : text });
    }
    const out = casWriteAll(flock, targets);
    if (out === "defer") return deferNow("owner lock or write failed before replace");
    if (out === "retry") continue;
    const at = out === "ok" ? broken : out.failed;
    const message = changes[at]?.errMsg;
    return message === undefined ? undefined : { at, message };
  }
  return deferNow("owner state changed concurrently");
}

export function casCommit(
  flock: string,
  path: string,
  missing: string,
  raw: RawState,
  loaded: unknown,
  build: (cur: Json) => string | undefined,
  errMsg: string,
): string | undefined {
  return casCommitAll(flock, [{ path, missing, raw, loaded, build, errMsg }])?.message;
}
function cmpCodePoints(a: string, b: string): number {
  let i = 0;
  for (let j = 0; i < a.length && j < b.length;) {
    const [ca, cb] = [a.codePointAt(i) ?? 0, b.codePointAt(j) ?? 0];
    if (ca !== cb) return ca - cb;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

/** Python `json.dumps` with default separators (`", "`, `": "`) and `ensure_ascii=True`. */
export function pyJson(value: unknown, sortKeys = false): string {
  if (typeof value === "string") return pyDumps(value);
  if (value === null || typeof value === "boolean" || typeof value === "number")
    return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => pyJson(entry, sortKeys)).join(", ")}]`;
  if (isMap(value)) {
    const entries = Object.entries(value);
    if (sortKeys) entries.sort(([a], [b]) => cmpCodePoints(a, b));
    else if (entries.some(([k]) => INDEX_KEY.test(k)))
      deferNow("integer-like key order needs Python");
    return `{${entries.map(([k, v]) => `${pyDumps(k)}: ${pyJson(v, sortKeys)}`).join(", ")}}`;
  }
  return deferNow("JSON value needs Python");
}

/** Python `repr()` for simple ASCII JSON values used in board error messages. */
export function pyRepr(value: unknown): string {
  if (value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    if (UNPRINTABLE.test(value)) deferNow("error text needs Python");
    if (!value.includes("'")) return `'${value.replaceAll("\\", "\\\\")}'`;
    if (!value.includes('"')) return `"${value.replaceAll("\\", "\\\\")}"`;
    return deferNow("error text needs Python");
  }
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (isMap(value))
    return `{${Object.entries(value)
      .map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`)
      .join(", ")}}`;
  return deferNow("error text needs Python");
}
