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

// The row fields whose numbers decide a rule: ranges, patch ids, depth, classes and truthy flags.
const FIELDS = new Set([
  ..."base head old_base old_head delta_from scope patch_id budget_key lineage_depth".split(" "),
  ..."finding_classes cap_decision resolves _implementer_run".split(" "),
]);

// Defers all but parsed JSON whose numbers JS reads as Python does (safe ints but -0; plain maps and
// lists of own data values, no holes; py-json's PyFloat defers). A list hands `fields` to its items.
function walk(value: unknown, fields?: ReadonlySet<string>): void {
  const odd = typeof value === "number" && (!Number.isSafeInteger(value) || Object.is(value, -0));
  // A proxy (or a getter, below) could answer each read differently, so neither is read.
  if (odd || typeof value === "bigint" || types.isProxy(value)) throw new Defer("not parsed JSON");
  if (typeof value !== "object" || value === null) return;
  const list = Array.isArray(value);
  const proto: unknown = Object.getPrototypeOf(value);
  const slots = Object.entries(Object.getOwnPropertyDescriptors(value));
  const plain = list ? proto === Array.prototype : proto === Object.prototype || proto === null;
  const holes = list && slots.length !== value.length + 1;
  if (!plain || holes || slots.some(([, slot]) => !("value" in slot)))
    throw new Defer("a value outside parsed JSON");
  for (const [key, slot] of slots)
    if (list || !fields || fields.has(key)) walk(slot.value, list ? fields : undefined);
}

/**
 * A ported rule that defers to Python unless its inputs are such JSON (rows by their decision fields;
 * `final` is walked as a row), and where Python raises.
 */
export function asPython<A extends unknown[], T>(
  rule: (...args: A) => T,
  inputs: (...args: A) => readonly unknown[],
): (...args: A) => T {
  return (...args) => {
    walk(inputs(...args), FIELDS);
    try {
      return rule(...args);
    } catch (error) {
      if (error instanceof PythonRaises) throw new Defer(error.message);
      throw error;
    }
  };
}
