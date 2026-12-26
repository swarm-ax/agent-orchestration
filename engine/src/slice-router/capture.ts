import { Buffer } from "node:buffer";
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

import { pythonRegex } from "../parity/regex.ts";
import { readStdin } from "../stdin-handover.ts";
import { recordDir } from "./record.ts";

const DAY = 86_400_000;
const LIMIT = 8 * 1024 * 1024;
const secret = pythonRegex("^(--(?:token(?:-file)?|authorization))(=|$)");
const dayFile = pythonRegex("^captured-calls-[0-9]{4}-[0-9]{2}-[0-9]{2}\\.jsonl(?:\\.lock)?$");
const stdinFlags = new Set(["--observed", "--from", "--report"]);

/** @public */
export function takesStdin(argv: readonly string[]): boolean {
  for (const [index, arg] of argv.entries()) {
    if (arg === "--") break;
    const at = arg.indexOf("=");
    const flag = at < 0 ? arg : arg.slice(0, at);
    if (stdinFlags.has(flag) && (at < 0 ? argv[index + 1] : arg.slice(at + 1)) === "-") return true;
  }
  return false;
}

function redact(argv: readonly string[]): string[] {
  let next = false;
  return argv.map((arg) => {
    const hide = next;
    const match = secret.exec(arg);
    next = match?.[2] === "";
    if (match?.[2] === "=") return `${match[1]}=[redacted]`;
    return hide && match === null ? "[redacted]" : arg;
  });
}

function prune(dir: string, now: number): void {
  for (const file of readdirSync(dir)) {
    if (!dayFile.test(file)) continue;
    const old = join(dir, file);
    const info = lstatSync(old, { throwIfNoEntry: false });
    if (info === undefined || now - info.mtimeMs < 2 * DAY) continue;
    if (file.endsWith(".lock") && info.isDirectory()) rmdirSync(old);
    else if (info.isFile()) unlinkSync(old);
  }
}

function append(dir: string, now: Date, line: string): void {
  const path = join(dir, `captured-calls-${now.toISOString().slice(0, 10)}.jsonl`);
  const lock = `${path}.lock`;
  const bytes = Buffer.from(line);
  const deadline = performance.now() + 50;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "EEXIST") ||
        performance.now() >= deadline
      )
        return;
      // A holder killed at the launcher's limit leaves the folder; a live one holds it for milliseconds.
      const held = lstatSync(lock, { throwIfNoEntry: false });
      if (held !== undefined && now.getTime() - held.mtimeMs > 10_000) rmdirSync(lock);
      Atomics.wait(pause, 0, 0, 2);
    }
  }
  try {
    prune(dir, now.getTime());
    const fd = openSync(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_APPEND |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
    try {
      const info = fstatSync(fd);
      if (
        info.isFile() &&
        info.uid === process.getuid?.() &&
        (info.mode & 0o7777) === 0o600 &&
        info.nlink === 1 &&
        info.size + bytes.length <= LIMIT
      ) {
        if (writeSync(fd, bytes) !== bytes.length) ftruncateSync(fd, info.size);
      }
    } finally {
      closeSync(fd);
    }
  } finally {
    rmdirSync(lock);
  }
}

export function captureCall([command, ...argv]: readonly string[]): void {
  if (
    command === undefined ||
    command === "operator-turn" ||
    (command === "discover" && argv.includes("--hook"))
  )
    return;
  try {
    const records = recordDir(process.env);
    if (records === undefined) return;
    const dir = dirname(records);
    if (process.env.AO_CAPTURE_CALLS !== "1") {
      const marker = lstatSync(join(dir, "capture-calls.enabled"), { throwIfNoEntry: false });
      if (
        marker?.isFile() !== true ||
        marker.uid !== process.getuid?.() ||
        (marker.mode & 0o7777) !== 0o600
      )
        return;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Other commands create this folder under the umask; the day file itself is always 0600.
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o002) !== 0) return;
    const now = new Date();
    const stdin = takesStdin(argv) ? readStdin(256 * 1024)?.toString("base64") : undefined;
    append(
      dir,
      now,
      JSON.stringify({
        v: 1,
        at: now.toISOString(),
        command,
        argv: redact(argv),
        cwd: process.cwd(),
        stdin,
      }) + "\n",
    );
  } catch {
    // Capture is advisory. Filesystem failures must never affect the command.
  }
}
