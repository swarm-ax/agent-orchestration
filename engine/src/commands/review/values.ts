// Python value rules for parsed JSON rows: `==`, `dict[key]` and set membership.
import { isMap } from "./projection.ts";
import type { Row } from "./projection.ts";

/** A TypeError where the Python rule raises; `python` names its class. `asPython` (python-rule.ts) defers it. */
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
