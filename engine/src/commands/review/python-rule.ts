// When a ported rule must defer to Python instead. Apart from `values.ts`: the native build cannot
// lower these hooks, and the rules that only compare values are built natively.
import { types } from "node:util";

import { PyFloat, PyInt } from "../landing/forge/py-json.ts";
import { Defer } from "./report-text.ts";
import { PythonRaises } from "./values.ts";

// The fields whose numbers decide a rule: row ranges, patch ids, depth, classes, truthy flags and
// the coverage errors.
const FIELDS = new Set([
  ..."base head old_base old_head delta_from scope patch_id budget_key lineage_depth".split(" "),
  ..."finding_classes cap_decision resolves _implementer_run errors".split(" "),
]);
const NOT_JSON = { undefined: true, symbol: true, function: true };
const [LOOSE, ROW, EXACT] = [1, 2, 3];

/** Parsed JSON's own slot value at `keys[at]`: a map's enumerable string key; a list's index, then length. */
function parsedSlot(
  value: object,
  keys: readonly (string | symbol)[],
  at: number,
  list: boolean,
): unknown {
  const [key, slot] = [keys[at], Reflect.getOwnPropertyDescriptor(value, keys[at] ?? "")];
  const length = list && at === (value as unknown[]).length;
  const named = length ? key === "length" : list ? key === String(at) : typeof key === "string";
  if (!slot || !named || !(length || slot.enumerable === true))
    throw new TypeError("expected a JSON data property");
  return slot.value;
}

function checkJsonValue(value: unknown, depth: number): void {
  if (Object.hasOwn(NOT_JSON, typeof value) || types.isProxy(value))
    throw new TypeError("expected a parsed JSON value");
  // Only compare immediate prototype identities. An inherited proxy must never see a trap.
  if (
    depth > 100 ||
    typeof value === "bigint" ||
    (typeof value === "object" &&
      value !== null &&
      (Object.getPrototypeOf(value) === PyFloat.prototype ||
        Object.getPrototypeOf(value) === PyInt.prototype))
  )
    throw new Defer("not JSON");
}

// Rejects runtime objects outside JSON. Accepts null, booleans, finite numbers, strings, dense lists and
// string-keyed maps, at most 100 deep (so no cycle). Unless LOOSE, a number that is -0 or no safe
// int sets `inexact`. A ROW list holds rows, whose FIELDS are EXACT. A mode walks a value once; a
// proxy is never read, and a getter reads as its slot's undefined value.
let inexact = false;
function walk(value: unknown, seen: Map<object, number>, mode: number, depth: number): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Defer("not JSON");
    if (mode !== LOOSE && (!Number.isSafeInteger(value) || Object.is(value, -0))) inexact = true;
  }
  checkJsonValue(value, depth);
  if (typeof value !== "object" || value === null || (seen.get(value) ?? 0) >= mode) return;
  const list = Array.isArray(value);
  const keys = Reflect.ownKeys(value);
  const plain = list
    ? Object.getPrototypeOf(value) === Array.prototype
    : Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null;
  if (!plain) throw new TypeError("expected a JSON list or map");
  for (let at = 0; at < keys.length; at++) {
    const field = list || mode !== ROW ? mode : FIELDS.has(keys[at] as string) ? EXACT : LOOSE;
    walk(parsedSlot(value, keys, at, list), seen, field, depth + 1);
  }
  seen.set(value, mode);
}

const unread = (): never => {
  // wrapPython catches this sentinel and defers the inexact result before any hook runs.
  throw new TypeError("unavailable hook");
};
// A hook argument (a function, or a map or list of them), replaced whole so the original is never
// read. On inexact numbers `asPython` turns any return value or non-`PythonRaises` error into a bare
// Defer("not JSON"). Uses an empty object instead of a Proxy so scriptc can lower it without `any`.
function unhooked(arg: unknown): unknown {
  if (typeof arg === "function") return unread;
  return typeof arg === "object" && arg !== null ? {} : arg;
}

function wrapPython(
  rule: (...args: unknown[]) => unknown,
  json: number,
): (a0?: unknown, a1?: unknown, a2?: unknown, a3?: unknown, a4?: unknown) => unknown {
  return (a0?: unknown, a1?: unknown, a2?: unknown, a3?: unknown, a4?: unknown): unknown => {
    const args: unknown[] = [a0, a1, a2, a3, a4];
    while (args.length > 0 && args[args.length - 1] === undefined) args.pop();
    const given = args.slice(0, json).map((arg) => arg ?? null);
    inexact = false;
    // Per-call traversal only. Native row objects cannot always serve as weak keys.
    walk(given, new Map(), ROW, -1);
    const found = inexact as boolean; // walk sets it
    const run = found ? args.map((arg, at) => (at < json ? arg : unhooked(arg))) : args;
    try {
      const value: unknown = Reflect.apply(rule, undefined, run);
      if (!found) return value;
    } catch (error) {
      if (error instanceof PythonRaises) throw new Defer(error.message, { cause: error });
      if (!found) throw error;
    }
    throw new Defer("not JSON");
  };
}

// A ported rule that defers to Python where Python raises. Its first `json` arguments must be
// such JSON (an omitted one reads as None), walked as rows before the rule reads them. On inexact
// numbers the rule runs only to name the class Python raises: a hook (git), a value or an error defers.
export function asPython<A extends unknown[], T>(
  rule: (...args: A) => T,
  json: number,
): (...args: A) => T {
  return wrapPython(rule as unknown as (...args: unknown[]) => unknown, json) as unknown as (
    ...args: A
  ) => T;
}
