// The Python operations orch_landing applies to decoded GitHub JSON: a subscript raises what
// Python raises, and `str()`, truthiness and `sorted` agree with Python. What only Python's repr
// would decide defers.
import { isAscii } from "../../../commands-dispatch/pycompat.ts";
import { pyRepr } from "../../../core/policy-text.ts";
import { Defer } from "../../review/report-text.ts";
import { PyKeyError, PyTypeError } from "./errors.ts";
import { floatRepr, isDict, isList, PyFloat } from "./py-json.ts";
import type { PyJson } from "./py-json.ts";

/** A decoded value, or `undefined` for the `None` a `.get` returns. */
type Value = PyJson | undefined;

/** `value[key]` for a literal key: `KeyError` when a dict lacks it, `TypeError` on any other value. */
export function at(value: Value, key: string): PyJson {
  if (!isDict(value)) throw new PyTypeError("only a dict takes a str subscript");
  const found = value.get(key);
  if (found === undefined) throw new PyKeyError(pyRepr(key));
  return found;
}

/** Python truthiness. */
export function pyTruthy(value: Value): boolean {
  if (value instanceof PyFloat) return value.value !== 0;
  if (isList(value)) return value.length > 0;
  if (isDict(value)) return value.size > 0;
  return value !== undefined && value !== null && value !== false && value !== 0 && value !== "";
}

/** `str(value)` (an f-string field) for a scalar; a list or dict defers to Python's repr. A JS
 * number stands for a Python int, so one past the safe range (or not whole) defers. */
export function pyStr(value: Value): string {
  if (value === undefined || value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Defer("Python's int keeps digits a JS number lost");
    return String(value);
  }
  if (value instanceof PyFloat) return floatRepr(value.value);
  throw new Defer("Python's repr decides how this JSON container prints");
}

/** `repr(key)` of a scalar a dict lookup missed, as `KeyError` prints it. */
export function keyRepr(value: Value): string {
  if (typeof value !== "string") return pyStr(value);
  if (!isAscii(value)) throw new Defer("Python's repr decides how this key prints");
  return pyRepr(value);
}

/** Python's `str` order for texts without surrogates (code unit order is code point order). */
export const byCodePoint = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;
