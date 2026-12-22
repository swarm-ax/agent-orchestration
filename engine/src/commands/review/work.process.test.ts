// A deterministic linear-work tripwire. It counts the work a call does instead of timing it, so CPU
// caches, GC and machine load cannot change the verdict. The counter sees:
// - every read through `counted(input)`: a get, has, key list or descriptor on an input array or
//   plain object, at any depth;
// - every read of an array or object that a counted primitive returns fresh (`Array.from`, `map`,
//   `filter`, `slice`, `concat`, `flat`, `splice`, `split`, `Object.keys`, `values`, `entries` and
//   `fromEntries`, `JSON.parse`), so a hand search over a derived copy counts too;
// - the built-in primitives the ported code loops with, each charged its scanned length: string
//   and array search, slicing, splitting, joining, case mapping, character reads, array, string,
//   map and set iteration, callback methods, map and set lookups, sort (n log2 n), key lists, JSON,
//   UTF-8 decoding, byte search and hashing.
// It is a tripwire, not a proof of linearity. It cannot see:
// - arrays and objects the call builds with literals or spread (`[]`, `[...x]`, `{...x}`), and
//   reads of them;
// - indexed reads of strings and typed arrays (`text[at]`), `+` and template concatenation, `===`;
// - the work inside one regular expression call, backtracking included;
// - loops that call none of the counted primitives.
// The backstops: every shape must count at least `floor` units per element, and one counted call at
// full size must stay under a coarse CPU cap (4 s). A call that passes its work budget is stopped:
// every counted primitive after that throws before it runs, so a quadratic call fails in seconds,
// even through code that catches errors.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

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

type Fn = (this: unknown, ...args: unknown[]) => unknown;
type Cost = (self: unknown, args: unknown[], result: unknown) => number;
const length = (value: unknown): number =>
  typeof value === "string" || Array.isArray(value) || ArrayBuffer.isView(value)
    ? ((value as { length?: number }).length ?? (value as ArrayBufferView).byteLength)
    : 0;
const sizeOf = (value: unknown): number =>
  value instanceof Map || value instanceof Set ? value.size : length(value);
const original = {
  arrayIndexOf: Reflect.get(Array.prototype, "indexOf") as Fn,
  stringIndexOf: Reflect.get(String.prototype, "indexOf") as Fn,
};
/**
 * The elements, characters or bytes an `indexOf`-like search scans: from its start up to the hit,
 * else to the end. A string clamps a negative start to 0; arrays and buffers count it from the end.
 */
function scanned(self: unknown, [needle, from]: unknown[], result: unknown): number {
  const size = length(self);
  const text = typeof self === "string";
  const asked = Math.trunc(Number(from ?? 0)) || 0;
  const start = Math.min(size, Math.max(0, asked < 0 && !text ? size + asked : asked));
  const width = text ? String(needle).length : typeof needle === "number" ? 1 : length(needle);
  const hit =
    typeof result === "number"
      ? result
      : text
        ? original.stringIndexOf.call(self, String(needle), start)
        : original.arrayIndexOf.call(self, needle, start);
  const at = Number(hit);
  return Math.max(0, (at < 0 ? size : at + Math.max(width, 1)) - start);
}
const one: Cost = () => 1;
const own: Cost = (self) => sizeOf(self);
const made: Cost = (_self, _args, result) => length(result);
const ownKeys: Cost = (_self, _args, result) =>
  typeof result === "object" && result !== null ? Reflect.ownKeys(result).length : 0;
type Fresh = (result: unknown) => unknown;
const needle: Cost = (_self, [text]) => String(text).length;

/** Charges `cost` after each call; a fresh result comes back through `fresh` while counting. */
function wrap(holder: object, key: PropertyKey, cost: Cost, fresh?: Fresh): void {
  const method = Reflect.get(holder, key) as Fn;
  Reflect.set(holder, key, function (this: unknown, ...args: unknown[]) {
    stop();
    const result = method.apply(this, args);
    charge(cost(this, args, result));
    return fresh !== undefined && counting ? fresh(result) : result;
  });
}
/** Charges one unit per callback call. */
function wrapCallback(holder: object, key: PropertyKey, fresh?: Fresh): void {
  const method = Reflect.get(holder, key) as Fn;
  Reflect.set(holder, key, function (this: unknown, callback: Fn, ...rest: unknown[]) {
    stop();
    const result = method.call(
      this,
      function (this: unknown, ...args: unknown[]) {
        charge(1);
        return callback.apply(this, args);
      },
      ...rest,
    );
    return fresh !== undefined && counting ? fresh(result) : result;
  });
}

function installText(): void {
  const text = String.prototype as unknown as object;
  for (const key of ["indexOf", "includes"]) wrap(text, key, scanned);
  for (const key of ["lastIndexOf", "join", "replace", "replaceAll", "toLowerCase"])
    wrap(text, key, own);
  wrap(text, "split", own, derived);
  for (const key of ["toUpperCase", "trim", "trimStart", "trimEnd", "normalize", "localeCompare"])
    wrap(text, key, own);
  for (const key of ["slice", "substring", "repeat", "padStart", "padEnd", "concat"])
    wrap(text, key, made);
  for (const key of ["startsWith", "endsWith"]) wrap(text, key, needle);
  for (const key of ["charCodeAt", "codePointAt", "at", "charAt"]) wrap(text, key, one);
}

function installArrays(): void {
  const array = Array.prototype as unknown as object;
  for (const key of ["indexOf", "includes"]) wrap(array, key, scanned);
  for (const key of ["lastIndexOf", "reverse", "fill", "shift", "unshift"]) wrap(array, key, own);
  wrap(array, "splice", own, derived);
  wrap(array, "join", made);
  for (const key of ["slice", "concat", "flat", "toReversed", "toSpliced", "with"])
    wrap(array, key, made, derived);
  const sorted: Cost = (self) => sizeOf(self) * Math.ceil(Math.log2(sizeOf(self) + 1));
  wrap(array, "sort", sorted);
  wrap(array, "toSorted", sorted, derived);
  for (const key of ["find", "findIndex", "findLast", "findLastIndex", "some", "every", "forEach"])
    wrapCallback(array, key);
  for (const key of ["reduce", "reduceRight"]) wrapCallback(array, key);
  for (const key of ["filter", "map", "flatMap"]) wrapCallback(array, key, derived);
  for (const key of ["from", "of"]) wrap(Array, key, made, derived);
}

let installed = false;
function install(): void {
  if (installed) return;
  installed = true;
  installText();
  installArrays();
  for (const holder of [Map.prototype, Set.prototype]) wrapCallback(holder, "forEach");
  for (const sample of [[][Symbol.iterator](), ""[Symbol.iterator](), new Map().values()])
    wrap(Object.getPrototypeOf(sample) as object, "next", one);
  wrap(Object.getPrototypeOf(new Set().values()) as object, "next", one);
  for (const key of ["get", "set", "has", "delete"]) wrap(Map.prototype, key, one);
  for (const key of ["add", "has", "delete"]) wrap(Set.prototype, key, one);
  for (const key of ["keys", "values", "entries"]) wrap(Object, key, made, derived);
  wrap(Object, "fromEntries", ownKeys, derived);
  wrap(JSON, "stringify", made);
  wrap(JSON, "parse", (_self, [input]) => length(input), counted);
  wrap(TextDecoder.prototype, "decode", (_self, [input]) => length(input));
  wrap(Uint8Array.prototype, "indexOf", scanned);
  const buffer = Reflect.getPrototypeOf(Buffer.alloc(0)) as object;
  for (const key of ["indexOf", "includes"]) wrap(buffer, key, scanned);
  for (const key of ["equals", "toString"]) wrap(buffer, key, own);
  wrap(Object.getPrototypeOf(createHash("sha256")) as object, "update", (_self, [input]) =>
    length(input),
  );
}

const proxies = new WeakMap<object, object>();
const plain = (value: object) =>
  Array.isArray(value) || [Object.prototype, null].includes(Reflect.getPrototypeOf(value));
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
  install();
  [units, budget, counting] = [0, limit, true];
  const started = process.cpuUsage();
  try {
    call();
  } catch (error) {
    if (units <= limit) throw error;
  } finally {
    counting = false;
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
export const SPREAD = 256;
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
