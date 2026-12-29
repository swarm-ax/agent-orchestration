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
const CAS_SCRIPT =
  'if [ "$3" = "absent" ]; then [ ! -e "$1" ] && [ ! -L "$1" ] || exit 42; ' +
  'else [ -f "$1" ] && [ ! -L "$1" ] && cmp -s -- "$4" "$1" || exit 42; fi; ' +
  '[ -z "$2" ] || mv -f -- "$2" "$1" || exit 43';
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

export function casWrite(
  flock: string,
  path: string,
  raw: RawState,
  text?: string,
): "ok" | "retry" | "err" | "defer" {
  const dir = dirname(path);
  let temp: string | undefined;
  let expected: string | undefined;
  try {
    if (text !== undefined) temp = writeTemp(dir, Buffer.from(text, "utf8"));
    if (raw.exists) expected = writeTemp(dir, raw.bytes);
    const args = [
      "-x",
      "-n",
      path + ".lock",
      SHELL_PATH,
      "-c",
      CAS_SCRIPT,
      "sh",
      path,
      temp ?? "",
      raw.exists ? "match" : "absent",
      expected ?? "",
    ];
    const mark = (out: "ok" | "err") => (text !== undefined && markWrite(path), out);
    const end = Date.now() + 30_000;
    for (;;) {
      const res = spawnSync(flock, args, { stdio: "pipe", shell: false, timeout: 5_000 });
      if (res.status === 42) return "retry";
      if (res.status === 0) return mark("ok");
      if (res.error !== undefined || res.status === null || res.status === 43 || res.status > 128)
        return mark("err");
      if (res.status !== 1 || res.stderr.toString("utf8").trim() !== "" || Date.now() >= end)
        return "defer";
      Atomics.wait(SLEEPER, 0, 0, 20);
    }
  } catch {
    return "defer";
  } finally {
    for (const file of [temp, expected]) {
      if (file === undefined) continue;
      try {
        unlinkSync(file);
      } catch {
        // Already moved or never created.
      }
    }
  }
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
  for (let i = 0; i < CAS_RETRIES; i++) {
    const curRaw = i === 0 ? raw : readState(path, missing);
    const cur = i === 0 ? loaded : parseJson(curRaw.text);
    if (!isMap(cur)) return errMsg;
    const body = build(cur);
    const out = casWrite(flock, path, curRaw, body);
    if (out === "ok") return undefined;
    if (out === "defer") return deferNow("owner lock or write failed before replace");
    if (out === "err") return errMsg;
  }
  return deferNow("owner state changed concurrently");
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
