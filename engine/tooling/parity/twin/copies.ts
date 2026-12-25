// #617 twin replay T2: the private work folder with one copy of the real config and state folders
// per engine, and a third for Python's second run of a call that diverged. Python's copy comes from
// the real folders and the others from Python's copy, so all start equal even while other writers
// change the real ones. After each call a resync makes the other copies match Python's on the paths
// any side touched, so the next call starts equal.
// A watcher outside the replay removes the work folder once the replay's end of a pipe closes, so a
// signal that stops the replay (or any other death) takes the folder with it. The watcher runs
// before the folder is made, so no moment leaves the folder without it.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";

import type { Copy, Real } from "./box.ts";

export interface Workdir {
  readonly root: string;
  readonly python: Copy;
  readonly engine: Copy;
  /** The copy Python runs a diverged call on again. */
  readonly again: Copy;
  /** This process's end of the watcher's stdin. */
  readonly watcher: Socket;
}

/** Removes the folder `$0` once stdin closes, unless it reads `keep` first. */
const WATCH = 'read -r line; [ "$line" = keep ] || rm -rf -- "$0"';

/** A detached shell that runs `WATCH` on `root`, its stdin held only by this process. */
function watcher(root: string): Socket {
  const shell = spawn("/bin/sh", ["-c", WATCH, root], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  shell.on("error", () => undefined);
  shell.unref();
  // spawn gives a pid only once the shell runs, in its own session, so a signal to this process's
  // group never reaches it.
  if (shell.pid === undefined) throw new Error("the twin replay could not start its watcher");
  const end = shell.stdin as Socket;
  end.on("error", () => undefined);
  return end;
}

/** `cp -a from to`: bytes, modes, times and links as they are. */
function copied(from: string, to: string): void {
  const done = spawnSync("cp", ["-a", "--", from, to], { stdio: "ignore" });
  if (done.status !== 0) throw new Error("the twin replay could not copy a folder");
}

/** A new work folder under `scratch`, readable only by its owner, with its copies made; a copy
 *  that fails takes the folder with it. */
export function workdir(real: Real, scratch: string): Workdir {
  if (!existsSync(real.config) || !existsSync(real.state))
    throw new Error("the real config and state folders must exist");
  const root = join(scratch, `ao-twin-${randomBytes(16).toString("hex")}`);
  const watching = watcher(root);
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch {
    // The name may be another folder's: the watcher must leave it.
    watching.end("keep\n");
    throw new Error("the twin replay could not make its work folder");
  }
  const side = (name: string): Copy => {
    mkdirSync(join(root, `${name}.tmp`));
    return { root: join(root, name), tmp: join(root, `${name}.tmp`) };
  };
  try {
    const [python, engine, again] = [side("python"), side("engine"), side("again")];
    mkdirSync(python.root);
    copied(real.config, join(python.root, "config"));
    copied(real.state, join(python.root, "state"));
    copied(python.root, engine.root);
    copied(python.root, again.root);
    return { root, python, engine, again, watcher: watching };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    watching.end();
    throw error;
  }
}

export function removeWorkdir(work: Workdir): void {
  rmSync(work.root, { recursive: true, force: true });
  work.watcher.end();
}

const present = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** Whether a folder on the way from `root` to `path` is a link or no folder: `path` is not in `root`. */
function throughLink(root: string, path: string): boolean {
  const parts = path.split("/").slice(0, -1);
  return parts.some((_, at) => {
    const stat = lstatSync(join(root, ...parts.slice(0, at + 1)), { throwIfNoEntry: false });
    return stat !== undefined && !stat.isDirectory();
  });
}

/** Makes each of `paths` (relative to the copies' roots) under `to` what it is under `from`. A
 *  folder comes before what it holds, so a new folder is there before its files are copied. A path
 *  behind a link on either side is left alone: the link itself was resynced first. */
export function resync(from: string, to: string, paths: readonly string[]): void {
  for (const path of [...paths].sort()) {
    if (throughLink(from, path) || throughLink(to, path)) continue;
    rmSync(join(to, path), { recursive: true, force: true });
    if (present(join(from, path))) copied(join(from, path), join(to, path));
  }
}
