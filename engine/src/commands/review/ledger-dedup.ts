// General `dedup_keys` scan on a canonical ledger path, matching Python
// `JsonlStore.append_decision` (`orch_store.py`) and `core._append_ledger`.
import { PyFloat, PyInt } from "../landing/forge/py-json.ts";
import { reviewEntries } from "./ledger-read.ts";
import { isMap, type Row } from "./projection.ts";
import { Defer } from "./report-text.ts";

type DictLike = Row | ReadonlyMap<string, unknown>;

const hasKey = (obj: DictLike, key: string): boolean =>
  obj instanceof Map ? obj.has(key) : Object.hasOwn(obj, key);
const getKey = (obj: DictLike, key: string): unknown =>
  obj instanceof Map ? obj.get(key) : (obj as Row)[key];
const isDictLike = (value: unknown): value is DictLike =>
  value instanceof Map || (isMap(value) && Object.getPrototypeOf(value) === Object.prototype);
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
    keys.every((k) => typeof k === "string" && hasKey(b, k) && pyValEq(getKey(a, k), getKey(b, k)))
  );
}

function numEq(a: unknown, b: unknown): boolean {
  if (typeof a === "bigint" && typeof b === "number")
    return Number.isFinite(b) && Number.isInteger(b) && a === BigInt(b);
  if (typeof a === "number" && typeof b === "bigint")
    return Number.isFinite(a) && Number.isInteger(a) && BigInt(a) === b;
  return false;
}

/** Python `==` across decoded `PyJson` ledger rows and outgoing plain/Map rows. */
function pyValEq(left: unknown, right: unknown): boolean {
  const [a, b] = [unwrap(left), unwrap(right)];
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, i) => pyValEq(item, b[i]));
  if (isDictLike(a) && isDictLike(b)) return dictEq(a, b);
  return numEq(a, b);
}

/**
 * Whether `real` (the canonical ledger path the writer locks) already holds a dict row
 * matching every key in `keys` under Python equality. Caller holds the writers' lock.
 */
export function hasDuplicate(real: string, row: Row, keys: readonly string[]): boolean {
  if (keys.length === 0) return false;
  for (const key of keys)
    if (!hasKey(row, key)) throw new Defer(`dedup key missing from row: ${key}`);
  const matchEvent = keys.includes("event");
  const event = matchEvent ? getKey(row, "event") : undefined;
  const opts = {
    strict: true,
    validate: false,
    ...(matchEvent && typeof event === "string" ? { events: [event] } : {}),
  };
  for (const [, existing] of reviewEntries(real, opts))
    if (keys.every((key) => pyValEq(existing.get(key), getKey(row, key)))) return true;
  return false;
}
