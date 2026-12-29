import { pythonRegex } from "../../parity/regex.ts";
// A decoded review row as the ported round rules read it (cases.md, the HARD REQUIREMENT for B4f):
// every field they read has its canonical JSON type or is null, else the row defers, so they never
// see `1.0` for `1`, a bool or string count, or NaN. An integer-like key always defers because
// a JS object would move it to the front.
import { isDict, isList, PyFloat } from "../landing/forge/py-json.ts";
import type { PyJson, PyObject } from "../landing/forge/py-json.ts";
import { put } from "./projection.ts";
import type { Row } from "./projection.ts";
import { Defer } from "./report-text.ts";

type Check = (value: PyJson) => boolean;

const int: Check = (value) => typeof value === "number";
const str: Check = (value) => typeof value === "string";
const bool: Check = (value) => typeof value === "boolean";
const dictOf =
  (keys: readonly string[]): Check =>
  (value) =>
    isDict(value) && keys.every((key) => typeof value.get(key) === "string");
const listOf =
  (item: Check): Check =>
  (value) =>
    isList(value) && value.every(item);
const counts: Check = (value) => isDict(value) && Array.from(value.values()).every(int);

const FIELDS = new Map<string, Check>([
  ...["charge_v1", "lineage_depth", "_cap_round", "max_rounds"].map((key) => [key, int] as const),
  ...(
    "ref repo result cap_decision carb_decision scope role run_id patch_id budget_key preserved_from " +
    "base head old_base old_head delta_from candidate_manifest_sha256 event decision worker_run " +
    "provider model effort"
  )
    .split(" ")
    .map((key) => [key, str] as const),
  ...["dirty", "hygiene_delta", "_implementer_run"].map((key) => [key, bool] as const),
  ["items", listOf(dictOf(["finding_id", "original_class", "original_reach"]))],
  ["unexecuted", listOf(str)],
  ["resolves", listOf(str)],
  ["_adjudications", listOf(dictOf(["finding_id", "adjudicated_class"]))],
  ["finding_classes", counts],
]);

const INDEX = pythonRegex(String.raw`^(?:0|[1-9][0-9]*)\Z`);
/** A key a JS object lists before the others (an array index), unlike Python's insertion order. */
export const indexKey = (key: string): boolean => INDEX.test(key) && Number(key) < 2 ** 32 - 1;

// Check the same keys in preflight and decoding. Preflight traverses without building a copy.
function plain(value: PyJson, allowFloat: boolean, copy: boolean): unknown {
  if (!allowFloat && value instanceof PyFloat) throw new Defer("a review row holds a float");
  if (isList(value)) {
    if (copy) return value.map((item) => plain(item, allowFloat, true));
    return value.forEach((item) => plain(item, allowFloat, false));
  }
  if (!isDict(value)) return value;
  const out: Record<string, unknown> | undefined = copy ? {} : undefined;
  value.forEach((item, key) => {
    if (indexKey(key)) throw new Defer("a review row holds an integer-like key");
    const next = plain(item, allowFloat, copy);
    if (out === undefined) return;
    if (key === "__proto__") put(out, key, next);
    else out[key] = next;
  });
  return out;
}

/** Canonical fields or `Defer`. Only read-only checks may opt in to preserving extra PyFloats. */
export function reviewRow(row: PyObject, { allowFloat = false } = {}): Row {
  checkFields(row);
  return plain(row, allowFloat, true) as Row;
}

/** Full plain copy of a ledger row with floats preserved (e.g. `select` rows for `shadowMatch`). */
export function plainRow(row: PyObject): Row {
  return plain(row, true, true) as Row;
}

function checkFields(row: PyObject): void {
  for (const [key, check] of Array.from(FIELDS)) {
    const value = row.get(key);
    if (value !== undefined && value !== null && !check(value))
      throw new Defer(`review row field ${key} is not canonical`);
  }
}

/** Defers exactly where `reviewRow` with floats allowed does, without copying the row. */
export function checkReviewRow(row: PyObject): void {
  checkFields(row);
  plain(row, true, false);
}
