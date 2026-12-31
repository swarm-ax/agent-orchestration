// The Claude usage cache: one JSON object per account, read and written as Python does.
import * as fs from "node:fs";
import { basename, dirname } from "node:path";

import { stringifyJsonAscii } from "../../core/json-ascii.ts";
import { replaceFile } from "../../installer/files.ts";
import { pyDumps } from "../landing/forge/executable.ts";
import {
  floatRepr,
  isDict,
  isList,
  PyFloat,
  PyInt,
  type PyJson,
  type PyObject,
} from "../landing/forge/py-json.ts";
import { decodeJson } from "./probe-claude-transport.ts";
import * as s from "./probe-sampler-common.ts";

export type Value = PyJson | undefined;

export const EMPTY: PyObject = new Map<string, PyJson>();
export const dict = (value: Value): PyObject => (isDict(value) ? value : EMPTY);
export const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** `float(value)` for a Python bool, int or float. An int beyond a double gives an infinity. */
export function toFloat(value: Value): number | undefined {
  if (value instanceof PyFloat) return value.value;
  if (value instanceof PyInt) return Number(value.value);
  return typeof value === "number" || typeof value === "boolean" ? Number(value) : undefined;
}

/** The plain form callers read, as `JSON.parse` gives it. */
export function plainDict(value: PyObject): Record<string, unknown> {
  const fields: [string, unknown][] = [];
  value.forEach((item, key) => fields.push([key, plain(item)]));
  return Object.fromEntries(fields);
}

export function plain(value: PyJson): unknown {
  if (isList(value)) return value.map(plain);
  if (isDict(value)) return plainDict(value);
  return value instanceof PyFloat || value instanceof PyInt ? toFloat(value) : value;
}

export function readRecord(path: string): PyObject {
  let fd: number | undefined;
  try {
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    return fs.fstatSync(fd).isFile() ? dict(decodeJson(fs.readFileSync(fd))) : EMPTY;
  } catch {
    return EMPTY;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// A new entry as json.dump writes it. Its timestamp and spend percentages are floats,
// and its rounded standard percentages are ints when whole.
function cacheJson(value: unknown): string {
  if (s.isList(value)) return "[" + value.map(cacheJson).join(", ") + "]";
  if (!s.isRecord(value)) return stringifyJsonAscii(value);
  const fields: string[] = [];
  for (const [key, item] of Object.entries(value)) {
    const asFloat =
      key === "fetched_at" ||
      (key === "used_percent" && ["monthly", "daily", "weekly"].includes(String(value.window)));
    let text = cacheJson(item);
    if (asFloat && finite(item)) text = floatRepr(item);
    else if (key === "used_percent" && finite(item) && Number.isInteger(item))
      text = BigInt(item).toString();
    fields.push(stringifyJsonAscii(key) + ": " + text);
  }
  return "{" + fields.join(", ") + "}";
}

function write(path: string | undefined, text: () => string): void {
  if (path === undefined) return;
  const dir = dirname(path);
  try {
    fs.mkdirSync(dir, { recursive: true });
    replaceFile(dir, basename(path), text());
  } catch {
    // An unwritable cache does not invalidate a quota reading.
  }
}

/** Save a new entry. */
export function saveCache(path: string | undefined, entry: s.ProbeConfig): void {
  write(path, () => cacheJson(entry));
}

/** Save an entry read before. It keeps the types it was read with. */
export function rewriteCache(path: string | undefined, entry: PyObject): void {
  write(path, () => pyDumps(entry));
}

export function reflected(value: PyJson, token: string): boolean {
  const pending = [value];
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    if (typeof item === "string" && item.includes(token)) return true;
    if (isList(item)) item.forEach((v) => pending.push(v));
    else if (isDict(item)) item.forEach((v, key) => pending.push(key, v));
  }
  return false;
}
