// The selection receipt a review round's `--selection` names (A2a, Part of #617): `lookup` in
// orch_selection_receipts with `_valid_receipt`, `_ttl` and `_stale`, over the review ledger. Read
// only, it answers the one receipt and the first `select` row that binds a worker run to it, or
// raises the fixed text of Python's ValueError. A ledger Python alone reads or cannot read, a
// timestamp in any form but the one `select` writes, and text outside ASCII defer. `assets` must
// come from a loader that tracks decimal spellings, so a TTL of `24.0` is refused as in Python.
import { isAscii, isPrintable, serviceTiers } from "../../commands-dispatch/pycompat.ts";
import { isWholeDecimal, preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { isDict, PyFloat } from "../landing/forge/py-json.ts";
import type { PyJson, PyObject } from "../landing/forge/py-json.ts";
import { LedgerAccessError, reviewEntries } from "./ledger-read.ts";
import { Defer } from "./report-text.ts";
import { runKey, sameRun } from "./resolutions.ts";
import { parsePme } from "./review-identity.ts";

const ROLES = ["implementer", "reviewer", "orchestrator"];
const TIERS = ["trivial", "standard", "hard", "frontier"];
const RISKS = ["low", "medium", "high"];
/** `orch_dispatch_orchestrator.RUBRIC_KEYS`. */
const RUBRIC = ["size", "uncertainty", "deps", "consequences", "verification", "coordination"];
const RERUN = "rerun select with a fresh --run-id";
const UNNAMED = "pass the run ID printed by select with --selection";
const MISSING = `run orch.py ledger-check for missing or duplicate receipts, then ${RERUN}`;
const INVALID = `run orch.py ledger-check to inspect the invalid receipt; ${RERUN}`;
const EXPIRED = `receipt expired or dated in the future; ${RERUN}`;
const TTL = "set preferences.selection.receipt_ttl_hours to a positive integer";

/** A receipt and the `select` row that binds a worker run to it, when one does. */
export interface Lookup {
  readonly receipt: PyObject;
  readonly bound: PyObject | undefined;
}

/** `type(value) in (int, float)`: JSON numbers, which booleans are not. */
const numeric = (value: PyJson | undefined): boolean =>
  typeof value === "number" || value instanceof PyFloat;

/** The form `select` writes: `isoformat(timespec="seconds")` of a datetime with an offset. */
const WRITTEN = pythonRegex(
  String.raw`^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})([+-])([0-9]{2}):([0-9]{2})\Z`,
);

/** Epoch microseconds of a ts in the written form whose fields `fromisoformat` takes as given. */
function written(ts: string): number | undefined {
  const match = WRITTEN.exec(ts);
  if (match === null) return undefined;
  const field = (index: number): number => Number(match[index]);
  const [year, month, day] = [field(1), field(2), field(3)];
  const [hour, minute, second, hours, minutes] = [field(4), field(5), field(6), field(8), field(9)];
  if (year < 1 || hour > 23 || minute > 59 || second > 59 || hours > 23 || minutes > 59) {
    return undefined;
  }
  const offset = (match[7] === "-" ? -1 : 1) * (hours * 60 + minutes) * 60_000;
  // setUTCFullYear, unlike Date.UTC, keeps years below 100; a month out of range, or a day past
  // the month's end, rolls into another month.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCMonth() !== month - 1) return undefined;
  date.setUTCHours(hour, minute, second);
  return (date.getTime() - offset) * 1000;
}

/**
 * `core._ts(row)` in epoch microseconds, or undefined where Python gives None: no text but the
 * written form is read, as `fromisoformat` reads forms and hour 24 or a 60-minute offset alone.
 */
function stamp(row: PyObject): number | undefined {
  const ts = row.get("ts");
  if (numeric(ts)) throw new Defer("str() of a numeric ts may read as a date");
  if (typeof ts !== "string") return undefined;
  const at = written(ts);
  if (at === undefined) throw new Defer("fromisoformat reads this ts alone");
  return at;
}

/** `valid_rung`: text `_parse_pme(value, allow_slash=True)` reads. */
const rung = (value: PyJson | undefined): boolean =>
  typeof value === "string" && parsePme(value) !== undefined;

/** The keys of a dict, as `set(dict)` holds them. */
const keys = (value: PyJson | undefined): string[] | undefined =>
  isDict(value) ? [...value.keys()] : undefined;

/** `set(left) == set(right)`. */
const sameSet = (left: readonly string[] | undefined, right: readonly string[]): boolean =>
  left !== undefined &&
  new Set(left).size === new Set(right).size &&
  left.every((key) => right.includes(key));

/** The rubric: None, or each `RUBRIC_KEYS` score an int from 0 to 2. */
function rubricShape(row: PyObject): boolean {
  const rubric = row.get("rubric");
  if (rubric === null) return true;
  if (!isDict(rubric) || !sameSet(keys(rubric), RUBRIC)) return false;
  return [...rubric.values()].every((v) => typeof v === "number" && v >= 0 && v <= 2);
}

/** One score of `score_breakdown`: a capability, and a measured cost when it lists one. */
function score(value: PyJson, escalation: boolean): boolean {
  if (!isDict(value)) return false;
  const capability = value.get("capability");
  if (!numeric(capability) && !(escalation && capability === null)) return false;
  if (!value.has("measured_cost")) return true;
  const cost = value.get("measured_cost");
  if (!Array.isArray(cost)) return false;
  for (const item of cost as readonly PyJson[]) if (!numeric(item)) return false;
  return true;
}

/** The rung, its candidates in order without repeats, and a score for each. */
function rungShape(row: PyObject): boolean {
  const [candidates, scores] = [row.get("candidates"), row.get("score_breakdown")];
  if (!rung(row.get("rung")) || !Array.isArray(candidates) || !candidates.every(rung)) return false;
  const named = candidates.map((v) => v as string);
  if (named[0] !== row.get("rung")) return false;
  if (new Set(named).size !== named.length || !sameSet(keys(scores), named)) return false;
  const escalation = row.get("escalation") === true;
  return [...(scores as PyObject).values()].every((value) => score(value, escalation));
}

/**
 * `_valid_receipt(core, row)`, in Python's order. A missing key reads as undefined, which no check
 * admits, so Python's `key in row` tests need no twin; nor does `_valid_id(run_id)`, as `rows` keeps
 * only rows whose run ID has the selection's key.
 */
function validReceipt(row: PyObject): boolean {
  const optional = (v: PyJson | undefined) => row.get("role") === "orchestrator" && v === null;
  const ref = row.get("ref");
  return (
    stamp(row) !== undefined &&
    typeof row.get("repo") === "string" &&
    (ref === null || typeof ref === "string") &&
    ROLES.includes(row.get("role") as string) &&
    (optional(row.get("complexity")) || TIERS.includes(row.get("complexity") as string)) &&
    (optional(row.get("risk")) || RISKS.includes(row.get("risk") as string)) &&
    typeof row.get("provisional") === "boolean" &&
    serviceTiers.includes(row.get("service_tier") as string) &&
    rubricShape(row) &&
    rungShape(row)
  );
}

/** `_ttl(core, assets)`: the receipt's lifetime in hours, 24 unless the preference sets one. */
function ttl(assets: YamlMap): number {
  const hours = preference(assets, "selection.receipt_ttl_hours");
  if (hours === undefined) return 24;
  const selection = preference(assets, "selection");
  // `_POSITIVE_INT`: an int from 1 to 2**31 - 1, which a float such as 24.0 is not.
  const positive =
    typeof hours === "number" && Number.isInteger(hours) && hours > 0 && hours < 2 ** 31;
  if (positive && selection instanceof Map && !isWholeDecimal(selection, "receipt_ttl_hours"))
    return hours;
  throw new PyValueError(TTL);
}

/** `_stale(core, receipt, now, hours)`: expired, or dated after `now`. */
function stale(receipt: PyObject, now: number, hours: number): boolean {
  const at = stamp(receipt);
  return at === undefined || now < at || now - at >= hours * 3_600_000_000;
}

/** `_rows(core, path, run_id)`: the receipt and binding rows of the run, in ledger order. */
function rows(ledger: string, selection: string): PyObject[] {
  try {
    const read = { events: ["select-receipt", "select"], strict: true };
    const found: PyObject[] = [];
    for (const [, row] of reviewEntries(ledger, read))
      if (sameRun(row.get("run_id"), selection)) found.push(row);
    return found;
  } catch (error) {
    // Python's action names the ledger's path.
    if (error instanceof LedgerAccessError) throw new Defer("the ledger cannot be read");
    throw error;
  }
}

/**
 * `lookup(core, selection, assets, path, now)` with `now` in epoch microseconds: the run's one valid
 * receipt that is bound or still fresh. The lookup observer runs only under the identity router,
 * which the caller defers.
 */
export function lookup(selection: string, assets: YamlMap, ledger: string, now: number): Lookup {
  if (runKey(selection) === undefined) throw new PyValueError(UNNAMED);
  const found = rows(ledger, selection);
  const receipts = found.filter((row) => row.get("event") === "select-receipt");
  const receipt = receipts.length === 1 ? receipts[0] : undefined;
  if (receipt === undefined) throw new PyValueError(MISSING);
  if (!validReceipt(receipt)) throw new PyValueError(INVALID);
  const bound = found.find((row) => row.get("event") === "select" && row.has("worker_run"));
  if (bound === undefined && stale(receipt, now, ttl(assets))) throw new PyValueError(EXPIRED);
  return { receipt, bound };
}

/** _valid_binding for a selection that already passed lookup. */
export function validBinding(row: PyObject, receipt: PyObject): boolean {
  const executed = row.get("executed_model");
  if (typeof executed === "string" && !isAscii(executed))
    throw new Defer("non-ASCII executed model");
  const time = stamp(row);
  return (
    time !== undefined &&
    time >= (stamp(receipt) ?? Infinity) &&
    runKey(row.get("worker_run")) !== undefined &&
    (!row.has("verified") || typeof row.get("verified") === "boolean") &&
    ["repo", "role", "complexity", "risk", "rung", "service_tier"].every(
      (k) => (row.get(k) ?? null) === receipt.get(k),
    ) &&
    (receipt.get("ref") === null || row.get("ref") === receipt.get("ref")) &&
    (!row.has("worker") || runKey(row.get("worker")) !== undefined) &&
    (!row.has("executed_model") || (typeof executed === "string" && isPrintable(executed)))
  );
}
