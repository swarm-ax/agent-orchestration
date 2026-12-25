// Required checks an adapter reports in the forge range, and the holds they raise before a queue
// step (orch_landing: `adapter_required_checks`, `check_adapter_pending`, `_manual_check_route`).
import { isAscii, shellQuote } from "../../../commands-dispatch/pycompat.ts";
import { strip } from "../../../core/yaml.ts";
import { Defer } from "../../review/report-text.ts";
import {
  FailedRequiredChecks,
  PendingRequiredChecks,
  PyKeyError,
  UndecidedRequiredChecks,
} from "./errors.ts";
import { isPrintableName, printableAnswer, UNICODE_VERSION } from "./forge-text.ts";
import { get, isDict, isList } from "./py-json.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { byCodePoint } from "./py-value.ts";

const FAILED = ["failed", "failure", "error", "cancelled", "timed_out"];

/** `status.casefold()` as far as the statuses go: the only non-ASCII characters whose casefold is
 * ASCII (ß ſ ẞ K ﬀ-ﬆ) give s, k, ff, fi, fl or st, which no status holds, so a non-ASCII status
 * matches none. */
function casefold(status: PyJson | undefined): string | null {
  if (typeof status !== "string" || !isAscii(status)) return null;
  return status.toLowerCase();
}

/** `name.isprintable()`, or where Python's Unicode version decides, a Defer or `undecided`. */
const printableName = (name: string, undecided?: boolean): boolean =>
  undecided === undefined ? isPrintableName(name) : (printableAnswer(name, true) ?? undecided);

/** `adapter_required_checks`: the sorted required check names that are pending and failed; a name
 * Python's Unicode version decides defers, or reads as `undecided`. */
export function adapterRequiredChecks(
  current: PyObject,
  undecided?: boolean,
): [string[], string[]] {
  const checks = get(current, "checks");
  const pending = new Set<string>();
  const failed = new Set<string>();
  for (const check of isList(checks) ? checks : []) {
    if (!isDict(check) || get(check, "required") !== true) continue;
    const name = get(check, "name");
    if (typeof name !== "string" || strip(name) === "" || !printableName(name, undecided)) continue;
    const status = casefold(get(check, "status"));
    if (status === "pending") pending.add(name);
    else if (status !== null && FAILED.includes(status)) failed.add(name);
  }
  return [[...pending].sort(byCodePoint), [...failed].sort(byCodePoint)];
}

function headOf(current: PyObject): string {
  const head = get(current, "head");
  if (head === undefined) throw new PyKeyError("'head'");
  if (typeof head !== "string") throw new Defer("Python's str() decides how this head prints");
  return head;
}

function pendingOf(current: PyObject, regime: string, undecided?: boolean): string[] {
  const [pending, failed] = adapterRequiredChecks(current, undecided);
  if (regime === "in-queue") return pending;
  if (regime === "before-enqueue" && failed.length > 0)
    throw new FailedRequiredChecks(headOf(current), failed);
  if (pending.length > 0) throw new PendingRequiredChecks(headOf(current), pending);
  return [];
}

/** What a read of the checks leads Python to: the names it returns, or its hold. */
type Outcome = { readonly names: readonly string[]; readonly hold?: Error };

function outcome(read: () => string[]): Outcome {
  try {
    return { names: read() };
  } catch (error) {
    if (error instanceof PendingRequiredChecks || error instanceof FailedRequiredChecks)
      return { names: error.names, hold: error };
    throw error;
  }
}

/** Whether both reads lead Python the same way: the same names returned, the same failed checks,
 * or a pending hold either way, which only names its checks once the deadline passes. */
function holdKind(hold: Outcome["hold"]): "none" | "pending" | "failed" {
  if (hold === undefined) return "none";
  return hold instanceof PendingRequiredChecks ? "pending" : "failed";
}

function same(x: Outcome, y: Outcome): boolean {
  if (x.hold instanceof PendingRequiredChecks && y.hold instanceof PendingRequiredChecks)
    return true;
  return (
    holdKind(x.hold) === holdKind(y.hold) && JSON.stringify(x.names) === JSON.stringify(y.names)
  );
}

/**
 * `check_adapter_pending`: in the queue the pending names, else a hold for pending (or, before
 * enqueue, failed) checks. `regime` is `merge_queue_checks`; any other value acts as `auto`. Past
 * the call's first effect (`effected`) a name Python's Unicode version decides is read as
 * printable and as not: where both lead Python the same way it goes on as the first does, and
 * where they part it holds on the names they count.
 */
export function checkAdapterPending(
  current: PyObject,
  regime = "auto",
  effected = false,
): string[] {
  if (!effected) return pendingOf(current, regime);
  const [counted, skipped] = [true, false].map((read) =>
    outcome(() => pendingOf(current, regime, read)),
  ) as [Outcome, Outcome];
  if (same(counted, skipped)) {
    if (counted.hold !== undefined) throw counted.hold;
    return [...counted.names];
  }
  const names = [...new Set(adapterRequiredChecks(current, true).flat())].sort(byCodePoint);
  throw new UndecidedRequiredChecks(headOf(current), names, UNICODE_VERSION);
}

/** `_manual_check_route`: the `gh pr checks` command and the guidance that names it. */
export function manualCheckRoute(
  host: string,
  slug: string,
  number: string,
  head: string,
): [string, string] {
  const argv = ["gh", "pr", "checks", number, "--repo", `${host}/${slug}`, "--web"];
  const command = argv.map(shellQuote).join(" ");
  return [
    command,
    `verify required checks on ${head} with ${command}, then use the repository's Land process`,
  ];
}
