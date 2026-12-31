import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";

import { ASSETS_ENV, assetsPath } from "../../core/entry.ts";
import { deferNow } from "../selection/types.ts";
import type { OpsContext } from "./result.ts";

export type { OpsContext };
export { readRegularFile } from "../../regular-file.ts";
export { skillFile } from "../../skill-dir.ts";
export { checkoutRoot } from "../selection/io.ts";

export type Read = Buffer | "directory" | "special" | "error";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const fromCwd = (cwd: string, path: string): string =>
  path.startsWith("/") ? path : `${cwd}/${path}`;

export function assetsFile(ctx: OpsContext, flag: string | undefined): string {
  const { env } = ctx;
  if (flag !== undefined) return flag;
  if ((env[ASSETS_ENV] ?? "") === "" && env.HOME === undefined)
    deferNow("home directory needs Python");
  return assetsPath(env, env.HOME ?? "");
}

const isAbsent = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false }) === undefined;

export function readBounded(path: string, max: number): Read {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile()) return info.isDirectory() ? "directory" : "special";
    const buffer = Buffer.alloc(max + 1);
    return buffer.subarray(0, readSync(fd, buffer, 0, max + 1, null));
  } catch {
    return "error";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function textOf(read: Read, max: number): string | undefined {
  if (typeof read === "string" || read.length > max) return undefined;
  try {
    return utf8.decode(read);
  } catch {
    return undefined;
  }
}

export function readIfPresent(path: string, max: number): string | undefined {
  if (isAbsent(path)) return undefined;
  return textOf(readBounded(path, max), max) ?? deferNow("file needs Python");
}
