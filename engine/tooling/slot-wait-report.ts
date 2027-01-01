import { spawn } from "node:child_process";
import { write } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

type Notice = { directory: string; kind: string; count: number; line: string };

export function queueWaitNotice(notice: Notice): void {
  // A stalled file system or stderr must not hold the caller open, including at exit.
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), JSON.stringify(notice)], {
    stdio: ["ignore", "ignore", "inherit"],
  });
  child.on("error", () => undefined);
  child.unref();
  // The helper shares stderr: it must not keep a caller's pipe open after the command ends.
  const stop = () => child.kill("SIGKILL");
  process.once("exit", stop);
  child.once("exit", () => process.off("exit", stop));
}

async function lockFiles({ directory, kind, count }: Notice): Promise<Set<string>> {
  const keys = new Set<string>();
  for (const name of await readdir(directory)) {
    const stem = /^(slot-[0-9]+|native-build(?:-[1-9][0-9]*)?|replay)\.lock\.sqlite$/u.exec(
      name,
    )?.[1];
    if (stem === undefined) continue;
    if (kind === "verify") {
      if (!stem.startsWith("slot-") || Number(stem.slice(5)) >= count) continue;
    } else if (stem !== kind && !stem.startsWith(`${kind}-`)) continue;
    try {
      const { dev, ino } = await lstat(join(directory, name), { bigint: true });
      const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
      const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
      keys.add(`${major}:${minor}:${ino}`);
    } catch {
      // The directory can change while it is inspected.
    }
  }
  return keys;
}

async function holderLabel(pid: number, uptime: number): Promise<string> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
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
    return `pid ${pid}`;
  }
}

async function holders(notice: Notice): Promise<string> {
  if (process.platform !== "linux") return "";
  const keys = await lockFiles(notice);
  if (keys.size === 0) return "";
  const pids = new Set<number>();
  for (const line of (await readFile("/proc/locks", "utf8")).split("\n")) {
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
  const uptime = Number.parseFloat(await readFile("/proc/uptime", "utf8"));
  const labels = [];
  for (const pid of [...pids].sort((a, b) => a - b)) labels.push(await holderLabel(pid, uptime));
  return labels.length === 0 ? "" : `; holders: ${labels.join(", ")}`;
}

async function writeNotice(notice: Notice): Promise<void> {
  let details = "";
  try {
    details = await holders(notice);
  } catch {
    // Missing diagnostics must not hide the reason for the wait.
  }
  write(2, `${notice.line}${details}\n`, () => undefined);
}

if (import.meta.main) {
  // End a stalled helper even if a filesystem request or stderr write is stuck.
  setTimeout(() => process.kill(process.pid, "SIGKILL"), 2_000).unref();
  try {
    await writeNotice(JSON.parse(process.argv[2] ?? "") as Notice);
  } catch {
    // The helper is disposable.
  }
}
