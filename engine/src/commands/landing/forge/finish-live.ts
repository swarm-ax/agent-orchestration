// F14.7, the live range `execute_queue_or_merge` reads under the landing lock: GitHub's closing
// issues, or under the queue the reviewed ones, then `verify_live_range`, whose `ValueError` names
// the fresh receipt.
import { Defer } from "../../review/report-text.ts";
import type { LandArgs } from "../command.ts";
import { canonicalLinkedIssues } from "./adapter-call.ts";
import { LandingInvariant, PyValueError } from "./errors.ts";
import type { FinishPlan, FinishPorts, LandingPreflight } from "./finish-ports.ts";
import { verifyLiveRange } from "./live-range.ts";
import { isDict } from "./py-json.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { at } from "./py-value.ts";

/** `adapter_attestation.get("signal", "").startswith("status:review/cross-family/")`. */
export function statusAttestation(attestation: PyJson): boolean {
  if (!isDict(attestation) || attestation.size === 0) return false;
  const signal = attestation.get("signal") ?? "";
  if (typeof signal !== "string") throw new Defer("an attestation signal that is not text");
  return signal.startsWith("status:review/cross-family/");
}

/** The live range, checked against the preflight's. */
export function liveRange(
  ports: FinishPorts,
  a: LandArgs,
  { item, current }: LandingPreflight,
  plan: FinishPlan,
  { fresh, status }: { readonly fresh: string; readonly status: boolean },
): PyObject {
  let live = ports.queue.forge("read", null, { attestation: status ? null : plan.attestation });
  if (a["adapter"] === "github") {
    if (!isDict(live)) throw new LandingInvariant("a live range that is not a dict");
    const target = at(current, "target");
    if (typeof target !== "string") throw new LandingInvariant("a target that is not text");
    const issues = plan.useQueue
      ? canonicalLinkedIssues(current.get("linked_issues")).map((s): PyJson => s)
      : [...ports.closingIssues(target, at(live, "head"), at(live, "base_ref"))];
    live = new Map(live).set("linked_issues", issues);
  }
  try {
    return verifyLiveRange(ports.git, plan.repoDir, current, live, {
      reviewedBase: (a["base"] ?? null) as PyJson,
      useQueue: plan.useQueue,
      mergedResultCheck: plan.mergedCheck,
      adapter: (a["adapter"] ?? null) as PyJson,
      item,
      expectedPolicyBlob: plan.policyBlob,
    });
  } catch (error) {
    if (!(error instanceof PyValueError)) throw error;
    throw new PyValueError(`${error.message}; rerun ${fresh}`);
  }
}
