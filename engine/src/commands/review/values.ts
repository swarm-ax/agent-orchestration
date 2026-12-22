// Python value rules for parsed JSON rows: `==`, `dict[key]` and set membership, and when a ported
// rule must defer to Python instead.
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
const DECISION_FIELDS =
  "base head old_base old_head delta_from scope patch_id budget_key lineage_depth finding_classes cap_decision resolves _implementer_run".split(
    " ",
  );

/** Defers a number JS cannot read as Python does, in lists and maps too: only safe ints but -0 pass. */
function exact(value: unknown): void {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || Object.is(value, -0))
      throw new Defer("a float, a non-finite number or an integer past 2**53");
  } else if (Array.isArray(value)) for (const item of value) exact(item);
  else if (typeof value === "object" && value !== null) {
    const proto: unknown = Object.getPrototypeOf(value);
    // A reader that keeps floats apart (py-json's PyFloat) lets `1.0` defer here.
    if (proto !== Object.prototype && proto !== null)
      throw new Defer("a value outside parsed JSON");
    for (const item of Object.values(value)) exact(item);
  }
}

/**
 * A ported rule that defers to Python when a decision field of an input row (or an input that is not
 * a row) holds a number JS cannot read as Python does, and where Python raises.
 */
export function asPython<A extends unknown[], T>(
  rule: (...args: A) => T,
  inputs: (...args: A) => readonly (readonly unknown[])[],
): (...args: A) => T {
  return (...args) => {
    for (const list of inputs(...args))
      for (const input of list)
        if (isMap(input) && Object.getPrototypeOf(input) === Object.prototype)
          for (const key of DECISION_FIELDS) exact(input[key]);
        else exact(input);
    try {
      return rule(...args);
    } catch (error) {
      if (error instanceof PythonRaises) throw new Defer(error.message);
      throw error;
    }
  };
}
