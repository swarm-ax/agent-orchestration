// The Python operations orch_landing applies to decoded GitHub JSON: a subscript or `.get` raises
// what Python raises, and `str()`, `==`, `in`, truthiness and `sorted` agree with Python.
import { pyRepr } from "../../../core/policy-text.ts";
import { PyAttributeError, PyKeyError, PyTypeError, PyValueError } from "./errors.ts";
import { isDict, isList, PyFloat, PyInt } from "./py-json.ts";
import type { PyJson } from "./py-json.ts";
import { reprJson } from "./py-repr.ts";
export { pyStr } from "./py-repr.ts";

/** A decoded value, or `undefined` for the `None` a `.get` returns. */
type Value = PyJson | undefined;

/** `value[key]` for a literal key: `KeyError` when a dict lacks it, `TypeError` on any other value. */
export function at(value: Value, key: string): PyJson {
  if (!isDict(value)) throw new PyTypeError("only a dict takes a str subscript");
  const found = value.get(key);
  if (found === undefined) throw new PyKeyError(pyRepr(key));
  return found;
}

/** `value.get(key)`: `AttributeError` on anything but a dict. */
export function dictGet(value: Value, key: string): Value {
  if (!isDict(value)) throw new PyAttributeError("object has no attribute 'get'");
  return value.get(key);
}

/** `for x in value`: a list's items, a str's characters or a dict's keys, else `TypeError`. */
export function iterate(value: Value): readonly PyJson[] {
  if (isList(value)) return value;
  if (typeof value === "string") return Array.from(value).map((s): PyJson => s);
  if (isDict(value)) return [...value.keys()].map((s): PyJson => s);
  throw new PyTypeError("object is not iterable");
}

/** Python truthiness. */
export function pyTruthy(value: Value): boolean {
  if (value instanceof PyFloat) return value.value !== 0;
  if (isList(value)) return value.length > 0;
  if (isDict(value)) return value.size > 0;
  return value !== undefined && value !== null && value !== false && value !== 0 && value !== "";
}

/** A missing dict key as KeyError prints it. */
export const keyRepr = reprJson;

/** Python compares Unicode code points, including lone surrogates. */
export function byCodePoint(left: string, right: string): number {
  let index = 0;
  while (index < left.length && index < right.length) {
    const a = left.codePointAt(index) ?? 0;
    const b = right.codePointAt(index) ?? 0;
    if (a !== b) return a - b;
    index += a > 0xffff ? 2 : 1;
  }
  return left.length - right.length;
}

const numeric = (value: Value): number | undefined =>
  typeof value === "boolean" || typeof value === "number"
    ? Number(value)
    : value instanceof PyFloat
      ? value.value
      : undefined;

/** `big == other`: an int past 2**53 equals only the same int or a float of exactly its value. */
const bigEq = (big: PyInt, other: Value): boolean =>
  other instanceof PyFloat
    ? Number.isInteger(other.value) && BigInt(other.value) === big.value
    : other instanceof PyInt && other.value === big.value;

/** `left == right`: `True == 1 == 1.0`; lists and dicts compare their items. */
export function pyEq(left: Value, right: Value): boolean {
  if (isList(left) && isList(right))
    return (
      left.length === right.length && left.every((item, index) => sameItem(item, right[index]))
    );
  if (isDict(left) && isDict(right))
    return (
      left.size === right.size &&
      [...left].every(([key, item]) => right.has(key) && sameItem(item, right.get(key)))
    );
  if (left instanceof PyInt) return bigEq(left, right);
  if (right instanceof PyInt) return bigEq(right, left);
  const number = numeric(left);
  if (number !== undefined || numeric(right) !== undefined) return number === numeric(right);
  return (left ?? null) === (right ?? null);
}

const isNanFloat = (value: Value): boolean => value instanceof PyFloat && Number.isNaN(value.value);

/** `left == right` where Python compares items (of a tuple, list, dict or set), lists and dicts
 * item by item: identity comes first, and `json.loads` returns one NaN object, so a decoded NaN
 * equals another. */
export function sameItem(left: Value, right: Value): boolean {
  if (isNanFloat(left) && isNanFloat(right)) return true;
  return pyEq(left, right);
}

/** `value in seen`, for the values a set holds; a list or dict is unhashable. */
export function seenIn(value: Value, seen: readonly PyJson[]): boolean {
  if (isList(value) || isDict(value)) throw new PyTypeError("unhashable type");
  return seen.some((earlier) => sameItem(earlier, value));
}

/** A page's next cursor: one that is empty or `in cursors` raises `invalid`, else it joins them. */
export function nextCursor(cursor: Value, cursors: PyJson[], invalid: string): PyJson {
  const next = cursor ?? null;
  if (!pyTruthy(next) || seenIn(next, cursors)) throw new PyValueError(invalid);
  cursors.push(next);
  return next;
}

export const textAbove = (left: string, right: string): boolean => byCodePoint(left, right) > 0;

export const sortedText = (texts: Iterable<string>): string[] => [...texts].sort(byCodePoint);
