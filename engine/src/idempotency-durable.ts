import fs from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

import { parseAssets, preference } from "./core/assets.ts";
import { pythonRegex } from "./parity/regex.ts";
import { readRegularFile } from "./regular-file.ts";

export type TrackedFile = { path: string; transient: boolean };
/** What a completed mutation wrote: ledger streams (with their segments) and whole files. */
export type Outputs = { streams: string[]; files: TrackedFile[] };
type Caller = { cwd: string; env: NodeJS.ProcessEnv };
/** The same, read back from a receipt that may lack them. */
export type RecordedOutputs = {
  streams: string[] | undefined;
  files: TrackedFile[] | undefined;
};
/** A storage failure Python reports as `DurableReplayError`; the message follows `action: `. */
export class DurableError extends Error {}

const SEGMENT = pythonRegex(String.raw`^(?:\.(?:archive|rollup)-[0-9]{16})?\Z`);
const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants;

function sync(path: string, directory = false): void {
  const fd = fs.openSync(path, O_RDONLY | (directory ? O_DIRECTORY : O_NONBLOCK | O_NOFOLLOW));
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

const absent = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

/** `os.path.realpath` of a path whose last parts may be missing. */
export function physical(path: string): string {
  if (fs.lstatSync(path, { throwIfNoEntry: false }) !== undefined)
    return fs.realpathSync.native(path);
  const parent = dirname(path);
  return parent === path ? path : join(physical(parent), path.slice(parent.length));
}

const segments = (path: string): string[] =>
  fs
    .readdirSync(dirname(path))
    .filter(
      (name) => name.startsWith(basename(path)) && SEGMENT.test(name.slice(basename(path).length)),
    )
    .sort();

// Python holds the ledger locks here so that a rotation cannot hide a segment. A rotation syncs the
// file before renaming it, so an unchanged listing after the syncs proves the same without the locks.
function syncStream(path: string): void {
  for (let attempt = 0; attempt < 5; attempt++) {
    const names = segments(path);
    if (names.length === 0) break;
    try {
      for (const name of names) sync(join(dirname(path), name));
    } catch (error) {
      if (absent(error)) continue;
      throw error;
    }
    if (segments(path).join("/") === names.join("/")) return;
  }
  throw Error("ledger segments are missing or keep rotating");
}

/** `_folders`: up to the caller's store boundary, whose own entry is synced too. */
function addFolders(folders: Set<string>, start: string, roots: ReadonlySet<string>): void {
  for (let folder = start; folder !== dirname(folder); folder = dirname(folder)) {
    folders.add(folder);
    if (roots.has(folder)) break;
  }
}

function boundary({ cwd, env }: Caller): Set<string> {
  const roots = new Set<string>();
  const temp = [env.TMPDIR, env.TEMP, env.TMP, "/tmp"].find(
    (name) => name !== undefined && name !== "" && fs.existsSync(name),
  );
  for (const path of [env.HOME, cwd, temp, env.XDG_STATE_HOME, env.XDG_CONFIG_HOME])
    if (path !== undefined && path !== "" && fs.existsSync(path))
      roots.add(fs.realpathSync.native(path));
  return roots;
}

/** The outputs to sync, or undefined when Python refuses them. */
function outputsOf(outputs: RecordedOutputs | undefined, ledger: string): Outputs | undefined {
  if (outputs === undefined) return undefined;
  const { streams = [ledger], files = [] } = outputs;
  const absolute =
    streams.every((path) => isAbsolute(path)) && files.every(({ path }) => isAbsolute(path));
  return absolute ? { streams, files } : undefined;
}

/** `daemon.durability` as `_read_durability` tells it; `undefined` for a value Python must judge. */
export function durability(path: string): "on" | "off" | undefined {
  const text = readRegularFile(path, "utf8");
  if (!text.includes("durability")) return "off";
  const loaded = parseAssets(text, path);
  const setting = loaded.ok ? (preference(loaded.assets, "daemon.durability") ?? "off") : undefined;
  return setting === "on" || setting === "off" ? setting : undefined;
}

function clearDirSyncMarkers(streams: string[]): void {
  for (const stream of streams) {
    try {
      fs.unlinkSync(stream + ".dir-sync-pending");
    } catch (error) {
      if (!absent(error)) throw error;
    }
  }
}

/**
 * `orch_group.sync_replay`, also used after a fresh mutation: file contents first, then the receipt,
 * then every containing directory, deepest first. Nothing may be reported before all of it lands.
 * `recorded` is undefined for a stored receipt whose recorded outputs have another shape.
 */
export function syncReceipt(
  receipt: string,
  ledger: string,
  recorded: RecordedOutputs | undefined,
  caller: Caller,
): void {
  const outputs = outputsOf(recorded, ledger);
  if (outputs === undefined)
    throw new DurableError("inspect the invalid idempotency receipt before retrying the mutation");
  const { streams, files } = outputs;
  try {
    const known = [ledger, ledger + ".usage.jsonl", ledger + ".order"];
    if (
      streams.length > 0 &&
      (physical(ledger) !== ledger || streams.some((path) => !known.includes(path)))
    )
      throw Error("recorded ledger path changed");
    const folders = new Set<string>();
    const roots = boundary(caller);
    for (const stream of streams) {
      if (stream !== ledger + ".order") syncStream(stream);
      addFolders(folders, dirname(stream), roots);
    }
    if (streams.length > 0) {
      try {
        sync(ledger + ".order");
      } catch (error) {
        if (!absent(error) || streams.includes(ledger + ".order")) throw error;
      }
    }
    sync(receipt);
    addFolders(folders, dirname(receipt), roots);
    for (const { path, transient } of files) {
      try {
        sync(path);
      } catch (error) {
        if (!absent(error)) throw error;
        if (transient) continue;
        throw new DurableError(`restore ${path} before retrying with the same key`);
      }
      addFolders(folders, dirname(path), roots);
    }
    for (const folder of [...folders].sort((a, b) => b.length - a.length)) sync(folder, true);
    clearDirSyncMarkers(streams);
  } catch (error) {
    if (error instanceof DurableError) throw error;
    throw new DurableError("restore storage access and retry with the same idempotency key");
  }
}
