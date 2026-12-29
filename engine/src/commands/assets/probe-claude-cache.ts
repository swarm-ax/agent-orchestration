// The Claude usage cache: one JSON object per account, read and written as Python does.
import { createHash } from "node:crypto";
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
import { deferNow } from "../shared/result.ts";
import { decodeJson } from "./probe-claude-transport.ts";
import * as s from "./probe-sampler-common.ts";

export type Value = PyJson | undefined;
export type WindowKeyOrders = readonly (readonly string[])[];
export const STANDARD_WINDOW_KEYS: readonly string[] = [
  "used_percent",
  "window",
  "resets_at",
  "observed_at",
];
export function spendWindowKeys(cap: s.ProbeRecord): readonly string[] {
  const keys = ["used_percent", "window", "resets_at"];
  if (cap.informational === true) keys.push("informational");
  if (cap.status === "exhausted") keys.push("status");
  keys.push("observed_at");
  return keys;
}

const EMPTY: PyObject = new Map<string, PyJson>();
export const dict = (value: Value): PyObject => (isDict(value) ? value : EMPTY);
export const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** `float(value)` for a Python bool, int or float. An int beyond a double gives an infinity. */
export function toFloat(value: Value): number | undefined {
  if (value instanceof PyFloat) return value.value;
  if (value instanceof PyInt) return Number(value.value);
  return typeof value === "number" || typeof value === "boolean" ? Number(value) : undefined;
}

// A cache may nest deeper than the call stack, so the walks below keep their own list.

/** The plain form callers read, as `JSON.parse` gives it. An int past 2**53 stays a `PyInt`. */
function plainDict(root: PyObject): Record<string, unknown> {
  const found: PyJson[] = [root];
  const note = (item: PyJson) => {
    if (isList(item) || isDict(item)) found.push(item);
  };
  for (let at = 0; at < found.length; at++) {
    const item = found[at];
    if (isList(item)) item.forEach((member) => note(member));
    else if (isDict(item)) item.forEach((member) => note(member));
  }
  // Every member comes after its container, so the last one found is built first.
  const built = new Map<PyJson, unknown>();
  const plain = (item: PyJson): unknown =>
    item instanceof PyFloat ? item.value : (built.get(item) ?? item);
  let out: Record<string, unknown> = {};
  for (let item = found.pop(); item !== undefined; item = found.pop()) {
    if (isList(item)) built.set(item, item.map(plain));
    if (!isDict(item)) continue;
    const fields: [string, unknown][] = [];
    item.forEach((member, key) => fields.push([key, plain(member)]));
    out = Object.fromEntries(fields);
    built.set(item, out);
  }
  return out;
}

/** The text of a value with the separators `repr` and `json.dumps` share. `leaf` spells a key and
 * whatever is not a container. */
export function nestedText(root: PyJson, leaf: (value: PyJson) => string): string {
  let out = "";
  const pending: { text: string; value: Value }[] = [{ text: "", value: root }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { text, value } = next;
    out += text;
    const inner: typeof pending = [];
    const comma = () => (inner.length ? ", " : "");
    if (isList(value)) {
      out += "[";
      pending.push({ text: "]", value: undefined });
      value.forEach((item) => inner.push({ text: comma(), value: item }));
    } else if (isDict(value)) {
      out += "{";
      pending.push({ text: "}", value: undefined });
      value.forEach((item, key) => inner.push({ text: `${comma()}${leaf(key)}: `, value: item }));
    } else if (value !== undefined) out += leaf(value);
    for (let item = inner.pop(); item !== undefined; item = inner.pop()) pending.push(item);
  }
  return out;
}

export function tryRealpath(path: string): string | undefined {
  try {
    return fs.realpathSync(path);
  } catch {
    return undefined;
  }
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function tokenDigestOf(token: string | undefined): string | undefined {
  return token === undefined || token === "" ? undefined : sha256Hex(token);
}

export function claudeCacheKey(identity: string): string {
  return sha256Hex(identity).slice(0, 16);
}

/** `core.parse_time(value, now)`, which reads the text of a number. */
export const resetTime = (value: Value, now: s.ProbeNow): number | undefined =>
  s.sampleTime(value instanceof PyFloat ? String(value) : value, now);

// Recover whole microseconds before dividing once, as datetime.timestamp does.
export function epochSeconds(now: s.ProbeNow): number {
  const whole = Math.trunc(now.ms);
  return Number.isInteger(now.ms)
    ? now.ms / 1000
    : (whole * 1000 + Math.round((now.ms - whole) * 1000)) / 1_000_000;
}

/** The second `datetime.fromtimestamp` shows. It first rounds to the microsecond. */
function wholeSecond(stamp: number): number {
  const whole = Math.trunc(stamp);
  return whole + Math.floor(Math.round((stamp - whole) * 1e6) / 1e6);
}

export const outsideUtc = (stamp: number): boolean =>
  Number.isNaN(s.utcEpoch(wholeSecond(stamp) * 1000));

export function clock(stamp: number): string {
  return `${s.utcSeconds(wholeSecond(stamp) * 1000).slice(11, 16)}Z`;
}

export type CacheRecord = {
  readonly entry: PyObject;
  readonly result: PyObject | undefined;
  readonly fetched: number;
};

type CacheChoice =
  | {
      readonly kind: "hit";
      readonly result: s.ProbeRecord;
      readonly windowKeyOrders: WindowKeyOrders;
    }
  | { readonly kind: "backoff"; readonly until: number }
  | undefined;

function cachedWindowKeyOrders(raw: Value): WindowKeyOrders {
  if (!isList(raw)) return [];
  const out: string[][] = [];
  for (const item of raw) {
    if (!isDict(item)) continue;
    const keys: string[] = [];
    item.forEach((_v, k) => keys.push(k));
    out.push(keys);
  }
  return out;
}

function activeCache(raw: Value, now: s.ProbeNow): boolean {
  const windows = isList(raw) ? raw.filter(isDict) : [];
  const active = (w: PyObject) => (resetTime(w.get("resets_at"), now) ?? Infinity) > now.ms;
  return windows.length > 0 && windows.every(active);
}

function readCache(path: string | undefined, token: string): CacheRecord {
  const entry = path === undefined ? EMPTY : readRecord(path);
  // Unknown or unusable fields are ignored below. Only a leaked credential refuses the file.
  if (reflected(entry, token)) deferNow("Claude usage cache reflects the credential");
  const fetched = toFloat(entry.get("fetched_at")) ?? NaN;
  const cached = entry.get("result");
  const result = isDict(cached) && finite(fetched) ? cached : undefined;
  if (result && outsideUtc(fetched)) deferNow("Claude cache fetch time outside UTC range");
  return { entry, result, fetched };
}

export function evaluateCaches(
  path: string | undefined,
  lexicalPath: string | undefined,
  now: s.ProbeNow,
  context: s.ProbeSamplerContext,
  token: string,
): { latest: CacheRecord; choice: CacheChoice } {
  const latest = readCache(path, token);
  const canonicalBackoff = toFloat(latest.entry.get("backoff_until")) ?? 0;
  const legacyBackoff =
    lexicalPath === undefined
      ? 0
      : (toFloat(readCache(lexicalPath, token).entry.get("backoff_until")) ?? 0);
  const ts = epochSeconds(now);
  // Preserve active 429 cooldowns from Python/base lexical caches without importing usage readings.
  // When any active lexical cooldown exists, enforce the later applicable cooldown before a cache hit.
  if (ts < legacyBackoff) {
    const activeBackoff = Math.max(legacyBackoff, canonicalBackoff);
    if (outsideUtc(activeBackoff)) deferNow("Claude usage cache timestamp outside UTC range");
    return { latest, choice: { kind: "backoff", until: activeBackoff } };
  }
  if (
    latest.result &&
    !context.fresh &&
    ts >= latest.fetched &&
    ts - latest.fetched < context.cacheTtl &&
    activeCache(latest.result.get("windows"), now)
  )
    return {
      latest,
      choice: {
        kind: "hit",
        result: plainDict(latest.result),
        windowKeyOrders: cachedWindowKeyOrders(latest.result.get("windows")),
      },
    };
  if (ts < canonicalBackoff && outsideUtc(canonicalBackoff))
    deferNow("Claude usage cache timestamp outside UTC range");
  if (ts < canonicalBackoff)
    return { latest, choice: { kind: "backoff", until: canonicalBackoff } };
  return { latest, choice: undefined };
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

function orderedKeys(value: s.ProbeConfig, keyOrder?: readonly string[]): string[] {
  if (keyOrder === undefined) return Object.keys(value);
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const key of keyOrder) {
    if (Object.hasOwn(value, key) && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  for (const key of Object.keys(value)) if (!seen.has(key)) keys.push(key);
  return keys;
}

// A new entry as json.dump writes it. Its timestamp and spend percentages are floats,
// and its rounded standard percentages are ints when whole.
function cacheJson(
  value: unknown,
  windowKeyOrders?: WindowKeyOrders,
  keyOrder?: readonly string[],
): string {
  if (s.isList(value)) return "[" + value.map((v) => cacheJson(v)).join(", ") + "]";
  if (!s.isRecord(value)) return stringifyJsonAscii(value);
  const fields: string[] = [];
  for (const key of orderedKeys(value, keyOrder)) {
    const item = value[key];
    const asFloat =
      key === "fetched_at" ||
      (key === "used_percent" && ["monthly", "daily", "weekly"].includes(String(value.window)));
    let text =
      key === "windows" && s.isList(item) && windowKeyOrders !== undefined
        ? "[" + item.map((w, i) => cacheJson(w, undefined, windowKeyOrders[i])).join(", ") + "]"
        : cacheJson(item, key === "result" ? windowKeyOrders : undefined);
    if (asFloat && finite(item)) text = floatRepr(item);
    else if (key === "used_percent" && finite(item) && Number.isInteger(item))
      text = BigInt(item).toString();
    fields.push(stringifyJsonAscii(key) + ": " + text);
  }
  return "{" + fields.join(", ") + "}";
}

// A missing or unwritable cache is optional. A link can redirect another account's data.
export function checkCachePath(path: string): void {
  const dir = fs.lstatSync(dirname(path), { throwIfNoEntry: false });
  if (!dir) return;
  if (dir.isSymbolicLink()) deferNow("Claude usage cache directory needs Python");
  if (!dir.isDirectory()) return;
  const file = fs.lstatSync(path, { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink !== 1)) deferNow("Claude usage cache needs Python");
}

function write(path: string | undefined, text: () => string): void {
  if (path === undefined) return;
  const dir = dirname(path);
  try {
    checkCachePath(path);
    fs.mkdirSync(dir, { recursive: true });
    replaceFile(dir, basename(path), text());
  } catch {
    // An unwritable cache does not invalidate a quota reading.
  }
}

/** Save a new entry. */
export function saveCache(
  path: string | undefined,
  entry: s.ProbeConfig,
  windowKeyOrders?: WindowKeyOrders,
): void {
  write(path, () => cacheJson(entry, windowKeyOrders));
}

/** Save an entry read before. It keeps the types it was read with. */
export function rewriteCache(path: string | undefined, entry: PyObject): void {
  write(path, () => nestedText(entry, pyDumps));
}

function reflected(value: PyJson, token: string): boolean {
  const pending = [value];
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    if (typeof item === "string" && item.includes(token)) return true;
    if (isList(item)) item.forEach((v) => pending.push(v));
    else if (isDict(item)) item.forEach((v, key) => pending.push(key, v));
  }
  return false;
}
