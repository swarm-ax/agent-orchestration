// General `dedup_keys` scan on a canonical ledger path, matching Python
// `JsonlStore.append_decision` (`orch_store.py`) and `core._append_ledger`.
import { closeSync } from "node:fs";

import { JsonDecodeError, PyOSError } from "../landing/forge/errors.ts";
import {
  isDict,
  JsonIntegerLimit,
  PyFloat,
  PyInt,
  pyJsonLoadsLenient,
  type PyObject,
} from "../landing/forge/py-json.ts";
import {
  ARCHIVE,
  linesOf,
  openSegment,
  suffixesOf,
  type ReadFailure,
  type ReadRequest,
} from "../ledger/reader.ts";
import { isMap, type Row } from "./projection.ts";
import { Defer } from "./report-text.ts";

/** Exact mirror of `TELEMETRY` in `skills/agent-orchestration/scripts/orch_store.py:26`. */
const STORE_TELEMETRY = new Set<unknown>(["usage", "quota-sample", "runtime-evidence"]);

/** Whether dedup scanning for `(row, keys)` must also read `.usage.jsonl` (and hold both locks). */
export function dedupScansBoth(row: Row, keys: readonly string[]): boolean {
  if (keys.length === 0) return false;
  if (!keys.includes("event")) return true;
  const event = hasKey(row, "event") ? getKey(row, "event") : undefined;
  return typeof event !== "string" || STORE_TELEMETRY.has(event);
}

type DictLike = Row | ReadonlyMap<string, unknown>;

const hasKey = (obj: DictLike, key: string): boolean =>
  obj instanceof Map ? obj.has(key) : Object.hasOwn(obj, key);
const getKey = (obj: DictLike, key: string): unknown =>
  obj instanceof Map ? obj.get(key) : (obj as Row)[key];
const isDictLike = (value: unknown): value is DictLike =>
  value instanceof Map || (isMap(value) && Object.getPrototypeOf(value) === Object.prototype);
const isPyNan = (value: unknown): boolean => value instanceof PyFloat && Number.isNaN(value.value);
const unwrap = (value: unknown): unknown =>
  value === undefined
    ? null
    : value instanceof PyFloat || value instanceof PyInt
      ? value.value
      : typeof value === "boolean"
        ? Number(value)
        : value;

function dictEq(a: DictLike, b: DictLike): boolean {
  const keys: unknown[] = a instanceof Map ? [...a.keys()] : Object.keys(a);
  const otherLen = b instanceof Map ? b.size : Object.keys(b).length;
  return (
    keys.length === otherLen &&
    keys.every(
      (k) => typeof k === "string" && hasKey(b, k) && pyValEq(getKey(a, k), getKey(b, k), true),
    )
  );
}

function numEq(a: unknown, b: unknown): boolean {
  if (typeof a === "bigint" && typeof b === "number")
    return Number.isFinite(b) && Number.isInteger(b) && a === BigInt(b);
  if (typeof a === "number" && typeof b === "bigint")
    return Number.isFinite(a) && Number.isInteger(a) && BigInt(a) === b;
  return false;
}

/**
 * Python `==` across decoded `PyJson` ledger rows and outgoing plain/Map rows.
 * CPython's `json` module interns `NaN` to one singleton, so nested containers compare
 * parsed `PyFloat(NaN)` equal by identity, while top-level `NaN` and fresh `float("nan")` stay false.
 */
function pyValEq(left: unknown, right: unknown, nested: boolean): boolean {
  if (nested && isPyNan(left) && isPyNan(right)) return true;
  const [a, b] = [unwrap(left), unwrap(right)];
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, i) => pyValEq(item, b[i], true));
  if (isDictLike(a) && isDictLike(b)) return dictEq(a, b);
  return numEq(a, b);
}

const strictFail = (kind: ReadFailure, reason: string): never => {
  if (kind === "unreachable" || kind === "access" || kind === "encoding")
    throw new PyOSError(reason);
  throw new Defer(reason);
};

function archivesAllowOrdered(real: string): string[] {
  const suffixes = suffixesOf(real, strictFail);
  if (suffixes.some((suffix) => suffix.startsWith(".rollup")))
    throw new Defer("rotated ledger segments");
  return suffixes
    .filter((suffix) => ARCHIVE.test(suffix))
    .sort()
    .map((suffix) => real + suffix);
}

function* decodeStreamRows(path: string, request: ReadRequest): Generator<PyObject> {
  const segments = [...archivesAllowOrdered(path), path];
  const seen = { pos: 0 };
  for (const segment of segments) {
    const opened = openSegment(segment, strictFail);
    if (opened === undefined) continue;
    try {
      for (const { text } of linesOf(opened.fd, segment, request, seen)) {
        let value;
        try {
          value = pyJsonLoadsLenient(text);
        } catch (error) {
          if (error instanceof JsonDecodeError || error instanceof JsonIntegerLimit) continue;
          throw error;
        }
        if (isDict(value)) yield value;
      }
    } finally {
      closeSync(opened.fd);
    }
  }
}

/**
 * Whether `real` (the canonical ledger path the writer locks) already holds a dict row
 * matching every key in `keys` under Python equality. Works across single, split, and ordered
 * ledgers without rejecting `.order` or `.usage.jsonl`. Caller holds the writers' lock.
 */
export function hasDuplicate(real: string, row: Row, keys: readonly string[]): boolean {
  if (keys.length === 0) return false;
  for (const key of keys)
    if (!hasKey(row, key)) throw new Defer(`dedup key missing from row: ${key}`);
  const matchEvent = keys.includes("event");
  const event = matchEvent ? getKey(row, "event") : undefined;
  const request: ReadRequest = {
    fail: strictFail,
    ...(matchEvent && typeof event === "string" ? { events: [event] } : {}),
  };
  const streams = dedupScansBoth(row, keys) ? [real, real + ".usage.jsonl"] : [real];
  for (const stream of streams)
    for (const existing of decodeStreamRows(stream, request))
      if (keys.every((key) => pyValEq(existing.get(key), getKey(row, key), false))) return true;
  return false;
}
