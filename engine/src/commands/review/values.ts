// Python value rules for parsed JSON rows: `==`, `dict[key]` and set membership, and when a ported
// rule must defer to Python instead.
import { types } from "node:util";

import { isMap } from "./projection.ts";
import type { Row } from "./projection.ts";
import { Defer } from "./report-text.ts";

/** A TypeError where the Python rule raises (KeyError or TypeError); `asPython` defers it. */
export class PythonRaises extends TypeError {}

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
  if (!Object.hasOwn(row, key)) throw new PythonRaises(`missing ${key}`);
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

// The fields whose numbers or shape decide a rule, each walked in full: row ranges, patch ids, depth,
// classes and truthy flags, the coverage errors and the policy's Review-options.
const FIELDS = new Set([
  ..."base head old_base old_head delta_from scope patch_id budget_key lineage_depth".split(" "),
  ..."finding_classes cap_decision resolves _implementer_run errors Review-options".split(" "),
]);
const NOT_JSON = { bigint: true, symbol: true, function: true };

/** Parsed JSON's own slot at `keys[at]`: a map's enumerable string key; a list's index, then length. */
function parsedSlot(value: object, keys: readonly PropertyKey[], at: number, list: boolean) {
  const [key, slot] = [keys[at], Reflect.getOwnPropertyDescriptor(value, keys[at] ?? "")];
  const length = list && at === (value as unknown[]).length;
  const named = length ? key === "length" : list ? key === String(at) : typeof key === "string";
  if (!slot || !("value" in slot) || !named || !(length || slot.enumerable === true))
    throw new Defer("not JSON");
  return slot;
}

// Defers all but parsed JSON whose numbers JS reads as Python does (safe ints but -0; py-json's
// PyFloat defers). A map is walked by `fields`, which a list hands to its items; a value already
// walked by as many fields is not walked again.
function walk(value: unknown, seen: WeakMap<object, boolean>, fields?: ReadonlySet<string>) {
  const odd = typeof value === "number" && (!Number.isSafeInteger(value) || Object.is(value, -0));
  // A proxy (or a getter, below) could answer each read differently, so neither is read.
  if (odd || Object.hasOwn(NOT_JSON, typeof value) || types.isProxy(value))
    throw new Defer("not JSON");
  if (typeof value !== "object" || value === null || seen.get(value) === true) return;
  if (fields && seen.has(value)) return;
  seen.set(value, !fields);
  const list = Array.isArray(value);
  const [keys, proto] = [Reflect.ownKeys(value), Object.getPrototypeOf(value) as unknown];
  const plain = list ? proto === Array.prototype : proto === Object.prototype || proto === null;
  if (!plain) throw new Defer("not JSON");
  for (let at = 0; at < keys.length; at++) {
    const slot = parsedSlot(value, keys, at, list);
    if (list || !fields || fields.has(keys[at] as string))
      walk(slot.value, seen, list ? fields : undefined);
  }
}

// A ported rule that defers to Python where Python raises, and unless its first `json` arguments are
// such JSON, walked before the rule reads them: maps (rows, `final` and options) by decision fields.
export function asPython<A extends unknown[], T>(rule: (...args: A) => T, json: number) {
  return (...args: A): T => {
    const seen = new WeakMap<object, boolean>();
    for (let at = 0; at < json; at++) walk(args[at], seen, FIELDS);
    try {
      return rule(...args);
    } catch (error) {
      if (error instanceof PythonRaises) throw new Defer(error.message);
      throw error;
    }
  };
}
