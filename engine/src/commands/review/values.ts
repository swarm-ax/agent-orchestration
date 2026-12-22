// Python value rules for parsed JSON rows: `==`, `dict[key]` and set membership, and when a ported
// rule must defer to Python instead.
import { types } from "node:util";

import { isMap } from "./projection.ts";
import type { Row } from "./projection.ts";
import { Defer } from "./report-text.ts";

/** A TypeError where the Python rule raises; `python` names its class. `asPython` defers it. */
export class PythonRaises extends TypeError {
  readonly python: string;
  constructor(message: string, python = "TypeError") {
    super(message);
    this.python = python;
  }
}

const scalar = (value: unknown) =>
  value === undefined ? null : typeof value === "boolean" ? Number(value) : value;

/** Python `==` for JSON values (an absent key reads as None): `True == 1`, containers compare deeply. */
export function pyEquals(left: unknown, right: unknown): boolean {
  if (left === right) return true; // as Python's item comparison, which tries identity first
  if (Array.isArray(left) || Array.isArray(right))
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, at) => pyEquals(item, right[at]))
    );
  if (isMap(left) || isMap(right)) {
    if (!isMap(left) || !isMap(right)) return false;
    const keys = Object.keys(left);
    return (
      keys.length === Object.keys(right).length &&
      keys.every((key) => Object.hasOwn(right, key) && pyEquals(left[key], right[key]))
    );
  }
  return scalar(left) === scalar(right);
}

/** `row[key]`: a missing key raises where Python raises KeyError. */
export function need(row: Row, key: string): unknown {
  if (!Object.hasOwn(row, key)) throw new PythonRaises(`missing ${key}`, "KeyError");
  return row[key];
}

/** The set slot of a JSON scalar (`True`, `1` and `1.0` share one); containers are unhashable. */
export function hashKey(value: unknown): string {
  if (typeof value === "string") return `s${value}`;
  const number = scalar(value);
  if (typeof number === "number") return `n${number}`;
  if (number === null) return "none";
  throw new PythonRaises("unhashable value");
}

// The fields whose numbers decide a rule: row ranges, patch ids, depth, classes, truthy flags and
// the coverage errors.
const FIELDS = new Set([
  ..."base head old_base old_head delta_from scope patch_id budget_key lineage_depth".split(" "),
  ..."finding_classes cap_decision resolves _implementer_run errors".split(" "),
]);
const NOT_JSON = { undefined: true, bigint: true, symbol: true, function: true };
const [LOOSE, ROW, EXACT] = [1, 2, 3];

/** Parsed JSON's own slot at `keys[at]`: a map's enumerable string key; a list's index, then length. */
function parsedSlot(value: object, keys: readonly PropertyKey[], at: number, list: boolean) {
  const [key, slot] = [keys[at], Reflect.getOwnPropertyDescriptor(value, keys[at] ?? "")];
  const length = list && at === (value as unknown[]).length;
  const named = length ? key === "length" : list ? key === String(at) : typeof key === "string";
  if (!slot || !named || !(length || slot.enumerable === true)) throw new Defer("not JSON");
  return slot;
}

// Defers all but what JSON.parse yields: null, booleans, finite numbers, strings, dense lists and
// string-keyed maps, at most 100 deep (so no cycle). Unless LOOSE, a number that is -0 or no safe
// int sets `inexact`. A ROW list holds rows, whose FIELDS are EXACT. A mode walks a value once; a
// proxy is never read, and a getter reads as its slot's undefined value.
let inexact = false;
function walk(value: unknown, seen: WeakMap<object, number>, mode: number, depth: number): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Defer("not JSON");
    if (mode !== LOOSE && (!Number.isSafeInteger(value) || Object.is(value, -0))) inexact = true;
  }
  if (Object.hasOwn(NOT_JSON, typeof value) || types.isProxy(value) || depth > 100)
    throw new Defer("not JSON");
  if (typeof value !== "object" || value === null || (seen.get(value) ?? 0) >= mode) return;
  const list = Array.isArray(value);
  const [keys, proto] = [Reflect.ownKeys(value), Object.getPrototypeOf(value) as unknown];
  const plain = list ? proto === Array.prototype : proto === Object.prototype || proto === null;
  if (!plain) throw new Defer("not JSON");
  for (let at = 0; at < keys.length; at++) {
    const field = list || mode !== ROW ? mode : FIELDS.has(keys[at] as string) ? EXACT : LOOSE;
    walk(parsedSlot(value, keys, at, list).value, seen, field, depth + 1);
  }
  seen.set(value, mode);
}

const unread = (): never => {
  throw new Defer("not JSON");
};
// A hook argument (a function, or a map of them) whose hooks defer before they run.
function unhooked(arg: unknown): unknown {
  if (!isMap(arg)) return typeof arg === "function" ? unread : arg;
  return new Proxy(arg, {
    get: (map, key) => (typeof map[key as string] === "function" ? unread : map[key as string]),
  });
}

// A ported rule that defers to Python where Python raises, and unless its first `json` arguments are
// such JSON (an omitted one reads as None), walked as rows before the rule reads them. On inexact
// numbers the rule runs only to name the class Python raises: a hook (git), a value or an error defers.
export function asPython<A extends unknown[], T>(rule: (...args: A) => T, json: number) {
  return (...args: A): T => {
    const given = args.slice(0, json).map((arg) => arg ?? null);
    inexact = false;
    walk(given, new WeakMap(), ROW, -1);
    const found = inexact as boolean; // walk sets it
    const run = found ? (args.map((arg, at) => (at < json ? arg : unhooked(arg))) as A) : args;
    try {
      const value = rule(...run);
      if (!found) return value;
    } catch (error) {
      if (error instanceof PythonRaises) throw new Defer(error.message, { cause: error });
      if (!found) throw error;
    }
    throw new Defer("not JSON");
  };
}
