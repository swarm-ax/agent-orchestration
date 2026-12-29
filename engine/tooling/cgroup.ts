import { readFileSync } from "node:fs";
import { availableParallelism, cpus as onlineCpus } from "node:os";
import { join } from "node:path";

// tools/cgroup_memory.py mirrors `cgroupMemory`.
export function readText(path: string): string {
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

/** The number of CPUs in a kernel list such as "0-3,8"; `fallback` when it is absent or malformed. */
function listedCpus(list: string, fallback: number): number {
  if (!/^\d+(-\d+)?(,\d+(-\d+)?)*$/u.test(list)) return fallback;
  return list.split(",").reduce((total, range) => {
    const [first = 0, last = first] = range.split("-").map(Number);
    return total + last - first + 1;
  }, 0);
}

/**
 * The CPUs of the host or container, for a pool that several processes share: cpusets and quotas
 * count, the caller's own affinity does not, so a pinned process sees the same pool as the others.
 */
export function sharedCpus(
  online = onlineCpus().length || availableParallelism(),
  levels = cgroupLevels(),
  init = readText("/proc/1/status"),
): number {
  let lists = levels.map((level) => readText(join(level, "cpuset.cpus.effective"))).filter(Boolean);
  // Without a cpuset file, the first process carries a container's CPU set.
  if (lists.length === 0) lists = [/^Cpus_allowed_list:\s*(\S+)$/mu.exec(init)?.[1] ?? ""];
  return cgroupCpus(Math.min(online, ...lists.map((list) => listedCpus(list, online))), levels);
}

const MEMORY_FILES = ["memory.max", "memory.current", "memory.stat", "memory.pressure"];
export type CgroupMemory = { share: number; full: number };

/**
 * The worst value of any cgroup level with a finite memory limit; all 0 without one.
 * `share` leaves out what the kernel can drop: clean file cache (never `file`, which includes
 * tmpfs) and reclaimable slab. Without a readable memory.stat nothing counts as droppable. `full` is
 * the percentage of the last 10 s in which every task waited for memory. Any other reading that is
 * missing or malformed counts as absent and hides no other.
 */
export function cgroupMemory(levels = cgroupLevels()): CgroupMemory {
  const worst = { share: 0, full: 0 };
  for (const level of levels) {
    const [max = "", used = "", text = "", pressure = ""] = MEMORY_FILES.map((file) =>
      readText(join(level, file)),
    );
    const limit = /^\d+$/u.test(max) ? Number(max) : 0;
    if (limit === 0) continue;
    const full = /^full avg10=(\d+(?:\.\d+)?) /mu.exec(pressure);
    worst.full = Math.max(worst.full, Number(full?.[1] ?? 0));
    if (!/^\d+$/u.test(used)) continue;
    worst.share = Math.max(worst.share, keptBytes(Number(used), text) / limit);
  }
  return worst;
}

/** Bytes still free under the tightest memory limit, counting droppable cache as free. */
export function cgroupHeadroom(levels = cgroupLevels()): number {
  let room = Infinity;
  for (const level of levels) {
    const [max = "", used = "", text = ""] = MEMORY_FILES.map((file) =>
      readText(join(level, file)),
    );
    const limit = /^\d+$/u.test(max) ? Number(max) : 0;
    if (limit === 0 || !/^\d+$/u.test(used)) continue;
    room = Math.min(room, limit - keptBytes(Number(used), text));
  }
  return room;
}

/** The part of `current` that the kernel cannot drop, by the rules of `cgroupMemory`. */
function keptBytes(current: number, text: string): number {
  const stat = new Map([...text.matchAll(/^(\w+) (\d+)$/gmu)].map((line) => [line[1], line[2]]));
  const bytes = (name: string) => Number(stat.get(name) ?? 0);
  const cache = bytes("inactive_file") + bytes("active_file");
  const clean = Math.max(0, cache - bytes("file_dirty") - bytes("file_writeback"));
  const kept = Math.max(0, current - clean - bytes("slab_reclaimable"));
  return kept;
}
