// F14.2, `_finish_landing` before its `try`: the landing decision a `--write-receipt` run saves and
// a `--receipt` run must match, from the preflight's coordinates, the policy and evidence
// fingerprints, the target's policy blob, a verification waiver and the queue.
import { fingerprint } from "../args.ts";
import { optStr } from "../command.ts";
import type { LandArgs } from "../command.ts";
import type { Json } from "../ports.ts";
import { canonicalLinkedIssues } from "./adapter-call.ts";
import type { FinishInput, FinishPlan, FinishPorts, LandingPreflight } from "./finish-ports.ts";
import { toPy } from "./landing-adapter.ts";
import { policyBlobOidLocal } from "./policy-blob.ts";
import type { PyJson } from "./py-json.ts";
import { at, pyTruthy } from "./py-value.ts";
import { deferRevalidation } from "./recheck.ts";

const NOW = "land now";

/** `dict.get(key)` of a policy or evidence value, as Python holds it. */
const pyOf = (value: Json | undefined): PyJson => (value === undefined ? null : toPy(value));

/** `inputs.get("merge_queue_checks") or "auto"`. */
function regimeOf(checks: PyJson): PyJson {
  return pyTruthy(checks) ? checks : "auto";
}

/** The decision and the values the finish reads from the policy, the evidence and the action. */
export function finishPlan(
  ports: FinishPorts,
  a: LandArgs,
  preflight: LandingPreflight,
  input: FinishInput,
): FinishPlan {
  deferRevalidation(a);
  const { inputs, evidence, action } = input;
  const useQueue = inputs["enqueue"] === true;
  const repo = optStr(a, "repo") ?? "";
  const repoDir = ports.queue.repoDir(repo === "" ? "." : repo);
  const policyBlob = policyBlobOidLocal(ports.git, repoDir, at(preflight.current, "base"));
  const decision = new Map<string, PyJson>([
    ["version", 1],
    ["decision", "land"],
    ...preflight.coordinates,
    ["base", (a["base"] ?? null) as PyJson],
    ["ledger_repo", input.repo],
    ["linked_issues", canonicalLinkedIssues(preflight.current.get("linked_issues"))],
    ["policy", fingerprint(inputs)],
    ["evidence", fingerprint(evidence)],
  ]);
  if (policyBlob !== null && policyBlob !== "") decision.set("policy_blob_oid", policyBlob);
  const waived = pyOf(evidence["waived_verification"]);
  if (pyTruthy(waived)) decision.set("waived_verification", waived);
  if (useQueue) decision.set("queue", true);
  return {
    repoDir,
    useQueue,
    policyBlob,
    decision,
    suffix: action.startsWith(NOW) ? action.slice(NOW.length) : action,
    mergedCheck: pyOf(inputs["merged_result_check"]),
    regime: regimeOf(pyOf(inputs["merge_queue_checks"])),
    land: inputs["land"],
    attestation: input.attestation === null ? null : toPy(input.attestation),
    // Only a `--receipt` merge prints the advice, after the merge; it is read before any effect.
    advice:
      preflight.saved !== null && !useQueue && a["operation"] === "merge"
        ? ports.advicePlan(a)
        : null,
  };
}
