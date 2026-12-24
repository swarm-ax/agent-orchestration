// #617 twin replay T2: the private work folder with one copy of the real config and state folders
// per engine. Python's copy comes from the real folders and the engine's from Python's copy, so both
// start equal even while other writers change the real ones. After each call a resync makes the
// engine's copy match Python's on the paths either side touched, so the next call starts equal.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import type { Copy, Real } from "./box.ts";

export interface Workdir {
  readonly root: string;
  readonly python: Copy;
  readonly engine: Copy;
}

/** `cp -a from to`: bytes, modes, times and links as they are. */
function copied(from: string, to: string): void {
  const done = spawnSync("cp", ["-a", "--", from, to], { stdio: "ignore" });
  if (done.status !== 0) throw new Error("the twin replay could not copy a folder");
}

/** A new work folder under `scratch`, readable only by its owner, with both copies made; a copy
 *  that fails takes the folder with it. */
export function workdir(real: Real, scratch: string): Workdir {
  if (!existsSync(real.config) || !existsSync(real.state))
    throw new Error("the real config and state folders must exist");
  const root = mkdtempSync(join(scratch, "ao-twin-"));
  const side = (name: string): Copy => {
    mkdirSync(join(root, `${name}.tmp`));
    return { root: join(root, name), tmp: join(root, `${name}.tmp`) };
  };
  try {
    const [python, engine] = [side("python"), side("engine")];
    mkdirSync(python.root);
    copied(real.config, join(python.root, "config"));
    copied(real.state, join(python.root, "state"));
    copied(python.root, engine.root);
    return { root, python, engine };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

export const removeWorkdir = (work: Workdir): void =>
  rmSync(work.root, { recursive: true, force: true });

const present = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** Makes each of `paths` (relative to the copies' roots) under `to` what it is under `from`. A
 *  folder comes before what it holds, so a new folder is there before its files are copied. */
export function resync(from: string, to: string, paths: readonly string[]): void {
  for (const path of [...paths].sort()) {
    rmSync(join(to, path), { recursive: true, force: true });
    if (present(join(from, path))) copied(join(from, path), join(to, path));
  }
}
