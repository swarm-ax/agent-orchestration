// What `_execute_one_call` reads of the namespace, the range and the policy before its first effect.
// Every value Python reads later in a way the port cannot follow defers here, so that a deferred
// call has made no forge call, taken no lock and written nothing.
import { Defer } from "../../review/report-text.ts";
import { optStr } from "../command.ts";
import type { LandArgs } from "../command.ts";
import { parseForgeItem } from "../forge-item.ts";
import type { ForgeItem } from "../forge-item.ts";
import { statusAttestation } from "./finish-live.ts";
import { toPy } from "./landing-adapter.ts";
import { defaultLedger } from "./markers.ts";
import type { OneCallInput, OneCallPorts } from "./once-ports.ts";
import type { PyJson } from "./py-json.ts";
import { pyTruthy } from "./py-value.ts";
import { deferRevalidation } from "./recheck.ts";

export interface OneCallPlan {
  readonly target: string;
  readonly head: string;
  readonly baseRef: string;
  readonly base: string;
  readonly item: ForgeItem | undefined;
  readonly attestation: PyJson;
  readonly status: boolean;
  readonly mergedCheck: PyJson;
  /** `inputs.get("merge_queue_checks") or "auto"`, text under the queue. */
  readonly regime: string;
  readonly waitChecks: boolean;
  /** `a._wait_checks_deadline` under --wait-checks, else undefined. */
  readonly givenDeadline: number | undefined;
  readonly repoDir: string;
  readonly ledger: string;
  /** What the merge's worktree advice reads; null under the queue. */
  readonly advice: ReturnType<OneCallPorts["advicePlan"]> | null;
}

/** `dict.get(key)` of a policy value, as Python holds it. */
const pyOf = (value: unknown): PyJson =>
  value === undefined ? null : toPy(value as Parameters<typeof toPy>[0]);

/** The range fields the markers, the lock and the holds print. */
function rangeText(input: OneCallInput): [string, string, string, string] {
  const fields = ["target", "head", "base_ref", "base"].map((key) => input.current.get(key));
  if (!fields.every((field) => typeof field === "string"))
    throw new Defer("a one-call range field that is not text");
  return fields as [string, string, string, string];
}

/** The values the call reads, or the Defer for one it cannot read as Python does. */
export function oneCallPlan(ports: OneCallPorts, a: LandArgs, input: OneCallInput): OneCallPlan {
  deferRevalidation(a);
  const [target, head, baseRef, base] = rangeText(input);
  // GitHub compares and copies `a._linked_issues` as a list.
  if (a["adapter"] === "github" && !Array.isArray(a["_linked_issues"]))
    throw new Defer("a GitHub one-call landing without its linked issues");
  const checks = pyOf(input.inputs["merge_queue_checks"]);
  const regime = pyTruthy(checks) ? checks : "auto";
  if (typeof regime !== "string" && input.useQueue)
    throw new Defer("a merge_queue_checks policy that is not text");
  const attestation = input.attestation === null ? null : toPy(input.attestation);
  const waitChecks = a["wait_checks"] === true;
  const raw = waitChecks ? (a["_wait_checks_deadline"] ?? null) : null;
  if (raw !== null && typeof raw !== "number")
    throw new Defer("a wait-checks deadline that is not a number");
  const repo = optStr(a, "repo") ?? "";
  return {
    target,
    head,
    baseRef,
    base,
    item: parseForgeItem(target),
    attestation,
    status: statusAttestation(attestation),
    mergedCheck: pyOf(input.inputs["merged_result_check"]),
    regime: typeof regime === "string" ? regime : "auto",
    waitChecks,
    givenDeadline: raw ?? undefined,
    repoDir: ports.repoDir(repo === "" ? "." : repo),
    ledger: defaultLedger(ports.files, a, ports.context),
    advice: input.useQueue ? null : ports.advicePlan(a),
  };
}
