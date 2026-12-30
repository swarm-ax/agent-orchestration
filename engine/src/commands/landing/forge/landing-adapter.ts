// The `LandingAdapter` land-check's core reads (#1525 `ports.ts`): the attested read through
// `_landing_forge_call(a, "read", attestation=...)`, and the GitHub merge queue detection.
import { pythonRegex } from "../../../parity/regex.ts";
import { Defer } from "../../review/report-text.ts";
import { optStr, type LandArgs } from "../command.ts";
import type { ForgeRange, Json, LandingAdapter } from "../ports.ts";
import { LandingError } from "../stop.ts";
import { landingForgeCall, type ForgePorts } from "./adapter-call.ts";
import { LandingInvariant, PyValueError } from "./errors.ts";
import { githubQueue, queueRecovery } from "./landing-state.ts";
import {
  isDict,
  isList,
  PyFloat,
  PyInt,
  pyJsonLoads,
  type PyJson,
  type PyObject,
} from "./py-json.ts";
import { RecoverableError } from "./range-check.ts";

/** An integer key without leading zeros; an array index is also below 2**32 - 1. */
const INDEX = pythonRegex(String.raw`^(?:0|[1-9][0-9]*)\Z`);
const isIndex = (key: string): boolean => INDEX.test(key) && Number(key) < 2 ** 32 - 1;

/** Whether a JSON object holds an array index as a key, which a JavaScript object lists first. */
function reordered(value: PyJson): boolean {
  if (isList(value)) return value.some(reordered);
  if (!isDict(value)) return false;
  for (const key of value.keys()) {
    const item = value.get(key) ?? null;
    if (isIndex(key) || reordered(item)) return true;
  }
  return false;
}

/** A `ReadJson` value as `json.loads` gave it: its integers stay ints, other numbers are floats. */
export function toPy(value: Json | ForgeRange): PyJson {
  const loaded = pyJsonLoads(JSON.stringify(value));
  if (reordered(loaded)) throw new Defer("a JSON object whose key order JavaScript changes");
  return loaded;
}

/** A Python JSON value as the core's `Json`: a dict as a plain object, a float as its number. A
 * float JSON would give back as an int or not at all (integral, infinite, NaN) defers, so `toPy`
 * returns Python's value. */
function plain(value: PyJson): Json {
  if (value instanceof PyFloat) {
    if (Number.isInteger(value.value) || !Number.isFinite(value.value))
      throw new Defer("a float JSON gives back as an int or not at all");
    return value.value;
  }
  if (value instanceof PyInt) throw new Defer("the core's range holds ints as JS numbers");
  if (isList(value)) return value.map(plain);
  if (!isDict(value)) return value;
  const entries: [string, Json][] = [];
  for (const key of value.keys()) entries.push([key, plain(value.get(key) ?? null)]);
  return Object.fromEntries(entries);
}

/** The JSON value `toPy` turns back into `value`, or a deferral when no plain object can hold it. */
export function toJson(value: PyJson): Json {
  if (reordered(value)) throw new Defer("a JSON object whose key order JavaScript changes");
  return plain(value);
}

/** The checked read as the core's range: the range check made its fields text, a bool and refs. */
export function rangeOf(read: PyObject): ForgeRange {
  const text = (key: string): string => {
    const value = read.get(key);
    if (typeof value !== "string") throw new Defer(`a ${key} that is not text`);
    return value;
  };
  const fields = ["repo", "target", "base", "base_ref", "head"].map((key): [string, Json] => [
    key,
    text(key),
  ]);
  const range: Record<string, Json> = Object.fromEntries(fields);
  for (const key of ["draft", "checks", "merge_queue", "linked_issues"]) {
    const value = read.get(key) ?? null;
    if (read.has(key)) range[key] = toJson(value);
  }
  const body = read.get("body");
  if (body !== undefined && typeof body !== "string") throw new Defer("a body that is not text");
  if (body !== undefined) range["body"] = body;
  return range as ForgeRange;
}

// Only repository unpacking can raise ValueError outside the queue read's recovery block.
function queueInput<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof PyValueError)) throw error;
    throw new LandingInvariant(error.message);
  }
}

/** The forge behind `a`'s `--adapter` or `--forge-state`. */
export function landingAdapter(ports: ForgePorts, a: LandArgs): LandingAdapter {
  return {
    read(target, attestation) {
      // The core passes `a.target` as text, or "" for None.
      const args = (optStr(a, "target") ?? "") === target ? a : { ...a, target };
      const options = { attestation: attestation === undefined ? null : toPy(attestation) };
      try {
        return rangeOf(landingForgeCall(ports, args, "read", null, { ...options }) as PyObject);
      } catch (error) {
        if (!(error instanceof PyValueError)) throw error;
        const recovery = error instanceof RecoverableError ? error.recovery : undefined;
        throw new LandingError(error.message, recovery);
      }
    },
    queue(item, branch) {
      const deadline = a["_wait_checks_deadline"] ?? undefined;
      if (deadline !== undefined && typeof deadline !== "number")
        throw new LandingInvariant("expected a numeric wait-checks deadline");
      return queueInput(() => githubQueue(ports.gh, item, branch, deadline));
    },
    queueRecovery: (item, branch) => queueInput(() => queueRecovery(item, branch)),
  };
}
