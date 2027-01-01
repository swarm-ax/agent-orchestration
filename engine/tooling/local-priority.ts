import { chmodSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { availableParallelism, getPriority, homedir, setPriority } from "node:os";
import { basename, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { exitStatus, superviseCommand } from "../src/lifecycle-supervisor.ts";
import { cgroupHeadroom, cgroupMemory, readText, sharedCpus, type CgroupMemory } from "./cgroup.ts";
import { describeSlotWait, enterSlotQueue } from "./local-slot-queue.ts";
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
  headroom?: () => number;
  readHostFile?: (path: string) => string;
};
type Slot = { count: number; unlock?: () => void };

// No fixed number of native builds: memory decides, and this only ends the file search.
const NATIVE_SLOT_LIMIT = 10_000;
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
  headroom: cgroupHeadroom,
};

export function verifySlotCount(cpus = sharedCpus()): number {
  return slotCount("AO_VERIFY_SLOTS", Math.max(1, Math.min(8, Math.floor((cpus * 2) / 5))));
}

function slotCount(name: string, fallback: number): number {
  const setting = process.env[name] ?? "";
  if (setting === "") return fallback;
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

function nativeHostCapacity(read: (path: string) => string): number | string {
  const memory =
    process.platform === "linux"
      ? /^MemAvailable:[ \t]+([0-9]+)[ \t]+kB$/mu.exec(read("/proc/meminfo"))?.[1]
      : undefined;
  if (memory === undefined) return "host MemAvailable unavailable";
  if (Number(memory) < 24 * 2 ** 20) return "host MemAvailable below 24 GiB";
  return Number(memory);
}

const nativeLock = (index: number) =>
  index === 0 ? "native-build.lock.sqlite" : `native-build-${index}.lock.sqlite`;

/**
 * One native build always runs; each further one needs memory, on the host and under the cgroup
 * limit. Every slot passes the same check, so a freed first slot cannot skip it.
 */
function tryNativeSlot(
  directory: string,
  count: number,
  reserved: number,
  firstBuild: number,
  room: number,
  read = readText,
): { db?: DatabaseSync; block?: string } {
  // Slot 0 first and outside the try: without it the caller runs without a slot and says why.
  let index = reserved;
  if (index >= count) return {};
  let candidate = tryLock(join(directory, nativeLock(index)));
  try {
    while (candidate === undefined && ++index < count)
      candidate = tryLock(join(directory, nativeLock(index)));
    if (candidate === undefined) return {};
    // Hold the candidate before listing siblings so simultaneous starts see each other.
    const own = nativeLock(index);
    let others = 0;
    for (const name of readdirSync(directory)) {
      if (name === own || !/^native-build(-[1-9][0-9]*)?\.lock\.sqlite$/u.test(name)) continue;
      const other = tryLock(join(directory, name), false);
      if (other === undefined) others++;
      else other.close();
    }
    if (others === 0 && firstBuild > 0) return {};
    if (others > 0) {
      const available = nativeHostCapacity(read);
      if (typeof available === "string") return { block: available };
      const needed = 24 + 12 * (others - 1);
      if (available < needed * 2 ** 20)
        return { block: `host MemAvailable below ${needed} GiB for concurrent native builds` };
      // A build that has just started has not used its share of the cgroup limit yet.
      const neededRoom = 12 * (others + 1);
      if (room < neededRoom * 2 ** 30)
        return {
          block: `less than ${neededRoom} GiB left in the cgroup for concurrent native builds`,
        };
    }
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

function waitReason(kind: SlotKind, memory: CgroupMemory, short: boolean, block?: string): string {
  if (short)
    return `memory (cgroup at ${Math.floor(memory.share * 100)}% of its limit, full avg10=${memory.full})`;
  const wanted = kind === "verify" ? "a verification slot" : `a ${kind} slot`;
  return block === undefined ? wanted : `${wanted} (other native builds are running: ${block})`;
}

function trySlot(
  kind: SlotKind,
  directory: string,
  names: string[],
  count: number,
  reserved: number,
  firstBuild: number,
  host: SlotHost,
): { db?: DatabaseSync; block?: string } {
  if (kind === "native-build")
    return tryNativeSlot(
      directory,
      count,
      reserved,
      firstBuild,
      host.headroom?.() ?? Infinity,
      host.readHostFile,
    );
  for (const name of names.slice(reserved)) {
    const db = tryLock(join(directory, name));
    if (db !== undefined) return { db };
  }
  return {};
}

function waitForLock(kind: SlotKind, host: SlotHost): () => void {
  const count =
    kind === "verify"
      ? verifySlotCount()
      : kind === "native-build"
        ? slotCount("AO_NATIVE_BUILD_SLOTS", NATIVE_SLOT_LIMIT)
        : 1;
  const directory = slotDirectory();
  const names = Array.from({ length: count }, (_, i) =>
    kind === "verify"
      ? `slot-${i}.lock.sqlite`
      : kind === "native-build"
        ? nativeLock(i)
        : "replay.lock.sqlite",
  );
  const eligible = new Set(names);
  const queue = enterSlotQueue(directory, kind, count);
  let nextNotice = -Infinity;
  try {
    for (;;) {
      const report = host.now() >= nextNotice;
      let notice: string | undefined;
      const db = queue.attempt(report, (status, update) => {
        const memory = host.memory();
        const short = memoryIsShort(memory);
        const result = !short
          ? trySlot(kind, directory, names, count, status.reserved, status.firstBuild, host)
          : {};
        if (result.db !== undefined) {
          try {
            queue.admit(basename(result.db.location() ?? ""));
            return result.db;
          } catch (error) {
            result.db.close();
            throw error;
          }
        }
        update(
          short
            ? "memory"
            : result.block?.startsWith("host MemAvailable") === true ||
                result.block?.startsWith("less than ") === true
              ? "concurrent"
              : "",
        );
        if (report) {
          const existing = readdirSync(directory)
            .filter(
              (name) =>
                eligible.has(name) ||
                (kind === "native-build" &&
                  /^native-build(-[1-9][0-9]*)?\.lock\.sqlite$/u.test(name)),
            )
            .toSorted();
          const sample =
            !short &&
            result.block === undefined &&
            existing.filter((name) => eligible.has(name)).length === count
              ? queue.sample()
              : 0;
          const detail = describeSlotWait(
            directory,
            existing,
            (name) => eligible.has(name),
            status,
            sample,
          );
          const reason = waitReason(kind, memory, short, result.block);
          notice = `[verify-slot] waiting for ${reason}; ${detail}; set AO_VERIFY_SLOT=0 to override\n`;
        }
        return undefined;
      });
      if (db !== undefined)
        return () => {
          try {
            queue.leave(() => db.close());
          } finally {
            if (db.isOpen) db.close();
          }
        };
      if (notice !== undefined) {
        process.stderr.write(notice);
        nextNotice = host.now() + 15_000;
      }
      host.sleep(150 + Math.random() * 200);
    }
  } catch (error) {
    queue.leave();
    throw error;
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
      slot.unlock = waitForLock(kind, host);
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
      current.unlock?.();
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
