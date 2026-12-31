import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";

import type { HostInput } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { readRegularFile } from "../../regular-file.ts";
import { isBareDst, posixOffset } from "./posix-zone.ts";
import { deferNow } from "./result.ts";

type Env = HostInput["env"];

const DATABASE = "/usr/share/zoneinfo";
const SYSTEM_PATH = "/usr/bin:/bin";
const HEADER = 44;
const WALL = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\Z`);
const NO_OFFSET = pythonRegex(String.raw`^[A-Za-z_/]+\Z`);

/** The six counts of a TZif header, and the size of the data block after it. */
function header(data: Buffer, at: number, timeSize: number) {
  const [utc = 0, standard = 0, leaps = 0, times = 0, types = 0, chars = 0] = [
    0, 1, 2, 3, 4, 5,
  ].map((index) => data.readUInt32BE(at + 20 + index * 4));
  if (types === 0 || leaps !== 0) return undefined;
  return { times, size: times * (timeSize + 1) + types * 6 + chars + standard + utc };
}

const time64 = (data: Buffer, at: number): number =>
  (data.readUInt32BE(at) | 0) * 0x1_0000_0000 + data.readUInt32BE(at + 4);

/** Like libc: the table decides up to its last transition, then the POSIX footer does. */
function tzifOffset(data: Buffer, seconds: number): number | undefined {
  if (data.toString("latin1", 0, 4) !== "TZif" || (data[4] ?? 0) < 0x32) return undefined;
  const legacy = header(data, 0, 4);
  if (legacy === undefined) return undefined;
  const start = HEADER + legacy.size;
  const table = header(data, start, 8);
  if (table === undefined) return undefined;
  const first = start + HEADER;
  const { times, size } = table;
  if (times === 0 || seconds >= time64(data, first + (times - 1) * 8))
    return posixOffset(data.toString("latin1", first + size + 1, data.length - 1), seconds);
  let index = times - 1;
  while (index >= 0 && time64(data, first + index * 8) > seconds) index--;
  if (index < 0) return undefined;
  const type = data[first + times * 8 + index] ?? 0;
  return data.readUInt32BE(first + times * 9 + type * 6) | 0;
}

/** The folder libc reads zones from, or undefined where a caller's TZDIR is not modelled. */
function database({ TZDIR }: Env): string | undefined {
  if (TZDIR === undefined || TZDIR === "") return DATABASE;
  return process.platform === "linux" && TZDIR.startsWith("/") ? TZDIR : undefined;
}

function namedOffset(folder: string, zone: string, seconds: number): number | undefined {
  if (zone.startsWith("/") || zone.startsWith(":") || zone.includes("..")) return undefined;
  const path = `${folder}/${zone}`;
  if (statSync(path, { throwIfNoEntry: false })?.isFile() === true)
    return tzifOffset(readRegularFile(path), seconds);
  const posix = posixOffset(zone, seconds);
  if (posix !== undefined) return posix;
  // Without a file or a number to read as an offset, libc uses UTC.
  const installed =
    folder !== DATABASE || statSync(`${DATABASE}/UTC`, { throwIfNoEntry: false }) !== undefined;
  return installed && NO_OFFSET.test(zone) ? 0 : undefined;
}

/** Seconds east of UTC, or undefined when only libc can tell. */
function knownOffset(env: Env, seconds: number): number | undefined {
  const folder = database(env);
  if (folder === undefined) return undefined;
  if (env.TZ === "" || env.TZ === "UTC") return 0;
  try {
    return env.TZ === undefined
      ? tzifOffset(readRegularFile("/etc/localtime"), seconds)
      : namedOffset(folder, env.TZ, seconds);
  } catch {
    return undefined;
  }
}

/**
 * `knownOffset` less the forms it only approximates, for a row written in Python's place: there a
 * caller defers rather than asking `date`.
 */
function exactOffset(env: Env, seconds: number): number | undefined {
  const { TZ: zone, TZDIR: custom } = env;
  // `TZDIR` can give the files behind the UTC names another offset.
  if ((custom ?? "") !== "" && (zone === "" || zone === "UTC")) return undefined;
  const folder = database(env);
  if (folder === undefined) return undefined;
  if (zone !== undefined && isBareDst(zone) && !existsSync(`${folder}/${zone}`)) return undefined;
  const offset = knownOffset(env, seconds);
  // Python refuses an offset of a day or more.
  return offset !== undefined && Math.abs(offset) < 86_400 ? offset : undefined;
}

/** The last resort for forms not modelled here. uutils `date` ignores TZDIR and bare DST names. */
function dateOffset(env: Env, seconds: number): number | undefined {
  const at = process.platform === "darwin" ? ["-r", String(seconds)] : ["-d", `@${seconds}`];
  const result = spawnSync("date", [...at, "+%Y-%m-%dT%H:%M:%S"], {
    encoding: "utf8",
    timeout: 1000,
    env: {
      LC_ALL: "C",
      PATH: env.PATH === undefined || env.PATH === "" ? SYSTEM_PATH : `${SYSTEM_PATH}:${env.PATH}`,
      ...(env.TZ === undefined ? {} : { TZ: env.TZ }),
      ...(env.TZDIR === undefined ? {} : { TZDIR: env.TZDIR }),
    },
  });
  if (result.status !== 0) return undefined;
  const wall = result.stdout.trim();
  return WALL.test(wall) ? Date.parse(wall + "Z") / 1000 - seconds : undefined;
}

function minutesEast(offset: number | undefined): number {
  if (offset === undefined) return deferNow("the time zone needs Python");
  if (offset % 60 !== 0) return deferNow("UTC offset with seconds");
  return offset / 60;
}

/**
 * Minutes east of UTC in the caller's zone. `Date` cannot answer even for this process's own zone:
 * V8 ignores POSIX strings such as `IST-5:30` and uses the system zone.
 */
export function callerOffset(env: Env, at: Date): number {
  const seconds = Math.floor(at.getTime() / 1000);
  return minutesEast(knownOffset(env, seconds) ?? dateOffset(env, seconds));
}

export function offsetText(minutes: number): string {
  const size = Math.abs(minutes);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${minutes < 0 ? "-" : "+"}${pad(Math.floor(size / 60))}:${pad(size % 60)}`;
}

function isoAt(at: Date, offset: number): string {
  const wall = new Date(at.getTime() + offset * 60_000).toISOString().slice(0, 19);
  return wall + offsetText(offset);
}

/** `datetime.now().astimezone().isoformat(timespec="seconds")` in the caller's zone. */
export const callerIso = (env: Env, at: Date): string => isoAt(at, callerOffset(env, at));

/** `callerIso` only where the zone is modelled exactly; anything else defers. */
export const exactCallerIso = (env: Env, at: Date): string =>
  isoAt(at, minutesEast(exactOffset(env, Math.floor(at.getTime() / 1000))));
