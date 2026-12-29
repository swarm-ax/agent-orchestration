import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Pool = { directory: string; kind: string; count: number };

function lockFiles({ directory, kind, count }: Pool): Set<string> {
  const keys = new Set<string>();
  for (const name of readdirSync(directory)) {
    const stem = /^(slot-[0-9]+|native-build(?:-[1-9][0-9]*)?|replay)\.lock\.sqlite$/u.exec(
      name,
    )?.[1];
    if (stem === undefined) continue;
    if (kind === "verify") {
      if (!stem.startsWith("slot-") || Number(stem.slice(5)) >= count) continue;
    } else if (stem !== kind && !stem.startsWith(`${kind}-`)) continue;
    try {
      const { dev, ino } = lstatSync(join(directory, name), { bigint: true });
      const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
      const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
      keys.add(`${major}:${minor}:${ino}`);
    } catch {
      // The directory can change while it is inspected.
    }
  }
  return keys;
}

function holderLabel(pid: number, uptime: number, proc: string): string {
  try {
    const stat = readFileSync(join(proc, String(pid), "stat"), "utf8");
    const end = stat.lastIndexOf(")");
    const command = stat.slice(stat.indexOf("(") + 1, end).replaceAll(/[^ -~]/gu, "?");
    // Linux exposes process start times in USER_HZ (100 ticks/s on Linux architectures Node supports).
    const start = Number(stat.slice(end + 2).split(" ")[19]) / 100;
    const age =
      Number.isFinite(start) && start <= uptime
        ? `, process age ${Math.floor(uptime - start)}s`
        : "";
    return `pid ${pid} (${command}${age})`;
  } catch {
    return "";
  }
}

function linuxHolders(pool: Pool, proc: string): string {
  const keys = lockFiles(pool);
  if (keys.size === 0) return "";
  const pids = new Set<number>();
  for (const line of readFileSync(join(proc, "locks"), "utf8").split("\n")) {
    // SQLite reserves byte 1073741825 for the writer's BEGIN IMMEDIATE lock.
    const match =
      /^(?:\d+:)\s+POSIX\s+ADVISORY\s+WRITE\s+(\d+)\s+([\da-f]+):([\da-f]+):(\d+)\s+1073741825\s+1073741825$/u.exec(
        line,
      );
    if (match === null) continue;
    const [, pid, major, minor, inode] = match;
    if (
      keys.has(`${Number.parseInt(major ?? "", 16)}:${Number.parseInt(minor ?? "", 16)}:${inode}`)
    )
      pids.add(Number(pid));
  }
  if (pids.size === 0) return "";
  const uptime = Number.parseFloat(readFileSync(join(proc, "uptime"), "utf8"));
  const labels = [...pids]
    .sort((a, b) => a - b)
    .map((pid) => holderLabel(pid, uptime, proc))
    .filter(Boolean);
  return labels.length === 0 ? "" : `; holders: ${labels.join(", ")}`;
}

export function slotHolderSuffix(pool: Pool, platform = process.platform, proc = "/proc"): string {
  try {
    return platform === "linux" ? linuxHolders(pool, proc) : "";
  } catch {
    return "";
  }
}
