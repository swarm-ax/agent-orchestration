import { JsonDecodeError } from "../landing/forge/errors.ts";
import {
  isDict,
  isList,
  PyFloat,
  pyJsonLoads,
  type PyJson,
  type PyObject,
} from "../landing/forge/py-json.ts";
import { pyEq, pyTruthy } from "../landing/forge/py-value.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { Defer } from "../review/report-text.ts";
import { deferNow } from "../shared/result.ts";

function checkFinite(value: PyJson): void {
  if (value instanceof PyFloat && !Number.isFinite(value.value)) deferNow("row needs Python json");
  if (isList(value)) for (const item of value) checkFinite(item);
  if (isDict(value)) value.forEach(checkFinite);
}

function decode(text: string): PyObject | undefined {
  try {
    const value = pyJsonLoads(text, false, true);
    checkFinite(value);
    return isDict(value) ? value : undefined;
  } catch (error) {
    if (error instanceof JsonDecodeError) return undefined;
    if (error instanceof Defer) deferNow(error.message);
    throw error;
  }
}

/** A matching close evaluates set(row.get("deferred") or []) in Python, even on this route. */
function checkClose(row: PyObject): void {
  const deferred = row.get("deferred");
  if (!pyTruthy(deferred) || typeof deferred === "string" || isDict(deferred)) return;
  if (isList(deferred) && deferred.every((item) => !isDict(item) && !isList(item))) return;
  deferNow("deferred rows need Python");
}

export function readUpstreamRows(
  ledger: string,
  repo: string,
  trackingUrl: string | undefined,
  targetPrefix: string | undefined,
): { marker: PyObject | undefined; filings: Map<string, PyObject>; recorded: string | undefined } {
  let marker: PyObject | undefined;
  let recorded: string | undefined;
  const filings = new Map<string, PyObject>();
  for (const { text } of ledgerLines(ledger, { stable: true, follow: true })) {
    const row = decode(text);
    if (row === undefined) continue;
    const event = row.get("event");
    const ref = row.get("ref");
    if (event === "retro-upstream" && trackingUrl !== undefined && ref === trackingUrl) {
      const issue = row.get("issue");
      if (
        recorded === undefined &&
        targetPrefix !== undefined &&
        typeof issue === "string" &&
        issue.startsWith(targetPrefix)
      )
        recorded = issue;
    }
    if (row.get("repo") !== repo) continue;
    if (event === "filing" && typeof ref === "string") filings.set(ref, row);
    if (event !== "retro") continue;
    if (row.get("phase") === "start") marker = row;
    else if (pyEq(marker?.get("claim"), row.get("claim"))) {
      checkClose(row);
      marker = undefined;
    }
  }
  return { marker, filings, recorded };
}
