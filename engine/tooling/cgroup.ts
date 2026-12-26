import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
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

const MEMORY_FILES = ["memory.max", "memory.current", "memory.stat", "memory.pressure"];
export type CgroupMemory = { share: number; raw: number; full: number };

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
