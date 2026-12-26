import { resolve } from "node:path";

import type { CgroupMemory } from "./cgroup.ts";

// tools/scratch_place.py mirrors this module, and one table of cases tests both.
const GIB = 2 ** 30;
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

function bytes(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const setting = env[name] ?? "";
  if (setting === "") return fallback;
  if (!/^0*[1-9][0-9]{0,14}$/u.test(setting))
    throw new Error(`${name} must be a positive number of bytes`);
  return Number(setting);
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

function fail(problem: string, action: string): never {
  throw new Error(`error: ${problem}; action: ${action}`);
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
      const { share, raw, full } = host.memory();
      return share < 0.7 && raw < 0.75 && full < 10;
    },
  };
}

/** The first root with room outside AO_TEST_TMPDIR, or the disks that lack it. */
function findRoot(estimate: number, small: boolean, host: ScratchHost): string | string[] {
  const { inRam, usable, hasRoom, isCalm } = questions(estimate, host);
  const inherited = host.env["TMPDIR"] ?? "";
  const own = inherited === "" ? [] : [resolve(inherited)];
  const ram = ramRoots(host.env).filter(inRam);
  const first = [...own, ...ram].find(usable);
  if (first !== undefined && small && inRam(first)) {
    if (!hasRoom(first) || !isCalm()) host.prune();
    if (hasRoom(first) && isCalm()) return first;
  }
  const disks = [...own, "/var/tmp", "/tmp"].filter((root) => usable(root) && !inRam(root));
  if (!disks.some(hasRoom)) host.prune();
  const disk = disks.find(hasRoom);
  if (disk !== undefined) return disk;
  const nothingElse = inherited === "" && first === undefined && disks.length === 0;
  const last = [SHARED_MEMORY].filter((root) => usable(root) && inRam(root) && hasRoom(root));
  return nothingElse && small ? (last[0] ?? disks) : disks;
}

/**
 * Chooses the root for a scratch folder that will hold `estimate` bytes, before anything is written.
 * AO_TEST_TMPDIR fixes it. Otherwise small work goes to RAM while there is room and memory is not
 * short, and the rest goes to disk. Without room on disk it fails instead of filling another root.
 */
export function placeScratch(estimate: number, host: ScratchHost): string {
  const { env } = host;
  const cap = (ram: boolean) => bytes(env, "AO_SCRATCH_MAX_BYTES", ram ? 2 * GIB : 8 * GIB);
  const ramMax = Math.min(bytes(env, "AO_SCRATCH_RAM_MAX_BYTES", GIB / 2), cap(true));
  const { inRam, room } = questions(estimate, host);
  const fixed = env["AO_TEST_TMPDIR"] ?? "";
  const root = fixed === "" ? undefined : resolve(fixed);
  const limit = cap(root !== undefined && inRam(root));
  const needs = `scratch needs ${Math.ceil(estimate / 2 ** 20)} MiB`;
  if (estimate > limit)
    fail(
      `${needs}, more than the limit of ${Math.floor(limit / 2 ** 20)} MiB`,
      "reduce the work or raise AO_SCRATCH_MAX_BYTES",
    );
  if (root !== undefined) return root;
  const found = findRoot(estimate, estimate <= ramMax, host);
  if (typeof found === "string") return found;
  const checked = found.join(", ") || "none that can be written";
  return fail(
    `${needs} and no folder on disk has ${Math.ceil(room / 2 ** 20)} MiB free (checked ${checked})`,
    "free space there or set AO_TEST_TMPDIR to a folder with room",
  );
}
