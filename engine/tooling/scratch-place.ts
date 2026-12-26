import { resolve } from "node:path";

import type { CgroupMemory } from "./cgroup.ts";

// tools/scratch_place.py mirrors this module, and one table of cases tests both.
const GIB = 2 ** 30;
const MIB = 2 ** 20;
const RAM_ROOT = "/run/agent-test-tmp";
const SHARED_MEMORY = "/dev/shm";

export type ScratchHost = {
  env: NodeJS.ProcessEnv;
  /** The text of /proc/self/mounts; empty where it does not exist, so that every folder is on disk. */
  mounts: string;
  /** The path without links, to look it up in `mounts`. */
  real(root: string): string;
  /** Free bytes of a folder that this process can write; undefined for any other path. */
  free(root: string): number | undefined;
  memory(): CgroupMemory;
  /** Removes dead scratch folders at once. */
  prune(): void;
};

function fail(problem: string, action: string): never {
  throw new Error(`error: ${problem}; action: ${action}`);
}

function bytes(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const setting = env[name] ?? "";
  if (setting === "") return fallback;
  if (/^0*[1-9][0-9]{0,14}$/u.test(setting)) return Number(setting);
  return fail(
    `${name} must be a positive number of bytes`,
    `unset it or set a whole number, for example ${name}=${fallback}`,
  );
}

/** The file system that holds `path`: the last mount on its deepest mount point. */
function mountOf(mounts: string, path: string): { ram: boolean; executable: boolean } {
  let [deepest, ram, executable] = [0, false, true];
  for (const line of mounts.split("\n")) {
    const [, field = "", type = "", options = ""] = line.split(" ");
    const point = field.replaceAll(/\\([0-7]{3})/gu, (_, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 8)),
    );
    if (point.length < deepest) continue;
    if (!`${path}/`.startsWith(point === "/" ? point : `${point}/`)) continue;
    [deepest, ram] = [point.length, type === "tmpfs"];
    executable = !options.split(",").includes("noexec");
  }
  return { ram, executable };
}

/** `/dev/shm` counts only on GitHub-hosted runners: CI and GITHUB_ACTIONS are also set elsewhere. */
function ramRoots(env: NodeJS.ProcessEnv): string[] {
  return env["RUNNER_ENVIRONMENT"] === "github-hosted" ? [RAM_ROOT, SHARED_MEMORY] : [RAM_ROOT];
}

/** What the rules ask about a root that will hold `estimate` bytes. */
function questions(estimate: number, host: ScratchHost) {
  const mount = (root: string) => mountOf(host.mounts, host.real(root));
  const room = Math.max(2 * GIB, 2 * estimate);
  return {
    room,
    inRam: (root: string) => mount(root).ram,
    usable: (root: string) => mount(root).executable && host.free(root) !== undefined,
    hasRoom: (root: string) => (host.free(root) ?? 0) >= room,
    isCalm: () => {
      const { share, full } = host.memory();
      return share < 0.7 && full < 10;
    },
  };
}

/** The first root with room outside AO_TEST_TMPDIR. */
function findRoot(estimate: number, small: boolean, host: ScratchHost): string {
  const { room, inRam, usable, hasRoom, isCalm } = questions(estimate, host);
  const inherited = host.env["TMPDIR"] ?? "";
  const own = inherited === "" ? [] : [resolve(inherited)];
  const ram = ramRoots(host.env).filter(inRam);
  const first = [...own, ...ram].find(usable);
  if (first !== undefined && small && inRam(first)) {
    if (!hasRoom(first) || !isCalm()) host.prune();
    if (hasRoom(first) && isCalm()) return first;
  }
  const checked = [...new Set([...own, "/var/tmp", "/tmp"])];
  const disks = checked.filter((root) => usable(root) && !inRam(root));
  // The first disk is left for the next one only if its dead folders do not free the room.
  if (!disks.slice(0, 1).some(hasRoom)) host.prune();
  const disk = disks.find(hasRoom);
  if (disk !== undefined) return disk;
  const nothingElse = inherited === "" && first === undefined && disks.length === 0;
  const last = [SHARED_MEMORY].filter((root) => usable(root) && inRam(root) && hasRoom(root));
  if (nothingElse && small && last[0] !== undefined) return last[0];
  const states = checked.map((root) => {
    if (!usable(root)) return `${root}: not usable`;
    const free = Math.floor((host.free(root) ?? 0) / MIB);
    return `${root}: ${inRam(root) ? "in RAM" : `${free} MiB free`}`;
  });
  const needed = `${Math.ceil(room / MIB)} MiB free`;
  return fail(
    `no folder on disk has the ${needed} that scratch needs (${states.join(", ")})`,
    `free space there or run again with AO_TEST_TMPDIR=<folder on disk with ${needed}>`,
  );
}

/**
 * Chooses the root for a scratch folder that will hold `estimate` bytes, before anything is written.
 * AO_TEST_TMPDIR fixes it. Otherwise small work goes to RAM while there is room and memory is not
 * short, and the rest goes to disk. Without room on disk it fails instead of filling another root.
 */
export function placeScratch(estimate: number, host: ScratchHost): string {
  const { env } = host;
  // RAM never takes more than 2 GiB, whatever the setting.
  const diskCap = bytes(env, "AO_SCRATCH_MAX_BYTES", 8 * GIB);
  const ramCap = Math.min(2 * GIB, diskCap);
  const ramMax = Math.min(bytes(env, "AO_SCRATCH_RAM_MAX_BYTES", GIB / 2), ramCap);
  const fixed = env["AO_TEST_TMPDIR"] ?? "";
  const root = fixed === "" ? undefined : resolve(fixed);
  const needs = `scratch needs ${Math.ceil(estimate / MIB)} MiB, more than the limit of`;
  if (estimate > diskCap)
    fail(
      `${needs} ${Math.floor(diskCap / MIB)} MiB`,
      `reduce the work or set AO_SCRATCH_MAX_BYTES=${Math.ceil(estimate)} or more`,
    );
  if (root !== undefined && estimate > ramCap && questions(estimate, host).inRam(root))
    fail(`${needs} 2048 MiB in RAM`, "unset AO_TEST_TMPDIR or set it to a folder on disk");
  return root ?? findRoot(estimate, estimate <= ramMax, host);
}
