// A deterministic linear-work tripwire for the production functions below, not a proof; every
// primitive not listed is uncovered. It counts the work a call does instead of timing it, so CPU
// caches, GC and machine load cannot change the verdict.
//
// The production functions (B4a-B4e1): reviewTurn, movedReview, historical, rebaseReviewRange,
// pyEquals, numberedRounds, runKey, projectedCounts, checkResolutions, parseReviewReport,
// annotateRound, checkDivergence, hasFullCoverage, recordPatch, checkFinalReview,
// validateNewRound, recordedRef and bindStaged.
//
// Each listed primitive is charged what it visits or builds, worked out from its arguments and
// result or while it runs, never by running a getter or proxy trap of what it reads a second time:
// - reads through `counted(input)`, at any depth: a get, has, key list or descriptor;
// - reads of the fresh arrays and objects that `Array.from`, array `slice`, `concat`, `splice`,
//   `map`, `filter` and `flatMap`, string `split` and `Object.keys`, `values`, `entries` and
//   `fromEntries` return;
// - string `indexOf`, `includes`, `lastIndexOf`, `startsWith`, `endsWith`, `split`, `replace` and
//   `replaceAll`, `toLowerCase`, `slice`, `concat`, `at`, `charCodeAt`, `codePointAt`, and
//   `String.fromCharCode`;
// - array `indexOf`, `includes`, `lastIndexOf`, `slice`, `concat`, `join`, `splice`, `sort`, `at`,
//   `Array.from`, and `map`, `filter`, `flatMap`, `forEach`, `reduce`, `some`, `every`,
//   `find`, `findIndex` and `findLast` with the holes they skip;
// - `next` of array, string, map and set iterators (for-of, spread and their `keys`, `values` and
//   `entries`), map `get`, `set`, `has`, `delete`, set `add`, `has`, `delete`, and `forEach` on both;
// - `Object.keys`, `values`, `entries` and `fromEntries`;
// - `TextDecoder` `decode`, and `indexOf` on Uint8Array and Buffer (Buffer `includes` calls it).
// A call that throws is charged what it visited first.
//
// Uncovered, among others: what the call builds with literals, spread, `Object.assign` or `apply`,
// and reads of it; indexed reads of strings and typed arrays; `+`, template concatenation and
// `===`; regular expressions, as a pattern of `replace`, `replaceAll` or `split` too; JSON,
// structured clones, set algebra, `flat`, `fill`, `copyWithin`, other
// iterators and generators; loops that call none of the listed primitives.
//
// While `work` counts, `util.types.isProxy` answers false for the counter's own proxies, so a guard
// that defers proxies (asPython) walks them as the values they forward to; any other proxy is still
// one, and nothing changes outside `work`.
//
// The backstops: every shape must count at least `floor` units per element, and one counted call at
// full size must stay under a coarse CPU cap (4 s). A call that passes its work budget is stopped:
// every counted primitive after that throws before it runs, so a quadratic call fails in seconds,
// even through code that catches errors.
import assert from "node:assert/strict";
import { types } from "node:util";

const { isProxy } = types;

let counting = false;
let units = 0;
let budget = Infinity;
const stop = (): void => {
  if (counting && units > budget)
    throw new RangeError(`over the budget of ${budget} counted units`);
};
const charge = (count: number): void => {
  if (counting) units += count;
  stop();
};
/** `read()` with counting paused, so working out a charge never charges. */
function quietly(read: () => number): number {
  const was = counting;
  counting = false;
  try {
    return read();
  } finally {
    counting = was;
  }
}

type Fn = (this: unknown, ...args: unknown[]) => unknown;
type Cost = (self: unknown, args: unknown[], result: unknown) => number;
/**
 * The length or size of `value`, read without running its code: a counted proxy measures the object
 * behind it, any other proxy 0.
 */
function size(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (typeof value !== "object" || value === null) return 0;
  if (isProxy(value)) {
    const target = behind.get(value);
    return target === undefined ? 0 : size(target);
  }
  if (Array.isArray(value)) return value.length;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value.byteLength;
  return value instanceof Map || value instanceof Set ? value.size : 0;
}
/** The own keys of `value`, or its length if that is more, listed without running its code. */
function keysOf(value: unknown): number {
  const target = isProxy(value) ? behind.get(value as object) : value;
  if (typeof target !== "object" || target === null) return size(target);
  return Math.max(Reflect.ownKeys(target).length, size(target));
}
/** An integer argument as the call converts it, without running code: an object counts as `empty`. */
function integer(value: unknown, empty: number): number {
  if (value === undefined || (typeof value === "object" && value !== null)) return empty;
  const number = Number(value);
  return Number.isNaN(number) ? 0 : Math.trunc(number);
}
/** Where a search from `from` starts in `count` items: strings clamp a negative start to 0. */
const start = (from: unknown, count: number, text: boolean): number => {
  const asked = integer(from, 0);
  return Math.min(count, Math.max(0, asked < 0 && !text ? count + asked : asked));
};
const original = {
  arrayIncludes: Reflect.get(Array.prototype, "includes") as Fn,
  stringIncludes: Reflect.get(String.prototype, "includes") as Fn,
  stringIndexOf: Reflect.get(String.prototype, "indexOf") as Fn,
};
/** The items, characters or bytes an `indexOf` scans: from its start to the hit, else the end. */
const scanned: Cost = (self, [needle, from], result) => {
  const count = size(self);
  const first = start(from, count, typeof self === "string");
  const width = typeof needle === "string" ? needle.length : 1;
  const at = typeof result === "number" ? result : -1;
  return Math.max(1, (at < 0 ? count : at + Math.max(width, 1)) - first);
};
/** The items a `lastIndexOf` scans: from its start down to the hit, else to the first item. */
const scannedBack: Cost = (self, [needle, from], result) => {
  const count = size(self);
  const text = typeof self === "string";
  // A string search from NaN, or from no position, starts at the end.
  const fromEnd = text && typeof from !== "object" && Number.isNaN(Number(from));
  const asked = fromEnd ? count : integer(from, count);
  const first = text
    ? Math.min(Math.max(asked, 0), count)
    : Math.min(asked < 0 ? count + asked : asked, count - 1);
  const at = typeof result === "number" ? result : -1;
  const width = text && typeof needle === "string" ? needle.length : 1;
  return Math.max(1, first - at + (at < 0 ? 0 : width));
};
/** Array `includes` as the specification runs it, reading each item once, charged what it reads. */
function includes(this: unknown, needle: unknown, from?: unknown): boolean {
  if (this === null || this === undefined)
    throw new TypeError("Array.prototype.includes called on null or undefined");
  stop();
  const list = Object(this) as ArrayLike<unknown>;
  const count = Math.min(Math.max(Math.trunc(Number(list.length)) || 0, 0), 2 ** 53 - 1);
  if (count === 0) return false;
  const asked = Math.trunc(Number(from)) || 0;
  let at = asked < 0 ? Math.max(count + asked, 0) : asked;
  const first = at;
  try {
    for (; at < count; at++) {
      const item = list[at];
      if (item === needle || (Number.isNaN(item) && Number.isNaN(needle))) return true;
    }
    return false;
  } finally {
    charge(Math.max(1, Math.min(at + 1, count) - first));
  }
}
/** String `includes` through the counted `indexOf`; an object needle goes to the native one. */
function textIncludes(this: unknown, needle: unknown, from?: unknown): boolean {
  if (typeof needle === "object" && needle !== null) {
    stop();
    const found = original.stringIncludes.call(this, needle, from);
    charge(size(this));
    return found as boolean;
  }
  return String.prototype.indexOf.call(this, needle as string, from as number) !== -1;
}
const one: Cost = () => 1;
const made: Cost = (_self, _args, result) => size(result);
const both: Cost = (self, _args, result) => Math.max(size(self), size(result));
const keyed: Cost = (_self, [input], result) => Math.max(keysOf(input), size(result));
/** A needle is compared only when it fits in `room` characters; else its length rejects it. */
const fit = (needle: unknown, room: number): number =>
  typeof needle === "string" && needle.length <= room ? Math.max(1, needle.length) : 1;
const clamped = (at: number, count: number) => Math.min(Math.max(at, 0), count);
const prefix: Cost = (self, [needle, position]) =>
  fit(needle, size(self) - clamped(integer(position, 0), size(self)));
const suffix: Cost = (self, [needle, position]) =>
  fit(needle, clamped(integer(position, size(self)), size(self)));
/** What a splice moves: the items it removes and adds, and the tail when their counts differ. */
const spliced: Cost = (self, args, result) => {
  const [removed, added] = [size(result), Math.max(0, args.length - 2)];
  const before = size(self) + removed - added;
  const tail = Math.max(0, before - start(args[0], before, false) - removed);
  return Math.max(1, removed + added + (removed === added ? 0 : tail));
};
/** A split scans the whole string; with a limit, only the parts it returns and their separators. */
const parts: Cost = (self, [separator, limit], result) => {
  if (!Array.isArray(result)) return size(self);
  if (limit === undefined) return Math.max(size(self), result.length);
  const width = typeof separator === "string" ? separator.length : 1;
  let total = result.length * Math.max(width, 1);
  for (let at = 0; at < result.length; at++) total += size(result[at]);
  return total;
};
/** A replace with a string pattern scans to the first match, then adds the replacement. */
const replaced: Cost = (self, [pattern, replacement]) => {
  if (typeof self !== "string" || typeof pattern !== "string") return 1;
  const at = original.stringIndexOf.call(self, pattern) as number;
  const added = typeof replacement === "string" ? replacement.length : 0;
  return Math.max(1, (at < 0 ? self.length : at + pattern.length) + added);
};
type Fresh = (result: unknown) => unknown;

/** Charges `cost` after each call, or what it visited if it throws; a fresh result comes back counted. */
function wrap(holder: object, key: PropertyKey, cost: Cost, fresh?: Fresh): void {
  const method = Reflect.get(holder, key) as Fn;
  Reflect.set(holder, key, function (this: unknown, ...args: unknown[]) {
    stop();
    let result: unknown;
    try {
      result = method.apply(this, args);
    } catch (error) {
      if (counting) charge(quietly(() => cost(this, args, undefined)));
      throw error;
    }
    if (!counting) return result;
    charge(quietly(() => cost(this, args, result)));
    return fresh === undefined ? result : fresh(result);
  });
}
/** The items a callback method visits, given its result and the items up to its last callback. */
type Extent = (self: unknown, result: unknown, reached: number) => number;
const all: Extent = (self) => size(self);
const until =
  (early: boolean): Extent =>
  (self, result, reached) =>
    result === early ? reached : size(self);
type Callbacks = { readonly index?: number; readonly built?: boolean; readonly fresh?: Fresh };
/**
 * Charges one unit per callback and, with `built`, the length of each array it returns; then the
 * items it visited without calling back, the holes it skipped, up to where it stopped or threw.
 */
function wrapCallback(
  holder: object,
  key: PropertyKey,
  extent?: Extent,
  how: Callbacks = {},
): void {
  const { index = 1, built = false, fresh } = how;
  const method = Reflect.get(holder, key) as Fn;
  Reflect.set(holder, key, function (this: unknown, callback: unknown, ...rest: unknown[]) {
    if (typeof callback !== "function") return method.call(this, callback, ...rest);
    stop();
    let [calls, reached] = [0, 0];
    const tallied = function (this: unknown, ...args: unknown[]) {
      charge(1);
      calls++;
      const at = args[index];
      if (typeof at === "number") reached = at + 1;
      const value: unknown = (callback as Fn).apply(this, args);
      if (built) charge(quietly(() => size(value)));
      return value;
    };
    let result: unknown;
    try {
      result = method.call(this, tallied, ...rest);
    } catch (error) {
      if (counting && extent !== undefined) charge(Math.max(0, reached - calls));
      throw error;
    }
    if (!counting) return result;
    if (extent !== undefined)
      charge(Math.max(0, quietly(() => extent(this, result, reached)) - calls));
    return fresh === undefined ? result : fresh(result);
  });
}

function installText(): void {
  const text = String.prototype as unknown as object;
  Reflect.set(text, "includes", textIncludes);
  wrap(text, "indexOf", scanned);
  wrap(text, "lastIndexOf", scannedBack);
  wrap(text, "startsWith", prefix);
  wrap(text, "endsWith", suffix);
  wrap(text, "split", parts, derived);
  wrap(text, "replace", replaced);
  for (const key of ["replaceAll", "toLowerCase"]) wrap(text, key, both);
  for (const key of ["slice", "concat", "at", "charCodeAt", "codePointAt"]) wrap(text, key, one);
  wrap(String, "fromCharCode", (_self, args) => args.length);
}

function installArrays(): void {
  const array = Array.prototype as unknown as object;
  Reflect.set(array, "includes", includes);
  wrap(array, "indexOf", scanned);
  wrap(array, "lastIndexOf", scannedBack);
  for (const key of ["slice", "concat"]) wrap(array, key, made, derived);
  wrap(array, "splice", spliced, derived);
  wrap(array, "join", both);
  wrap(array, "sort", (self) => size(self) * Math.ceil(Math.log2(size(self) + 1)));
  wrap(array, "at", one);
  for (const key of ["find", "findIndex", "findLast"]) wrapCallback(array, key);
  for (const key of ["forEach", "some", "every"])
    wrapCallback(array, key, key === "forEach" ? all : until(key === "some"));
  wrapCallback(array, "reduce", all, { index: 2 });
  for (const key of ["map", "filter"]) wrapCallback(array, key, all, { fresh: derived });
  wrapCallback(array, "flatMap", all, { built: true, fresh: derived });
  installFrom();
}

/** `Array.from`, charging each map callback as it runs, so one that throws keeps what it ran. */
function installFrom(): void {
  const from = Reflect.get(Array, "from") as Fn;
  Reflect.set(Array, "from", function (this: unknown, items: unknown, ...rest: unknown[]) {
    stop();
    const [map] = rest;
    let calls = 0;
    if (typeof map === "function")
      rest[0] = function (this: unknown, ...args: unknown[]) {
        charge(1);
        calls++;
        return (map as Fn).apply(this, args);
      };
    const result = from.call(this, items, ...rest);
    if (!counting) return result;
    charge(quietly(() => Math.max(0, size(result) - calls)));
    return derived(result);
  });
}

let installed = false;
function install(): void {
  if (installed) return;
  installed = true;
  installText();
  installArrays();
  for (const sample of [[].values(), ""[Symbol.iterator](), new Map().values(), new Set().values()])
    // oxlint-disable-next-line prototype/compare-directly -- This Node-only fixture instruments the builtin iterator methods.
    wrap(Object.getPrototypeOf(sample) as object, "next", one);
  for (const key of ["get", "set", "has", "delete"]) wrap(Map.prototype, key, one);
  for (const key of ["add", "has", "delete"]) wrap(Set.prototype, key, one);
  for (const holder of [Map.prototype, Set.prototype]) wrapCallback(holder, "forEach");
  for (const key of ["keys", "values", "entries"]) wrap(Object, key, keyed, derived);
  wrap(Object, "fromEntries", (_self, _args, result) => keysOf(result), derived);
  wrap(TextDecoder.prototype, "decode", (_self, [input]) => size(input));
  wrap(Uint8Array.prototype, "indexOf", scanned);
  wrap(Buffer.prototype as object, "indexOf", scanned);
}

const proxies = new WeakMap<object, object>();
const behind = new WeakMap<object, object>();
const plain = (value: object) =>
  Array.isArray(value) ||
  Reflect.getPrototypeOf(value) === Object.prototype ||
  Reflect.getPrototypeOf(value) === null;
/** A proxy that counts each read of `value`; a deep one also counts reads of what it holds. */
function counter<T extends object>(value: T, deep: boolean): T {
  const known = proxies.get(value);
  if (known !== undefined) return known as T;
  const proxy = new Proxy(value, {
    get(target, key, receiver) {
      charge(1);
      const found: unknown = Reflect.get(target, key, receiver);
      return deep ? counted(found) : found;
    },
    has(target, key) {
      charge(1);
      return Reflect.has(target, key);
    },
    ownKeys(target) {
      const keys = Reflect.ownKeys(target);
      charge(keys.length);
      return keys;
    },
    getOwnPropertyDescriptor(target, key) {
      charge(1);
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  proxies.set(value, proxy);
  proxies.set(proxy, proxy);
  behind.set(proxy, value);
  return proxy;
}
/** `value` with every read of it, or of an array or plain object inside it, counted. */
export function counted<T>(value: T): T {
  if (typeof value !== "object" || value === null || !plain(value)) return value;
  return counter(value, true);
}
/** A fresh copy whose own reads count; what it holds stays as it was, so identities hold. */
function derived(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !plain(value)) return value;
  return counter(value, false);
}

/** A named input shape: `make(n)` builds the input of size `n` and returns the call. */
export type Shape = readonly [
  name: string,
  make: (n: number) => () => unknown,
  n: number,
  /** The least counted units per element at size `n`; 0 for a call meant to take constant work. */
  floor?: number,
];

/** The counted units and the CPU milliseconds of one call, stopped once it passes `limit` units. */
export function work(
  call: () => unknown,
  limit = Infinity,
): { readonly units: number; readonly ms: number; readonly stopped: boolean } {
  if (counting) throw new Error("work does not nest: count the outer call only");
  install();
  Reflect.set(types, "isProxy", (value: unknown) => !behind.has(value as object) && isProxy(value));
  [units, budget, counting] = [0, limit, true];
  const started = process.cpuUsage();
  try {
    call();
  } catch (error) {
    if (units <= limit) throw error;
  } finally {
    counting = false;
    Reflect.set(types, "isProxy", isProxy);
  }
  const { user, system } = process.cpuUsage(started);
  return { units, ms: (user + system) / 1000, stopped: units > limit };
}

// Linear work grows 4x from n/4 to n, n log n about 4.6x at n = 2^16, n^1.5 8x and n^2 16x. The
// work at a size is its count minus the count at n/256, which cancels fixed per-call work exactly.
/** At most 1.5 times linear growth from n/4 to n. */
export const RATIO = 6;
/**
 * The call at n/4 may count this many times the units at n/256, or this many units per element:
 * 4 times linear (64x) and twice n log n at n = 2^14 (128x), while n^2 (4096x) stops at 1/16.
 */
const SPREAD = 256;
/** A coarse guard for pathological machines: one counted call at size n may take this much CPU. */
const CAP_MS = 4000;

/**
 * Each shape's counted work grows at most 1.5 times linearly from n/4 to n (see RATIO). The call at
 * n/4 stops past its SPREAD budget, and the call at n as soon as its count fails RATIO.
 */
export function assertLinear(
  shapes: readonly Shape[],
  { capMs = CAP_MS }: { readonly capMs?: number } = {},
): void {
  for (const [name, make, n, floor = 1] of shapes) {
    const [tiny, quarter] = [Math.max(1, Math.floor(n / 256)), Math.floor(n / 4)];
    const base = work(make(tiny));
    const limit = SPREAD * Math.max(base.units, quarter);
    const small = work(make(quarter), limit);
    const spread = `${SPREAD}x the ${base.units} at ${tiny}, or ${SPREAD} per element`;
    assert.ok(
      !small.stopped,
      `${name}: over ${limit} units of work at ${quarter} (limit ${spread})`,
    );
    const low = small.units - base.units;
    const large = work(make(n), base.units + RATIO * low);
    const high = large.units - base.units;
    const stopped = large.stopped ? " before it was stopped" : "";
    const shown = `${name}: ${high} units of work at ${n}${stopped}, ${low} at ${quarter}`;
    const growth = large.stopped ? `more than ${RATIO}` : (high / low).toFixed(1);
    assert.ok(high <= RATIO * low, `${shown}: grew ${growth}x (limit ${RATIO}x)`);
    assert.ok(large.units >= floor * n, `${shown}: under ${floor} counted unit per element`);
    assert.ok(large.ms < capMs, `${shown}: one call took ${Math.round(large.ms)} ms of CPU`);
  }
}
