// Required checks an adapter reports in the forge range, and the holds they raise before a queue
// step (orch_landing: `adapter_required_checks`, `check_adapter_pending`, `_manual_check_route`).
import { isAscii, shellQuote } from "../../../commands-dispatch/pycompat.ts";
import { strip } from "../../../core/yaml.ts";
import { Defer } from "../../review/report-text.ts";
import { FailedRequiredChecks, PendingRequiredChecks, PyKeyError } from "./errors.ts";
import { isPrintableName } from "./forge-text.ts";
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

/** `adapter_required_checks`: the sorted required check names that are pending and failed. */
export function adapterRequiredChecks(current: PyObject): [string[], string[]] {
  const checks = get(current, "checks");
  const pending = new Set<string>();
  const failed = new Set<string>();
  for (const check of isList(checks) ? checks : []) {
    if (!isDict(check) || get(check, "required") !== true) continue;
    const name = get(check, "name");
    if (typeof name !== "string" || strip(name) === "" || !isPrintableName(name)) continue;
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

/**
 * `check_adapter_pending`: in the queue the pending names, else a hold for pending (or, before
 * enqueue, failed) checks. `regime` is `merge_queue_checks`; any other value acts as `auto`.
 */
export function checkAdapterPending(current: PyObject, regime = "auto"): string[] {
  const [pending, failed] = adapterRequiredChecks(current);
  if (regime === "in-queue") return pending;
  if (regime === "before-enqueue" && failed.length > 0)
    throw new FailedRequiredChecks(headOf(current), failed);
  if (pending.length > 0) throw new PendingRequiredChecks(headOf(current), pending);
  return [];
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
