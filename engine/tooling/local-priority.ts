import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, getPriority, homedir, setPriority } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { exitStatus, superviseCommand } from "../src/lifecycle-supervisor.ts";

export { availableParallelism };

type Priority = {
  getPriority(): number;
  setPriority(pid: number, value: number): void;
};

export function lowerPriorityLocally(
  ci = process.env["CI"],
  priority: Priority = { getPriority, setPriority },
): void {
  if ((ci ?? "") !== "") return;
  try {
    priority.setPriority(0, Math.max(10, priority.getPriority()));
  } catch {
    // Priority changes may be unavailable in the host environment.
  }
}

export function localWorkerCap(workers: number, explicit?: number, ci = process.env["CI"]): number {
  return explicit ?? ((ci ?? "") === "" ? Math.min(workers, 2) : workers);
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

/** This process's cgroup v2 directories; without cgroup v2 their files are absent. */
function cgroupLevels(): string[] {
  const root = "/sys/fs/cgroup";
  const path = /^0::\/(.*)$/mu.exec(readText("/proc/self/cgroup"))?.[1] ?? "";
  const parts = path.split("/");
  if (parts.includes("..")) return [root];
  return [root, ...parts.map((_, i) => join(root, ...parts.slice(0, i + 1)))];
}

export function cgroupCpus(cpus = availableParallelism(), levels = cgroupLevels()): number {
  const quotas = levels.map((level) => {
    const [quota = 0, period = 0] = readText(join(level, "cpu.max")).split(/\s+/u).map(Number);
    return quota > 0 && period > 0 ? Math.max(1, Math.floor(quota / period)) : cpus;
  });
  return Math.min(cpus, ...quotas);
}

const MEMORY_FILES = ["memory.max", "memory.current", "memory.stat", "memory.pressure"];
type CgroupMemory = { share: number; raw: number; full: number };

/**
 * The worst value of any cgroup level with a finite memory limit; all 0 without one.
 * `share` leaves out what the kernel can drop: clean file cache (never `file`, which includes
 * tmpfs) and reclaimable slab. `raw` is the plain share of a level without a readable memory.stat.
 * `full` is the percentage of the last 10 s in which every task waited for memory. A reading that is
 * missing or malformed counts as absent and hides no other.
 */
export function cgroupMemory(levels = cgroupLevels()): CgroupMemory {
  const worst = { share: 0, raw: 0, full: 0 };
  for (const level of levels) {
    const [max = "", used = "", text = "", pressure = ""] = MEMORY_FILES.map((file) =>
      readText(join(level, file)),
    );
    const limit = /^\d+$/u.test(max) ? Number(max) : 0;
    if (limit === 0) continue;
    const full = /^full avg10=(\d+(?:\.\d+)?) /mu.exec(pressure);
    worst.full = Math.max(worst.full, Number(full?.[1] ?? 0));
    if (!/^\d+$/u.test(used)) continue;
    const current = Number(used);
    const stat = new Map([...text.matchAll(/^(\w+) (\d+)$/gmu)].map((line) => [line[1], line[2]]));
    const bytes = (name: string) => Number(stat.get(name) ?? 0);
    const cache = bytes("inactive_file") + bytes("active_file");
    const clean = Math.max(0, cache - bytes("file_dirty") - bytes("file_writeback"));
    const kept = Math.max(0, current - clean - bytes("slab_reclaimable"));
    if (text === "") worst.raw = Math.max(worst.raw, current / limit);
    else worst.share = Math.max(worst.share, kept / limit);
  }
  return worst;
}

// tools/local_slot.py mirrors this pool; keep the file names, variables and messages equal.
export type SlotKind = "verify" | "native-build" | "replay";
type SlotHost = { now(): number; sleep(ms: number): void; memory(): CgroupMemory };
type Slot = { count: number; db?: DatabaseSync };

const HELD_ENV = {
  verify: "AO_VERIFY_SLOT_HELD",
  "native-build": "AO_NATIVE_BUILD_SLOT_HELD",
  replay: "AO_REPLAY_SLOT_HELD",
} as const;
const SQLITE_BUSY = 5;
const held = new Map<SlotKind, Slot>();
let warned = "";
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const realHost: SlotHost = {
  now: () => performance.now(),
  sleep: (ms) => void Atomics.wait(sleepCell, 0, 0, ms),
  memory: cgroupMemory,
};

export function verifySlotCount(cpus = cgroupCpus()): number {
  const setting = process.env["AO_VERIFY_SLOTS"] ?? "";
  if (setting === "") return Math.max(1, Math.floor(cpus / 5));
  if (!/^0*[1-9][0-9]{0,3}$/u.test(setting))
    throw new Error("AO_VERIFY_SLOTS must be a positive integer below 10000");
  return Number(setting);
}

function threshold(name: string, fallback: number): number {
  const setting = process.env[name] ?? "";
  if (setting === "") return fallback;
  if (!/^\d+(\.\d+)?$/u.test(setting) || Number(setting) === 0)
    throw new Error(`${name} must be a positive number`);
  return Number(setting);
}

/** Whether new heavy work could push the processes of this cgroup into an OOM kill. */
function memoryIsShort({ share, raw, full }: CgroupMemory): boolean {
  return (
    share >= threshold("AO_VERIFY_MEM_MAX_RATIO", 0.8) ||
    raw >= 0.85 ||
    full >= threshold("AO_VERIFY_MEM_PSI_FULL", 15)
  );
}

function refuse(path: string, kind: string): never {
  throw Object.assign(new Error(`${path} is not a ${kind} of this user`), { code: "EPERM" });
}

/** The first pool that can be used. A link or another user's entry ends the search. */
function slotDirectory(): string {
  const runtime = process.env["XDG_RUNTIME_DIR"] ?? "";
  const pool = "agent-verify-slots-v1";
  const own = join(homedir(), ".local/state", pool);
  let failure: unknown;
  for (const path of [process.env["AO_VERIFY_SLOT_DIR"], runtime && join(runtime, pool), own]) {
    if (path === undefined || path === "") continue;
    const directory = resolve(path); // Without a final "/", lstat does not follow a link.
    try {
      if (lstatSync(directory, { throwIfNoEntry: false }) === undefined)
        mkdirSync(directory, { recursive: true, mode: 0o700 });
      const found = lstatSync(directory);
      if (found.isDirectory() && found.uid === process.getuid?.()) {
        chmodSync(directory, 0o700);
        return directory;
      }
    } catch (error) {
      failure = error;
      continue;
    }
    refuse(directory, "directory");
  }
  throw failure;
}

/** Locks without writing a page, so the kernel frees the slot whenever the holder dies. */
function tryLock(path: string): DatabaseSync | undefined {
  try {
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const found = lstatSync(path);
  if (!found.isFile() || found.uid !== process.getuid?.()) refuse(path, "file");
  chmodSync(path, 0o600); // SQLite does not lock a file that it can only read.
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
    return db;
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) return undefined;
    throw error;
  }
}

function waitForLock(kind: SlotKind, count: number, host: SlotHost): DatabaseSync {
  const directory = slotDirectory();
  const names = Array.from({ length: count }, (_, i) => (kind === "verify" ? `slot-${i}` : kind));
  const started = host.now();
  let noticed = false;
  for (;;) {
    const memory = host.memory();
    const short = memoryIsShort(memory);
    for (const name of short ? [] : names.toSorted(() => Math.random() - 0.5)) {
      const db = tryLock(join(directory, `${name}.lock.sqlite`));
      if (db !== undefined) return db;
    }
    if (!noticed && host.now() - started >= 5_000) {
      noticed = true;
      const wanted = kind === "verify" ? "a free verification slot" : `the ${kind} slot`;
      const percent = Math.floor(Math.max(memory.share, memory.raw) * 100);
      const reason = short
        ? `memory (cgroup at ${percent}% of its limit, full avg10=${memory.full})`
        : `${wanted} (${count} of ${count} busy)`;
      const override = kind === "verify" && !short ? "AO_VERIFY_SLOTS=N or " : "";
      process.stderr.write(
        `[verify-slot] waiting for ${reason}; set ${override}AO_VERIFY_SLOT=0 to override\n`,
      );
    }
    host.sleep(150 + Math.random() * 200);
  }
}

/**
 * Blocks until this process tree holds a slot; a no-op in CI, with AO_VERIFY_SLOT=0, or under a
 * holder. Every kind also counts as verification, and a replay slot is taken only before a
 * native-build slot, so no two holders wait for each other. Exclude `waitedMs` from time limits.
 */
export function acquireVerifySlot(
  kind: SlotKind = "verify",
  host: SlotHost = realHost,
): { waitedMs: number; release(): void } {
  const bypass = { waitedMs: 0, release: () => undefined };
  if ((process.env["CI"] ?? "") !== "" || process.env["AO_VERIFY_SLOT"] === "0") return bypass;
  let slot = held.get(kind);
  const started = host.now();
  if (slot === undefined) {
    const covering = kind === "verify" ? Object.values(HELD_ENV) : [HELD_ENV[kind]];
    if (covering.some((name) => process.env[name] === "1")) return bypass;
    if (kind === "replay" && process.env[HELD_ENV["native-build"]] === "1")
      throw new Error("take the replay slot before the native-build slot, not while holding it");
    slot = { count: 0 };
    try {
      slot.db = waitForLock(kind, kind === "verify" ? verifySlotCount() : 1, host);
    } catch (error) {
      // Only file system and SQLite errors carry a code.
      if (!(error instanceof Error && "code" in error)) throw error;
      const warning = `[verify-slot] running without a slot: ${error.message}\n`;
      if (warned !== warning) process.stderr.write(warning);
      warned = warning;
    }
    held.set(kind, slot);
    process.env[HELD_ENV[kind]] = "1";
  }
  const current = slot;
  current.count += 1;
  let released = false;
  return {
    waitedMs: host.now() - started,
    release() {
      if (released) return;
      released = true;
      current.count -= 1;
      if (current.count > 0) return;
      held.delete(kind);
      Reflect.deleteProperty(process.env, HELD_ENV[kind]);
      current.db?.close();
    },
  };
}

export async function withVerifySlot<T>(
  kind: SlotKind,
  work: (waitedMs: number) => T | Promise<T>,
  host?: SlotHost,
): Promise<T> {
  const slot = acquireVerifySlot(kind, host);
  try {
    return await work(slot.waitedMs);
  } finally {
    slot.release();
  }
}

/** Runs a command in its own process group and returns once the whole group is gone. */
async function runCommand(command: string, args: readonly string[]): Promise<number> {
  // Listen first: a signal between the spawn and the listener would leave the command running.
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const)
    process.on(signal, () => child.cancel(signal));
  const child = superviseCommand(command, args);
  const result = await child.done;
  if (result.error !== null) process.stderr.write(`[verify-slot] ${result.error}\n`);
  return exitStatus(result);
}

if (import.meta.main) {
  const [mode, separator, command, ...args] = process.argv.slice(2);
  if (mode !== "slot" || separator !== "--" || command === undefined) {
    process.stderr.write("usage: node tooling/local-priority.ts slot -- <command> [args...]\n");
    process.exitCode = 2;
  } else {
    lowerPriorityLocally();
    process.exitCode = await withVerifySlot("verify", () => runCommand(command, args));
  }
}
