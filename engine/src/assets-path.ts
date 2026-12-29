import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import process from "node:process";

import { assetsPath, parseAssets, preference } from "./core/assets.ts";

export const assets = (): string => {
  const home = process.env.HOME;
  return resolve(assetsPath(process.env, home !== undefined && home !== "" ? home : homedir()));
};

export type DurabilityRead = { state: "on" | "off" } | { state: "error"; reason: string };
let lastDurability: { key: string; state: "on" | "off" } | undefined;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function readRegularFile(path: string): Uint8Array | undefined {
  let fd = -1;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error("not a regular file");
    if (info.size > 1_048_576) throw new Error("exceeds limit");
    const bytes = Buffer.alloc(info.size);
    let size = 0;
    for (let got = 1; got > 0 && size < bytes.length; size += got)
      got = readSync(fd, bytes, size, bytes.length - size, size);
    return bytes.subarray(0, size);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  } finally {
    if (fd !== -1) closeSync(fd);
  }
}

/**
 * Read `preferences.daemon.durability` fail-closed. A missing file is `off`. An error names its
 * cause and the edit that repairs it, and is never cached.
 */
export function readDurability(path: string): DurabilityRead {
  const broken = (cause: string, edit: string): DurabilityRead => ({
    state: "error",
    reason: `${path}: ${cause}; action: ${edit} and retry`,
  });
  let fault = broken("could not read the file", "restore read access to it");
  try {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) return { state: "off" };
    if (!stat.isFile()) return broken("not a regular file", "replace it with a regular YAML file");
    if (stat.size > 1_048_576n)
      return broken(`${stat.size} bytes exceed the 1 MiB limit`, "reduce it to at most 1 MiB");
    const key = `${path}\0${stat.dev}\0${stat.ino}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}`;
    if (lastDurability?.key === key) return { state: lastDurability.state };
    const bytes = readRegularFile(path);
    if (bytes === undefined) return { state: "off" };
    fault = broken("not valid UTF-8", "save it as UTF-8");
    const loaded = parseAssets(utf8.decode(bytes), path);
    if (!loaded.ok)
      return broken("expected a top-level mapping", "make its top level a YAML mapping");
    const value = preference(loaded.assets, "daemon.durability");
    if (value !== undefined && value !== "off" && value !== "on")
      return broken(
        "invalid preferences.daemon.durability",
        "set preferences.daemon.durability to off or on",
      );
    const state = value === "on" ? "on" : "off";
    lastDurability = { key, state };
    return { state };
  } catch {
    return fault;
  }
}
