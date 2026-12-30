import { closeSync, constants, lstatSync, openSync, readSync } from "node:fs";

import { quoteSingleLine } from "../commands/assets/lock.ts";
import { readBounded, textOf } from "../commands/ops/files.ts";
import type { ReviewsLockTimeoutError } from "../commands/review/reviews-lock.ts";
import { pythonRegex } from "../parity/regex.ts";

const SPACES = pythonRegex(String.raw`\s+`);

function procText(path: string, max = 4096): string | undefined {
  return textOf(readBounded(path, max), max)?.trim();
}

/** @public Exported for the short-read regression test with a synthetic lock table. */
export function readLockTable(path: string): string | undefined {
  const max = 1 << 20;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const bytes = Buffer.alloc(max);
    let offset = 0;
    while (offset < max) {
      const count = readSync(fd, bytes, offset, max - offset, null);
      if (count === 0) break;
      offset += count;
    }
    return textOf(bytes.subarray(0, offset), max);
  } finally {
    closeSync(fd);
  }
}

/** procfs identifies the writer by device and inode. Its lock table carries no acquisition time. */
function holder(path: string): string {
  if (process.platform !== "linux") return "";
  try {
    const info = lstatSync(path, { bigint: true });
    const dev = info.dev;
    const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
    const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
    const hex = (value: bigint) => value.toString(16).padStart(2, "0");
    const device = `${hex(major)}:${hex(minor)}:${info.ino}`;
    const entries = readLockTable("/proc/locks")?.split("\n") ?? [];
    for (const entry of entries) {
      const [, , , mode, id, key] = entry.trim().split(SPACES);
      const pid = Number(id);
      if (key !== device || mode !== "WRITE" || !Number.isSafeInteger(pid) || pid <= 0) continue;
      return describeProcess(pid);
    }
  } catch {
    // The file or procfs may be unavailable by the time the error is rendered.
  }
  return "";
}

function describeProcess(pid: number): string {
  const prefix = `; holder PID ${pid}`;
  const stat = procText(`/proc/${pid}/stat`);
  if (stat === undefined) return prefix;
  const end = stat.lastIndexOf(")");
  const command = stat.slice(stat.indexOf("(") + 1, end);
  // Field 22 is the start time in Linux procfs clock ticks (USER_HZ). Report process age.
  const started = Number(stat.slice(end + 2).split(" ")[19]) / 100;
  const uptime = Number(procText("/proc/uptime")?.split(" ")[0]);
  const age = Math.floor(uptime - started);
  const label = command === "" ? prefix : `${prefix} (${quoteSingleLine(command)})`;
  return Number.isFinite(age) && age >= 0 ? `${label}, process age ${age}s` : label;
}

export function selectLockAction(error: ReviewsLockTimeoutError, argv: readonly string[]): string {
  const rerun = ["orch.py", "select", ...argv].map(quoteSingleLine).join(" ");
  const path = error.path.replaceAll("\r", "\\r").replaceAll("\n", "\\n");
  return `${error.lockName} lock busy (${path}); shared lock wait budget exhausted (${error.limitMs} ms)${holder(error.path)}; rerun ${rerun} after the holder finishes, or set AO_REVIEWS_LOCK_TIMEOUT_MS to wait longer`;
}
