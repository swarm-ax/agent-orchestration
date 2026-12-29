import { chmodSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { availableParallelism, getPriority, homedir, setPriority } from "node:os";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { exitStatus, superviseCommand } from "../src/lifecycle-supervisor.ts";
import { cgroupCpus, cgroupMemory, readText, type CgroupMemory } from "./cgroup.ts";
import { refuse, tryLock } from "./scratch-dir.ts";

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

// tools/local_slot.py mirrors this pool; keep the file names, variables and messages equal.
export type SlotKind = "verify" | "native-build" | "replay";
type SlotHost = {
  now(): number;
  sleep(ms: number): void;
  memory(): CgroupMemory;
  readHostFile?: (path: string) => string;
};
type Slot = { count: number; db?: DatabaseSync };

const HELD_ENV = {
  verify: "AO_VERIFY_SLOT_HELD",
  "native-build": "AO_NATIVE_BUILD_SLOT_HELD",
  replay: "AO_REPLAY_SLOT_HELD",
} as const;
const held = new Map<SlotKind, Slot>();
let warned = "";
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const realHost: SlotHost = {
  now: () => performance.now(),
  sleep: (ms) => void Atomics.wait(sleepCell, 0, 0, ms),
  memory: cgroupMemory,
};

export function verifySlotCount(cpus = cgroupCpus()): number {
  return slotCount("AO_VERIFY_SLOTS", cpus, 5);
}

function slotCount(name: string, cpus: number, divisor: number): number {
  const setting = process.env[name] ?? "";
  if (setting === "") return Math.max(1, Math.floor(cpus / divisor));
  if (!/^0*[1-9][0-9]{0,3}$/u.test(setting))
    throw new Error(`${name} must be a positive integer below 10000`);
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
function memoryIsShort({ share, full }: CgroupMemory): boolean {
  return (
    share >= threshold("AO_VERIFY_MEM_MAX_RATIO", 0.8) ||
    full >= threshold("AO_VERIFY_MEM_PSI_FULL", 15)
  );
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

function nativeHostCapacity(cpus: number, read: (path: string) => string): number | string {
  const memory =
    process.platform === "linux"
      ? /^MemAvailable:[ \t]+([0-9]+)[ \t]+kB$/mu.exec(read("/proc/meminfo"))?.[1]
      : undefined;
  const load = memory === undefined ? "" : (read("/proc/loadavg").trim().split(/\s+/u)[0] ?? "");
  if (memory === undefined || !/^[0-9]+(?:\.[0-9]+)?$/u.test(load))
    return "host MemAvailable or 1-minute load unavailable";
  if (Number(memory) < 24 * 2 ** 20) return "host MemAvailable below 24 GiB";
  // Builds run at low priority, so they yield to other work well above one load per CPU.
  const ceiling = threshold("AO_NATIVE_BUILD_MAX_LOAD", 3 * cpus);
  if (Number(load) >= ceiling) return `host 1-minute load at or above ${ceiling}`;
  return Number(memory);
}

function tryExtraNativeSlot(
  directory: string,
  count: number,
  cpus: number,
  read = readText,
): { db?: DatabaseSync; block?: string } {
  const available = nativeHostCapacity(cpus, read);
  if (typeof available === "string") return { block: available };

  let candidate: DatabaseSync | undefined;
  try {
    let index = 1;
    for (; index < count && candidate === undefined; index++)
      candidate = tryLock(join(directory, `native-build-${index}.lock.sqlite`));
    if (candidate === undefined) return {};
    // Hold the candidate before listing siblings so simultaneous starts see each other.
    const own = `native-build-${index - 1}.lock.sqlite`;
    let busy = 0;
    for (const name of readdirSync(directory)) {
      if (name === own || !/^native-build-[1-9][0-9]*\.lock\.sqlite$/u.test(name)) continue;
      const other = tryLock(join(directory, name), false);
      if (other === undefined) busy++;
      else other.close();
    }
    const needed = 24 + 12 * busy;
    if (available < needed * 2 ** 20)
      return { block: `host MemAvailable below ${needed} GiB for concurrent native builds` };
    const db = candidate;
    candidate = undefined;
    return { db };
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
    return { block: error.message };
  } finally {
    candidate?.close();
  }
}

function reportWait(
  kind: SlotKind,
  count: number,
  memory: CgroupMemory,
  short: boolean,
  block?: string,
): void {
  const wanted =
    kind === "verify"
      ? "a free verification slot"
      : count > 1
        ? "a free native-build slot"
        : `the ${kind} slot`;
  const percent = Math.floor(memory.share * 100);
  const reason = short
    ? `memory (cgroup at ${percent}% of its limit, full avg10=${memory.full})`
    : block !== undefined
      ? `${wanted} (slot 0 busy; extra slots unavailable: ${block})`
      : `${wanted} (${count} of ${count} busy)`;
  const override =
    short || block !== undefined
      ? ""
      : kind === "verify"
        ? "AO_VERIFY_SLOTS=N or "
        : count > 1
          ? "AO_NATIVE_BUILD_SLOTS=N or "
          : "";
  process.stderr.write(
    `[verify-slot] waiting for ${reason}; set ${override}AO_VERIFY_SLOT=0 to override\n`,
  );
}

function waitForLock(kind: SlotKind, host: SlotHost): DatabaseSync {
  const cpus = kind === "native-build" ? cgroupCpus() : 1;
  const count =
    kind === "verify"
      ? verifySlotCount()
      : kind === "native-build"
        ? slotCount("AO_NATIVE_BUILD_SLOTS", cpus, 10)
        : 1;
  const directory = slotDirectory();
  const names = kind === "verify" ? Array.from({ length: count }, (_, i) => `slot-${i}`) : [kind];
  const started = host.now();
  let noticed = false;
  for (;;) {
    const memory = host.memory();
    const short = memoryIsShort(memory);
    for (const name of short ? [] : names.toSorted(() => Math.random() - 0.5)) {
      const db = tryLock(join(directory, `${name}.lock.sqlite`));
      if (db !== undefined) return db;
    }
    const extra =
      !short && kind === "native-build" && count > 1
        ? tryExtraNativeSlot(directory, count, cpus, host.readHostFile)
        : undefined;
    if (extra?.db !== undefined) return extra.db;
    if (!noticed && host.now() - started >= 5_000) {
      noticed = true;
      reportWait(kind, count, memory, short, extra?.block);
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
      slot.db = waitForLock(kind, host);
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
